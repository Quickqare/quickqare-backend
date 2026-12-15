const mongoose = require("mongoose");

/* =====================================================
   USER WALLET TRANSACTION SCHEMA
   Used for user referral earnings
===================================================== */
const userWalletTransactionSchema = new mongoose.Schema(
  {
    /* =====================
       USER REFERENCE
    ===================== */
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },

    /* =====================
       AMOUNT
    ===================== */
    amount: {
      type: Number,
      required: true,
      min: 0,
    },

    /* =====================
       CREDIT / DEBIT
    ===================== */
    type: {
      type: String,
      enum: ["credit", "debit"],
      required: true,
    },

    /* =====================
       TRANSACTION REASON
    ===================== */
    reason: {
      type: String,
      enum: [
        "referral_reward",
        "signup_bonus",
        "bulk_grant",
        "adjustment",
        "booking_payment",
        "booking_refund",
        "cancellation_credit",
        "expired",
      ],
      required: true,
    },

    // The booking the credits paid for, or came back from.
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Booking",
      default: null,
      index: true,
    },

    // Credit rows only: how much is still unspent, and when it lapses
    // (null = never). See services/userWallet.service.js.
    remaining: { type: Number, default: 0, min: 0 },
    expiresAt: { type: Date, default: null },

    // Spend rows only: which lots paid, so a cancel can give them back.
    sources: {
      type: [{ _id: false, amount: Number, expiresAt: Date }],
      default: undefined,
    },

    /* =====================
       LINKED REFERRAL
    ===================== */
    referralId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Referral",
      default: null,
    },

    /* =====================
       TRANSACTION STATUS
    ===================== */
    status: {
      type: String,
      enum: ["pending", "success", "failed"],
      default: "success",
    },

    /* =====================
       CURRENCY
    ===================== */
    currency: {
      type: String,
      default: "INR",
    },

    /* =====================
       REFERENCE ID
    ===================== */
    referenceId: {
      type: String,
      default: null,
    },

    /* =====================
       DESCRIPTION
    ===================== */
    description: {
      type: String,
      default: "",
      trim: true,
    },
  },
  { timestamps: true }
);

// A sign-up bonus is given once per customer, and a bulk grant once per
// customer per campaign: the database refuses a second one, so a retry or a
// double click can never pay twice.
userWalletTransactionSchema.index(
  { userId: 1, reason: 1 },
  { unique: true, partialFilterExpression: { reason: "signup_bonus" } }
);
userWalletTransactionSchema.index(
  { userId: 1, referenceId: 1 },
  { unique: true, partialFilterExpression: { reason: "bulk_grant" } }
);

module.exports = mongoose.model("UserWalletTransaction", userWalletTransactionSchema);