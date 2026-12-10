/**
 * QuickQare credits: earned, spent up to a share of a bill, expired, and given
 * back when a booking is cancelled.
 */
const mongoose = require("mongoose");
const { stubTransactions } = require("./helpers/noTransactionSession");
const Booking = require("../models/Booking");
const UserWallet = require("../models/UserWallet");
const UserWalletTransaction = require("../models/UserWalletTransaction");
const AdminSetting = require("../admin/models/AdminSetting");
const {
  addCredit,
  spendCredits,
  restoreCreditsForBooking,
  getWalletSummary,
} = require("../services/userWallet.service");

const DAY = 24 * 60 * 60 * 1000;
const inDays = (n) => new Date(Date.now() + n * DAY);

beforeEach(() => {
  stubTransactions();
});
afterEach(() => jest.restoreAllMocks());

const newId = () => new mongoose.Types.ObjectId();
const balance = async (userId) => (await UserWallet.findOne({ userId }).lean())?.balance || 0;
const give = (userId, amount, expiresAt = inDays(90)) =>
  addCredit({ userId, amount, reason: "referral_reward", expiresAt });

async function spend(userId, billTotal, bookingId = newId()) {
  const session = await mongoose.startSession();
  try {
    return await spendCredits({ userId, billTotal, bookingId, session });
  } finally {
    await session.endSession();
  }
}

// Only the fields a return of credits reads, written past schema requirements.
async function cancelled(userId, bookingId, fields) {
  await Booking.collection.insertOne({
    _id: bookingId,
    user: userId,
    status: "CANCELLED",
    walletRestoredAt: null,
    ...fields,
  });
}

test("pays at most 20% of a bill, in whole rupees", async () => {
  const user = newId();
  await give(user, 200);

  expect(await spend(user, 499)).toBe(99);
  expect(await balance(user)).toBe(101);
});

test("never pays more than the balance, and nothing when switched off", async () => {
  const user = newId();
  await give(user, 30);
  expect(await spend(user, 1000)).toBe(30);

  await give(user, 50);
  await AdminSetting.create({ wallet: { enabled: false } });
  expect(await spend(user, 1000)).toBe(0);
  expect(await balance(user)).toBe(50);
});

test("uses the credits that expire soonest first", async () => {
  const user = newId();
  await give(user, 50, inDays(60));
  await give(user, 50, inDays(5));

  await spend(user, 300); // ₹60

  const lots = await UserWalletTransaction.find({ userId: user, type: "credit" }).sort({ expiresAt: 1 }).lean();
  expect(lots.map((l) => l.remaining)).toEqual([0, 40]);
});

test("expired credits can't be spent and leave the balance", async () => {
  const user = newId();
  await give(user, 50, inDays(-1));
  await give(user, 20);

  const summary = await getWalletSummary(user);

  expect(summary.balance).toBe(20);
  expect(summary.transactions.map((t) => t.reason)).toContain("expired");
});

test("an unpaid booking that is cancelled gives all its credits back, once", async () => {
  const user = newId();
  const bookingId = newId();
  await give(user, 100);
  const used = await spend(user, 500, bookingId);
  await cancelled(user, bookingId, { walletAmount: used, totalAmount: 400, cancelledBy: "system", payment: { status: "PENDING" } });

  expect(await restoreCreditsForBooking(bookingId)).toBe(100);
  expect(await restoreCreditsForBooking(bookingId)).toBe(0);
  expect(await balance(user)).toBe(100);
});

test.each([
  ["the customer cancels for a 50% refund", { cancelledBy: "user", refundAmount: 200 }, 50],
  ["the customer cancels with no refund", { cancelledBy: "user", refundAmount: 0 }, 0],
  ["we cancel", { cancelledBy: "admin", refundAmount: 0 }, 100],
])("a paid booking: when %s", async (_label, fields, back) => {
  const user = newId();
  const bookingId = newId();
  await give(user, 100);
  const used = await spend(user, 500, bookingId);
  await cancelled(user, bookingId, { walletAmount: used, totalAmount: 400, payment: { status: "PAID" }, ...fields });

  // Reading the wallet is what returns them.
  expect((await getWalletSummary(user)).balance).toBe(back);
});

test("returned credits that had nearly lapsed get a week", async () => {
  const user = newId();
  const bookingId = newId();
  await give(user, 40, inDays(1));
  await spend(user, 500, bookingId);
  await cancelled(user, bookingId, { walletAmount: 40, totalAmount: 460, cancelledBy: "system" });

  const { nextExpiry } = await getWalletSummary(user);

  expect(nextExpiry.expiresAt.getTime()).toBeGreaterThan(inDays(6).getTime());
});

describe("admin adjustments", () => {
  const { adjustCredits } = require("../services/userWallet.service");

  test("added credits can be spent and expire like any other", async () => {
    const user = newId();
    await adjustCredits({ userId: user, direction: "add", amount: 150, note: "Partner arrived late" });

    const summary = await getWalletSummary(user);
    expect(summary.balance).toBe(150);
    expect(summary.nextExpiry.expiresAt.getTime()).toBeGreaterThan(inDays(89).getTime());
    expect(await spend(user, 500)).toBe(100);
  });

  test("removing takes only unspent credits, never more than the balance", async () => {
    const user = newId();
    await adjustCredits({ userId: user, direction: "add", amount: 100, note: "Promo" });

    await expect(
      adjustCredits({ userId: user, direction: "remove", amount: 101, note: "Mistake" })
    ).rejects.toMatchObject({ statusCode: 400 });
    await adjustCredits({ userId: user, direction: "remove", amount: 60, note: "Mistake" });

    expect(await balance(user)).toBe(40);
    expect((await getWalletSummary(user)).nextExpiry.amount).toBe(40);
  });
});
