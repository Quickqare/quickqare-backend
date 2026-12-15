const Booking = require("../../models/Booking");
const { TIMEZONE } = require("../utils/reportRange");

const DAY = 86400000;
const sumIf = (condition, value = 1) => ({ $sum: { $cond: [condition, value, 0] } });
const paid = { $eq: ["$payment.status", "PAID"] };
const dayKey = (ms) => new Date(ms + 330 * 60000).toISOString().slice(0, 10);

// Work in paise throughout the rollup. The date is the booking creation
// date, including for cancellations and refunds that happened later.
async function comparePeriods({ startDate, endDate }) {
  const span = +endDate - +startDate + 1;
  if (span > 366 * DAY || span % DAY || (+startDate + 330 * 60000) % DAY) return null;
  const start = +startDate - span;
  const rows = await Booking.aggregate([
    { $match: { createdAt: { $gte: new Date(start), $lte: endDate } } },
    { $group: {
      _id: { $dateToString: { date: "$createdAt", format: "%Y-%m-%d", timezone: TIMEZONE } },
      bookings: { $sum: 1 },
      paid: sumIf(paid),
      completed: sumIf({ $eq: ["$status", "COMPLETED"] }),
      cancelled: sumIf({ $eq: ["$status", "CANCELLED"] }),
      gmv: sumIf(paid, { $round: [{ $multiply: ["$totalAmount", 100] }] }),
      refunded: sumIf(paid, { $round: [{ $multiply: ["$refundedAmount", 100] }] }),
    } },
  ]).option({ maxTimeMS: 15000 });
  const days = new Map(rows.map(({ _id, ...counts }) => [_id, counts]));
  function period(first) {
    const totals = { bookings: 0, paid: 0, completed: 0, cancelled: 0, gmv: 0, refunded: 0 };
    const daily = [];
    for (let ms = first; ms < first + span; ms += DAY) {
      const date = dayKey(ms);
      const row = days.get(date);
      if (row) for (const key of Object.keys(totals)) totals[key] += row[key];
      daily.push({ date, ...(row || { bookings: 0, paid: 0, completed: 0, cancelled: 0, gmv: 0, refunded: 0 }) });
    }
    return { start: daily[0].date, end: daily[daily.length - 1].date, totals, daily };
  }
  return { current: period(+startDate), previous: period(start) };
}

module.exports = { comparePeriods };
