/**
 * A customer who cancels late can take QuickQare credits instead of cash: the
 * normal refund share plus the admin's bonus points. Only where a normal tier
 * refund applies; the money we keep (and the partner's share) is unchanged.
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
const mockIssueAutoRefund = jest.fn(async () => ({ status: "pending" }));
jest.mock("../services/autoRefund.service", () => ({
  issueAutoRefund: (...a) => mockIssueAutoRefund(...a),
}));

const mongoose = require("mongoose");
const { stubTransactions } = require("./helpers/noTransactionSession");
const Booking = require("../models/Booking");
const UserWallet = require("../models/UserWallet");
const UserWalletTransaction = require("../models/UserWalletTransaction");
const AdminSetting = require("../admin/models/AdminSetting");
const { cancelBookingByUser, getCancelQuote } = require("../controllers/booking.controller");
const { restoreCreditsForBooking, issuePendingCancellationCredits } = require("../services/userWallet.service");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;

const mockRes = () => ({
  statusCode: 200,
  body: null,
  status(code) { this.statusCode = code; return this; },
  json(payload) { this.body = payload; return this; },
});
const call = async (handler, req) => { const res = mockRes(); await handler(req, res); return res; };

let userId;
beforeEach(async () => {
  stubTransactions();
  mockIssueAutoRefund.mockClear();
  userId = new mongoose.Types.ObjectId();
  await AdminSetting.create({ cancellation: { creditRefundBonusPercent: 20 } });
});
afterEach(() => jest.restoreAllMocks());

// 30 minutes away, no free window: the default tiers refund 25%.
const makeBooking = (overrides = {}) => {
  const start = new Date(Date.now() + 30 * MINUTE);
  return Booking.create({
    user: userId,
    services: [{ serviceId: new mongoose.Types.ObjectId(), name: "Facial", quantity: 1, price: 500, lineTotal: 500 }],
    baseAmount: 500,
    totalAmount: 1000,
    scheduledDate: new Date(start.getFullYear(), start.getMonth(), start.getDate()),
    scheduledTime: "10:00 AM",
    scheduledStartAt: start,
    pincode: "700016",
    address: "12 Park Street",
    location: { type: "Point", coordinates: [88.3525, 22.5526] },
    payment: { status: "PAID" },
    status: "CONFIRMED",
    ...overrides,
  });
};
const cancel = (b, body = {}) =>
  call(cancelBookingByUser, { params: { bookingId: String(b._id) }, user: { _id: userId }, body });
const quote = (b) => call(getCancelQuote, { params: { bookingId: String(b._id) }, user: { _id: userId } });
const balance = async () => (await UserWallet.findOne({ userId }).lean())?.balance || 0;

test("the quote shows the cash refund and the credits alternative", async () => {
  const res = await quote(await makeBooking());
  expect(res.body.cash).toMatchObject({ percent: 25, amount: 250 });
  expect(res.body.credits).toMatchObject({ percent: 45, amount: 450, bonusPercent: 20 });
});

test("no credits option when the admin bonus is 0", async () => {
  await AdminSetting.updateOne({}, { $set: { "cancellation.creditRefundBonusPercent": 0 } });
  expect((await quote(await makeBooking())).body.credits).toBeNull();
});

test("no credits option for a free-window or full-refund cancel", async () => {
  const b = await makeBooking({ freeCancelUntil: new Date(Date.now() + 10 * MINUTE) });
  const res = await quote(b);
  expect(res.body.cash.percent).toBe(100);
  expect(res.body.credits).toBeNull();
});

test("taking cash still works as before", async () => {
  const b = await makeBooking();
  const res = await cancel(b);
  expect(res.body.refund).toMatchObject({ percent: 25, amount: 250 });
  expect(mockIssueAutoRefund).toHaveBeenCalled();
  expect(await balance()).toBe(0);
});

test("taking credits: no cash refund, credits in the wallet, fee kept unchanged", async () => {
  const b = await makeBooking();
  const res = await cancel(b, { refundAs: "credits" });

  expect(res.statusCode).toBe(200);
  expect(res.body.refund).toMatchObject({ percent: 25, amount: 0, credits: { amount: 450, percent: 45 } });
  // What we keep is what a 25% cash refund would have kept.
  expect(res.body.cancellationFee).toBe(750);
  expect(mockIssueAutoRefund).not.toHaveBeenCalled();

  const saved = await Booking.findById(b._id).lean();
  expect(saved.refundAmount).toBe(0);
  expect(saved.refundStatus).toBe("NONE");
  expect(saved.refundCredits).toMatchObject({ amount: 450, baseAmount: 250 });
  expect(saved.refundCredits.issuedAt).not.toBeNull();

  expect(await balance()).toBe(450);
  const row = await UserWalletTransaction.findOne({ userId, reason: "cancellation_credit" }).lean();
  expect(row).toMatchObject({ amount: 450, type: "credit" });
});

test("credits are refused where there is no tier refund to swap (free window)", async () => {
  const b = await makeBooking({ freeCancelUntil: new Date(Date.now() + 10 * MINUTE) });
  const res = await cancel(b, { refundAs: "credits" });
  // Not a tier refund, so the flag is ignored: the free-window cash refund stands.
  expect(res.statusCode).toBe(200);
  expect(res.body.refund).toMatchObject({ percent: 100, amount: 1000 });
  expect(await balance()).toBe(0);
});

test("asking for credits when the admin has them off is refused, and nothing is cancelled", async () => {
  await AdminSetting.updateOne({}, { $set: { "cancellation.creditRefundBonusPercent": 0 } });
  const b = await makeBooking();
  const res = await cancel(b, { refundAs: "credits" });
  expect(res.statusCode).toBe(400);
  expect((await Booking.findById(b._id)).status).toBe("CONFIRMED");
});

test("credits that missed the wallet are issued on the next wallet read, once", async () => {
  const b = await makeBooking();
  await cancel(b, { refundAs: "credits" });
  // Simulate the wallet write having failed after the booking was cancelled.
  await UserWalletTransaction.deleteMany({ userId });
  await UserWallet.deleteMany({ userId });
  await Booking.updateOne({ _id: b._id }, { $set: { "refundCredits.issuedAt": null } });

  await issuePendingCancellationCredits(userId);
  await issuePendingCancellationCredits(userId);
  expect(await balance()).toBe(450);
});

test("credits spent on the booking come back in proportion to the refund share, cash or credits", async () => {
  const b = await makeBooking({ walletAmount: 200 });
  await cancel(b, { refundAs: "credits" });
  // 25% share of the ₹200 used — the bonus is not a larger share of old credits.
  await restoreCreditsForBooking(b._id);
  const saved = await Booking.findById(b._id).lean();
  expect(saved.walletRestoredAmount).toBe(50);
});
