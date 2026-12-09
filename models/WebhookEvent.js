const mongoose = require("mongoose");

/*
 * Razorpay webhook deliveries, stored BEFORE we answer Razorpay.
 *
 * The handler used to reply 200 first and only then parse and apply the event,
 * so a restart or a database error right after the reply lost the event for
 * good — Razorpay had been told it was delivered. Now a verified event is
 * written here first (a failed write answers 500 so Razorpay retries), then
 * applied; a failed or interrupted apply is retried by the webhook-event cron
 * (services/webhookEvent.service) until it succeeds or runs out of attempts.
 *
 * eventId is Razorpay's x-razorpay-event-id (the same id on every redelivery of
 * one event), so a redelivery is recognised and never applied twice.
 */
const webhookEventSchema = new mongoose.Schema(
  {
    eventId: { type: String, required: true, unique: true },
    provider: { type: String, default: "razorpay" },
    eventType: { type: String, default: "" },
    // Raw JSON body exactly as verified.
    body: { type: String, required: true },

    status: {
      type: String,
      enum: ["RECEIVED", "PROCESSING", "PROCESSED", "FAILED", "DEAD"],
      default: "RECEIVED",
    },
    attempts: { type: Number, default: 0 },
    processingAt: { type: Date, default: null },
    nextAttemptAt: { type: Date, default: null },
    lastError: { type: String, default: null },
    processedAt: { type: Date, default: null },

    // Rows are kept 90 days for audit, then removed by the TTL index.
    expiresAt: { type: Date, default: () => new Date(Date.now() + 90 * 24 * 60 * 60 * 1000) },
  },
  { timestamps: true }
);

webhookEventSchema.index({ status: 1, nextAttemptAt: 1 });
webhookEventSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

module.exports = mongoose.model("WebhookEvent", webhookEventSchema, "webhook_events");
