/**
 * QuickQare credits — the customer wallet.
 *
 * Credits are earned (referral rewards), never bought or withdrawn. At checkout
 * they can pay up to maxPercentPerBooking of the service price (after any
 * coupon, before platform fee and GST — fees and taxes are always paid in
 * money); Booking.totalAmount is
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
    expiryDays: Math.max(Number(w.expiryDays ?? 365) || 0, 0), // 0 = never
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
async function addCredit({ userId, amount, reason, expiresAt = null, referralId = null, bookingId = null, description = "", referenceId = null, session }) {
  const value = round2(amount);
  if (!(value > 0)) return;
  // Ledger row first: its unique indexes refuse a repeat grant before any balance moves.
  await UserWalletTransaction.create(
    [{ userId, amount: value, type: "credit", reason, referralId, bookingId, description, referenceId, remaining: value, expiresAt }],
    { session }
  );
  await UserWallet.updateOne(
    { userId },
    {
      $inc: { balance: value, ...(reason === "referral_reward" ? { totalEarnings: value } : {}) },
      $set: { lastUpdated: new Date() },
    },
    { upsert: true, session }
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

// How long an identical admin adjustment counts as a repeat of the last one
// (a retry after a timeout, a second tab) rather than a new decision.
const ADJUSTMENT_REPEAT_WINDOW_MS = 2 * 60 * 1000;

function duplicateAdjustmentError() {
  const error = new Error(
    "This exact credit change was just made for this customer. Check the balance. If you really want to do it again, change the reason or wait 2 minutes."
  );
  error.statusCode = 409;
  error.code = "DUPLICATE_ADJUSTMENT";
  return error;
}

/**
 * An admin adds credits (goodwill, promotion) or takes unspent ones back.
 * `note` is for the admin record; the customer doesn't see it. Throws with
 * statusCode 400 when removing more than the customer has, and 409 when the
 * same change was made for this customer in the last two minutes.
 */
async function adjustCredits({ userId, direction, amount, note }) {
  const { expiryDays } = await getWalletSettings();
  await inTransaction(async (session) => {
    // Write to the wallet first: two adjustments for one customer then conflict
    // and run one after the other, so the second one sees the first below.
    try {
      await UserWallet.updateOne({ userId }, { $set: { lastUpdated: new Date() } }, { upsert: true, session });
    } catch (error) {
      if (error?.code === 11000 && !error.hasErrorLabel?.("TransientTransactionError")) throw duplicateAdjustmentError();
      throw error;
    }
    const repeated = await UserWalletTransaction.exists({
      userId,
      reason: "adjustment",
      type: direction === "add" ? "credit" : "debit",
      amount,
      description: note,
      createdAt: { $gte: new Date(Date.now() - ADJUSTMENT_REPEAT_WINDOW_MS) },
    }).session(session);
    if (repeated) throw duplicateAdjustmentError();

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

const isDuplicateKey = (err) => err?.code === 11000;

/**
 * Gives a brand-new customer the admin's sign-up bonus. Once per customer
 * (unique index), never throws: a failure here must not break signing in.
 * Returns the rupees given (0 = none).
 */
async function grantSignupBonus(userId) {
  try {
    const settings = await AdminSetting.findOne().select("wallet").lean();
    const amount = Math.floor(Number(settings?.wallet?.signupBonusAmount) || 0);
    if (!(amount > 0)) return 0;
    const { expiryDays } = await getWalletSettings();
    await inTransaction((session) =>
      addCredit({
        userId,
        amount,
        reason: "signup_bonus",
        expiresAt: expiryDays ? new Date(Date.now() + expiryDays * DAY_MS) : null,
        session,
      })
    );
    return amount;
  } catch (err) {
    if (!isDuplicateKey(err)) console.error(`[wallet] Sign-up bonus failed for ${userId}:`, err.message);
    return 0;
  }
}

/**
 * Gives every active customer the same credits, once per `campaignId`: running
 * it again with the same id skips anyone already paid. One transaction per
 * customer, so a failure part way leaves the rest still claimable by a re-run.
 */
async function grantCreditsToAllCustomers({ amount, note, campaignId }) {
  const User = require("../models/User");
  const { expiryDays } = await getWalletSettings();
  const expiresAt = expiryDays ? new Date(Date.now() + expiryDays * DAY_MS) : null;
  const result = { granted: 0, skipped: 0, failed: 0 };

  const cursor = User.find({ status: "ACTIVE", isDeleted: { $ne: true } }).select("_id").lean().cursor();
  for await (const { _id } of cursor) {
    try {
      await inTransaction((session) =>
        addCredit({
          userId: _id,
          amount,
          reason: "bulk_grant",
          description: note,
          referenceId: campaignId,
          expiresAt,
          session,
        })
      );
      result.granted += 1;
    } catch (err) {
      if (isDuplicateKey(err)) result.skipped += 1;
      else {
        result.failed += 1;
        console.error(`[wallet] Bulk grant failed for ${_id}:`, err.message);
      }
    }
  }
  return result;
}

/**
 * Whole rupees of credit usable on a booking. `eligibleAmount` is the service
 * price after any coupon, WITHOUT platform fee and GST. The apps mirror this rule.
 */
function usableCredits(balance, eligibleAmount, maxPercent) {
  const cap = Math.floor((Math.round(Number(eligibleAmount) || 0) * maxPercent) / 100);
  return Math.max(Math.min(Math.floor(Number(balance) || 0), cap), 0);
}

/**
 * Spends credits on a booking being created. Must run inside the booking's
 * transaction. Returns the rupees used (0 when there's nothing to use).
 */
async function spendCredits({ userId, eligibleAmount, bookingId, session }) {
  const { enabled, maxPercentPerBooking } = await getWalletSettings();
  if (!enabled) return 0;
  await expireCredits(userId, session);

  const wallet = await UserWallet.findOne({ userId }).session(session);
  if (!wallet || wallet.isLocked) return 0;
  const amount = usableCredits(wallet.balance, eligibleAmount, maxPercentPerBooking);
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
  // Credits taken instead of cash count as the refund they replace.
  const refunded = (Number(booking.refundAmount) || 0) + (Number(booking.refundCredits?.baseAmount) || 0);
  const share = Math.min(Math.max(refunded / total, 0), 1);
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
      .select("user walletAmount totalAmount refundAmount refundCredits.baseAmount cancelledBy payment.status")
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

/**
 * What a late-cancelling customer can take as credits instead of cash: the
 * refund share plus the admin's bonus points (AdminSetting.cancellation.
 * creditRefundBonusPercent, 0 = not offered). Null when not offered.
 */
async function getCreditRefundOffer({ userId, totalAmount, tierPercent }) {
  const [wallet, settings, row] = await Promise.all([
    getWalletSettings(),
    AdminSetting.findOne().select("cancellation").lean(),
    UserWallet.findOne({ userId }).select("isLocked").lean(),
  ]);
  const bonus = Math.min(Math.max(Number(settings?.cancellation?.creditRefundBonusPercent) || 0, 0), 100);
  if (!wallet.enabled || row?.isLocked || !(bonus > 0) || !(Number(tierPercent) < 100)) return null;
  const percent = Math.min(Number(tierPercent) + bonus, 100);
  const total = Number(totalAmount) || 0;
  return {
    percent,
    bonusPercent: bonus,
    amount: Math.round((total * percent) / 100),
    baseAmount: Math.round((total * Number(tierPercent)) / 100),
    expiryDays: wallet.expiryDays,
  };
}

/** Puts the credits a customer chose instead of a cash refund into their wallet, once. */
async function issueCancellationCredits(bookingId) {
  return inTransaction(async (session) => {
    const booking = await Booking.findOne({
      _id: bookingId,
      status: "CANCELLED",
      "refundCredits.amount": { $gt: 0 },
      "refundCredits.issuedAt": null,
    })
      .select("user refundCredits")
      .session(session);
    if (!booking) return 0;

    // The guard makes concurrent calls pay once.
    const claimed = await Booking.updateOne(
      { _id: bookingId, "refundCredits.issuedAt": null },
      { $set: { "refundCredits.issuedAt": new Date() } },
      { session }
    );
    if (!claimed.modifiedCount) return 0;

    const { expiryDays } = await getWalletSettings();
    await addCredit({
      userId: booking.user,
      amount: booking.refundCredits.amount,
      reason: "cancellation_credit",
      bookingId,
      expiresAt: expiryDays > 0 ? new Date(Date.now() + expiryDays * DAY_MS) : null,
      description: "Credits instead of a cash refund",
      session,
    });
    return booking.refundCredits.amount;
  });
}

async function issuePendingCancellationCredits(userId) {
  const pending = await Booking.find({
    user: userId,
    status: "CANCELLED",
    "refundCredits.amount": { $gt: 0 },
    "refundCredits.issuedAt": null,
  })
    .select("_id")
    .lean();
  for (const { _id } of pending) {
    try {
      await issueCancellationCredits(_id);
    } catch (err) {
      console.error(`[wallet] Could not issue cancellation credits for booking ${_id}:`, err.message);
    }
  }
}

async function restorePendingForUser(userId) {
  await issuePendingCancellationCredits(userId);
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
      .select("amount type reason expiresAt remaining bookingId createdAt")
      .lean(),
    UserWalletTransaction.findOne({ userId, type: "credit", remaining: { $gt: 0 }, expiresAt: { $ne: null } })
      .sort({ expiresAt: 1 })
      .select("remaining expiresAt")
      .lean(),
  ]);

  // Which booking each "used on" / "returned from" row is about. Only this
  // customer's own bookings are looked up.
  const bookingIds = [...new Set(transactions.map((t) => t.bookingId).filter(Boolean).map(String))];
  const bookings = bookingIds.length
    ? await Booking.find({ _id: { $in: bookingIds }, user: userId }).select("bookingNumber services.name").lean()
    : [];
  const bookingById = new Map(bookings.map((b) => [String(b._id), b]));
  const describeBooking = (id) => {
    const booking = id ? bookingById.get(String(id)) : null;
    if (!booking) return null;
    const names = (booking.services || []).map((s) => s?.name).filter(Boolean);
    return {
      id: String(booking._id),
      number: booking.bookingNumber || null,
      service: names.length > 1 ? `${names[0]} +${names.length - 1} more` : names[0] || null,
    };
  };

  const now = Date.now();
  return {
    enabled: settings.enabled && !wallet?.isLocked,
    balance: wallet?.balance || 0,
    maxPercentPerBooking: settings.maxPercentPerBooking,
    nextExpiry: nextLot ? { amount: nextLot.remaining, expiresAt: nextLot.expiresAt } : null,
    transactions: transactions.map(({ _id, amount, type, reason, createdAt, bookingId, expiresAt, remaining }) => {
      // A credit still has an expiry only while some of it is unspent and not yet lapsed.
      const expires = type === "credit" && expiresAt && remaining > 0 && new Date(expiresAt).getTime() > now;
      return {
        _id,
        amount,
        type,
        reason,
        createdAt,
        booking: describeBooking(bookingId),
        expiresAt: expires ? expiresAt : null,
        remaining: expires ? remaining : null,
      };
    }),
  };
}

module.exports = {
  getWalletSettings,
  addCredit,
  adjustCredits,
  grantSignupBonus,
  grantCreditsToAllCustomers,
  usableCredits,
  spendCredits,
  restoreCreditsForBooking,
  restorePendingForUser,
  getCreditRefundOffer,
  issueCancellationCredits,
  issuePendingCancellationCredits,
  getWalletSummary,
};
