/**
 * =====================================================
 * GUEST MEHENDI ADD-ON (Phase 2 — partner on-the-spot)
 *
 * A partner working an in-progress Mehendi booking can add "Mehendi for
 * Guests" for walk-up guests at the venue. It is created as its OWN booking,
 * pre-assigned to that same partner, and needs the customer to approve & pay
 * before it becomes active. Kept deliberately isolated from the scheduled
 * booking flow: no slot locks, no assignment engine — the partner is already
 * on-site, so the guest booking goes straight to IN_PROGRESS once paid, and
 * settles through the normal completeBooking path (single partner, no team
 * allocations → fallback credit branch).
 *
 * The lone-guest restriction (utils/pricing + booking.controller) still holds
 * for the customer-facing create flow — this partner-authenticated path is the
 * only sanctioned way a guest-only booking can exist, and it always rides an
 * already-confirmed hand-design booking.
 * =====================================================
 */
const Booking = require("../models/Booking");
const { getRazorpay, openOrder, toPaise } = require("../services/razorpayGateway.service");
const Service = require("../models/service.model");
const { calculatePricing, getPricingSettings, getServicePricingSettings } = require("../utils/pricing");
const { notifyCustomerOfBookingStatus } = require("../services/pushNotification.service");

// A single visit can't realistically have hundreds of guests — cap it so a
// mistyped count can't create a huge charge.
const MAX_GUESTS = 50;

const GUEST_SERVICE_NAME_REGEX = /^\s*mehendi for guests\s*$/i;

const isMehendiBooking = (booking) => {
  const cat = String(booking.serviceCategory || "").toLowerCase();
  if (cat.includes("mehendi")) return true;
  return (booking.services || []).some((s) =>
    String(s.category || "").toLowerCase().includes("mehendi")
  );
};

/* =====================================================
   PARTNER: add guest mehendi to an in-progress booking
   POST /api/partner/booking/add-guest-mehendi
   Body: { parentBookingId, quantity }
===================================================== */
exports.createGuestAddon = async (req, res) => {
  try {
    const partnerId = req.partner._id;
    const { parentBookingId, quantity } = req.body;

    const qty = Math.max(1, Math.min(Math.floor(Number(quantity) || 0), MAX_GUESTS));
    if (!parentBookingId || Number(quantity) < 1) {
      return res.status(400).json({
        success: false,
        message: "parentBookingId and a guest count of at least 1 are required",
      });
    }

    // Parent must be THIS partner's booking and actively in progress (they're
    // at the venue). No other state can spawn a guest add-on.
    const parent = await Booking.findOne({
      _id: parentBookingId,
      $or: [{ partner: partnerId }, { additionalPartners: partnerId }],
      status: "IN_PROGRESS",
    });
    if (!parent) {
      return res.status(404).json({
        success: false,
        message: "No in-progress booking of yours found to add guests to",
      });
    }

    if (!isMehendiBooking(parent)) {
      return res.status(400).json({
        success: false,
        message: "Guest mehendi can only be added to a Mehendi booking",
      });
    }

    // Price is ALWAYS resolved server-side from the guest service — the partner
    // never supplies an amount, only the count (which the customer approves).
    const guestService = await Service.findOne({
      name: { $regex: GUEST_SERVICE_NAME_REGEX },
      isActive: true,
    }).lean();
    if (!guestService) {
      return res.status(404).json({
        success: false,
        message: "Guest mehendi service is not available",
      });
    }

    const unitPrice = Number(guestService.price) || 0;
    if (unitPrice <= 0) {
      return res.status(400).json({
        success: false,
        message: "Guest mehendi price is not configured",
      });
    }

    const settings = await getServicePricingSettings(guestService);
    const pricing = calculatePricing({
      services: [{ price: unitPrice, quantity: qty }],
      pricing: settings,
    });

    // Rides the same visit — copy venue + schedule straight from the parent so
    // the required booking fields are well-formed without re-deriving them.
    const guestBooking = await Booking.create({
      user: parent.user,
      partner: partnerId, // pre-assigned to the artist on-site
      origin: "partner_onspot",
      parentBooking: parent._id,
      services: [
        {
          serviceId: guestService._id,
          name: guestService.name,
          price: unitPrice,
          lineTotal: unitPrice * qty,
          taxPercent: pricing.breakdown.taxPercent,
          quantity: qty,
          category: "mehendi",
        },
      ],
      primaryService: guestService._id,
      serviceCategory: "mehendi",
      baseAmount: pricing.baseAmount,
      discountAmount: 0,
      platformFeeAmount: pricing.platformFeeAmount,
      gstAmount: pricing.gstAmount,
      totalAmount: pricing.totalAmount,
      scheduledDate: parent.scheduledDate,
      scheduledTime: parent.scheduledTime,
      location: parent.location,
      pincode: parent.pincode,
      address: parent.address,
      houseDetails: parent.houseDetails,
      landmark: parent.landmark,
      // Same visit, same person at the door.
      receiverName: parent.receiverName,
      receiverPhone: parent.receiverPhone,
      status: "PENDING_APPROVAL",
      payment: { status: "PENDING" },
    });

    // Real-time nudge to the customer app to approve & pay (mirrors the
    // estimate_submitted pattern used by the parts-estimate flow).
    if (global.io) {
      global.io.to(`user_${parent.user}`).emit("guest_addon_requested", {
        bookingId: guestBooking._id.toString(),
        parentBookingId: parent._id.toString(),
        quantity: qty,
        unitPrice,
        totalAmount: pricing.totalAmount,
      });
    }
    // …and by push, for a customer who isn't looking at the app: the artist is
    // waiting on their answer. Points at the add-on booking, which is what the
    // customer approves and pays.
    notifyCustomerOfBookingStatus(parent.user, "GUEST_ADDON_REQUESTED", guestBooking._id, {
      guests: qty,
      parentBookingId: parent._id,
    });

    // Explicit projection — never return the raw booking document to a partner
    // (it carries serviceStartCode and payment internals).
    return res.json({
      success: true,
      message: "Guest mehendi sent to the customer for approval",
      booking: {
        id: guestBooking._id.toString(),
        bookingId: guestBooking._id.toString(),
        parentBookingId: parent._id.toString(),
        status: guestBooking.status,
        quantity: qty,
        unitPrice,
        baseAmount: guestBooking.baseAmount,
        totalAmount: guestBooking.totalAmount,
      },
    });
  } catch (err) {
    console.error("createGuestAddon error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// Shared loader for the customer-side actions: enforces ownership + that this
// really is a partner-created guest add-on (never a normal booking).
async function loadOwnedGuestAddon(bookingId, userId) {
  const booking = await Booking.findById(bookingId);
  if (!booking) return { error: { code: 404, message: "Booking not found" } };
  if (String(booking.user) !== String(userId)) {
    return { error: { code: 403, message: "Not authorized for this booking" } };
  }
  if (booking.origin !== "partner_onspot") {
    return { error: { code: 400, message: "Not a guest add-on booking" } };
  }
  return { booking };
}

/* =====================================================
   CUSTOMER: decline a pending guest add-on
   POST /api/booking/:bookingId/guest-addon/decline
===================================================== */
exports.declineGuestAddon = async (req, res) => {
  try {
    const { booking, error } = await loadOwnedGuestAddon(
      req.params.bookingId,
      req.user._id
    );
    if (error) return res.status(error.code).json({ success: false, message: error.message });

    if (booking.payment?.status === "PAID" || booking.status === "COMPLETED") {
      return res.status(400).json({
        success: false,
        message: "This guest add-on has already been paid and can't be declined",
      });
    }
    if (!["PENDING_APPROVAL", "PENDING_PAYMENT"].includes(booking.status)) {
      return res.status(400).json({ success: false, message: "Guest add-on can no longer be declined" });
    }

    // Guarded write (not a full-document save): a payment captured while the
    // customer was declining must not be overwritten with CANCELLED/FAILED.
    const declined = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        status: { $in: ["PENDING_APPROVAL", "PENDING_PAYMENT"] },
        "payment.status": { $ne: "PAID" },
      },
      {
        $set: {
          status: "CANCELLED",
          cancelledBy: "user",
          cancelledAt: new Date(),
          cancelReason: "Guest mehendi add-on declined by customer",
          "payment.status": "FAILED",
        },
      },
      { new: true }
    );
    if (!declined) {
      return res.status(409).json({
        success: false,
        message: "This guest add-on changed while declining. Please refresh.",
      });
    }

    if (global.io && booking.partner) {
      global.io.to(`partner_${booking.partner}`).emit("guest_addon_declined", {
        bookingId: booking._id.toString(),
        parentBookingId: booking.parentBooking ? booking.parentBooking.toString() : null,
      });
    }

    return res.json({ success: true, message: "Guest add-on declined" });
  } catch (err) {
    console.error("declineGuestAddon error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =====================================================
   CUSTOMER: approve & create Razorpay order for the add-on
   POST /api/booking/:bookingId/guest-addon/create-order
   (No slot lock — this isn't a scheduled slot.)
===================================================== */
exports.createGuestAddonOrder = async (req, res) => {
  try {
    // Fail fast on ownership + booking state before any infra checks, so an
    // unauthorized or invalid request never depends on / leaks gateway config.
    const { booking, error } = await loadOwnedGuestAddon(
      req.params.bookingId,
      req.user._id
    );
    if (error) return res.status(error.code).json({ success: false, message: error.message });

    if (booking.payment?.status === "PAID") {
      return res.status(400).json({ success: false, message: "Guest add-on already paid" });
    }
    // Approving flips PENDING_APPROVAL → PENDING_PAYMENT (re-order allowed while
    // still pending payment, e.g. the customer retried after a dropped attempt).
    if (!["PENDING_APPROVAL", "PENDING_PAYMENT"].includes(booking.status)) {
      return res.status(400).json({ success: false, message: "Guest add-on is not payable" });
    }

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
      return res.status(500).json({ success: false, message: "Razorpay not configured" });
    }

    // Reuse the add-on's open order on a retry; every order is recorded so a
    // capture on any of them maps back here (see razorpayGateway.service).
    const opened = await openOrder({
      razorpay: getRazorpay(),
      bookingId: booking._id,
      purpose: "booking",
      currentOrderId: booking.payment?.razorpay_order_id,
      amountPaise: toPaise(booking.totalAmount),
      receipt: `guest_${booking._id}`,
    });
    if (opened.paidOrder) {
      try {
        const { reconcilePaidOrder } = require("../services/paymentCapture.service");
        await reconcilePaidOrder(opened.paidOrder.id);
      } catch (reconcileErr) {
        console.error("[guest-addon] reconcile of paid order failed:", reconcileErr.message);
      }
      return res.status(409).json({
        success: false,
        alreadyPaid: true,
        message: "We've already received a payment for this guest add-on. It's being confirmed.",
      });
    }
    const order = opened.order;

    // Guarded write (not a full-document save): never reset a payment the
    // webhook finalized in the meantime, never revive a declined add-on.
    const saved = await Booking.updateOne(
      {
        _id: booking._id,
        status: { $in: ["PENDING_APPROVAL", "PENDING_PAYMENT"] },
        "payment.status": { $ne: "PAID" },
      },
      {
        $set: {
          status: "PENDING_PAYMENT",
          "payment.razorpay_order_id": order.id,
          "payment.status": "PENDING",
        },
      }
    );
    if (!saved.matchedCount) {
      return res.status(409).json({ success: false, message: "Guest add-on is not payable" });
    }
    booking.status = "PENDING_PAYMENT";
    booking.payment.razorpay_order_id = order.id;
    booking.payment.status = "PENDING";

    return res.json({
      success: true,
      order: { ...order, key_id: process.env.RAZORPAY_KEY_ID },
      booking,
    });
  } catch (err) {
    console.error("createGuestAddonOrder error:", err);
    return res.status(500).json({ success: false, message: "Payment order failed" });
  }
};

/* =====================================================
   CUSTOMER: verify payment → activate the add-on
   POST /api/booking/:bookingId/guest-addon/verify
   On success the pre-assigned partner is already on-site, so it goes straight
   to IN_PROGRESS (no assignment engine). The partner completes it via the
   normal complete endpoint, which credits their wallet.
===================================================== */
exports.verifyGuestAddonPayment = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;
    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Payment verification data missing" });
    }

    const { booking, error } = await loadOwnedGuestAddon(
      req.params.bookingId,
      req.user._id
    );
    if (error) return res.status(error.code).json({ success: false, message: error.message });

    // Idempotency — a re-submitted verify on an already-paid add-on succeeds.
    if (booking.payment?.status === "PAID") {
      return res.json({ success: true, message: "Payment already verified", bookingId: booking._id });
    }

    // Order binding + signature, then Razorpay must confirm the money is
    // CAPTURED before the partner is told to start (an authorized-only payment
    // can still fall through). The capture is applied by the same code as the
    // webhook: atomic PAID flip → IN_PROGRESS → partner + customer notified, or
    // a refund flag if the add-on was declined meanwhile.
    const { confirmCheckoutPayment, checkoutReply } = require("../services/paymentCapture.service");
    const result = await confirmCheckoutPayment({
      booking,
      purpose: "booking",
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    });

    if (result.kind === "bad_signature") {
      await Booking.updateOne(
        { _id: booking._id, "payment.status": { $ne: "PAID" } },
        { $set: { "payment.status": "FAILED" } }
      );
    }

    const reply = checkoutReply(result, {
      bookingId: booking._id,
      inactiveMessage: "This guest add-on is no longer active. Your payment will be refunded in full.",
    });
    return res.status(reply.status).json(reply.body);
  } catch (err) {
    console.error("verifyGuestAddonPayment error:", err);
    return res.status(500).json({ success: false, message: "Payment verification failed" });
  }
};
