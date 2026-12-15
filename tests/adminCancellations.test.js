/** Cancellations: the partner share of a late-cancel fee, the customer reasons list, and the admin page that sets them. */
Object.assign(process.env, {
  R2_ACCOUNT_ID: "testaccount",
  R2_ACCESS_KEY_ID: "test-access-key",
  R2_SECRET_ACCESS_KEY: "test-secret-key",
  R2_BUCKET_NAME: "test-bucket",
  JWT_SECRET: "test-jwt-secret",
  ADMIN_JWT_ACCESS_SECRET: "test-admin-access-secret",
  ADMIN_JWT_REFRESH_SECRET: "test-admin-refresh-secret",
  RESEND_API_KEY: "re_test",
  // Outside production this fixes the 2FA code and echoes it back as devCode.
  ADMIN_2FA_TEST_CODE: "246810",
});

jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendJobCompletedPush: jest.fn(),
  sendBookingStatusPush: jest.fn(),
  sendPushNotification: jest.fn(),
  notifyCustomersOfCoupon: jest.fn(),
}));

const express = require("express");
const jwt = require("jsonwebtoken");
const AdminUser = require("../admin/models/AdminUser");
const AdminSession = require("../admin/models/AdminSession");
const AuditLog = require("../admin/models/AuditLog");
const User = require("../models/User");
const { stubTransactions } = require("./helpers/noTransactionSession");

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/admin", require("../admin/routes/v1"));
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/v1/admin`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  stubTransactions();
});
afterEach(() => jest.restoreAllMocks());

let seq = 0;
async function tokenFor(role) {
  seq += 1;
  const admin = await AdminUser.create({
    name: role,
    email: `wallet${seq}@test.local`,
    passwordHash: await AdminUser.hashPassword("Correct-Horse-1"),
    role,
    isActive: true,
  });
  const session = await AdminSession.create({
    adminUserId: admin._id,
    refreshExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return jwt.sign(
    { type: "access", sub: String(admin._id), role, sid: String(session._id) },
    process.env.ADMIN_JWT_ACCESS_SECRET,
    { expiresIn: 3600 }
  );
}

async function api(method, path, token, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}

const Booking = require("../models/Booking");
const Partner = require("../models/Partner");
const PartnerWallet = require("../models/PartnerWallet");
const WalletTransaction = require("../models/WalletTransaction");
const AdminSetting = require("../admin/models/AdminSetting");
const { notifyPartner } = require("../services/pushNotification.service");
const { payPartnerCancellationShare } = require("../services/cancellationCompensation.service");
const { cancelBookingByUser } = require("../controllers/booking.controller");

const phone = () => `98790${String(10000 + ++seq)}`;
const rules = (token, body) => api("PATCH", "/cancellations/rules", token, body);
const setShare = (percent, from = "ON_THE_WAY") =>
  AdminSetting.findOneAndUpdate({}, { $set: { "cancellation.partnerFeeSharePercent": percent, "cancellation.partnerFeeShareFrom": from } }, { upsert: true });

let partner;
let customer;
const paidBooking = (over = {}) =>
  Booking.create({
    user: customer._id,
    partner: partner._id,
    baseAmount: 900,
    totalAmount: 1000,
    scheduledDate: new Date(Date.now() + 90 * 60000),
    scheduledTime: "10:00",
    scheduledStartAt: new Date(Date.now() + 90 * 60000),
    location: { type: "Point", coordinates: [88.3525, 22.5526] },
    pincode: "700016",
    status: "ON_THE_WAY",
    payment: { status: "PAID" },
    ...over,
  });
const pendingBalance = async () => (await PartnerWallet.findOne({ partnerId: partner._id }).lean())?.pendingBalance || 0;

beforeEach(async () => {
  customer = await User.create({ name: "Cancel Buyer", phone: phone() });
  partner = await Partner.create({ name: "Cancel Partner", phone: phone(), password: "x", approvalStatus: "APPROVED" });
  notifyPartner.mockClear();
});

describe("the partner's share of a late-cancel fee", () => {
  test("is off until the admin sets it", async () => {
    await setShare(0);
    const booking = await paidBooking();
    expect(await payPartnerCancellationShare({ booking, statusAtCancel: "ON_THE_WAY", refundAmount: 250 })).toBeNull();
    expect(await pendingBalance()).toBe(0);
  });

  test("pays the chosen percentage of what is kept, into the 48-hour pending bucket", async () => {
    await setShare(50);
    const booking = await paidBooking();

    const paid = await payPartnerCancellationShare({ booking, statusAtCancel: "ON_THE_WAY", refundAmount: 250 });

    expect(paid).toMatchObject({ amount: 375, percent: 50 }); // 50% of the ₹750 kept
    expect(await pendingBalance()).toBe(375);
    const txn = await WalletTransaction.findOne({ partnerId: partner._id, reason: "cancellation_compensation" }).lean();
    expect(txn).toMatchObject({ amount: 375, type: "credit", status: "pending" });
    expect((await Booking.findById(booking._id).lean()).cancellationPartnerShare).toMatchObject({ amount: 375, percent: 50 });
    expect(notifyPartner).toHaveBeenCalledWith(partner._id, expect.objectContaining({ type: "CANCELLATION_COMPENSATION" }));
  });

  test("is paid once per booking, however many times it is attempted", async () => {
    await setShare(50);
    const booking = await paidBooking();
    await payPartnerCancellationShare({ booking, statusAtCancel: "ON_THE_WAY", refundAmount: 0 });
    await payPartnerCancellationShare({ booking, statusAtCancel: "ON_THE_WAY", refundAmount: 0 });
    expect(await pendingBalance()).toBe(500);
    expect(await WalletTransaction.countDocuments({ partnerId: partner._id, reason: "cancellation_compensation" })).toBe(1);
  });

  test("starts only once the job has reached the admin's chosen point", async () => {
    const booking = await paidBooking();
    await setShare(50, "ON_THE_WAY");
    expect(await payPartnerCancellationShare({ booking, statusAtCancel: "ASSIGNED", refundAmount: 0 })).toBeNull();
    await setShare(50, "ARRIVED");
    expect(await payPartnerCancellationShare({ booking, statusAtCancel: "ON_THE_WAY", refundAmount: 0 })).toBeNull();
    await setShare(50, "ASSIGNED");
    expect(await payPartnerCancellationShare({ booking, statusAtCancel: "ASSIGNED", refundAmount: 0 })).not.toBeNull();
  });

  test("pays nothing when the customer got everything back, or never paid", async () => {
    await setShare(100);
    const full = await paidBooking();
    expect(await payPartnerCancellationShare({ booking: full, statusAtCancel: "ARRIVED", refundAmount: 1000 })).toBeNull();
    const unpaid = await paidBooking({ payment: { status: "PENDING" } });
    expect(await payPartnerCancellationShare({ booking: unpaid, statusAtCancel: "ARRIVED", refundAmount: 0 })).toBeNull();
    expect(await pendingBalance()).toBe(0);
  });

  test("a customer cancelling with the partner on the way: partner is paid, customer still gets the refund tier", async () => {
    await setShare(50);
    const booking = await paidBooking({ freeCancelUntil: null });
    const res = { statusCode: 200, status(c) { this.statusCode = c; return this; }, json(b) { this.body = b; return this; } };

    await cancelBookingByUser({ user: customer, params: { bookingId: String(booking._id) }, body: { reason: "Change of plans" } }, res);

    expect(res.statusCode).toBe(200);
    const after = await Booking.findById(booking._id).lean();
    expect(after.status).toBe("CANCELLED");
    expect(after.cancelReason).toBe("Change of plans");
    const kept = 1000 - after.refundAmount;
    expect(await pendingBalance()).toBe(Math.round(kept * 0.5));
  });

  test("a cancellation never fails because the share couldn't be paid", async () => {
    await setShare(50);
    const booking = await paidBooking();
    jest.spyOn(require("../controllers/partnerWallet.controller"), "creditWallet").mockRejectedValueOnce(new Error("db down"));
    jest.spyOn(console, "error").mockImplementation(() => {});

    expect(await payPartnerCancellationShare({ booking, statusAtCancel: "ON_THE_WAY", refundAmount: 0 })).toBeNull();
  });
});

describe("admin: the Cancellations page", () => {
  test("a SuperAdmin sets the rules; bad values are refused", async () => {
    const token = await tokenFor("SuperAdmin");
    const ok = await rules(token, {
      freeCancelLimit: 2, freeCancelLimitDays: 14, arrivedCancelPenaltyInr: 150,
      partnerFeeSharePercent: 40, partnerFeeShareFrom: "ARRIVED",
    });
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({
      freeCancelLimit: 2, freeCancelLimitDays: 14, arrivedCancelPenaltyInr: 150,
      partnerFeeSharePercent: 40, partnerFeeShareFrom: "ARRIVED",
    });
    for (const body of [
      { partnerFeeSharePercent: 101 }, { partnerFeeSharePercent: "" }, { partnerFeeSharePercent: 12.5 },
      { freeCancelLimitDays: 0 }, { arrivedCancelPenaltyInr: -5 }, { partnerFeeShareFrom: "NEVER" }, {},
    ]) {
      expect((await rules(token, body)).status).toBe(400);
    }
    expect(await AuditLog.countDocuments({ action: "admin.cancellations.rules" })).toBeGreaterThanOrEqual(1);
  });

  test("the 'ends when a professional is assigned' rule is saved as on/off only", async () => {
    const token = await tokenFor("SuperAdmin");
    expect((await rules(token, { freeCancelEndsOnAssign: true })).data.freeCancelEndsOnAssign).toBe(true);
    expect((await rules(token, { freeCancelEndsOnAssign: false })).data.freeCancelEndsOnAssign).toBe(false);
    expect((await rules(token, { freeCancelEndsOnAssign: "yes" })).status).toBe(400);
  });

  test("partner cancel limits and penalties are saved; out-of-range values are refused", async () => {
    const token = await tokenFor("SuperAdmin");
    const ok = await rules(token, {
      partnerDailyCancelLimit: 2, partnerWeeklyCancelLimit: 6, partnerSuspensionDays: 10,
      partnerFreeReleaseMinHours: 24, partnerFreeReleasesPerWeek: 1,
      partnerCancelPenaltyInr: 50, partnerLateCancelPenaltyInr: 150, partnerLateCancelWithinHours: 6,
    });
    expect(ok.status).toBe(200);
    expect(ok.data).toMatchObject({
      partnerDailyCancelLimit: 2, partnerWeeklyCancelLimit: 6, partnerSuspensionDays: 10,
      partnerFreeReleaseMinHours: 24, partnerFreeReleasesPerWeek: 1,
      partnerCancelPenaltyInr: 50, partnerLateCancelPenaltyInr: 150, partnerLateCancelWithinHours: 6,
    });
    for (const body of [
      { partnerDailyCancelLimit: 0 }, { partnerWeeklyCancelLimit: 51 }, { partnerSuspensionDays: 0 },
      { partnerFreeReleaseMinHours: -1 }, { partnerCancelPenaltyInr: -5 }, { partnerLateCancelPenaltyInr: 10001 },
      { partnerLateCancelWithinHours: 0 }, { partnerWeeklyCancelLimit: 2.5 },
    ]) {
      expect((await rules(token, body)).status).toBe(400);
    }
  });

  test("the customer reasons list is cleaned, de-duplicated and limited", async () => {
    const token = await tokenFor("SuperAdmin");
    const res = await rules(token, { customerReasons: ["  Plans   changed ", "plans changed", "", "Too expensive", "Other"] });
    expect(res.data.customerReasons).toEqual(["Plans changed", "Too expensive", "Other"]);

    expect((await rules(token, { customerReasons: ["Only one"] })).status).toBe(400);
    expect((await rules(token, { customerReasons: Array.from({ length: 13 }, (_, i) => `Reason ${i}`) })).status).toBe(400);
    expect((await rules(token, { customerReasons: ["x".repeat(61), "ok"] })).status).toBe(400);
    expect((await api("GET", "/cancellations/overview", token)).data.rules.customerReasons).toEqual(["Plans changed", "Too expensive", "Other"]);
  });

  test("only a SuperAdmin may read or change it", async () => {
    for (const role of ["OpsAdmin", "SupportAdmin", "FinanceAdmin"]) {
      const token = await tokenFor(role);
      expect((await api("GET", "/cancellations/overview", token)).status).toBe(403);
      expect((await rules(token, { freeCancelLimit: 1 })).status).toBe(403);
    }
  });

  test("the settings save no longer touches cancellation rules", async () => {
    const token = await tokenFor("SuperAdmin");
    await rules(token, { freeCancelLimit: 4 });
    await api("PATCH", "/settings", token, { cancellation: { freeCancelLimit: 9 } });
    expect((await api("GET", "/cancellations/overview", token)).data.rules.freeCancelLimit).toBe(4);
  });

  test("the overview counts the last 30 days: who cancelled, why, money refunded, kept and shared", async () => {
    const token = await tokenFor("SuperAdmin");
    await Booking.deleteMany({});
    const base = { user: customer._id, baseAmount: 900, totalAmount: 1000, scheduledDate: new Date(), scheduledTime: "10:00",
      location: { type: "Point", coordinates: [88.35, 22.55] }, pincode: "700016", status: "CANCELLED", payment: { status: "PAID" }, cancelledAt: new Date() };
    await Booking.create([
      { ...base, cancelledBy: "user", cancelReason: "Change of plans", refundAmount: 500, cancellationPartnerShare: { amount: 250, percent: 50 } },
      { ...base, cancelledBy: "user", cancelReason: "Change of plans", refundAmount: 1000 },
      { ...base, cancelledBy: "user", cancelReason: "", refundAmount: 0 },
      { ...base, cancelledBy: "admin", refundAmount: 1000 },
      { ...base, cancelledBy: "user", cancelReason: "Too old", cancelledAt: new Date(Date.now() - 40 * 86400000), refundAmount: 0 },
    ]);

    const res = await api("GET", "/cancellations/overview", token);
    const d = res.data.last30Days;

    expect(d).toMatchObject({ total: 4, byCustomer: 3, byAdmin: 1, refunded: 2500, kept: 1500, partnerShare: 250, partnerShareCount: 1 });
    expect(d.reasons).toEqual(expect.arrayContaining([
      { reason: "Change of plans", count: 2 }, { reason: "No reason given", count: 1 },
    ]));
    expect(d.reasons.find((r) => r.reason === "Too old")).toBeUndefined();
  });
});
