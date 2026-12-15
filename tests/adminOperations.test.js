process.env.ADMIN_JWT_ACCESS_SECRET = "test-ops-report";
jest.mock("../services/pushNotification.service", () => ({ notifyPartner: jest.fn() }));
require("../models/User");
const express = require("express");
const jwt = require("jsonwebtoken");
const AdminUser = require("../admin/models/AdminUser");
const AdminSession = require("../admin/models/AdminSession");
const Booking = require("../models/Booking");
const Complaint = require("../models/Complaint");
const Monitor = require("../admin/models/OperationsMonitor");
const { scanOperations, readMonitor, INTERVAL } = require("../admin/services/operationsMonitor");
const { MAX_ATTEMPTS } = require("../services/autoRefund.service");

let server;
beforeAll(async () => {
  const app = express();
  app.use("/payments", require("../admin/routes/v1/payments.routes"));
  app.use(require("../admin/routes/v1/analytics.routes"));
  await new Promise(resolve => { server = app.listen(0, "127.0.0.1", resolve); });
});
afterAll(() => new Promise(resolve => server.close(resolve)));

async function get(path, role = "SuperAdmin") {
  const admin = await AdminUser.create({
    name: role, email: role + "@example.invalid", passwordHash: "test-only", role, isActive: true,
  });
  const session = await AdminSession.create({
    adminUserId: admin._id, refreshExpiresAt: new Date(Date.now() + 3600000),
  });
  const token = jwt.sign({ type: "access", sub: String(admin._id), role, sid: String(session._id) },
    process.env.ADMIN_JWT_ACCESS_SECRET, { expiresIn: 3600 });
  const res = await fetch("http://127.0.0.1:" + server.address().port + path, {
    headers: { Authorization: "Bearer " + token },
  });
  return { status: res.status, ...(await res.json()) };
}
const now = new Date("2026-12-12T07:00:00Z");
const at = ms => new Date(+now + ms);
const paid = { payment: { status: "PAID" }, totalAmount: 442.5 };
const due = { ...paid, status: "SEARCHING", scheduledStartAt: at(3600000) };

test("compares adjacent IST days, preserves paise, includes zero days and excludes unpaid amounts", async () => {
  await Booking.collection.insertMany([
    { ...paid, createdAt: new Date("2026-11-30T18:29:59.999Z") },
    { ...paid, createdAt: new Date("2026-11-30T18:30Z"), status: "COMPLETED", refundedAmount: 0.11 },
    { ...paid, createdAt: new Date("2026-12-01T18:29:59.999Z"), status: "CANCELLED", refundAmount: 442.5, refundStatus: "PENDING" },
    { createdAt: new Date("2026-12-01T00:00Z"), totalAmount: 200 },
    { ...paid, createdAt: new Date("2026-12-02T18:30Z") },
  ]);
  const result = await get("/comparison?start=2026-12-01&end=2026-12-02");
  expect(result.status).toBe(200);
  const { previous, current } = result.data;
  expect(previous.start).toBe("2026-11-29");
  expect(previous.totals.gmv).toBe(44250);
  expect(current.totals).toEqual({ bookings: 3, paid: 2, completed: 1, cancelled: 1, gmv: 88500, refunded: 11 });
  expect(current.daily[1]).toMatchObject({ date: "2026-12-02", bookings: 0, gmv: 0 });
});
test("rejects partial and excessive periods", async () => {
  expect((await get("/comparison?start=2025-01-01&end=2026-12-31")).status).toBe(400);
  expect((await get("/comparison?start=2026-01-01T00:00:00Z&end=2026-01-02", "OpsAdmin")).status).toBe(400);
});
test("shows unknown before first check, detects stale data, deduplicates and clears transitions", async () => {
  const read = async ms => (await readMonitor(["bookings.assign"], at(ms))).queues[0];
  expect(await read(0)).toMatchObject({ count: null, stale: true });
  await Booking.collection.insertMany([
    ...Array.from({ length: 7 }, (_, i) => ({ ...due, bookingNumber: "QQ" + i, scheduledStartAt: at(i * 600000) })),
    { ...due, scheduledStartAt: at(3600001) }, { ...due, payment: { status: "PENDING" } },
    { ...due, partner: "assigned" }, { ...due, status: "COMPLETED" },
  ]);
  await Promise.all([scanOperations(now), scanOperations(now)]);
  const queue = await read(0);
  expect(queue.count).toBe(7);
  expect(queue.items).toHaveLength(5);
  expect(queue.items[0].reference).toBe("QQ0");
  expect(queue.changes).toHaveLength(1);
  expect((await read(2 * INTERVAL + 1)).stale).toBe(true);
  await Booking.collection.updateMany({}, { $set: { status: "CANCELLED" } });
  await scanOperations(at(INTERVAL));
  await Booking.collection.insertOne({ ...due, bookingNumber: "QQagain" });
  await scanOperations(at(-1));
  expect(await read(INTERVAL)).toMatchObject({ count: 0, openedAt: null });
  await scanOperations(at(2 * INTERVAL));
  expect((await read(2 * INTERVAL)).changes.map(e => e.count)).toEqual([1, 0, 7]);
});
test("routes enforce role-specific checks, outstanding balance and complaint age", async () => {
  const refund = { ...paid, refundStatus: "PENDING", refundAttempts: MAX_ATTEMPTS, refundAmount: 30, refundLastError: "private" };
  await Booking.collection.insertMany([
    refund, { ...refund, refundedAmount: 30 }, { ...refund, refundAttempts: 1 },
    { ...refund, refundProcessingAt: now }, { ...refund, refundProcessingAt: at(-3600000) },
  ]);
  await Complaint.collection.insertMany([
    { status: "SUBMITTED", description: "private", createdAt: at(-86400000) },
    { status: "IN_PROGRESS", createdAt: at(-86399999) }, { status: "CLOSED", createdAt: at(-90000000) },
  ]);
  await scanOperations(now);
  const ops = await get("/monitor", "OpsAdmin");
  expect(ops.data.queues.map(q => [q.key, q.count])).toEqual([["assignment", 0], ["complaints", 1]]);
  const finance = await get("/monitor", "FinanceAdmin");
  expect(finance.data.queues.map(q => [q.key, q.count])).toEqual([["refunds", 2]]);
  expect(JSON.stringify([ops, finance])).not.toContain("private");
  expect((await get("/monitor", "SupportAdmin")).status).toBe(403);
  expect(await Booking.countDocuments({ refundStatus: "PENDING" })).toBe(5);
});
test("one failed rule does not reset its count or prevent the others updating", async () => {
  await Complaint.collection.insertOne({ status: "SUBMITTED", createdAt: at(-86400000) });
  await scanOperations(now);
  const spy = jest.spyOn(Complaint, "aggregate").mockImplementationOnce(() => { throw Error("offline"); });
  try { await expect(scanOperations(at(INTERVAL))).rejects.toThrow("complaints"); }
  finally { spy.mockRestore(); }
  expect(await Monitor.findById("complaints").lean()).toMatchObject({ checkedAt: now, count: 1 });
  expect((await Monitor.findById("assignment")).checkedAt).toEqual(at(INTERVAL));
});

test("payments opens only the selected refund and validates the booking filter", async () => {
  const { insertedIds } = await Booking.collection.insertMany([1, 2].map(i => ({
    bookingNumber: "QQ" + i, refundStatus: "PENDING", refundAmount: i * 100,
  })));
  const result = await get("/payments/refunds?bookingId=" + insertedIds[1], "FinanceAdmin");
  expect(result.data).toHaveLength(1);
  expect(result.data[0].bookingId).toBe(String(insertedIds[1]));
  expect((await get("/payments/refunds?bookingId=invalid")).status).toBe(400);
});
