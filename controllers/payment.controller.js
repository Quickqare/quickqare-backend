const Booking = require("../models/Booking");
const { releaseSlotCapacityByBookingId } = require("../services/slotCapacity.service");
const { getRazorpay, openOrder, toPaise } = require("../services/razorpayGateway.service");
const { reconcilePaidOrder } = require("../services/paymentCapture.service");

/* =====================================================
   CREATE RAZORPAY ORDER
   (UPDATED FOR MULTI-SERVICE BOOKINGS)
===================================================== */
exports.createOrder = async (req, res) => {
  try {
    const AdminSetting = require("../admin/models/AdminSetting");
    const settings = await AdminSetting.findOne().lean();
    if (settings?.emergencyLockdown || settings?.paymentsFreezed) {
      return res.status(503).json({
        success: false,
        message: settings?.emergencyLockdown
          ? "Service temporarily unavailable. Please try again later."
          : "Payments are temporarily frozen. Please try again later.",
      });
    }

    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({
        success: false,
        message: "Razorpay not configured",
      });
    }

    const { bookingId } = req.body;

    if (!bookingId) {
      return res.status(400).json({
        success: false,
        message: "bookingId is required",
      });
    }

    const booking = await Booking.findById(bookingId)
      .populate("services.serviceId")
      .populate("primaryService");

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    /* =====================
       OWNERSHIP CHECK
       The booking must belong to the authenticated user. Without this, any
       authenticated user could create/overwrite a Razorpay order against
       someone else's booking (IDOR) and disrupt their checkout.
    ===================== */
    if (String(booking.user) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Not authorized for this booking",
      });
    }

    /* =====================
       PREVENT DOUBLE PAYMENT
    ===================== */
    if (booking.payment?.status === "PAID") {
      return res.status(400).json({
        success: false,
        message: "Booking already paid",
      });
    }

    if (booking.status !== "PENDING_PAYMENT") {
      return res.status(400).json({
        success: false,
        message: "Booking is not eligible for payment",
      });
    }

    if (!booking.lockedUntil || new Date(booking.lockedUntil).getTime() <= Date.now()) {
      // GUARDED cancel: only while the booking is still unpaid and awaiting
      // payment. The old full-doc save could overwrite a payment that the
      // webhook finalized between our read and this write. Release runs after
      // (and only if) the cancel won, and it clears the slot fields itself.
      const cancelled = await Booking.findOneAndUpdate(
        { _id: booking._id, status: "PENDING_PAYMENT", "payment.status": { $ne: "PAID" } },
        {
          $set: {
            status: "CANCELLED",
            "payment.status": "FAILED",
            cancelledBy: "system",
            cancelledAt: new Date(),
            cancelReason: "Payment lock expired before order creation",
          },
        },
        { new: true }
      );

      if (cancelled) {
        await releaseSlotCapacityByBookingId(booking._id, {
          releaseReason: "payment_order_expired",
        });
      }

      return res.status(409).json({
        success: false,
        message: "Selected slot is no longer available",
      });
    }

    /* =====================
       OPEN (OR REUSE) THE RAZORPAY ORDER
       A retried checkout gets the booking's open order back instead of a second
       one, so one booking can't end up with two payable orders. Every order is
       recorded (PaymentOrder), so a capture on any of them still finds this
       booking. toPaise rounds — Razorpay rejects non-integer paise amounts.
    ===================== */
    const opened = await openOrder({
      razorpay: getRazorpay(),
      bookingId: booking._id,
      purpose: "booking",
      currentOrderId: booking.payment?.razorpay_order_id,
      amountPaise: toPaise(booking.totalAmount),
      receipt: `booking_${booking._id}`,
    });

    if (opened.paidOrder) {
      // The customer already paid this booking's order (the confirmation was
      // lost). Settle that payment now instead of charging them again.
      try {
        await reconcilePaidOrder(opened.paidOrder.id);
      } catch (reconcileErr) {
        console.error("[payment] reconcile of paid order failed:", reconcileErr.message);
      }
      return res.status(409).json({
        success: false,
        alreadyPaid: true,
        message: "We've already received a payment for this booking. It's being confirmed — please check My Bookings.",
      });
    }

    const order = opened.order;

    /* =====================
       SAVE ORDER ID
       Guarded write (not a full-document save): a payment finalized by the
       webhook between our read and this write must never be reset to PENDING.
    ===================== */
    const saved = await Booking.updateOne(
      { _id: booking._id, status: "PENDING_PAYMENT", "payment.status": { $ne: "PAID" } },
      { $set: { "payment.razorpay_order_id": order.id, "payment.status": "PENDING" } }
    );
    if (!saved.matchedCount) {
      return res.status(409).json({
        success: false,
        message: "Booking is not eligible for payment",
      });
    }
    booking.payment.razorpay_order_id = order.id;
    booking.payment.status = "PENDING";

    return res.json({
      success: true,
      order: {
        ...order,
        key_id: process.env.RAZORPAY_KEY_ID, // expose key so client never needs to hardcode it
      },
      booking,
      pricing: {
        baseAmount: booking.baseAmount,
        discountAmount: booking.discountAmount,
        platformFeeAmount: booking.platformFeeAmount,
        gstAmount: booking.gstAmount,
        totalAmount: booking.totalAmount,
      },
    });
  } catch (error) {
    console.error("Razorpay order error:", error);
    return res.status(500).json({
      success: false,
      message: "Payment order failed",
    });
  }
};

// NOTE: Payment verification lives in controllers/paymentVerify.controller.js
// (mounted at POST /api/payment/verify via routes/payment.routes.js). Keeping
// two divergent verify implementations side-by-side was a real production bug
// — only one was reachable, and they differed on coupon redemption + socket
// emits. Single source of truth from here on.
