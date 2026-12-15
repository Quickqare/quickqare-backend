const { fail } = require("./response");

const TIMEZONE = "Asia/Kolkata";
const DAY = 86400000;
const IST = 330 * 60000;
const dateKey = (date) => new Date(+date + IST).toISOString().slice(0, 10);
const created = { date: "$createdAt", timezone: TIMEZONE };
const dailyId = { y: { $year: created }, m: { $month: created }, d: { $dayOfMonth: created } };

// Bare calendar dates are Kolkata days. Preserve the exact instants of clients
// sending ISO timestamps with an explicit offset or Z. No server-local parsing.
function boundary(raw, end = false, datesOnly = false) {
  if (typeof raw !== "string") return null;
  const day = raw.slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const midnight = Date.parse(day + "T00:00:00+05:30");
  if (!Number.isFinite(midnight) || dateKey(midnight) !== day) return null;
  if (day === raw) return new Date(midnight + (end ? DAY - 1 : 0));
  if (datesOnly || !/^T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,3})?)?(Z|[+-]\d\d:\d\d)$/.test(raw.slice(10))) return null;
  return Number.isFinite(Date.parse(raw)) ? new Date(raw) : null;
}

function reportRange(query, fallback = "30d", now = new Date()) {
  if (query.start !== undefined || query.end !== undefined) {
    const startDate = boundary(query.start);
    const endDate = boundary(query.end, true);
    return startDate && endDate && startDate <= endDate ? { startDate, endDate } : null;
  }
  const key = dateKey(now);
  const today = +boundary(key);
  let end = today + DAY - 1;
  let start = today;
  const preset = query.range || fallback;
  switch (preset) {
    case "today": break;
    case "yesterday": start -= DAY; end -= DAY; break;
    case "month": start = +boundary(key.slice(0, 7) + "-01"); break;
    case "year": start = +boundary(key.slice(0, 4) + "-01-01"); break;
    default: {
      if (!/^\d+d?$/.test(String(preset))) return null;
      const days = Math.min(Math.max(parseInt(preset, 10), 1), 365);
      start -= (days - 1) * DAY;
    }
  }
  return { startDate: new Date(start), endDate: new Date(end) };
}

function requireRange(fallback) {
  return (req, res, next) => {
    const preset = typeof fallback === "function" ? fallback(req) : fallback;
    const range = reportRange(req.query, preset);
    if (!range) return fail(res, 400, "VALIDATION_ERROR", "Select a valid start and end date in order", null, { requestId: req.requestId });
    req.reportRange = range;
    return next();
  };
}

module.exports = { TIMEZONE, dailyId, boundary, reportRange, requireRange };
