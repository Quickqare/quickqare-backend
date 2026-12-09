const mongoose = require("mongoose");

const refundSchema = new mongoose.Schema(
  {
    bookingId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Booking",
      required: true,
      index: true,
    },
    amountInr: { type: Number, required: true, min: 1 },
    reason: { type: String, required: true, trim: true },
    status: {
      type: String,
      enum: ["REQUESTED", "COMPLETED", "FAILED"],
      default: "REQUESTED",
      index: true,
    },
    requestedByAdminId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "AdminUser",
      required: true,
    },
    processedAt: { type: Date, default: null },
    // The booking's refundAmount right after this record was added to it.
    // refundAmount only ever grows, so a payout that brought the booking's
    // paid-back total to X covered exactly the records with this ≤ X — that is
    // how a payout closes the records it paid and leaves a newer one open
    // (admin/services/refund.service closeRefundRecordsCoveredBy). null on
    // records from before this field existed.
    refundTotalAfterInr: { type: Number, default: null },
  },
  { timestamps: true }
);

module.exports = mongoose.model("Refund", refundSchema, "refunds");
