/**
 * Pre-launch money/scheduling fixes (audit 2026-12, third batch):
 *   1. The platform fee comes from a primary service the SERVER picks from the
 *      validated cart — a client-sent primaryService outside the cart (or the
 *      cart's order) can't choose a cheaper fee.
 *   2. Checkout only accepts start times on the listing's slot grid, and a
 *      job's capacity windows are cut on that grid, so overlapping jobs share
 *      counters.
 *   4. An owed penalty is deducted once, however many wallet requests race.
 *   5. A refund payout closes only what it paid: an amount added while it was
 *      in flight stays owed.
 *   6. A duplicate refund.failed notification is applied once.
 * (3, admin refresh tokens, lives in adminMediumFixes.test.js.)
 */
jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendJobCompletedPush: jest.fn(),
  sendBookingStatusPush: jest.fn(),
  sendPushNotification: jest.fn(),
}));

const mockPrepare = jest.fn(async () => ({}));
const mockCommit = jest.fn(async () => ({
  lock: { _id: "lock-1" },
  requiredCount: 1,
  expiresAt: new Date(Date.now() + 10 * 60 * 1000),
}));
jest.mock("../services/slotCapacity.service", () => ({
  ...jest.requireActual("../services/slotCapacity.service"),
  prepareSlotReservation: (...args) => mockPrepare(...args),
  commitSlotReservation: (...args) => mockCommit(...args),
}));

const mockRefund = jest.fn();
const mockFetchRefunds = jest.fn();
const mockFetchPayment = jest.fn();
jest.mock("razorpay", () =>
  jest.fn().mockImplementation(() => ({
    payments: {
      refund: (...a) => mockRefund(...a),
      fetchMultipleRefund: (...a) => mockFetchRefunds(...a),
      fetch: (...a) => mockFetchPayment(...a),
    },
  }))
);
process.env.RAZORPAY_KEY_ID = "rzp_test_x";
process.env.RAZORPAY_KEY_SECRET = "secret";

const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Category = require("../models/Category");
const Service = require("../models/service.model");
const User = require("../models/User");
const Zone = require("../models/zone.model");
const Partner = require("../models/Partner");
const PartnerWallet = require("../models/PartnerWallet");
const WalletTransaction = require("../models/WalletTransaction");
const AdminSetting = require("../admin/models/AdminSetting");
const Refund = require("../admin/models/Refund");
const { createBooking, pickPrimaryServiceId } = require("../controllers/booking.controller");
const { settleOutstandingPenalties } = require("../controllers/partnerWallet.controller");
const { issueAutoRefund, handleRefundWebhook } = require("../services/autoRefund.service");
const { recordRefundOwed } = require("../admin/services/refund.service");
const { buildSlotWindows } = jest.requireActual("../services/slotCapacity.service");
const { isBookableSlotStart, slotGridFloor } = require("../services/scheduling_service");

const DAY = 24 * 60 * 60 * 1000;

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}
const call = async (handler, req) => {
  const res = mockRes();
  await handler(req, res);
  return res;
};

/* =====================================================
   1. Primary service / platform fee
===================================================== */
describe("platform fee follows a primary service the server picks from the cart", () => {
  let user;
  let category;
  let inserted;

  beforeEach(async () => {
    category = await Category.create({ name: "Salon for Women" });
    await Zone.create({ pincode: "700016" });
    user = await User.create({ name: "Asha Roy", phone: "9876500001" });
    // Global fee 10%.
    await AdminSetting.create({ pricing: { taxPercent: 18, platformFeePercent: 10, platformFeeFlatInr: 0 } });
    inserted = null;
    mockPrepare.mockClear();
    require("./helpers/noTransactionSession").stubTransactions();
    jest.spyOn(Booking, "create").mockImplementation(async ([payload]) => {
      inserted = payload;
      return [{ ...payload, _id: new mongoose.Types.ObjectId() }];
    });
  });
  afterEach(() => jest.restoreAllMocks());

  const service = (extra) => Service.create({ price: 500, category: category._id, isActive: true, ...extra });
  const inTwoDays = () => {
    const d = new Date(Date.now() + 2 * DAY);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  const create = (lines, extra = {}) =>
    call(createBooking, {
      user,
      body: {
        services: lines.map(([s, quantity = 1]) => ({ serviceId: String(s._id), quantity })),
        serviceCategory: "Salon for Women",
        scheduledDate: inTwoDays(),
        scheduledTime: "10:00",
        pincode: "700016",
        address: "12 Park Street",
        location: { type: "Point", coordinates: [88.3525, 22.5526] },
        ...extra,
      },
    });

  test("a primaryService OUTSIDE the cart can't lower the fee", async () => {
    const facial = await service({ name: "Facial" }); // no override → global 10%
    const freebie = await service({ name: "Promo item", platformFeePercent: 0 });

    const res = await create([[facial]], { primaryService: String(freebie._id) });

    expect(res.statusCode).toBeLessThan(300);
    expect(String(inserted.primaryService)).toBe(String(facial._id));
    expect(inserted.platformFeeAmount).toBe(50); // 10% of 500, not 0
  });

  test("the cart's order can't pick a cheaper fee either — the main (highest-value) line decides", async () => {
    const big = await service({ name: "Bridal package", price: 2000, platformFeePercent: 12 });
    const small = await service({ name: "Threading", price: 100, platformFeePercent: 0 });

    await create([[small], [big]], { primaryService: String(small._id) });
    const feeA = inserted.platformFeeAmount;
    await create([[big], [small]]);
    const feeB = inserted.platformFeeAmount;

    expect(String(inserted.primaryService)).toBe(String(big._id));
    expect(feeA).toBe(feeB);
    expect(feeA).toBe(252); // 12% of (2000 + 100)
  });

  test("a stray client serviceId next to a cart is not stored", async () => {
    const facial = await service({ name: "Facial" });
    await create([[facial]], { serviceId: String(new mongoose.Types.ObjectId()) });
    expect(String(inserted.serviceId)).toBe(String(facial._id));
  });

  test("pickPrimaryServiceId: highest line, ties by id, independent of order", () => {
    const a = { serviceId: new mongoose.Types.ObjectId("000000000000000000000001"), lineTotal: 300 };
    const b = { serviceId: new mongoose.Types.ObjectId("000000000000000000000002"), lineTotal: 300 };
    const c = { serviceId: new mongoose.Types.ObjectId("000000000000000000000003"), lineTotal: 100 };
    expect(String(pickPrimaryServiceId([c, b, a]))).toBe(String(a.serviceId));
    expect(String(pickPrimaryServiceId([a, b, c]))).toBe(String(a.serviceId));
    expect(pickPrimaryServiceId([])).toBeNull();
  });

  /* ---------- 2. slot grid at checkout ---------- */
  test("an off-grid start time (10:30) is refused before anything is reserved", async () => {
    const facial = await service({ name: "Facial" });
    const res = await create([[facial]], { scheduledTime: "10:30" });
    expect(res.statusCode).toBe(400);
    expect(res.body.message).toMatch(/available time slots/);
    expect(mockPrepare).not.toHaveBeenCalled();
  });

  test("a start outside working hours (07:00, 22:00) is refused", async () => {
    const facial = await service({ name: "Facial" });
    expect((await create([[facial]], { scheduledTime: "07:00" })).statusCode).toBe(400);
    expect((await create([[facial]], { scheduledTime: "22:00" })).statusCode).toBe(400);
  });
});

describe("slot grid + capacity windows", () => {
  const at = (h, m = 0) => new Date(2027, 0, 15, h, m, 0, 0);

  test("only listing starts are bookable", () => {
    expect(isBookableSlotStart(at(9))).toBe(true);
    expect(isBookableSlotStart(at(19))).toBe(true);
    expect(isBookableSlotStart(at(10, 30))).toBe(false);
    expect(isBookableSlotStart(at(8))).toBe(false);
    expect(isBookableSlotStart(at(20))).toBe(false);
  });

  test("windows are cut on the grid, so overlapping jobs share counters", () => {
    expect(slotGridFloor(at(10, 30)).getTime()).toBe(at(10).getTime());
    // A legacy off-grid 10:30–12:00 job reserves the 10:00 and 11:00 grid
    // windows — the same ones a 10:00 or 11:00 job uses.
    const times = buildSlotWindows(at(10, 30), at(12)).map((w) => w.time);
    expect(times).toEqual(["10:00", "11:00"]);
    expect(buildSlotWindows(at(11), at(12)).map((w) => w.time)).toEqual(["11:00"]);
    // An on-grid job is unchanged: 10:00–11:30 → 10:00 + 11:00.
    expect(buildSlotWindows(at(10), at(11, 30)).map((w) => w.time)).toEqual(["10:00", "11:00"]);
  });
});

/* =====================================================
   4. Owed penalty deducted once
===================================================== */
describe("owed penalties", () => {
  let partnerId;
  beforeEach(async () => {
    const partner = await Partner.create({ name: "P", phone: "9000000500", password: "secret123" });
    partnerId = partner._id;
    await PartnerWallet.updateOne(
      { partnerId },
      { $set: { withdrawableBalance: 500, balance: 500 } },
      { upsert: true }
    );
    await WalletTransaction.create({
      partnerId,
      amount: 100,
      type: "debit",
      reason: "penalty",
      status: "pending",
      description: "Late cancellation",
    });
  });

  test("racing collections deduct a ₹100 penalty once (₹400, not ₹300)", async () => {
    await Promise.all(Array.from({ length: 8 }, () => settleOutstandingPenalties(partnerId)));

    const wallet = await PartnerWallet.findOne({ partnerId }).lean();
    expect(wallet.withdrawableBalance).toBe(400);
    expect(wallet.totalWithdrawn).toBe(100);
    expect((await WalletTransaction.findOne({ partnerId, reason: "penalty" }).lean()).status).toBe("success");
  });

  test("a run cut off after the deduction finishes the ledger without deducting again", async () => {
    const spy = jest
      .spyOn(WalletTransaction, "updateOne")
      .mockImplementationOnce(() => Promise.reject(new Error("process killed")));
    await expect(settleOutstandingPenalties(partnerId)).rejects.toThrow("process killed");
    spy.mockRestore();
    expect((await PartnerWallet.findOne({ partnerId }).lean()).withdrawableBalance).toBe(400);
    expect((await WalletTransaction.findOne({ partnerId, reason: "penalty" }).lean()).status).toBe("pending");

    await settleOutstandingPenalties(partnerId);
    expect((await PartnerWallet.findOne({ partnerId }).lean()).withdrawableBalance).toBe(400);
    expect((await WalletTransaction.findOne({ partnerId, reason: "penalty" }).lean()).status).toBe("success");
  });
});

/* =====================================================
   5 + 6. Refunds
===================================================== */
async function paidCancelledBooking(overrides = {}) {
  return Booking.create({
    user: new mongoose.Types.ObjectId(),
    baseAmount: 1000,
    totalAmount: 1000,
    scheduledDate: new Date("2026-07-01T00:00:00.000Z"),
    scheduledTime: "10:00",
    location: { type: "Point", coordinates: [77.59, 12.97] },
    pincode: "560001",
    status: "CANCELLED",
    payment: { status: "PAID", razorpay_payment_id: "pay_1", razorpay_order_id: "order_1" },
    refundAmount: 300,
    refundStatus: "PENDING",
    ...overrides,
  });
}

describe("refund payouts close only what they paid", () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockFetchRefunds.mockResolvedValue({ items: [] });
    mockFetchPayment.mockResolvedValue({ id: "pay_1", status: "captured" });
  });

  test("₹200 added by finance while a ₹300 refund is being sent stays owed — and its record stays open", async () => {
    const booking = await paidCancelledBooking();
    const adminId = new mongoose.Types.ObjectId();
    let added;
    // Finance records another ₹200 while Razorpay is processing the ₹300.
    mockRefund.mockImplementation(async () => {
      added = await recordRefundOwed({ bookingId: booking._id, amountInr: 200, reason: "Goodwill", adminId });
      return { id: "rfnd_300" };
    });

    const out = await issueAutoRefund(booking._id);

    expect(added.refund).toBeTruthy();
    expect(out).toEqual(expect.objectContaining({ status: "processed", partial: true, amountInr: 300 }));
    const after = await Booking.findById(booking._id).lean();
    expect(after.refundStatus).toBe("PENDING"); // ₹200 still owed
    expect(after.refundAmount).toBe(500);
    expect(after.refundedAmount).toBe(300);
    expect(after.refundAttempts).toBe(0); // the send succeeded — not a failed try
    expect((await Refund.findById(added.refund._id).lean()).status).toBe("REQUESTED");

    // Finance approves the ₹200: only the shortfall goes out, then everything closes.
    mockRefund.mockReset().mockResolvedValue({ id: "rfnd_200" });
    mockFetchRefunds.mockResolvedValue({ items: [{ id: "rfnd_300", amount: 30000, status: "processed" }] });
    const second = await issueAutoRefund(booking._id, { adminId });
    expect(second.status).toBe("processed");
    expect(second.partial).toBeUndefined();
    expect(mockRefund).toHaveBeenCalledWith("pay_1", expect.objectContaining({ amount: 20000 }));
    const done = await Booking.findById(booking._id).lean();
    expect(done.refundStatus).toBe("PROCESSED");
    expect(done.refundedAmount).toBe(500);
    expect((await Refund.findById(added.refund._id).lean()).status).toBe("COMPLETED");
  });

  test("an approved request IS closed by the payout that includes it", async () => {
    const booking = await paidCancelledBooking({ refundAmount: 0, refundStatus: "NONE" });
    const adminId = new mongoose.Types.ObjectId();
    const { refund } = await recordRefundOwed({ bookingId: booking._id, amountInr: 250, reason: "Late", adminId });
    expect(refund.refundTotalAfterInr).toBe(250);
    mockRefund.mockResolvedValue({ id: "rfnd_250" });

    const out = await issueAutoRefund(booking._id, { adminId });

    expect(out.status).toBe("processed");
    expect((await Refund.findById(refund._id).lean()).status).toBe("COMPLETED");
    expect((await Booking.findById(booking._id).lean()).refundStatus).toBe("PROCESSED");
  });
});

describe("refund.failed notifications are applied once per gateway refund", () => {
  test("a duplicate refund.failed doesn't erase a separate successful refund", async () => {
    // Two partial refunds went out: rfnd_A ₹300 (succeeded) and rfnd_B ₹200 (failed).
    const booking = await paidCancelledBooking({
      refundAmount: 500,
      refundedAmount: 500,
      refundStatus: "PROCESSED",
    });
    const failed = { id: "rfnd_B", payment_id: "pay_1", amount: 20000 };

    await handleRefundWebhook("refund.failed", failed);
    await handleRefundWebhook("refund.failed", failed); // duplicate delivery
    await handleRefundWebhook("refund.failed", failed);

    const after = await Booking.findById(booking._id).lean();
    expect(after.refundedAmount).toBe(300); // not 100 / 0
    expect(after.refundStatus).toBe("PENDING");
  });

  test("a duplicate refund.processed notifies the customer once", async () => {
    const { notifyCustomerOfBookingStatus } = require("../services/pushNotification.service");
    notifyCustomerOfBookingStatus.mockClear();
    await paidCancelledBooking({ refundAmount: 300, refundedAmount: 300, refundStatus: "PROCESSED" });
    const processed = { id: "rfnd_A", payment_id: "pay_1", amount: 30000 };

    await handleRefundWebhook("refund.processed", processed);
    await handleRefundWebhook("refund.processed", processed);

    expect(notifyCustomerOfBookingStatus).toHaveBeenCalledTimes(1);
  });
});
