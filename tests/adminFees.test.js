/** Admin: the Fees & Taxes page - default platform fee and GST, per-service rates, 30-day totals. */
Object.assign(process.env, {
  R2_ACCOUNT_ID: "testaccount",
  R2_ACCESS_KEY_ID: "test-access-key",
  R2_SECRET_ACCESS_KEY: "test-secret-key",
  R2_BUCKET_NAME: "test-bucket",
  JWT_SECRET: "test-jwt-secret",
  ADMIN_JWT_ACCESS_SECRET: "test-admin-access-secret",
  ADMIN_JWT_REFRESH_SECRET: "test-admin-refresh-secret",
  RESEND_API_KEY: "re_test",
  // Outside production this fixes the 2FA code and echoes it back as devCode.
  ADMIN_2FA_TEST_CODE: "246810",
});

const express = require("express");
const jwt = require("jsonwebtoken");
const AdminUser = require("../admin/models/AdminUser");
const AdminSession = require("../admin/models/AdminSession");
const AuditLog = require("../admin/models/AuditLog");
const User = require("../models/User");
const { stubTransactions } = require("./helpers/noTransactionSession");

let server;
let base;

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use("/api/v1/admin", require("../admin/routes/v1"));
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/v1/admin`;
});
afterAll(() => new Promise((resolve) => server.close(resolve)));
beforeEach(() => {
  stubTransactions();
});
afterEach(() => jest.restoreAllMocks());

let seq = 0;
async function tokenFor(role) {
  seq += 1;
  const admin = await AdminUser.create({
    name: role,
    email: `wallet${seq}@test.local`,
    passwordHash: await AdminUser.hashPassword("Correct-Horse-1"),
    role,
    isActive: true,
  });
  const session = await AdminSession.create({
    adminUserId: admin._id,
    refreshExpiresAt: new Date(Date.now() + 60 * 60 * 1000),
  });
  return jwt.sign(
    { type: "access", sub: String(admin._id), role, sid: String(session._id) },
    process.env.ADMIN_JWT_ACCESS_SECRET,
    { expiresIn: 3600 }
  );
}

async function api(method, path, token, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
    body: body && JSON.stringify(body),
  });
  return { status: res.status, ...(await res.json()) };
}

const Service = require("../models/service.model");
const Booking = require("../models/Booking");

const saveDefaults = (token, body) => api("PATCH", "/fees/defaults", token, body);

test("a SuperAdmin sets the default platform fee and GST; bad values are refused", async () => {
  const token = await tokenFor("SuperAdmin");

  const ok = await saveDefaults(token, { platformFeePercent: 5, platformFeeFlatInr: 20, taxPercent: 12 });
  expect(ok.status).toBe(200);
  expect(ok.data).toMatchObject({ platformFeePercent: 5, platformFeeFlatInr: 20, taxPercent: 12 });

  for (const body of [
    { taxPercent: "" }, { taxPercent: 101 }, { taxPercent: -1 }, { platformFeePercent: 150 },
    { platformFeeFlatInr: 99999 }, { platformFeePercent: "abc" }, {},
  ]) {
    expect((await saveDefaults(token, body)).status).toBe(400);
  }
  // nothing was changed by the refused ones
  expect((await api("GET", "/fees/overview", token)).data.defaults.taxPercent).toBe(12);
  expect(await AuditLog.countDocuments({ action: "admin.fees.defaults" })).toBeGreaterThanOrEqual(1);
});

test("the old settings save no longer touches pricing", async () => {
  const token = await tokenFor("SuperAdmin");
  await saveDefaults(token, { taxPercent: 18 });
  await api("PATCH", "/settings", token, { pricing: { taxPercent: 5 } });
  expect((await api("GET", "/fees/overview", token)).data.defaults.taxPercent).toBe(18);
});

test("only a SuperAdmin may read or change fees", async () => {
  for (const role of ["OpsAdmin", "SupportAdmin", "FinanceAdmin"]) {
    const token = await tokenFor(role);
    expect((await api("GET", "/fees/overview", token)).status).toBe(403);
    expect((await saveDefaults(token, { taxPercent: 1 })).status).toBe(403);
  }
});

test("the overview lists every service's own rates and last 30 days' totals", async () => {
  const token = await tokenFor("SuperAdmin");
  await Service.collection.insertOne({
    name: "Fee Test Service", isActive: true, taxPercent: 5, platformFeePercent: null, commissionPercent: 25,
    basePriceInr: 500, createdAt: new Date(), updatedAt: new Date(),
  });
  const user = await User.create({ name: "Fee Buyer", phone: `98770${String(10000 + ++seq)}` });
  await Booking.collection.insertMany([
    { user: user._id, payment: { status: "PAID" }, createdAt: new Date(), totalAmount: 1180, platformFeeAmount: 100, gstAmount: 180, refundStatus: "NONE" },
    // half refunded: half its GST is not collected
    { user: user._id, payment: { status: "PAID" }, createdAt: new Date(), totalAmount: 1000, platformFeeAmount: 50, gstAmount: 100, refundStatus: "PROCESSED", refundAmount: 500 },
    // too old, and unpaid: neither counts
    { user: user._id, payment: { status: "PAID" }, createdAt: new Date(Date.now() - 45 * 86400000), totalAmount: 999, platformFeeAmount: 999, gstAmount: 999 },
    { user: user._id, payment: { status: "PENDING" }, createdAt: new Date(), totalAmount: 999, platformFeeAmount: 999, gstAmount: 999 },
  ]);

  const res = await api("GET", "/fees/overview", token);

  expect(res.status).toBe(200);
  expect(res.data.services.find((s) => s.name === "Fee Test Service")).toMatchObject({
    taxPercent: 5, platformFeePercent: null, commissionPercent: 25,
  });
  expect(res.data.last30Days).toMatchObject({ bookings: 2, platformFees: 150, gst: 280, netGst: 230 });
});
