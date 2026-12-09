const mongoose = require("mongoose");

/*
 * One row per Razorpay order we create — every payment attempt, not just the
 * latest. A booking keeps only its newest order id (payment.razorpay_order_id /
 * estimatePayment.razorpay_order_id), so without this a capture against an
 * EARLIER order of the same booking (a retried checkout) reached the webhook as
 * an "unknown order" and was only logged. Looking orders up here maps every
 * capture back to its booking and the amount that order was created for.
 *
 * purpose:
 *   booking  — the booking's own payment (customer booking or guest add-on)
 *   estimate — an approved on-site estimate on that booking
 *
 * A captured payment that cannot be applied to its booking (the booking was
 * already paid by another payment, or the amount does not match the order) is
 * owed back in full: refundStatus PENDING, and the unmatched-payment sweep in
 * services/paymentCapture.service pays it back through Razorpay.
 */
const paymentOrderSchema = new mongoose.Schema(
  {
    orderId: { type: String, required: true, unique: true },
    bookingId: { type: mongoose.Schema.Types.ObjectId, ref: "Booking", required: true, index: true },
    purpose: { type: String, enum: ["booking", "estimate"], required: true },
    amountPaise: { type: Number, required: true },
    currency: { type: String, default: "INR" },

    status: { type: String, enum: ["CREATED", "PAID", "UNMATCHED"], default: "CREATED" },
    paymentId: { type: String, default: null },
    paidAt: { type: Date, default: null },

    // Captured on this order but not applied to the booking — refund it.
    unmatchedReason: { type: String, default: "" },
    refundStatus: { type: String, enum: ["NONE", "PENDING", "PROCESSED"], default: "NONE" },
    refundId: { type: String, default: null },
    refundAttempts: { type: Number, default: 0 },
    refundProcessingAt: { type: Date, default: null },
    refundLastError: { type: String, default: null },
  },
  { timestamps: true }
);

paymentOrderSchema.index({ bookingId: 1, purpose: 1, createdAt: -1 });
paymentOrderSchema.index({ refundStatus: 1, updatedAt: 1 });

module.exports = mongoose.model("PaymentOrder", paymentOrderSchema, "payment_orders");
