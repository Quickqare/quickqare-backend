// Apply before signing images. Only customer-facing lean copies are modified.
function limitVisitDetails(booking, buildDateTime, now = Date.now()) {
  if (!booking) return;
  const active = ["ON_THE_WAY", "ARRIVED", "IN_PROGRESS"].includes(booking.status);
  const assigned = ["ASSIGNED", "CONFIRMED", "PARTNER_ACCEPTED"].includes(booking.status);
  const text = [booking.serviceCategory, ...(booking.services || []).flatMap(s => [s?.name, s?.category])]
    .join(" ");
  const hours = /mehendi|mehndi/i.test(text) ? 24 : 2;
  let withinWindow = false;
  if (assigned) {
    try {
      const date = booking.scheduledStartAt || buildDateTime(booking.scheduledDate, booking.scheduledTime);
      const start = date ? new Date(date).getTime() : NaN;
      withinWindow = Number.isFinite(start) && start - now <= hours * 3600000;
    } catch { /* Unknown schedule. Keep contact details private. */ }
  }
  if (!(active || withinWindow) || booking.status === "IN_PROGRESS") delete booking.serviceStartCode;
  if (active || withinWindow) return;
  if (booking.status === "COMPLETED") {
    for (const p of [booking.partner, ...(booking.additionalPartners || [])]) {
      if (p && typeof p === "object") {
        delete p.phone;
        delete p.selfieUrl;
      }
    }
    return;
  }
  booking.partner = null;
  booking.additionalPartners = [];
}

function recentLogin(req, res, next) {
  const age = Date.now() / 1000 - req.customerIssuedAt;
  if (!Number.isFinite(age) || age < 0 || age > 600) {
    return res.status(403).json({
      success: false, code: "RECENT_LOGIN_REQUIRED",
      message: "Please sign out and sign in again, then confirm deletion within 10 minutes.",
    });
  }
  return next();
}

module.exports = { limitVisitDetails, recentLogin };
