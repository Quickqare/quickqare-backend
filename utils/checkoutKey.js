const crypto = require("crypto");

/*
 * Identity of one checkout: the same customer asking for the same cart, slot,
 * address, coupon and credits choice. Two requests with the same key are the
 * same purchase — a double tap, a retry after a dropped connection, or the same
 * cart submitted from a second device — and must end up as ONE booking.
 *
 * Derived only from what the client sends, so existing app builds need no
 * change. A client may also send an `Idempotency-Key` header; it is mixed in so
 * deliberately separate attempts can still be told apart.
 */
const FIELDS = [
  "services",
  "serviceId",
  "serviceCategory",
  "scheduledDate",
  "scheduledTime",
  "pincode",
  "address",
  "houseDetails",
  "landmark",
  "couponCode",
  "receiverName",
  "receiverPhone",
];

// Stable JSON: object keys sorted, arrays of line items sorted, so field or
// line-item order cannot change the key.
function canonical(value) {
  if (Array.isArray(value)) {
    return value.map(canonical).map((v) => JSON.stringify(v)).sort();
  }
  if (value && typeof value === "object") {
    const out = {};
    for (const k of Object.keys(value).sort()) {
      if (value[k] !== undefined && value[k] !== null && value[k] !== "") out[k] = canonical(value[k]);
    }
    return out;
  }
  if (typeof value === "string") return value.trim();
  return value;
}

function buildCheckoutKey(userId, body = {}, clientKey = "") {
  const picked = {};
  for (const f of FIELDS) picked[f] = body[f];
  picked.useCredits = body.useCredits === true;
  const digest = crypto
    .createHash("sha256")
    .update(JSON.stringify(canonical(picked)))
    .update("|")
    .update(String(clientKey || "").slice(0, 128))
    .digest("hex")
    .slice(0, 40);
  return `${userId}:${digest}`;
}

module.exports = { buildCheckoutKey };
