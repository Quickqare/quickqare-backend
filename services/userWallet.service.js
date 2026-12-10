/**
 * QuickQare credits — the customer wallet.
 *
 * Credits are earned (referral rewards), never bought or withdrawn. At checkout
 * they can pay up to maxPercentPerBooking of a bill; Booking.totalAmount is
 * what's left to pay in money, so payment, capture and refunds need no special
 * case. Booking.walletAmount records the credits used.
 *
 * Each credit row is a "lot" with `remaining` and `expiresAt`; spending takes
 * the soonest-expiring first. Balance not covered by any lot (rewards credited
 * before this existed) never expires.
 *
 * Credits on a cancelled booking are returned lazily, whenever the wallet is
 * next read or spent (restorePendingForUser) — so every way a booking can be
 * cancelled is covered without each having to remember to do it.
 */
const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const UserWallet = require("../models/UserWallet");
const UserWalletTransaction = require("../models/UserWalletTransaction");
const AdminSetting = require("../admin/models/AdminSetting");

const DAY_MS = 24 * 60 * 60 * 1000;
// A returned credit that was about to lapse still gets this long to be used.
const RESTORED_MIN_DAYS = 7;

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;

async function getWalletSettings() {
  const settings = await AdminSetting.findOne().select("wallet").lean();
  const w = settings?.wallet || {};
  return {
    enabled: w.enabled !== false,
    // Never 100%: every booking must still have something to pay.
    maxPercentPerBooking: Math.min(Math.max(Number(w.maxPercentPerBooking ?? 20) || 0, 0), 90),
    expiryDays: Math.max(Number(w.expiryDays ?? 90) || 0, 0), // 0 = never
  };
}

async function inTransaction(fn) {
  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await fn(session);
    });
    return result;
  } finally {
    await session.endSession();
  }
}

/** Adds credits. `expiresAt` null = they never expire. */
async function addCredit({ userId, amount, reason, expiresAt = null, referralId = null, bookingId = null, description = "", session }) {
  const value = round2(amount);
  if (!(value > 0)) return;
  await UserWallet.updateOne(
    { userId },
    {
      $inc: { balance: value, ...(reason === "referral_reward" ? { totalEarnings: value } : {}) },
      $set: { lastUpdated: new Date() },
    },
    { upsert: true, session }
  );
  await UserWalletTransaction.create(
    [{ userId, amount: value, type: "credit", reason, referralId, bookingId, description, remaining: value, expiresAt }],
    { session }
  );
}

/** Removes lapsed lots from the balance. */
async function expireCredits(userId, session) {
  const lapsed = await UserWalletTransaction.find({
    userId,
    type: "credit",
    remaining: { $gt: 0 },
    expiresAt: { $ne: null, $lte: new Date() },
  }).session(session);
  if (!lapsed.length) return;

  const total = round2(lapsed.reduce((sum, lot) => sum + lot.remaining, 0));
  await UserWalletTransaction.updateMany(
    { _id: { $in: lapsed.map((l) => l._id) } },
    { $set: { remaining: 0 } },
    { session }
  );
  const wallet = await UserWallet.findOne({ userId }).session(session);
  if (!wallet) return;
  const removed = Math.min(total, wallet.balance);
  wallet.balance = round2(wallet.balance - removed);
  wallet.lastUpdated = new Date();
  await wallet.save({ session });
  await UserWalletTransaction.create(
    [{ userId, amount: removed, type: "debit", reason: "expired" }],
    { session }
  );
}

/**
 * Takes `amount` out of the credit lots, soonest-expiring first (ones that never
 * expire last). Returns what came from where; anything not covered by a lot
 * came from balance with no expiry.
 */
async function takeFromLots(userId, amount, session) {
  const lots = await UserWalletTransaction.find({ userId, type: "credit", remaining: { $gt: 0 } }).session(session);
  const expiry = (lot) => (lot.expiresAt ? lot.expiresAt.getTime() : Infinity);
  lots.sort((a, b) => expiry(a) - expiry(b));

  let left = amount;
  const sources = [];
  for (const lot of lots) {
    if (left <= 0) break;
    const take = Math.min(lot.remaining, left);
    lot.remaining = round2(lot.remaining - take);
    await lot.save({ session });
    sources.push({ amount: take, expiresAt: lot.expiresAt });
    left = round2(left - take);
  }
  return sources;
}

/**
 * An admin adds credits (goodwill, promotion) or takes unspent ones back.
 * `note` is for the admin record; the customer doesn't see it. Throws with
 * statusCode 400 when removing more than the customer has.
 */
async function adjustCredits({ userId, direction, amount, note }) {
  const { expiryDays } = await getWalletSettings();
  await inTransaction(async (session) => {
    await expireCredits(userId, session);
    if (direction === "add") {
      await addCredit({
        userId,
        amount,
        reason: "adjustment",
        description: note,
        expiresAt: expiryDays ? new Date(Date.now() + expiryDays * DAY_MS) : null,
        session,
      });
      return;
    }

    const wallet = await UserWallet.findOne({ userId }).session(session);
    if (!wallet || wallet.balance < amount) {
      const error = new Error(`The customer only has ₹${wallet?.balance || 0} in credits`);
      error.statusCode = 400;
      throw error;
    }
    await takeFromLots(userId, amount, session);
    wallet.balance = round2(wallet.balance - amount);
    wallet.lastUpdated = new Date();
    await wallet.save({ session });
    await UserWalletTransaction.create(
      [{ userId, amount, type: "debit", reason: "adjustment", description: note }],
      { session }
    );
  });
}

/** Whole rupees of credit usable on a bill. The apps mirror this rule. */
function usableCredits(balance, billTotal, maxPercent) {
  const cap = Math.floor((Math.round(Number(billTotal) || 0) * maxPercent) / 100);
  return Math.max(Math.min(Math.floor(Number(balance) || 0), cap), 0);
}

/**
 * Spends credits on a booking being created. Must run inside the booking's
 * transaction. Returns the rupees used (0 when there's nothing to use).
 */
async function spendCredits({ userId, billTotal, bookingId, session }) {
  const { enabled, maxPercentPerBooking } = await getWalletSettings();
  if (!enabled) return 0;
  await expireCredits(userId, session);

  const wallet = await UserWallet.findOne({ userId }).session(session);
  if (!wallet || wallet.isLocked) return 0;
  const amount = usableCredits(wallet.balance, billTotal, maxPercentPerBooking);
  if (!amount) return 0;

  const sources = await takeFromLots(userId, amount, session);

  wallet.balance = round2(wallet.balance - amount);
  wallet.lastUpdated = new Date();
  await wallet.save({ session });
  await UserWalletTransaction.create(
    [{ userId, amount, type: "debit", reason: "booking_payment", bookingId, sources }],
    { session }
  );
  return amount;
}

/**
 * How much of a cancelled booking's credits go back. Unpaid, or cancelled by us:
 * all of them. A paid booking the customer cancelled (or lost at the door):
 * the same share as their money refund.
 */
function restorableAmount(booking) {
  const used = Number(booking.walletAmount) || 0;
  const paid = booking.payment?.status === "PAID";
  if (!paid || !["user", "partner"].includes(booking.cancelledBy)) return used;
  const total = Number(booking.totalAmount) || 0;
  if (!(total > 0)) return used;
  const share = Math.min(Math.max((Number(booking.refundAmount) || 0) / total, 0), 1);
  return Math.round(used * share);
}

/** Returns a cancelled booking's credits. Safe to call any number of times. */
async function restoreCreditsForBooking(bookingId) {
  return inTransaction(async (session) => {
    const booking = await Booking.findOne({
      _id: bookingId,
      status: "CANCELLED",
      walletAmount: { $gt: 0 },
      walletRestoredAt: null,
    })
      .select("user walletAmount totalAmount refundAmount cancelledBy payment.status")
      .session(session);
    if (!booking) return 0;

    const amount = restorableAmount(booking);
    // The guard makes concurrent calls pay once.
    const claimed = await Booking.updateOne(
      { _id: bookingId, walletRestoredAt: null },
      { $set: { walletRestoredAt: new Date(), walletRestoredAmount: amount } },
      { session }
    );
    if (!claimed.modifiedCount || !amount) return 0;

    const spend = await UserWalletTransaction.findOne({ bookingId, reason: "booking_payment" }).session(session);
    const earliest = Date.now() + RESTORED_MIN_DAYS * DAY_MS;
    let left = amount;
    for (const source of spend?.sources || []) {
      if (left <= 0) break;
      const take = Math.min(source.amount, left);
      await addCredit({
        userId: booking.user,
        amount: take,
        reason: "booking_refund",
        bookingId,
        expiresAt: source.expiresAt ? new Date(Math.max(source.expiresAt.getTime(), earliest)) : null,
        session,
      });
      left = round2(left - take);
    }
    // The part that came from balance with no expiry.
    if (left > 0) {
      await addCredit({ userId: booking.user, amount: left, reason: "booking_refund", bookingId, session });
    }
    return amount;
  });
}

async function restorePendingForUser(userId) {
  const pending = await Booking.find({
    user: userId,
    status: "CANCELLED",
    walletAmount: { $gt: 0 },
    walletRestoredAt: null,
  })
    .select("_id")
    .lean();
  for (const { _id } of pending) {
    try {
      await restoreCreditsForBooking(_id);
    } catch (err) {
      // Left unrestored: the next read tries again.
      console.error(`[wallet] Could not return credits for booking ${_id}:`, err.message);
    }
  }
}

/** Balance, rules and recent history for the customer's wallet screen. */
async function getWalletSummary(userId) {
  await restorePendingForUser(userId);
  await inTransaction((session) => expireCredits(userId, session));

  const [settings, wallet, transactions, nextLot] = await Promise.all([
    getWalletSettings(),
    UserWallet.findOne({ userId }).lean(),
    UserWalletTransaction.find({ userId, status: "success" })
      .sort({ createdAt: -1, _id: -1 })
      .limit(50)
      .select("amount type reason expiresAt createdAt")
      .lean(),
    UserWalletTransaction.findOne({ userId, type: "credit", remaining: { $gt: 0 }, expiresAt: { $ne: null } })
      .sort({ expiresAt: 1 })
      .select("remaining expiresAt")
      .lean(),
  ]);

  return {
    enabled: settings.enabled && !wallet?.isLocked,
    balance: wallet?.balance || 0,
    maxPercentPerBooking: settings.maxPercentPerBooking,
    nextExpiry: nextLot ? { amount: nextLot.remaining, expiresAt: nextLot.expiresAt } : null,
    transactions: transactions.map(({ _id, amount, type, reason, createdAt }) => ({
      _id,
      amount,
      type,
      reason,
      createdAt,
    })),
  };
}

module.exports = {
  getWalletSettings,
  addCredit,
  adjustCredits,
  usableCredits,
  spendCredits,
  restoreCreditsForBooking,
  restorePendingForUser,
  getWalletSummary,
};
