const crypto = require("crypto");
const Booking = require("../models/Booking");
const PaymentOrder = require("../models/PaymentOrder");
const logger = require("../utils/logger");

/*
 * Talking to Razorpay about orders and payments.
 *
 *  - openOrder: hands back the booking's open order when Razorpay still takes
 *    payment on it (same amount), so a retried checkout does not create a second
 *    order; every order created is recorded in PaymentOrder.
 *  - resolveOrder: which booking + purpose + amount an order id belongs to, for
 *    every order of a booking (not just its newest one).
 *  - fetchPaymentState: asks Razorpay whether a payment is really CAPTURED. A
 *    valid checkout signature only proves the payment was authorized against our
 *    order; money is ours only once it is captured.
 */

const toPaise = (inr) => Math.round(Number(inr || 0) * 100);

function getRazorpay() {
  if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) return null;
  const Razorpay = require("razorpay");
  return new Razorpay({
    key_id: process.env.RAZORPAY_KEY_ID,
    key_secret: process.env.RAZORPAY_KEY_SECRET,
  });
}

// Checkout signature: HMAC-SHA256(order_id|payment_id) with the key secret.
// Compared in constant time; a wrong-length signature is simply invalid.
function isCheckoutSignatureValid(orderId, paymentId, signature) {
  const secret = process.env.RAZORPAY_KEY_SECRET;
  if (!secret) return false;
  const expected = Buffer.from(
    crypto.createHmac("sha256", secret).update(`${orderId}|${paymentId}`).digest("hex")
  );
  const provided = Buffer.from(String(signature || ""));
  return expected.length === provided.length && crypto.timingSafeEqual(expected, provided);
}

async function recordOrder({ order, bookingId, purpose }) {
  await PaymentOrder.updateOne(
    { orderId: order.id },
    {
      $setOnInsert: {
        orderId: order.id,
        bookingId,
        purpose,
        amountPaise: Number(order.amount),
        currency: order.currency || "INR",
      },
    },
    { upsert: true }
  );
}

/**
 * Open (or reuse) a Razorpay order for one booking payment.
 * @returns {Promise<{ order?: object, reused?: boolean, paidOrder?: object }>}
 *   paidOrder — the booking's current order has already been paid: the caller
 *   must settle that payment instead of charging the customer again.
 */
async function openOrder({ razorpay, bookingId, purpose, currentOrderId, amountPaise, receipt }) {
  if (currentOrderId) {
    let existing = null;
    try {
      existing = await razorpay.orders.fetch(currentOrderId);
    } catch (err) {
      // Can't see the old order — fall through to a new one. Captures on the old
      // order still map to this booking through PaymentOrder / the legacy field.
      logger.warn("[razorpay] could not fetch existing order — creating a new one", {
        orderId: currentOrderId,
        error: err?.error?.description || err?.message,
      });
    }
    if (existing?.status === "paid") {
      return { paidOrder: existing };
    }
    if (
      existing &&
      ["created", "attempted"].includes(existing.status) &&
      Number(existing.amount) === amountPaise &&
      (existing.currency || "INR") === "INR"
    ) {
      // An order made before PaymentOrder existed gets its record now.
      await recordOrder({ order: existing, bookingId, purpose });
      return { order: existing, reused: true };
    }
  }

  const order = await razorpay.orders.create({
    amount: amountPaise,
    currency: "INR",
    receipt,
  });
  await recordOrder({ order, bookingId, purpose });
  return { order, reused: false };
}

/**
 * Which booking payment an order id belongs to.
 * @returns {Promise<null | { orderId, purpose: "booking"|"estimate", bookingId, amountPaise }>}
 */
async function resolveOrder(orderId) {
  if (!orderId) return null;
  const rec = await PaymentOrder.findOne({ orderId: String(orderId) }).lean();
  if (rec) {
    return { orderId: rec.orderId, purpose: rec.purpose, bookingId: rec.bookingId, amountPaise: rec.amountPaise };
  }
  // Orders created before PaymentOrder existed: only the booking's newest
  // order id is on record, and its amount is the booking's own.
  const booking = await Booking.findOne({ "payment.razorpay_order_id": String(orderId) })
    .select("_id totalAmount")
    .lean();
  if (booking) {
    return { orderId: String(orderId), purpose: "booking", bookingId: booking._id, amountPaise: toPaise(booking.totalAmount) };
  }
  const estimate = await Booking.findOne({ "estimatePayment.razorpay_order_id": String(orderId) })
    .select("_id estimatePayment.totalAmount")
    .lean();
  if (estimate) {
    return {
      orderId: String(orderId),
      purpose: "estimate",
      bookingId: estimate._id,
      amountPaise: toPaise(estimate.estimatePayment?.totalAmount),
    };
  }
  return null;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function classifyPayment(payment, orderId) {
  if (!payment || String(payment.order_id) !== String(orderId)) return "mismatch";
  switch (payment.status) {
    case "captured":
      return "captured";
    case "refunded":
      return "refunded";
    case "failed":
      return "failed";
    default:
      // created / authorized: the money is not ours yet.
      return "pending";
  }
}

/**
 * Ask Razorpay what state a payment is in. With auto-capture on, an authorized
 * payment is normally captured within seconds, so a pending answer is re-checked
 * a couple of times before giving up (the payment.captured webhook settles it
 * later in that case).
 *
 * @returns {Promise<{ state: "captured"|"pending"|"failed"|"refunded"|"mismatch", payment: object }>}
 */
async function fetchPaymentState(razorpay, paymentId, { orderId }) {
  const polls = Math.max(1, Number(process.env.PAYMENT_CAPTURE_POLLS ?? 3));
  const waitMs = Math.max(0, Number(process.env.PAYMENT_CAPTURE_POLL_MS ?? 1500));
  let payment = null;
  let state = "pending";
  for (let i = 0; i < polls; i += 1) {
    payment = await razorpay.payments.fetch(paymentId);
    state = classifyPayment(payment, orderId);
    if (state !== "pending") break;
    if (i < polls - 1 && waitMs > 0) await sleep(waitMs);
  }
  return { state, payment };
}

module.exports = {
  toPaise,
  getRazorpay,
  isCheckoutSignatureValid,
  openOrder,
  recordOrder,
  resolveOrder,
  fetchPaymentState,
};
