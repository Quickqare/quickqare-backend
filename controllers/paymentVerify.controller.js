const Booking = require("../models/Booking");
const { releaseSlotCapacityByBookingId } = require("../services/slotCapacity.service");
const { confirmCheckoutPayment } = require("../services/paymentCapture.service");

/* =====================================================
   VERIFY RAZORPAY PAYMENT → AUTO ASSIGN PARTNER
   POST /api/payment/verify

   The checkout signature only proves Razorpay AUTHORIZED a payment against
   our order — not that the money was captured. So after the order-binding and
   signature checks, Razorpay itself is asked for the payment's state, and the
   booking is confirmed only for a CAPTURED payment of the right amount on one
   of this booking's orders. Everything after that (slot deadline, cancelled
   booking, duplicate payment) is decided by services/paymentCapture.service —
   the same code the Razorpay webhook runs, so both routes always agree.

   Response shapes (all apps treat any 2xx as "paid, go to the booking"):
     200 success            — booking confirmed (or already was)
     202 success + pending  — authorized but not captured yet; the
                              payment.captured webhook confirms it shortly
     4xx success:false      — not confirmed; message says whether a refund
                              is coming
===================================================== */
exports.verifyRazorpayPayment = async (req, res) => {
  try {
    const {
      bookingId,
      razorpay_payment_id,
      razorpay_order_id,
      razorpay_signature,
    } = req.body;

    if (!bookingId || !razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({
        success: false,
        message: "Payment verification data missing",
      });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    /* =====================
       OWNERSHIP CHECK
       The booking must belong to the authenticated user (IDOR guard).
    ===================== */
    if (String(booking.user) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Not authorized for this booking",
      });
    }

    /* =====================
       IDEMPOTENCY GUARD
       An already-settled booking short-circuits to success regardless of what
       order id is (re)submitted.
    ===================== */
    if (booking.payment?.status === "PAID") {
      return res.json({
        success: true,
        message: "Payment already verified",
        bookingId: booking._id,
      });
    }

    const result = await confirmCheckoutPayment({
      booking,
      purpose: "booking",
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    });

    switch (result.kind) {
      case "bad_order":
        // Pure rejection, no state change: a valid signature from another
        // (cheaper) order must not pay — or cancel — this booking.
        return res.status(400).json({
          success: false,
          message: "Payment does not match this booking",
        });

      case "not_configured":
        console.error("[payment] Razorpay keys are not configured");
        return res.status(500).json({ success: false, message: "Payment gateway not configured" });

      case "bad_signature":
        // Only tear down a booking that is still awaiting payment. Release
        // clears the slot fields itself; the guarded update can't overwrite a
        // concurrent PAID finalize. A genuine capture arriving later finds the
        // reservation released and is refunded (paymentFinalize).
        if (booking.status === "PENDING_PAYMENT") {
          await releaseSlotCapacityByBookingId(booking._id, {
            releaseReason: "payment_signature_failed",
          });
          await Booking.updateOne(
            { _id: booking._id, "payment.status": { $ne: "PAID" } },
            { $set: { "payment.status": "FAILED" } }
          );
        }
        return res.status(400).json({
          success: false,
          message: "Invalid payment signature",
        });

      case "mismatch":
        return res.status(400).json({
          success: false,
          message: "Payment does not match this booking",
        });

      case "pending":
        return res.status(202).json({
          success: true,
          pending: true,
          message: "Payment received. We're confirming it with your bank — your booking will update in a moment.",
          bookingId: booking._id,
        });

      case "failed":
        return res.status(400).json({
          success: false,
          message: "Payment was not completed. Any amount debited will be returned by your bank.",
        });

      case "refunded":
        return res.status(409).json({
          success: false,
          message: "This payment has already been refunded.",
        });

      default:
        break;
    }

    // kind === "applied"
    switch (result.outcome) {
      case "already_paid":
        return res.json({
          success: true,
          message: "Payment already verified",
          bookingId: booking._id,
        });
      case "queued":
        return res.json({
          success: true,
          message: "Payment verified. Booking queued for partner assignment closer to the service date.",
          bookingId: booking._id,
        });
      case "searching":
      case "in_progress":
        return res.json({
          success: true,
          message: "Payment verified & searching for partner",
          bookingId: booking._id,
        });
      case "refund":
        return res.status(409).json({
          success: false,
          message:
            result.reason === "slot_expired"
              ? "Selected slot is no longer available. Your payment will be refunded in full."
              : "This booking is no longer active. Your payment will be refunded in full.",
        });
      default:
        // unmatched (duplicate / amount mismatch) — refunded in full.
        return res.status(409).json({
          success: false,
          message: "We couldn't apply this payment to your booking. It will be refunded in full.",
        });
    }
  } catch (error) {
    console.error("Payment verification error:", error);

    return res.status(500).json({
      success: false,
      message: "Payment verification failed",
    });
  }
};
