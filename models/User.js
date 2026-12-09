const mongoose = require("mongoose");

const userSchema = new mongoose.Schema(
  {
    name: {
      type: String,
      default: "User",
    },

    gender: {
      type: String,
      default: "",
    },

    phone: {
      type: String,
      required: true,
      unique: true,
    },

    email: {
      type: String,
      default: "",
    },

    status: {
      type: String,
      enum: ["ACTIVE", "BLOCKED"],
      default: "ACTIVE",
      index: true,
    },

    // 🔐 OTP-only authentication — never returned in default queries
    otp: {
      type: String,
      select: false,
    },
    otpExpiresAt: {
      type: Date,
      select: false,
    },

    fcmToken: {
      type: String,
      default: "",
    },

    // Referral system
    referralCode: {
      type: String,
      unique: true,
      sparse: true, // Allow null values but unique when present
    },
    referredBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      default: null,
    },
    hasCompletedFirstBooking: {
      type: Boolean,
      default: false,
    },

    // Profile edit tracking (3 times per year limit)
    profileEdits: [{
      date: {
        type: Date,
        default: Date.now,
      },
      changes: {
        type: Object,
        default: {},
      },
    }],

    // Bumped inside every booking-creation transaction. Its only job is to make
    // two simultaneous checkouts by this customer conflict, so the unpaid-
    // booking limit is counted one at a time (controllers/booking.controller
    // assertUnpaidLimitInTransaction). Internal.
    checkoutSeq: {
      type: Number,
      default: 0,
      select: false,
    },

    // Account deletion (soft delete — data anonymised, not hard-deleted)
    isDeleted: {
      type: Boolean,
      default: false,
      index: true,
    },
    deletedAt: {
      type: Date,
      default: null,
    },
    deleteReason: {
      type: String,
      default: "",
    },
  }, { timestamps: true }
);

module.exports = mongoose.model("User", userSchema);
