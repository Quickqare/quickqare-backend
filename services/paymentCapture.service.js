const Booking = require("../models/Booking");
const PaymentOrder = require("../models/PaymentOrder");
const logger = require("../utils/logger");
const { finalizePaidBooking } = require("./paymentFinalize.service");
const {
  toPaise,
  getRazorpay,
  isCheckoutSignatureValid,
  resolveOrder,
  fetchPaymentState,
} = require("./razorpayGateway.service");

/*
 * ONE decision for a captured Razorpay payment, whichever route reports it:
 * the customer's verify call (after Razorpay confirms the capture), the
 * payment.captured webhook, or order reconciliation. Every route used to make
 * its own call — the verify route checked the slot deadline, the webhook did
 * not — so one late payment could be refunded by one route and confirmed by the
 * other.
 *
 * applyCapturedPayment(payment) outcomes:
 *   searching / queued / in_progress — booking confirmed (finalizePaidBooking)
 *   estimate_paid                    — on-site estimate marked paid
 *   already_paid                     — this same payment was applied before
 *   refund   (reason slot_expired | booking_closed) — booking can't go ahead;
 *            its refund is flagged for the auto-refund sweep
 *   unmatched (reason duplicate_payment | amount_mismatch | stale_order |
 *            booking_missing) — captured money that belongs to no live
 *            payment; recorded on its PaymentOrder and refunded in full by
 *            sweepUnmatchedPaymentRefunds
 *   unknown_order — not one of our orders; logged only
 */

const MAX_REFUND_ATTEMPTS = 5;
const LEASE_MS = 5 * 60 * 1000;

async function markOrderPaid(orderId, payment) {
  await PaymentOrder.updateOne(
    { orderId, status: "CREATED" },
    { $set: { status: "PAID", paymentId: payment.id, paidAt: new Date() } }
  );
}

// Captured money that is not applied to the booking — owed back in full.
async function markUnmatched(resolved, payment, reason) {
  await PaymentOrder.updateOne(
    { orderId: resolved.orderId },
    {
      $setOnInsert: {
        orderId: resolved.orderId,
        bookingId: resolved.bookingId,
        purpose: resolved.purpose,
        amountPaise: resolved.amountPaise,
      },
    },
    { upsert: true }
  );
  await PaymentOrder.updateOne(
    { orderId: resolved.orderId, refundStatus: "NONE" },
    {
      $set: {
        status: "UNMATCHED",
        paymentId: payment.id,
        paidAt: new Date(),
        unmatchedReason: reason,
        refundStatus: "PENDING",
      },
    }
  );
  logger.error("[payment] captured payment not applied to its booking — will be refunded in full", {
    tag: "PAYMENT_UNMATCHED",
    reason,
    bookingId: String(resolved.bookingId),
    orderId: resolved.orderId,
    paymentId: payment.id,
    amountPaise: Number(payment.amount),
  });
  return { outcome: "unmatched", reason };
}

/**
 * A captured payment for a booking that can't go ahead: flag the booking's own
 * refund (the auto-refund sweep pays it). If the booking already carries a
 * DIFFERENT payment, this one is a duplicate and is refunded on its own.
 */
async function flagBookingRefund(resolved, booking, payment, reason) {
  const flagged = await Booking.updateOne(
    {
      _id: booking._id,
      "payment.status": { $ne: "PAID" },
      refundStatus: { $in: ["NONE", null] },
      "payment.razorpay_payment_id": { $in: [null, "", payment.id] },
    },
    {
      $set: {
        "payment.razorpay_payment_id": payment.id,
        refundStatus: "PENDING",
        refundAmount: Number(payment.amount || 0) / 100, // paise → INR
      },
    }
  );
  if (!flagged.matchedCount) {
    const fresh = await Booking.findById(booking._id).select("payment refundStatus").lean();
    if (fresh?.payment?.razorpay_payment_id !== payment.id) {
      return markUnmatched(resolved, payment, "duplicate_payment");
    }
  }
  await markOrderPaid(resolved.orderId, payment);
  logger.error("[payment] captured payment for a booking that can't go ahead — flagged for refund", {
    bookingId: String(booking._id),
    reason,
    orderId: resolved.orderId,
    paymentId: payment.id,
  });
  return { outcome: "refund", reason, booking };
}

async function applyBookingCapture(resolved, payment, { signature } = {}) {
  const booking = await Booking.findById(resolved.bookingId);
  if (!booking) return markUnmatched(resolved, payment, "booking_missing");

  if (toPaise(booking.totalAmount) !== resolved.amountPaise) {
    return markUnmatched(resolved, payment, "amount_mismatch");
  }

  if (booking.payment?.status === "PAID") {
    if (booking.payment.razorpay_payment_id === payment.id) {
      await markOrderPaid(resolved.orderId, payment);
      return { outcome: "already_paid", booking };
    }
    return markUnmatched(resolved, payment, "duplicate_payment");
  }

  if (["CANCELLED", "COMPLETED"].includes(booking.status)) {
    return flagBookingRefund(resolved, booking, payment, "booking_closed");
  }

  const result = await finalizePaidBooking(booking, {
    razorpay_payment_id: payment.id,
    razorpay_order_id: resolved.orderId,
    ...(signature ? { razorpay_signature: signature } : {}),
  });

  if (result.outcome === "not_payable") {
    return flagBookingRefund(resolved, booking, payment, result.reason || "booking_closed");
  }
  if (result.outcome === "already_paid") {
    // Another route finalized first — with this payment, or a different one?
    const fresh = await Booking.findById(booking._id).select("payment").lean();
    if (fresh?.payment?.razorpay_payment_id !== payment.id) {
      return markUnmatched(resolved, payment, "duplicate_payment");
    }
  }
  await markOrderPaid(resolved.orderId, payment);
  return { outcome: result.outcome, booking: result.booking || booking };
}

async function applyEstimateCapture(resolved, payment, { signature } = {}) {
  const booking = await Booking.findById(resolved.bookingId)
    .select("_id partner estimatePayment")
    .lean();
  if (!booking) return markUnmatched(resolved, payment, "booking_missing");

  const est = booking.estimatePayment || {};
  if (est.status === "PAID") {
    if (est.razorpay_payment_id === payment.id) {
      await markOrderPaid(resolved.orderId, payment);
      return { outcome: "already_paid", booking };
    }
    return markUnmatched(resolved, payment, "duplicate_payment");
  }
  // An older order for a different estimate amount no longer pays this estimate.
  if (toPaise(est.totalAmount) !== resolved.amountPaise) {
    return markUnmatched(resolved, payment, "stale_order");
  }

  const updated = await Booking.findOneAndUpdate(
    { _id: booking._id, status: "IN_PROGRESS", estimateStatus: "approved",
      "estimatePayment.totalAmount": est.totalAmount, "estimatePayment.status": { $ne: "PAID" } },
    {
      $set: {
        "estimatePayment.status": "PAID",
        "estimatePayment.razorpay_order_id": resolved.orderId,
        "estimatePayment.razorpay_payment_id": payment.id,
        ...(signature ? { "estimatePayment.razorpay_signature": signature } : {}),
        "estimatePayment.paidAt": new Date(),
      },
    },
    { new: true }
  );

  if (!updated) {
    const fresh = await Booking.findById(booking._id).select("estimateStatus estimatePayment").lean();
    if (fresh?.estimateStatus === "withdrawn") return markUnmatched(resolved, payment, "stale_order");
    if (fresh?.estimatePayment?.razorpay_payment_id !== payment.id) {
      return markUnmatched(resolved, payment, "duplicate_payment");
    }
    await markOrderPaid(resolved.orderId, payment);
    return { outcome: "already_paid", booking };
  }

  await markOrderPaid(resolved.orderId, payment);
  // Only now — with the money captured — is the partner told to go ahead.
  if (global.io) {
    for (const id of new Set([updated.partner, ...(updated.additionalPartners || [])].filter(Boolean).map(String))) {
      global.io.to("partner_" + id).emit("estimate_paid", {
        bookingId: updated._id.toString(), version: updated.estimateVersion || 1,
      });
    }
  }
  return { outcome: "estimate_paid", booking: updated };
}

/**
 * Apply a payment Razorpay reports as CAPTURED (a webhook entity, or a fetched
 * payment). Idempotent: applying the same payment twice is a no-op.
 */
async function applyCapturedPayment(payment, { signature } = {}) {
  const resolved = await resolveOrder(payment?.order_id);
  if (!resolved) {
    logger.error("[payment] captured payment for an unknown order", {
      orderId: payment?.order_id,
      paymentId: payment?.id,
    });
    return { outcome: "unknown_order" };
  }

  if (Number(payment.amount) !== resolved.amountPaise || (payment.currency || "INR") !== "INR") {
    return markUnmatched(resolved, payment, "amount_mismatch");
  }

  return resolved.purpose === "estimate"
    ? applyEstimateCapture(resolved, payment, { signature })
    : applyBookingCapture(resolved, payment, { signature });
}

/** payment.failed — mark a still-pending payment FAILED; never touches PAID. */
async function applyFailedPayment(payment) {
  const orderId = payment?.order_id;
  if (!orderId) return;
  await Booking.updateOne(
    { "payment.razorpay_order_id": orderId, "payment.status": "PENDING" },
    { $set: { "payment.status": "FAILED" } }
  );
  await Booking.updateOne(
    { "estimatePayment.razorpay_order_id": orderId, "estimatePayment.status": "PENDING" },
    { $set: { "estimatePayment.status": "FAILED" } }
  );
  logger.info("[payment] payment.failed recorded", { orderId, paymentId: payment.id });
}

/**
 * A Razorpay order that is already paid (found when the customer retries the
 * checkout): settle each captured payment on it through the same decision as
 * the webhook. Best-effort — the webhook remains the main path.
 */
async function reconcilePaidOrder(orderId) {
  const razorpay = getRazorpay();
  if (!razorpay) return [];
  const payments = await razorpay.orders.fetchPayments(orderId);
  const results = [];
  for (const p of payments?.items || []) {
    if (p.status !== "captured") continue;
    results.push(await applyCapturedPayment(p));
  }
  return results;
}

/**
 * Customer verify (booking, guest add-on, estimate): bind the order to this
 * booking, check the checkout signature, then confirm with Razorpay that the
 * money is CAPTURED before anything is marked paid.
 *
 * @returns {Promise<{ kind: "bad_order"|"not_configured"|"bad_signature"|
 *   "pending"|"failed"|"refunded"|"mismatch"|"applied", outcome?, reason? }>}
 */
async function confirmCheckoutPayment({ booking, purpose, razorpay_order_id, razorpay_payment_id, razorpay_signature }) {
  // Order binding: the order must be one we created for THIS booking (any of
  // its orders, not only the newest — a retried checkout may pay an older one).
  // Without it a valid signature from a cheaper order could pay this booking.
  const resolved = await resolveOrder(razorpay_order_id);
  if (!resolved || resolved.purpose !== purpose || String(resolved.bookingId) !== String(booking._id)) {
    return { kind: "bad_order" };
  }

  if (!process.env.RAZORPAY_KEY_SECRET) return { kind: "not_configured" };
  if (!isCheckoutSignatureValid(razorpay_order_id, razorpay_payment_id, razorpay_signature)) {
    return { kind: "bad_signature" };
  }

  const razorpay = getRazorpay();
  if (!razorpay) return { kind: "not_configured" };

  let fetched;
  try {
    fetched = await fetchPaymentState(razorpay, razorpay_payment_id, { orderId: razorpay_order_id });
  } catch (err) {
    // Razorpay unreachable: nothing is marked paid; the payment.captured webhook
    // settles it once the money is in.
    logger.warn("[payment] could not confirm capture with Razorpay — leaving it to the webhook", {
      bookingId: String(booking._id),
      paymentId: razorpay_payment_id,
      error: err?.error?.description || err?.message,
    });
    return { kind: "pending" };
  }

  if (fetched.state !== "captured") return { kind: fetched.state };

  const applied = await applyCapturedPayment(fetched.payment, { signature: razorpay_signature });
  return { kind: "applied", ...applied };
}

/**
 * HTTP reply for a confirmCheckoutPayment result (guest add-on and estimate
 * verify; the main booking verify has its own wording). Every app treats any
 * 2xx as paid, so "pending" is a 202 success the webhook settles shortly.
 * Side effects for a bad signature are the caller's.
 */
function checkoutReply(result, { bookingId, inactiveMessage }) {
  switch (result.kind) {
    case "bad_order":
    case "mismatch":
      return { status: 400, body: { success: false, message: "Payment does not match this booking" } };
    case "not_configured":
      return { status: 500, body: { success: false, message: "Payment gateway not configured" } };
    case "bad_signature":
      return { status: 400, body: { success: false, message: "Invalid payment signature" } };
    case "pending":
      return {
        status: 202,
        body: {
          success: true,
          pending: true,
          message: "Payment received. We're confirming it with your bank — this will update in a moment.",
          bookingId,
        },
      };
    case "failed":
      return {
        status: 400,
        body: { success: false, message: "Payment was not completed. Any amount debited will be returned by your bank." },
      };
    case "refunded":
      return { status: 409, body: { success: false, message: "This payment has already been refunded." } };
    default:
      break;
  }
  if (result.outcome === "refund") {
    return { status: 409, body: { success: false, message: inactiveMessage } };
  }
  if (result.outcome === "unmatched" || result.outcome === "unknown_order") {
    return {
      status: 409,
      body: { success: false, message: "We couldn't apply this payment. It will be refunded in full." },
    };
  }
  return { status: 200, body: { success: true, message: "Payment verified", bookingId } };
}

/* =====================================================
   REFUNDS FOR UNMATCHED PAYMENTS
   Duplicate / mismatched captures recorded on PaymentOrder are paid back in
   full. Same safety as autoRefund.service: claim first, count refunds already
   on Razorpay and send only the shortfall, AUTO_REFUND_DISABLED switches it off.
===================================================== */
function refundsDisabled() {
  return String(process.env.AUTO_REFUND_DISABLED || "").toLowerCase() === "true";
}

async function refundUnmatchedPayment(paymentOrderId) {
  const razorpay = getRazorpay();
  if (!razorpay || refundsDisabled()) return { status: "skipped" };
  const now = new Date();
  const claimed = await PaymentOrder.findOneAndUpdate(
    {
      _id: paymentOrderId,
      refundStatus: "PENDING",
      paymentId: { $nin: [null, ""] },
      refundAttempts: { $lt: MAX_REFUND_ATTEMPTS },
      $or: [{ refundProcessingAt: null }, { refundProcessingAt: { $lt: new Date(now.getTime() - LEASE_MS) } }],
    },
    { $set: { refundProcessingAt: now }, $inc: { refundAttempts: 1 } },
    { new: true }
  ).lean();
  if (!claimed) return { status: "skipped" };

  try {
    const payment = await razorpay.payments.fetch(claimed.paymentId);
    if (!["captured", "refunded"].includes(payment?.status)) {
      throw new Error(`Razorpay payment ${claimed.paymentId} is ${payment?.status || "unknown"}, not captured`);
    }
    const existing = await razorpay.payments.fetchMultipleRefund(claimed.paymentId, { count: 100 });
    const items = (existing?.items || []).filter((r) => r.status !== "failed");
    const alreadyPaise = items.reduce((sum, r) => sum + Number(r.amount || 0), 0);
    const sendPaise = Number(payment.amount || 0) - alreadyPaise;

    let refundId = items[items.length - 1]?.id || null;
    if (sendPaise > 0) {
      const created = await razorpay.payments.refund(claimed.paymentId, {
        amount: sendPaise,
        speed: "normal",
        receipt: `po_${claimed._id}_${claimed.refundAttempts}`.slice(0, 40),
        notes: { bookingId: String(claimed.bookingId), source: "unmatched_payment", reason: claimed.unmatchedReason },
      });
      refundId = created?.id || refundId;
    }

    await PaymentOrder.updateOne(
      { _id: claimed._id },
      { $set: { refundStatus: "PROCESSED", refundId, refundProcessingAt: null, refundLastError: null } }
    );
    logger.info("[payment] unmatched payment refunded", {
      paymentId: claimed.paymentId,
      bookingId: String(claimed.bookingId),
      refundId,
      sendPaise,
    });
    return { status: "processed", refundId };
  } catch (err) {
    const message = err?.error?.description || err?.message || "Razorpay refund failed";
    await PaymentOrder.updateOne(
      { _id: claimed._id },
      { $set: { refundProcessingAt: null, refundLastError: String(message).slice(0, 300) } }
    );
    logger.error("[payment] unmatched payment refund failed — will retry or needs a person", {
      paymentId: claimed.paymentId,
      bookingId: String(claimed.bookingId),
      attempt: claimed.refundAttempts,
      error: message,
    });
    return { status: "failed", error: message };
  }
}

async function sweepUnmatchedPaymentRefunds() {
  if (refundsDisabled() || !getRazorpay()) return;
  const rows = await PaymentOrder.find({
    refundStatus: "PENDING",
    paymentId: { $nin: [null, ""] },
    refundAttempts: { $lt: MAX_REFUND_ATTEMPTS },
  })
    .select("_id")
    .sort({ updatedAt: 1 })
    .limit(25)
    .lean();
  for (const row of rows) {
    await refundUnmatchedPayment(row._id);
  }
  const stuck = await PaymentOrder.countDocuments({
    refundStatus: "PENDING",
    refundAttempts: { $gte: MAX_REFUND_ATTEMPTS },
  });
  if (stuck > 0) {
    logger.error("[payment] unmatched payment refunds need manual handling (payment_orders, refundStatus PENDING)", {
      count: stuck,
    });
  }
}

module.exports = {
  applyCapturedPayment,
  applyFailedPayment,
  checkoutReply,
  confirmCheckoutPayment,
  reconcilePaidOrder,
  refundUnmatchedPayment,
  sweepUnmatchedPaymentRefunds,
};
