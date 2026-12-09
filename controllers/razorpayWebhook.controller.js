const crypto = require("crypto");
const logger = require("../utils/logger");
const { storeWebhookEvent, processWebhookEvent } = require("../services/webhookEvent.service");

/**
 * =====================================================
 * RAZORPAY WEBHOOK  →  POST /api/payment/webhook
 * =====================================================
 * Server-to-server source of truth for payment state. The client-driven
 * /verify endpoint can be lost (app crash, network drop) AFTER Razorpay has
 * already captured the money — leaving a customer charged with no confirmed
 * booking. This webhook reconciles that independently of the client.
 *
 * Order of work — nothing is acknowledged before it is safe:
 *   1. verify the signature over the raw bytes;
 *   2. STORE the event (models/WebhookEvent). If that write fails we answer
 *      500, so Razorpay redelivers — the event can't be lost;
 *   3. answer 200;
 *   4. apply it (services/webhookEvent.service). A failure or a restart here is
 *      retried from the stored copy by the webhook-event cron.
 * Razorpay's x-razorpay-event-id identifies redeliveries, so an event is never
 * applied twice.
 *
 * Mounted with a RAW body parser (see index.js) because signature verification
 * must run over the exact bytes Razorpay sent — express.json() would re-serialize
 * and break the HMAC.
 *
 * Configure in Razorpay Dashboard → Webhooks:
 *   URL:    https://api.quickqare.in/api/payment/webhook
 *   Secret: RAZORPAY_WEBHOOK_SECRET (env)
 *   Events: payment.captured, payment.failed, refund.processed, refund.failed
 */
exports.handleRazorpayWebhook = async (req, res) => {
  const secret = process.env.RAZORPAY_WEBHOOK_SECRET;
  if (!secret) {
    logger.error("[rzp-webhook] RAZORPAY_WEBHOOK_SECRET not configured");
    // 500 so Razorpay retries once we've configured the secret.
    return res.status(500).json({ success: false });
  }

  const signature = req.headers["x-razorpay-signature"];
  if (!signature) {
    return res.status(400).json({ success: false, message: "Missing signature" });
  }

  // req.body is a Buffer here (raw parser). Verify over the exact bytes.
  const rawBody = Buffer.isBuffer(req.body) ? req.body : Buffer.from(req.body || "");
  const expectedSignature = crypto.createHmac("sha256", secret).update(rawBody).digest("hex");

  // timingSafeEqual guards against signature-comparison timing attacks.
  const sigBuf = Buffer.from(String(signature));
  const expBuf = Buffer.from(expectedSignature);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    logger.warn("[rzp-webhook] Invalid signature — rejected");
    return res.status(400).json({ success: false, message: "Invalid signature" });
  }

  const bodyText = rawBody.toString("utf8");
  let event;
  try {
    event = JSON.parse(bodyText);
  } catch (parseErr) {
    // Signed by Razorpay yet not JSON — redelivering the same bytes can't help.
    logger.error("[rzp-webhook] Body parse failed", { error: parseErr.message });
    return res.status(400).json({ success: false, message: "Invalid body" });
  }

  const eventId =
    String(req.headers["x-razorpay-event-id"] || "").trim() ||
    `sha256:${crypto.createHash("sha256").update(rawBody).digest("hex")}`;

  // Store BEFORE acknowledging (see header comment).
  try {
    await storeWebhookEvent({ eventId, eventType: String(event?.event || ""), body: bodyText });
  } catch (storeErr) {
    logger.error("[rzp-webhook] could not store event — asking Razorpay to retry", {
      eventId,
      error: storeErr.message,
    });
    return res.status(500).json({ success: false });
  }

  res.json({ success: true });

  // Apply now; a failure here is retried by the cron from the stored copy.
  try {
    await processWebhookEvent(eventId);
  } catch (error) {
    logger.error("[rzp-webhook] processing error — will be retried", {
      eventId,
      error: error.message,
      stack: error.stack,
    });
  }
};
