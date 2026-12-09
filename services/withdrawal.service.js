const Withdrawal = require("../models/Withdrawal");
const WalletTransaction = require("../models/WalletTransaction");
const logger = require("../utils/logger");
const { applyWalletChangeOnce, plus } = require("./walletLedgerKeys");

/*
 * Partner withdrawals: the request record and the wallet money always agree,
 * even if the process stops between the two writes.
 *
 * Placing a request (partner):
 *   1. create the Withdrawal as HOLDING (invisible to finance, not payable),
 *      isOpen — a unique index allows one open request per partner, so two
 *      simultaneous submissions can't both get through;
 *   2. reserve the amount on the wallet (key wd-hold:<id>, exactly once);
 *   3. promote it to PENDING with balanceHeld.
 * The old order — hold the money, THEN create the record — stranded the
 * partner's money with no request pointing at it if the process stopped in
 * between. Now a stop leaves a HOLDING record, which recoverStuckWithdrawals
 * settles: hold applied → promote; not applied → void it (so a late hold can
 * never land) and remove the request.
 *
 * Finance (admin routes):
 *   approve/reject first flip the status (claim), then run the bookkeeping:
 *   approve → wd-paid (totalWithdrawn += amount) + one ledger row per
 *   withdrawal; reject → wd-return (the held amount goes back). Each step is
 *   exactly-once, so a failure no longer reopens the request: it stays
 *   APPROVED/REJECTED with bookkeepingDone false and is completed by a retry of
 *   the same action or the cron. (Approve used to reopen the request after
 *   bumping totalWithdrawn, so a retry counted the payout twice.)
 */

const HOLD_LEASE_MS = 30 * 1000;

const holdKey = (w) => `wd-hold:${w._id}`;
const voidKey = (w) => `wd-void:${w._id}`;
const returnKey = (w) => `wd-return:${w._id}`;
const paidKey = (w) => `wd-paid:${w._id}`;

// Reserve the amount; on success the request becomes a normal PENDING one.
async function holdWithdrawal(withdrawal) {
  const outcome = await applyWalletChangeOnce(withdrawal.partnerId, holdKey(withdrawal), {
    guard: { withdrawableBalance: { $gte: withdrawal.amount } },
    set: { withdrawableBalance: plus("withdrawableBalance", -withdrawal.amount) },
    conflictsWith: [voidKey(withdrawal)],
  });

  if (outcome === "applied" || outcome === "already") {
    await Withdrawal.updateOne(
      { _id: withdrawal._id, status: "HOLDING" },
      { $set: { status: "PENDING", balanceHeld: true } }
    );
    return { status: "held", withdrawal: await Withdrawal.findById(withdrawal._id) };
  }

  // Never held (not enough balance, voided by recovery, no wallet) — the
  // request never existed as far as money goes.
  await Withdrawal.deleteOne({ _id: withdrawal._id, status: "HOLDING" });
  return { status: outcome === "refused" ? "insufficient" : outcome };
}

/**
 * Create + hold a withdrawal request.
 * @returns {Promise<{status:"held",withdrawal}|{status:"already_open"|"insufficient"|"conflict"|"no_wallet"}>}
 */
async function placeWithdrawal({ partnerId, amount, destination }) {
  let withdrawal;
  try {
    withdrawal = await Withdrawal.create({
      partnerId,
      amount,
      status: "HOLDING",
      isOpen: true,
      balanceHeld: false,
      ...destination,
    });
  } catch (err) {
    if (err?.code === 11000) return { status: "already_open" };
    throw err;
  }
  return holdWithdrawal(withdrawal);
}

/**
 * Settle HOLDING requests left by a stopped process (older than the lease, so
 * a request still in flight is left alone).
 */
async function recoverStuckWithdrawals({ partnerId = null, limit = 50 } = {}) {
  const stuck = await Withdrawal.find({
    status: "HOLDING",
    ...(partnerId ? { partnerId } : {}),
    createdAt: { $lt: new Date(Date.now() - HOLD_LEASE_MS) },
  })
    .limit(limit)
    .lean();

  for (const w of stuck) {
    // Void first: from here on a late hold can't land.
    const voided = await applyWalletChangeOnce(w.partnerId, voidKey(w), { conflictsWith: [holdKey(w)] });
    if (voided === "conflict") {
      // The money WAS reserved — finish the request.
      await Withdrawal.updateOne({ _id: w._id, status: "HOLDING" }, { $set: { status: "PENDING", balanceHeld: true } });
      logger.warn("[withdrawal] recovered an interrupted request — now pending", { withdrawalId: String(w._id) });
    } else {
      await Withdrawal.deleteOne({ _id: w._id, status: "HOLDING" });
      logger.warn("[withdrawal] removed an interrupted request that never held money", {
        withdrawalId: String(w._id),
      });
    }
  }
  return stuck.length;
}

/**
 * The wallet + ledger side of an APPROVED or REJECTED withdrawal. Safe to run
 * any number of times.
 * @returns {Promise<{status:"done"}|{status:"insufficient"}>}
 *   insufficient — only for a legacy (never held) request whose payout the
 *   balance can't cover; nothing was applied.
 */
async function completeWithdrawalBookkeeping(withdrawal) {
  const w = withdrawal;
  if (w.status === "APPROVED") {
    const outcome = await applyWalletChangeOnce(
      w.partnerId,
      paidKey(w),
      w.balanceHeld
        ? // Already reserved at request time — just book it as withdrawn.
          { set: { totalWithdrawn: plus("totalWithdrawn", w.amount) } }
        : // Legacy request (no hold at creation) — debit now.
          {
            guard: { withdrawableBalance: { $gte: w.amount } },
            set: {
              withdrawableBalance: plus("withdrawableBalance", -w.amount),
              totalWithdrawn: plus("totalWithdrawn", w.amount),
            },
          }
    );
    if (outcome === "refused") return { status: "insufficient" };
    if (outcome === "no_wallet") throw new Error("Wallet not found");

    try {
      await WalletTransaction.updateOne(
        { withdrawalId: w._id },
        {
          $setOnInsert: {
            partnerId: w.partnerId,
            withdrawalId: w._id,
            amount: w.amount,
            type: "debit",
            reason: "withdrawal",
            status: "success",
            referenceId: w.referenceId || null,
            description: `Withdrawal paid. Ref: ${w.referenceId || "—"}`,
          },
        },
        { upsert: true }
      );
    } catch (err) {
      if (err?.code !== 11000) throw err; // a racing run wrote it — fine
    }
  } else if (w.status === "REJECTED" && w.balanceHeld) {
    const outcome = await applyWalletChangeOnce(w.partnerId, returnKey(w), {
      set: { withdrawableBalance: plus("withdrawableBalance", w.amount) },
    });
    if (outcome === "no_wallet") throw new Error("Wallet not found");
  }

  await Withdrawal.updateOne({ _id: w._id, status: w.status }, { $set: { bookkeepingDone: true } });
  return { status: "done" };
}

// Cron: interrupted requests + approvals/rejections whose bookkeeping failed.
async function sweepWithdrawals() {
  await recoverStuckWithdrawals();
  const unfinished = await Withdrawal.find({ status: { $in: ["APPROVED", "REJECTED"] }, bookkeepingDone: false })
    .limit(50)
    .lean();
  for (const w of unfinished) {
    try {
      const out = await completeWithdrawalBookkeeping(w);
      if (out.status === "insufficient") {
        logger.error("[withdrawal] approved legacy withdrawal can't be booked — balance too low; needs a person", {
          withdrawalId: String(w._id),
        });
      }
    } catch (err) {
      logger.error("[withdrawal] bookkeeping retry failed", { withdrawalId: String(w._id), error: err.message });
    }
  }
}

module.exports = {
  placeWithdrawal,
  holdWithdrawal,
  recoverStuckWithdrawals,
  completeWithdrawalBookkeeping,
  sweepWithdrawals,
  HOLD_LEASE_MS,
};
