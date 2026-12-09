const mongoose = require("mongoose");

/* =====================================================
   PARTNER WALLET SCHEMA (PRODUCTION READY)
===================================================== */
const partnerWalletSchema = new mongoose.Schema(
  {
    /* =====================
       PARTNER REFERENCE
    ===================== */
    partnerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Partner",
      required: true,
      unique: true,
      index: true,
    },

    /* =====================
       WALLET BALANCE
    ===================== */
    balance: {
      type: Number,
      default: 0,
      min: 0,
    },

    withdrawableBalance: {
      type: Number,
      default: 0,
      min: 0,
    },

    pendingBalance: {
      type: Number,
      default: 0,
      min: 0,
    },

    /* =====================
       TOTAL EARNINGS
    ===================== */
    totalEarnings: {
      type: Number,
      default: 0,
      min: 0,
    },

    /* =====================
       TOTAL WITHDRAWN
    ===================== */
    totalWithdrawn: {
      type: Number,
      default: 0,
      min: 0,
    },

    /* =====================
       CURRENCY (FUTURE READY)
    ===================== */
    currency: {
      type: String,
      default: "INR",
    },

    /* =====================
       WALLET LOCK
       (admin control / audit / fraud prevention)
    ===================== */
    isLocked: {
      type: Boolean,
      default: false,
    },

    /* =====================
       APPLIED LEDGER KEYS
       One key per balance change already applied to this wallet, e.g.
         credit:<ledger id>     matured credit moved into withdrawableBalance
         penalty:<ledger id>    owed penalty deducted
         wd-hold:<withdrawal>   withdrawal amount reserved
         wd-void:<withdrawal>   abandoned request: its hold may never apply
         wd-return:<withdrawal> rejected withdrawal's hold returned
         wd-paid:<withdrawal>   approved withdrawal booked as withdrawn
       Every balance update checks for and records its key in the same atomic
       write, so each change happens exactly once however many requests race,
       and a run cut off before its second document write (ledger row,
       withdrawal record) can finish later without applying twice — the
       recovery-safe alternative to a multi-document transaction
       (controllers/partnerWallet.controller, services/withdrawal.service).
       The newest 500 are kept. Internal: never returned.
    ===================== */
    appliedLedgerKeys: {
      type: [String],
      default: undefined,
      select: false,
    },

    /* =====================
       LAST UPDATED
    ===================== */
    lastUpdated: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true }
);

module.exports = mongoose.model("PartnerWallet", partnerWalletSchema);
