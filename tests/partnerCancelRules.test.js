/**
 * The admin decides how many jobs a partner may cancel and what a cancel costs
 * (AdminSetting.cancellation.partner*): daily and weekly limits, how long new
 * jobs are paused, when giving a job back is free, and a ₹ penalty per cancel
 * (a bigger one close to the start). Defaults are the old fixed rules.
 */
jest.mock("../services/pushNotification.service", () => ({
  JOB_ALERTS_CHANNEL: "job_alerts",
  sendPartnerPush: jest.fn().mockResolvedValue(undefined),
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobCompletedPush: jest.fn(),
  sendBookingStatusPush: jest.fn(),
  sendPushNotification: jest.fn(),
}));

const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Partner = require("../models/Partner");
const WalletTransaction = require("../models/WalletTransaction");
const PartnerWallet = require("../models/PartnerWallet");
const AdminSetting = require("../admin/models/AdminSetting");
const { cancelBooking } = require("../controllers/booking.controller");
const { getPartnerProfile } = require("../controllers/partnerProfile.controller");
const {
  getPartnerCancelRules,
  recordPartnerStrike,
  partnerCancelPenaltyAmount,
  DEFAULT_PARTNER_CANCEL_RULES,
} = require("../services/partnerLifecycle.service");

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const call = async (handler, req) => { const res = mockRes(); await handler(req, res); return res; };

let seq = 0;
const makePartner = (overrides = {}) => {
  seq += 1;
  return Partner.create({
    name: `Rules Partner ${seq}`,
    phone: `98660${String(seq).padStart(5, "0")}`,
    password: "Secret123",
    approvalStatus: "APPROVED",
    fcmToken: `rules-token-${seq}`,
    ...overrides,
  });
};
const makeBooking = (partner, start, overrides = {}) =>
  Booking.create({
    user: new mongoose.Types.ObjectId(),
    services: [{ serviceId: new mongoose.Types.ObjectId(), name: "Facial", quantity: 1, price: 500, lineTotal: 500 }],
    serviceCategory: "Salon for Women",
    baseAmount: 500,
    totalAmount: 590,
    scheduledDate: new Date(start.getFullYear(), start.getMonth(), start.getDate()),
    scheduledTime: start.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }),
    scheduledStartAt: start,
    location: { type: "Point", coordinates: [88.36, 22.57] },
    pincode: "700016",
    address: "12 Park Street",
    payment: { status: "PAID" },
    partner: partner._id,
    status: "CONFIRMED",
    assignedAt: new Date(),
    ...overrides,
  });
const setRules = (cancellation) => AdminSetting.create({ cancellation });
const cancelAs = async (partner, booking, reason = "Vehicle breakdown") =>
  call(cancelBooking, {
    params: { bookingId: String(booking._id) },
    body: { reason },
    partner: await Partner.findById(partner._id),
  });

beforeEach(() => jest.clearAllMocks());

describe("the rules in force", () => {
  test("no admin settings → the old fixed rules", async () => {
    expect(await getPartnerCancelRules()).toEqual(DEFAULT_PARTNER_CANCEL_RULES);
    expect(DEFAULT_PARTNER_CANCEL_RULES).toMatchObject({ dailyLimit: 1, weeklyLimit: 5, suspensionDays: 7, freeReleaseMinHours: 12, freeReleasesPerWeek: 2 });
  });

  test("the admin's values are used, out-of-range ones are clamped", async () => {
    await setRules({ partnerDailyCancelLimit: 3, partnerWeeklyCancelLimit: 8, partnerSuspensionDays: 14, partnerCancelPenaltyInr: 50 });
    expect(await getPartnerCancelRules()).toMatchObject({ dailyLimit: 3, weeklyLimit: 8, suspensionDays: 14, cancelPenaltyInr: 50 });
  });

  test("the partner app is told the live numbers", async () => {
    await setRules({ partnerWeeklyCancelLimit: 8, partnerDailyCancelLimit: 2, partnerFreeReleaseMinHours: 24, partnerCancelPenaltyInr: 40, partnerLateCancelPenaltyInr: 150, partnerLateCancelWithinHours: 6 });
    const partner = await makePartner();
    const res = await call(getPartnerProfile, { partner });
    expect(res.body.standing).toMatchObject({
      weeklyCancelLimit: 8, dailyCancelLimit: 2, freeReleaseMinHours: 24,
      cancelPenaltyInr: 40, lateCancelPenaltyInr: 150, lateCancelWithinHours: 6,
    });
  });
});

describe("limits", () => {
  test("a higher daily limit lets a partner cancel more than one job a day", async () => {
    await setRules({ partnerDailyCancelLimit: 2, partnerFreeReleasesPerWeek: 0 });
    const partner = await makePartner();
    const first = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 5 * HOUR)));
    const second = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 6 * HOUR)));
    const third = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 7 * HOUR)));
    expect(first.statusCode).toBe(200);
    expect(second.statusCode).toBe(200);
    expect(third.statusCode).toBe(400);
    expect(third.body.message).toMatch(/2 jobs per day/);
  });

  test("by default one a day: the second is refused", async () => {
    const partner = await makePartner();
    await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 5 * HOUR)));
    const second = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 6 * HOUR)));
    expect(second.statusCode).toBe(400);
    expect(second.body.message).toMatch(/1 job per day/);
  });

  test("the weekly limit and the pause length follow the admin", async () => {
    await setRules({ partnerWeeklyCancelLimit: 2, partnerSuspensionDays: 3 });
    const partner = await makePartner({ weeklyCancelCount: 1, lastCancelReset: new Date() });
    const updated = await recordPartnerStrike(partner._id);
    expect(updated.isAvailable).toBe(false);
    const days = (new Date(updated.suspendedUntil).getTime() - Date.now()) / DAY;
    expect(days).toBeGreaterThan(2.9);
    expect(days).toBeLessThan(3.1);
  });

  test("the free-release hours and count follow the admin", async () => {
    await setRules({ partnerFreeReleaseMinHours: 48, partnerFreeReleasesPerWeek: 1 });
    const partner = await makePartner();
    // 30h ahead is no longer free (needs 48h).
    const soon = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 30 * HOUR)));
    expect(soon.body.freeRelease).toBe(false);

    const partner2 = await makePartner();
    const early = await cancelAs(partner2, await makeBooking(partner2, new Date(Date.now() + 3 * DAY)));
    expect(early.body.freeRelease).toBe(true);
    expect(early.body.message).toMatch(/48\+ hours/);
    // Only one free release a week.
    const again = await cancelAs(partner2, await makeBooking(partner2, new Date(Date.now() + 3 * DAY)));
    expect(again.body.freeRelease).toBe(false);
  });
});

describe("cancel penalty", () => {
  const penaltyRows = (partnerId) => WalletTransaction.find({ partnerId, reason: "penalty" }).lean();

  test("no penalty by default", async () => {
    const partner = await makePartner();
    const res = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 5 * HOUR)));
    expect(res.body.message).not.toMatch(/penalty/);
    expect(await penaltyRows(partner._id)).toHaveLength(0);
  });

  test("the admin's penalty comes out of the wallet with the strike", async () => {
    await setRules({ partnerCancelPenaltyInr: 50, partnerLateCancelWithinHours: 2 });
    const partner = await makePartner();
    await PartnerWallet.updateOne({ partnerId: partner._id }, { $set: { balance: 200, withdrawableBalance: 200 } }, { upsert: true });

    // 5 hours ahead: not "late" (within 2h), so the normal ₹50.
    const res = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 5 * HOUR)));

    expect(res.body).toMatchObject({ success: true, penalty: 50, penaltyCollected: 50, penaltyOutstanding: 0 });
    expect(res.body.message).toMatch(/₹50 cancellation penalty/);
    expect((await PartnerWallet.findOne({ partnerId: partner._id }).lean()).withdrawableBalance).toBe(150);
    expect(await penaltyRows(partner._id)).toHaveLength(1);
    expect((await Partner.findById(partner._id).lean()).weeklyCancelCount).toBe(1);
  });

  test("the late amount applies close to the start", async () => {
    await setRules({ partnerCancelPenaltyInr: 50, partnerLateCancelPenaltyInr: 200, partnerLateCancelWithinHours: 4 });
    const partner = await makePartner();
    await PartnerWallet.updateOne({ partnerId: partner._id }, { $set: { balance: 500, withdrawableBalance: 500 } }, { upsert: true });

    const res = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 2 * HOUR)));
    expect(res.body.penalty).toBe(200);
  });

  test("a penalty the balance can't cover is recorded as owed, not lost", async () => {
    await setRules({ partnerCancelPenaltyInr: 100 });
    const partner = await makePartner();
    await PartnerWallet.updateOne({ partnerId: partner._id }, { $set: { balance: 30, withdrawableBalance: 30 } }, { upsert: true });

    const res = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 5 * HOUR)));

    expect(res.body).toMatchObject({ penalty: 100, penaltyCollected: 30, penaltyOutstanding: 70 });
    expect(res.body.message).toMatch(/₹70 is still owed/);
    const owed = await WalletTransaction.findOne({ partnerId: partner._id, type: "debit", status: "pending" }).lean();
    expect(owed.amount).toBe(70);
  });

  test("a free early release costs nothing, penalty or not", async () => {
    await setRules({ partnerCancelPenaltyInr: 100 });
    const partner = await makePartner();
    const res = await cancelAs(partner, await makeBooking(partner, new Date(Date.now() + 2 * DAY)));
    expect(res.body.freeRelease).toBe(true);
    expect(res.body.penalty).toBeUndefined();
    expect(await penaltyRows(partner._id)).toHaveLength(0);
  });

  test("the amount: late within the window, normal outside, normal when no late amount", () => {
    const rules = { ...DEFAULT_PARTNER_CANCEL_RULES, cancelPenaltyInr: 50, lateCancelPenaltyInr: 200, lateCancelWithinHours: 4 };
    const at = (hours) => ({ scheduledStartAt: new Date(Date.now() + hours * HOUR) });
    expect(partnerCancelPenaltyAmount(at(2), new Date(), rules)).toMatchObject({ amount: 200, late: true });
    expect(partnerCancelPenaltyAmount(at(10), new Date(), rules)).toMatchObject({ amount: 50, late: false });
    expect(partnerCancelPenaltyAmount(at(2), new Date(), { ...rules, lateCancelPenaltyInr: 0 }).amount).toBe(50);
  });
});
