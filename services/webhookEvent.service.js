const WebhookEvent = require("../models/WebhookEvent");
const logger = require("../utils/logger");

/*
 * Durable Razorpay webhook processing (see models/WebhookEvent).
 *
 *   storeWebhookEvent   — write the verified event; throws if the database is
 *                         unavailable so the controller answers 500 and
 *                         Razorpay redelivers. A redelivery of a stored event
 *                         (same event id) is recognised, not stored twice.
 *   processWebhookEvent — claim + apply one event. Exactly one worker holds an
 *                         event at a time (lease); success → PROCESSED, error →
 *                         FAILED with backoff, after MAX_ATTEMPTS → DEAD.
 *   retryWebhookEvents  — cron: picks up events that were stored but never
 *                         applied (crash right after the reply), failed ones
 *                         whose backoff has passed, and abandoned leases.
 *
 * Every handler is idempotent (guarded writes keyed on the payment/refund), so
 * applying an event again after a partial run is safe.
 */

const MAX_ATTEMPTS = 10;
const LEASE_MS = 2 * 60 * 1000;
const RETRY_BASE_MS = 60 * 1000;
const RETRY_MAX_MS = 6 * 60 * 60 * 1000;
// A freshly stored event is applied inline by the request; the cron leaves it
// alone this long so the two don't race for it.
const FRESH_GRACE_MS = 30 * 1000;

async function storeWebhookEvent({ eventId, eventType, body }) {
  try {
    await WebhookEvent.create({ eventId, eventType, body });
    return { duplicate: false };
  } catch (err) {
    if (err?.code === 11000) return { duplicate: true };
    throw err;
  }
}

// The actual effect of each Razorpay event type.
async function dispatchEvent(event) {
  const type = event?.event;
  const paymentEntity = event?.payload?.payment?.entity;
  const refundEntity = event?.payload?.refund?.entity;

  if (type === "payment.captured" && paymentEntity) {
    const { applyCapturedPayment } = require("./paymentCapture.service");
    const result = await applyCapturedPayment(paymentEntity);
    logger.info("[rzp-webhook] payment.captured applied", {
      orderId: paymentEntity.order_id,
      paymentId: paymentEntity.id,
      outcome: result?.outcome,
      reason: result?.reason,
    });
    return;
  }
  if (type === "payment.failed" && paymentEntity) {
    const { applyFailedPayment } = require("./paymentCapture.service");
    await applyFailedPayment(paymentEntity);
    return;
  }
  if ((type === "refund.processed" || type === "refund.failed") && refundEntity) {
    const { handleRefundWebhook } = require("./autoRefund.service");
    await handleRefundWebhook(type, refundEntity);
  }
  // Other events are stored and acknowledged, nothing to apply.
}

async function processWebhookEvent(eventId) {
  const now = new Date();
  const claimed = await WebhookEvent.findOneAndUpdate(
    {
      eventId,
      $or: [
        {
          status: { $in: ["RECEIVED", "FAILED"] },
          $or: [{ nextAttemptAt: null }, { nextAttemptAt: { $lte: now } }],
        },
        { status: "PROCESSING", processingAt: { $lt: new Date(now.getTime() - LEASE_MS) } },
      ],
    },
    { $set: { status: "PROCESSING", processingAt: now }, $inc: { attempts: 1 } },
    { new: true }
  ).lean();
  if (!claimed) return { status: "skipped" };

  try {
    await dispatchEvent(JSON.parse(claimed.body));
    await WebhookEvent.updateOne(
      { _id: claimed._id, status: "PROCESSING" },
      { $set: { status: "PROCESSED", processedAt: new Date(), processingAt: null, lastError: null } }
    );
    return { status: "processed" };
  } catch (err) {
    const dead = claimed.attempts >= MAX_ATTEMPTS;
    const delay = Math.min(RETRY_BASE_MS * 2 ** Math.max(0, claimed.attempts - 1), RETRY_MAX_MS);
    await WebhookEvent.updateOne(
      { _id: claimed._id },
      {
        $set: {
          status: dead ? "DEAD" : "FAILED",
          processingAt: null,
          nextAttemptAt: dead ? null : new Date(Date.now() + delay),
          lastError: String(err?.message || err).slice(0, 500),
        },
      }
    ).catch(() => {});
    logger.error(
      dead
        ? "[rzp-webhook] event gave up after max attempts — needs manual handling"
        : "[rzp-webhook] event processing failed — will retry",
      {
        tag: dead ? "WEBHOOK_EVENT_DEAD" : "WEBHOOK_EVENT_RETRY",
        eventId,
        eventType: claimed.eventType,
        attempt: claimed.attempts,
        error: err?.message,
      }
    );
    return { status: dead ? "dead" : "failed", error: err?.message };
  }
}

async function retryWebhookEvents({ limit = 50 } = {}) {
  const now = Date.now();
  const due = await WebhookEvent.find({
    $or: [
      { status: "RECEIVED", createdAt: { $lt: new Date(now - FRESH_GRACE_MS) } },
      { status: "FAILED", nextAttemptAt: { $lte: new Date(now) } },
      { status: "PROCESSING", processingAt: { $lt: new Date(now - LEASE_MS) } },
    ],
  })
    .select("eventId")
    .sort({ createdAt: 1 })
    .limit(limit)
    .lean();

  for (const row of due) {
    await processWebhookEvent(row.eventId);
  }

  const dead = await WebhookEvent.countDocuments({ status: "DEAD" });
  if (dead > 0) {
    logger.error("[rzp-webhook] webhook events need manual handling (webhook_events, status DEAD)", { count: dead });
  }
  return { retried: due.length };
}

module.exports = {
  storeWebhookEvent,
  processWebhookEvent,
  retryWebhookEvents,
  dispatchEvent,
  MAX_ATTEMPTS,
};
