const Booking = require("../../models/Booking");
const Complaint = require("../../models/Complaint");
const Monitor = require("../models/OperationsMonitor");
const { PERMISSIONS } = require("../constants/permissions");
const { MAX_ATTEMPTS } = require("../../services/autoRefund.service");

const { REFUND_LEASE_MS } = require("./refund.service");

const INTERVAL = 5 * 60000;
const HOUR = 3600000;
const rules = [
  {
    key: "assignment", permission: PERMISSIONS.BOOKINGS_ASSIGN, model: Booking,
    title: "Partner needed", description: "Paid, unassigned visits due within an hour or overdue",
    time: "scheduledStartAt",
    match: (now) => ({
      status: { $in: ["NO_PARTNER_AVAILABLE", "PENDING_ASSIGNMENT", "QUEUED", "SEARCHING", "NEEDS_RESCHEDULING"] },
      "payment.status": "PAID", partner: null,
      scheduledStartAt: { $type: "date", $lte: new Date(+now + HOUR) },
    }),
  },
  {
    key: "complaints", permission: PERMISSIONS.COMPLAINTS_VIEW, model: Complaint,
    title: "Aging complaints", description: "Unresolved for at least 24 hours",
    time: "createdAt",
    match: (now) => ({
      status: { $in: ["SUBMITTED", "UNDER_REVIEW", "IN_PROGRESS"] },
      createdAt: { $lte: new Date(+now - 24 * HOUR) },
    }),
  },
  {
    key: "refunds", permission: PERMISSIONS.PAYMENTS_REFUND, model: Booking,
    title: "Refunds to review", description: "Pending refunds out of automatic retries",
    time: "createdAt",
    match: (now) => ({
      refundStatus: "PENDING", refundAttempts: { $gte: MAX_ATTEMPTS },
      $or: [{ refundProcessingAt: null }, { refundProcessingAt: { $lt: new Date(+now - REFUND_LEASE_MS) } }],
      $expr: { $gt: ["$refundAmount", { $ifNull: ["$refundedAmount", 0] }] },
    }),
  },
];

async function scan(rule, now) {
  const [result] = await rule.model.aggregate([
    { $match: rule.match(now) },
    { $project: { at: "$" + rule.time, reference: "$bookingNumber" } },
    { $facet: {
      total: [{ $count: "count" }],
      items: [
        { $sort: { at: 1, _id: 1 } }, { $limit: 5 },
        { $project: { _id: 0, id: { $toString: "$_id" }, at: 1, reference: 1 } },
      ],
    } },
  ]).option({ maxTimeMS: 10000 });
  const count = result.total[0]?.count ?? 0;
  // Compare with the last committed state inside Mongo. Concurrent workers
  // cannot duplicate a transition or replace a newer check with an older one.
  const history = { $ifNull: ["$changes", []] };
  const wasOpen = { $gt: [{ $ifNull: ["$count", 0] }, 0] };
  const update = [{ $set: {
    checkedAt: now, count, items: { $literal: result.items },
    openedAt: count ? { $ifNull: ["$openedAt", now] } : null,
    changes: { $cond: [
      { $eq: [wasOpen, count > 0] }, history,
      { $slice: [{ $concatArrays: [[{ at: now, count }], history] }, 20] },
    ] },
  } }];
  try {
    await Monitor.updateOne({ _id: rule.key, $or: [{ checkedAt: { $lt: now } }, { checkedAt: null }] },
      update, { upsert: true });
  } catch (error) {
    if (error.code !== 11000) throw error;
    // Concurrent first insert, or an already newer snapshot.
    await Monitor.updateOne({ _id: rule.key, checkedAt: { $lt: now } }, update);
  }
}

async function scanOperations(now = new Date()) {
  const results = await Promise.allSettled(rules.map((rule) => scan(rule, now)));
  const failed = rules.filter((_, i) => results[i].status === "rejected");
  if (failed.length) throw new Error("Operations checks failed for " + failed.map((r) => r.key).join(", "));
}

async function readMonitor(permissions, now = new Date()) {
  const allowed = rules.filter((r) => permissions.includes(r.permission));
  const snapshots = await Monitor.find({ _id: { $in: allowed.map((r) => r.key) } }).lean();
  return {
    asOf: now, intervalMinutes: INTERVAL / 60000,
    queues: allowed.map(({ key, title, description }) => {
      const doc = snapshots.find((s) => s._id === key);
      return {
        key, title, description, checkedAt: doc?.checkedAt ?? null, openedAt: doc?.openedAt ?? null,
        stale: !doc || now - doc.checkedAt > 2 * INTERVAL, count: doc?.count ?? null,
        items: doc?.items ?? [], changes: doc?.changes ?? [],
      };
    }),
  };
}

module.exports = { INTERVAL, scanOperations, readMonitor };
