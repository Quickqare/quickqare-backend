const PartnerWallet = require("../models/PartnerWallet");
const WalletTransaction = require("../models/WalletTransaction");
const Withdrawal = require("../models/Withdrawal");
const PartnerPayoutAccount = require("../models/PartnerPayoutAccount");
const { encryptField, encryptBankDetails } = require("../utils/fieldCrypto");
const { placeWithdrawal, recoverStuckWithdrawals } = require("../services/withdrawal.service");

const roundAmount = (value) => Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

/* =====================================================
   NORMALIZE WALLET (ATOMIC)
   Rounds every bucket to paise and fills withdrawableBalance for legacy
   balance-only wallets, in one pipeline update on the stored values. It used
   to be findOne + save, which could write values from a stale read back over
   a credit or release another request had just applied.
===================================================== */
const normalizeWallet = (partnerId) =>
  PartnerWallet.findOneAndUpdate(
    { partnerId },
    [
      {
        $set: {
          withdrawableBalance: {
            $round: [{ $ifNull: ["$withdrawableBalance", { $ifNull: ["$balance", 0] }] }, 2],
          },
          pendingBalance: { $round: [{ $ifNull: ["$pendingBalance", 0] }, 2] },
          totalEarnings: { $round: [{ $ifNull: ["$totalEarnings", 0] }, 2] },
          totalWithdrawn: { $round: [{ $ifNull: ["$totalWithdrawn", 0] }, 2] },
        },
      },
      // balance mirrors the withdrawable bucket.
      { $set: { balance: "$withdrawableBalance" } },
    ],
    { new: true }
  );

/* =====================================================
   RELEASE PENDING EARNINGS AFTER 48h HOLD
   Called internally before wallet reads/withdrawals.

   Two writes on two documents, made safe without a transaction:

     1. Move the money. One atomic wallet update that also records the
        credit's key in wallet.appliedLedgerKeys, and only applies while that
        key is NOT there yet — so each credit moves exactly once, however many
        overlapping requests (or retries after a crash) attempt it.
     2. Mark the ledger row released (pending → success).

   The ledger row used to be flipped to success FIRST: a restart between the
   two writes left a "released" row whose money never moved, and every later
   run skipped it — the partner's earnings were stuck for good. Now a crash
   between 1 and 2 leaves the row pending; the next run repeats step 1 (a
   no-op, the id is recorded) and completes step 2.

   Rows are handled oldest first and the wallet remembers the last
   LEDGER_MEMORY keys, so an interrupted row is always finished before its key
   could age out of that list. Owed penalties and withdrawals use the same
   record (settleOutstandingPenalties, services/withdrawal.service).
===================================================== */
const { LEDGER_MEMORY } = require("../services/walletLedgerKeys");
const releasePendingEarnings = async (partnerId) => {
  await releaseMaturedCredits(partnerId);
  // A penalty the partner couldn't pay at the time sits as an owed (pending)
  // debit. Collect it now that earnings are withdrawable — before the balance
  // is shown or a withdrawal is placed (both call this). Job earnings always
  // land in the pending bucket, so they never triggered creditWallet's own
  // settle and owed penalties were never actually recovered.
  await settleOutstandingPenalties(partnerId);
};

const releaseMaturedCredits = async (partnerId) => {
  const cutoff = new Date(Date.now() - 48 * 60 * 60 * 1000);

  const matured = await WalletTransaction.find({
    partnerId,
    type: "credit",
    status: "pending",
    createdAt: { $lte: cutoff },
  })
    .sort({ createdAt: 1, _id: 1 })
    .select("_id amount")
    .lean();

  if (!matured.length) return;
  if (!(await PartnerWallet.exists({ partnerId }))) return;

  for (const txn of matured) {
    const amount = roundAmount(txn.amount);

    // 1. Move the money — only if this credit isn't recorded as applied yet.
    const key = `credit:${txn._id}`;
    const moved = await PartnerWallet.updateOne({ partnerId, appliedLedgerKeys: { $ne: key } }, [
      {
        $set: {
          pendingBalance: {
            $round: [{ $max: [0, { $subtract: [{ $ifNull: ["$pendingBalance", 0] }, amount] }] }, 2],
          },
          withdrawableBalance: {
            $round: [{ $add: [{ $ifNull: ["$withdrawableBalance", 0] }, amount] }, 2],
          },
          appliedLedgerKeys: {
            $slice: [
              { $concatArrays: [{ $ifNull: ["$appliedLedgerKeys", []] }, [{ $literal: key }]] },
              -LEDGER_MEMORY,
            ],
          },
          lastUpdated: new Date(),
        },
      },
      // balance mirrors the withdrawable bucket.
      { $set: { balance: "$withdrawableBalance" } },
    ]);

    if (moved.matchedCount === 0 && !(await PartnerWallet.exists({ partnerId }))) {
      // Wallet vanished mid-release: leave the credit pending, as before.
      return;
    }
    // matchedCount 0 with the wallet present = already applied (by an
    // overlapping request, or before a restart) — just finish step 2.

    // 2. Mark the ledger row released.
    await WalletTransaction.updateOne({ _id: txn._id, status: "pending" }, { $set: { status: "success" } });
  }
};

/* =====================================================
   GET PARTNER WALLET SUMMARY
   GET /api/partner/wallet
===================================================== */
exports.getWallet = async (req, res) => {
  try {
    const partnerId = req.partner._id;

    await releasePendingEarnings(partnerId);
    await recoverStuckWithdrawals({ partnerId });

    let wallet = await normalizeWallet(partnerId);

    if (!wallet) {
      wallet = await PartnerWallet.create({ partnerId, balance: 0, withdrawableBalance: 0, pendingBalance: 0, totalEarnings: 0, totalWithdrawn: 0 });
    }

    // The held amount of an open request has already left withdrawableBalance
    // but has no ledger row until it's processed — surface it so the partner
    // can see where the money is.
    const pendingWithdrawal = await Withdrawal.findOne({ partnerId, status: "PENDING" })
      .select("amount payoutMethod createdAt")
      .lean();

    res.status(200).json({
      success: true,
      wallet,
      pendingWithdrawal: pendingWithdrawal
        ? {
            id: pendingWithdrawal._id,
            amount: pendingWithdrawal.amount,
            payoutMethod: pendingWithdrawal.payoutMethod || "BANK",
            createdAt: pendingWithdrawal.createdAt,
          }
        : null,
    });
  } catch (error) {
    console.error("Get wallet error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =====================================================
   GET WALLET TRANSACTION HISTORY
   GET /api/partner/wallet/history
===================================================== */
exports.getWalletHistory = async (req, res) => {
  try {
    const partnerId = req.partner._id;
    const page = Math.max(1, Number(req.query.page) || 1);
    const limit = Math.min(50, Number(req.query.limit) || 30);
    const skip = (page - 1) * limit;

    const [transactions, total] = await Promise.all([
      WalletTransaction.find({ partnerId })
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      WalletTransaction.countDocuments({ partnerId }),
    ]);

    res.status(200).json({
      success: true,
      transactions,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error("Get wallet history error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =====================================================
   REQUEST WITHDRAWAL
   POST /api/partner/wallet/withdraw
===================================================== */
exports.requestWithdrawal = async (req, res) => {
  try {
    const partnerId = req.partner._id;
    const rawAmount = Number(req.body.amount);
    if (!Number.isFinite(rawAmount) || rawAmount <= 0) {
      return res.status(400).json({ success: false, message: "Invalid withdrawal amount" });
    }
    const amount = roundAmount(rawAmount);
    if (amount < 200) {
      return res.status(400).json({ success: false, message: "Minimum withdrawal amount is ₹200" });
    }
    if (amount > 10_000) {
      return res.status(400).json({ success: false, message: "Maximum withdrawal amount is ₹10,000 per request" });
    }

    const AdminSetting = require("../admin/models/AdminSetting");
    const settings = await AdminSetting.findOne().select("payoutsFreezed emergencyLockdown").lean();
    if (settings?.emergencyLockdown || settings?.payoutsFreezed) {
      return res.status(503).json({
        success: false,
        message: "Withdrawals are temporarily paused. Please try again later.",
      });
    }

    await releasePendingEarnings(partnerId);

    // Normalize first so withdrawableBalance is populated (migrates any legacy
    // balance-only doc) before the atomic hold reads that field.
    const wallet = await normalizeWallet(partnerId);
    if (!wallet) return res.status(404).json({ success: false, message: "Wallet not found" });

    // Settle a request a stopped process left half-placed, then block
    // duplicates (cheap pre-check — the unique open-request index is the real
    // guard against two simultaneous submissions).
    await recoverStuckWithdrawals({ partnerId });
    const existing = await Withdrawal.findOne({ partnerId, status: { $in: ["HOLDING", "PENDING"] } });
    if (existing) {
      return res.status(400).json({
        success: false,
        message: "You already have a pending withdrawal request. Wait for it to be processed.",
      });
    }

    // Withdrawals only ever go to an admin-verified payout account.
    const payoutAccount = await PartnerPayoutAccount.findOne({ partnerId }).lean();
    if (req.confirmedRevision !== undefined && req.confirmedRevision !== (payoutAccount?.revision ?? 0)) {
      return res.status(409).json({ message: "Payout account changed. Confirm the destination again." });
    }
    if (!payoutAccount) {
      return res.status(400).json({
        success: false,
        message: "Add your bank account or UPI ID in Verification Center before withdrawing.",
      });
    }
    if (payoutAccount.status !== "VERIFIED") {
      return res.status(400).json({
        success: false,
        message:
          payoutAccount.status === "REJECTED"
            ? "Your payout account was rejected. Update it in Verification Center."
            : "Your payout account is still being verified. You can withdraw once it's approved.",
      });
    }
    if (payoutAccount.withdrawalsBlockedUntil && payoutAccount.withdrawalsBlockedUntil > new Date()) {
      return res.status(400).json({
        success: false,
        message: "Your payout account was changed recently. For your security, withdrawals unlock 24 hours after the change.",
        withdrawalsBlockedUntil: payoutAccount.withdrawalsBlockedUntil,
      });
    }

    // Snapshot the verified destination BEFORE reserving any money. The payout
    // account's sensitive fields are already ciphertext; encryptField /
    // encryptBankDetails are idempotent, and also cover a row written while no
    // key was set. In production without FIELD_ENCRYPTION_KEY that plaintext
    // row is refused here (503) rather than copied into the withdrawal.
    let destination;
    try {
      destination = {
        payoutMethod: payoutAccount.method,
        ...(payoutAccount.method === "UPI"
          ? {
              upiId: encryptField(payoutAccount.upiId),
              bankDetails: { accountHolderName: payoutAccount.accountHolderName || "" },
            }
          : {
              bankDetails: encryptBankDetails({
                accountHolderName: payoutAccount.accountHolderName || "",
                accountNumber: payoutAccount.accountNumber,
                ifsc: payoutAccount.ifsc,
                bankName: payoutAccount.bankName || "",
              }),
            }),
      };
    } catch (encErr) {
      if (encErr?.code !== "FIELD_ENCRYPTION_UNAVAILABLE") throw encErr;
      console.error("[withdrawal] refused: FIELD_ENCRYPTION_KEY is not set");
      return res.status(503).json({
        success: false,
        message: "Withdrawals are temporarily unavailable. Please try again later.",
      });
    }

    // Record first, then reserve the money — exactly once, recoverable if the
    // process stops in between (services/withdrawal.service). The unique
    // open-request index makes "one pending withdrawal" hold under races; the
    // `withdrawableBalance >= amount` guard keeps the balance from going
    // negative or being requested twice.
    const placed = await placeWithdrawal({ partnerId, amount, destination });
    if (placed.status === "already_open" || placed.status === "conflict") {
      return res.status(400).json({
        success: false,
        message: "You already have a pending withdrawal request. Wait for it to be processed.",
      });
    }
    if (placed.status !== "held") {
      const latest = await normalizeWallet(partnerId);
      const available = roundAmount(latest?.withdrawableBalance ?? latest?.balance ?? 0);
      return res.status(400).json({
        success: false,
        message: `Insufficient balance. Available: ₹${available}`,
      });
    }
    const withdrawal = placed.withdrawal;
    require("../services/pushNotification.service").notifyPartner(partnerId, {
      type: "WITHDRAWAL_REQUESTED", title: "Withdrawal requested",
      body: "INR " + amount.toFixed(2) + " requested. Contact support if you did not request this.",
    });

    res.status(201).json({
      success: true,
      message: "Withdrawal request submitted. It will be processed within 2–3 business days.",
      withdrawal: { _id: withdrawal._id, status: withdrawal.status, amount },
    });
  } catch (error) {
    console.error("Request withdrawal error:", error);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =====================================================
   CREDIT PARTNER WALLET (INTERNAL USE ONLY)
===================================================== */
exports.creditWallet = async ({
  partnerId,
  amount,
  reason,
  bookingId = null,
  description = "",
  bucket = "withdrawable",
}) => {
  if (!partnerId || !amount) {
    throw new Error("partnerId and amount are required");
  }

  const walletBucket = String(bucket || "withdrawable").toLowerCase();
  const txnStatus = walletBucket === "pending" ? "pending" : "success";
  // job_payment and cancellation_compensation are each paid at most once per booking.
  const isJobPayment = Boolean(bookingId) && (reason === "job_payment" || reason === "cancellation_compensation");

  /*
   * Idempotency for job payments.
   * The ledger row is written FIRST and the unique index
   * { partnerId, bookingId, reason } makes a concurrent second credit fail here,
   * before any balance is touched. The old order (balance first, ledger second)
   * let two racing completeBooking calls both bump the balance — the findOne
   * check-then-act could not stop a true concurrent double-tap.
   */
  if (isJobPayment) {
    // Fast path: skip all work if this job was already credited.
    const existingTxn = await WalletTransaction.findOne({
      partnerId,
      bookingId,
      reason,
    });
    if (existingTxn) return;

    try {
      await WalletTransaction.create({
        partnerId,
        amount,
        type: "credit",
        reason,
        bookingId,
        status: txnStatus,
        description,
      });
    } catch (err) {
      // E11000 — a concurrent call already created this job_payment row.
      // Another request is crediting the balance; do not double up.
      if (err && err.code === 11000) return;
      throw err;
    }
  }

  let wallet = await PartnerWallet.findOne({ partnerId });

  if (!wallet) {
    wallet = await PartnerWallet.create({ partnerId, balance: 0, withdrawableBalance: 0, pendingBalance: 0, totalEarnings: 0, totalWithdrawn: 0 });
  }

  // Atomic credit via an $inc-style pipeline update, so a concurrent debit/credit on the
  // same wallet can't clobber this balance through a stale read-modify-write (findOne+save).
  const incField = walletBucket === "pending" ? "pendingBalance" : "withdrawableBalance";
  await PartnerWallet.findOneAndUpdate(
    { partnerId },
    [
      {
        $set: {
          [incField]: { $round: [{ $add: [{ $ifNull: [`$${incField}`, 0] }, amount] }, 2] },
          totalEarnings: { $round: [{ $add: [{ $ifNull: ["$totalEarnings", 0] }, amount] }, 2] },
          lastUpdated: new Date(),
        },
      },
      // balance mirrors the withdrawable bucket only.
      { $set: { balance: { $round: [{ $ifNull: ["$withdrawableBalance", 0] }, 2] } } },
    ],
    { new: true }
  );

  // Non-job-payment credits (bonus, adjustment, etc.) still need a ledger row.
  // job_payment rows were already written above as the idempotency guard.
  if (!isJobPayment) {
    await WalletTransaction.create({
      partnerId,
      amount,
      type: "credit",
      reason,
      bookingId,
      status: txnStatus,
      description,
    });
  }

  // Now that the partner has earned, try to collect any penalty they owe (recorded as a
  // PENDING debit when their balance was short). This nets the debt off fresh earnings so
  // the "owed" row doesn't sit forever uncollected. Only meaningful when the withdrawable
  // bucket actually grew, so skip for pending-bucket credits.
  if (walletBucket !== "pending") {
    await settleOutstandingPenalties(partnerId).catch((e) =>
      console.warn(`[wallet] settleOutstandingPenalties failed for ${partnerId}: ${e.message}`)
    );
  }
};

/* =====================================================
   SETTLE OUTSTANDING PENALTIES (INTERNAL)
   Collects any PENDING penalty debits (recorded by debitWallet's allowShortfall path
   when the balance was insufficient) from the partner's current withdrawable balance,
   oldest first.

   Each deduction is ONE atomic wallet update that only applies while the
   balance covers the row AND the row's id is not yet in wallet.appliedLedgerIds,
   recording the id in the same write — then the ledger row is marked settled.
   Wallet reads and withdrawals both run this, and two of them used to read the
   same pending penalty, each deduct it, then each mark the one row settled
   (₹500 − a ₹100 penalty → ₹300). A crash between the two writes leaves the row
   pending; the next run's deduction is then a no-op and it just finishes the
   ledger write.
===================================================== */
const settleOutstandingPenalties = async (partnerId) => {
  const owed = await WalletTransaction.find({
    partnerId,
    type: "debit",
    status: "pending",
    reason: "penalty",
  })
    .sort({ createdAt: 1 })
    .lean();

  for (const row of owed) {
    const amt = roundAmount(row.amount);
    if (amt <= 0) {
      await WalletTransaction.updateOne({ _id: row._id }, { $set: { status: "success" } });
      continue;
    }
    // Atomically deduct only if the balance fully covers this owed row and it
    // hasn't been deducted yet.
    const key = `penalty:${row._id}`;
    const deducted = await PartnerWallet.updateOne(
      { partnerId, withdrawableBalance: { $gte: amt }, appliedLedgerKeys: { $ne: key } },
      {
        $inc: { withdrawableBalance: -amt, balance: -amt, totalWithdrawn: amt },
        $set: { lastUpdated: new Date() },
        $push: { appliedLedgerKeys: { $each: [key], $slice: -LEDGER_MEMORY } },
      }
    );
    if (!deducted.matchedCount) {
      // Already deducted (an overlapping request, or a run cut off before its
      // ledger write) → just finish the ledger write below. Otherwise the
      // balance doesn't cover this (or any later, larger) row — stop.
      const alreadyApplied = await PartnerWallet.exists({ partnerId, appliedLedgerKeys: key });
      if (!alreadyApplied) break;
    }

    await WalletTransaction.updateOne(
      { _id: row._id, status: "pending" },
      { $set: { status: "success", description: `${row.description} [settled from later earnings]` } }
    );
  }
};
exports.settleOutstandingPenalties = settleOutstandingPenalties;

/* =====================================================
   DEBIT PARTNER WALLET (INTERNAL USE ONLY)
===================================================== */
exports.debitWallet = async ({
  partnerId,
  amount,
  reason,
  bookingId = null,
  description = "",
  allowShortfall = false,
}) => {
  if (!partnerId || !amount) {
    throw new Error("partnerId and amount are required");
  }

  const safeAmount = roundAmount(amount);

  if (!allowShortfall) {
    // Strict atomic debit: only succeeds if sufficient balance exists — prevents
    // concurrent double-spend on withdrawals / admin payouts.
    const wallet = await PartnerWallet.findOneAndUpdate(
      { partnerId, withdrawableBalance: { $gte: safeAmount } },
      {
        $inc: {
          withdrawableBalance: -safeAmount,
          balance: -safeAmount,
          totalWithdrawn: safeAmount,
        },
        $set: { lastUpdated: new Date() },
      },
      { new: true }
    );

    if (!wallet) {
      const exists = await PartnerWallet.exists({ partnerId });
      if (!exists) throw new Error("Wallet not found");
      throw new Error("Insufficient wallet balance");
    }

    await WalletTransaction.create({
      partnerId,
      amount: safeAmount,
      type: "debit",
      reason,
      bookingId,
      description,
    });

    return { collected: safeAmount, shortfall: 0, withdrawableBalance: wallet.withdrawableBalance };
  }

  /*
   * allowShortfall: a MANDATORY charge (e.g. a cancellation penalty) must never be
   * silently lost. Collect as much as the balance allows (respecting the wallet's
   * min:0 floor — a negative balance would throw on the next .save()), and record any
   * uncollected remainder as a PENDING debit ledger row: a durable "owed" record that
   * shows in wallet history and is queryable/recoverable by ops
   * (WalletTransaction.find({ type: "debit", status: "pending" })).
   */
  // Ensure the wallet exists so the atomic update below has a target.
  let wallet = await PartnerWallet.findOne({ partnerId });
  if (!wallet) {
    wallet = await PartnerWallet.create({
      partnerId, balance: 0, withdrawableBalance: 0, pendingBalance: 0, totalEarnings: 0, totalWithdrawn: 0,
    });
  }

  // Atomic collection: subtract min(withdrawableBalance, safeAmount) in a single pipeline
  // update so a concurrent credit/debit on the same wallet can't clobber the balance via a
  // stale read-modify-write. We read the PRE-image to compute exactly how much was collected
  // (the same min() the pipeline applied), then record the success/owed ledger rows.
  const pre = await PartnerWallet.findOneAndUpdate(
    { partnerId },
    [
      {
        $set: {
          withdrawableBalance: {
            $round: [
              { $subtract: [
                { $ifNull: ["$withdrawableBalance", 0] },
                { $min: [{ $ifNull: ["$withdrawableBalance", 0] }, safeAmount] },
              ] },
              2,
            ],
          },
          totalWithdrawn: {
            $round: [
              { $add: [
                { $ifNull: ["$totalWithdrawn", 0] },
                { $min: [{ $ifNull: ["$withdrawableBalance", 0] }, safeAmount] },
              ] },
              2,
            ],
          },
          lastUpdated: new Date(),
        },
      },
      { $set: { balance: "$withdrawableBalance" } },
    ],
    { new: false }
  );

  const availablePre = Math.max(0, roundAmount(pre?.withdrawableBalance || 0));
  const collected = roundAmount(Math.min(availablePre, safeAmount));
  const shortfall = roundAmount(safeAmount - collected);

  if (collected > 0) {
    await WalletTransaction.create({
      partnerId,
      amount: collected,
      type: "debit",
      reason,
      bookingId,
      status: "success",
      description: shortfall > 0
        ? `${description} (partial: ₹${collected} collected, ₹${shortfall} outstanding)`
        : description,
    });
  }

  if (shortfall > 0) {
    // Uncollected remainder — recorded as PENDING so it reads as owed, not settled.
    await WalletTransaction.create({
      partnerId,
      amount: shortfall,
      type: "debit",
      reason,
      bookingId,
      status: "pending",
      description: `${description} — OUTSTANDING (insufficient balance, ₹${shortfall} owed)`,
    });
  }

  return { collected, shortfall, withdrawableBalance: roundAmount(availablePre - collected) };
};
