// Evaluate per worker, including team members who finish early.
function visitDetailsAllowed(booking, status = booking.status, now = Date.now()) {
  if (["ON_THE_WAY", "ARRIVED", "IN_PROGRESS"].includes(status)) return true;
  if (!["CONFIRMED", "PARTNER_ACCEPTED"].includes(status) || !booking.scheduledStartAt) return false;
  return Math.abs(new Date(booking.scheduledStartAt).getTime() - now) <= 2 * 60 * 60 * 1000;
}
module.exports = { visitDetailsAllowed };
