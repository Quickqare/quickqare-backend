// The reasons a customer picks from when cancelling, until an admin edits the
// list (Admin → Cancellations). "Other" lets them say something else.
const DEFAULT_CUSTOMER_CANCEL_REASONS = Object.freeze([
  "Change of plans",
  "Booked by mistake",
  "Found another provider",
  "Need a different date or time",
  "Wrong address or details",
  "Taking too long to confirm",
  "Other",
]);

module.exports = { DEFAULT_CUSTOMER_CANCEL_REASONS };
