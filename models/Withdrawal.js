const mongoose = require("mongoose");

/* =====================================================
   WITHDRAWAL SCHEMA (PRODUCTION READY)
   Partner payout requests
===================================================== */
const withdrawalSchema = new mongoose.Schema(
  {
    /* =====================
       PARTNER REFERENCE
    ===================== */
    partnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Partner",
      required: true,
      index: true,
    },

    /* =====================
       WITHDRAWAL AMOUNT
    ===================== */
    amount: {
      type: Number,
      required: true,
      min: 1,
    },

    /* =====================
       STATUS
    ===================== */
    // HOLDING — being placed: the amount is still being reserved. Never shown
    // to finance as payable; becomes PENDING once the money is held, or is
    // removed if it never was (services/withdrawal.service).
    status: {
      type: String,
      enum: ["HOLDING", "PENDING", "APPROVED", "REJECTED"],
      default: "PENDING",
      index: true,
    },

    // true while HOLDING or PENDING. A unique index on { partnerId } over open
    // requests enforces "one pending withdrawal per partner" in the database —
    // the read-then-create check let two simultaneous submissions both through.
    isOpen: {
      type: Boolean,
      default: false,
    },

    // APPROVED/REJECTED only: false until the wallet + ledger side of that
    // decision is written. A failure leaves it false and the action is
    // completed by a retry or the withdrawal cron — the request is never
    // reopened. null on requests decided before this existed.
    bookkeepingDone: {
      type: Boolean,
      default: null,
    },

    /* =====================
       BALANCE HELD
       true  → the amount was atomically reserved out of the partner's
               withdrawable balance when the request was created. Approve must
               NOT debit again; reject must refund the held amount.
       false → legacy request created before the hold model; approve debits at
               approval time, reject is a no-op on the balance.
    ===================== */
    balanceHeld: {
      type: Boolean,
      default: false,
    },

    /* =====================
       PAYOUT DESTINATION SNAPSHOT
       (frozen at request time from the partner's VERIFIED payout account, so
       a later account change can't redirect a request already in the queue)
       Rows created before payout accounts existed have no payoutMethod and
       always carry bankDetails.
    ===================== */
    payoutMethod: {
      type: String,
      enum: ["BANK", "UPI", null],
      default: null,
    },

    bankDetails: {
      accountHolderName: String,
      accountNumber: String,
      ifsc: String,
      bankName: String,
    },

    // Encrypted (utils/fieldCrypto). Set only when payoutMethod is UPI.
    upiId: {
      type: String,
      default: "",
    },

    /* =====================
       ADMIN PROCESSING
    ===================== */
    processedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
      default: null,
    },

    processedAt: {
      type: Date,
      default: null,
    },

    /* =====================
       REJECTION REASON
    ===================== */
    reason: {
      type: String,
      default: "",
    },

    /* =====================
       PAYMENT REFERENCE
       (bank transfer id / UTR / gateway id)
    ===================== */
    referenceId: {
      type: String,
      default: null,
    },

    /* =====================
       CURRENCY (FUTURE READY)
    ===================== */
    currency: {
      type: String,
      default: "INR",
    },
  },
  { timestamps: true }
);

/* =====================
   PERFORMANCE INDEXES
===================== */
withdrawalSchema.index({ partnerId: 1, createdAt: -1 });
withdrawalSchema.index(
  { partnerId: 1 },
  { unique: true, name: "one_open_withdrawal_per_partner", partialFilterExpression: { isOpen: true } }
);
withdrawalSchema.index({ status: 1, bookkeepingDone: 1 });

module.exports = mongoose.model("Withdrawal", withdrawalSchema);