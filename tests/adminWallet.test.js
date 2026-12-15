/** Admin: adding customer credits over HTTP — who may, and what is accepted. */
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

const customer = () => User.create({ name: "Asha Roy", phone: "9876500001" });
const add = (amount = 100, note = "Partner arrived late") => ({ direction: "add", amount, note });

test("a SuperAdmin adds credits, and it is logged", async () => {
  const user = await customer();
  const token = await tokenFor("SuperAdmin");

  const res = await api("POST", `/customers/${user._id}/wallet`, token, add());

  expect(res.status).toBe(200);
  expect(res.data.balance).toBe(100);
  expect(res.data.transactions[0]).toMatchObject({ reason: "adjustment", description: "Partner arrived late" });
  expect(await AuditLog.countDocuments({ action: "admin.customers.wallet" })).toBe(1);
});

test.each(["OpsAdmin", "SupportAdmin", "FinanceAdmin"])("%s cannot", async (role) => {
  const user = await customer();
  const res = await api("POST", `/customers/${user._id}/wallet`, await tokenFor(role), add());
  expect(res.status).toBe(403);
});

test("a SuperAdmin sets how much of a bill credits may pay, capped at 90%", async () => {
  const token = await tokenFor("SuperAdmin");
  const save = async (value) => {
    const res = await api("PATCH", "/credits/rules", token, { maxPercentPerBooking: value });
    return res.status === 200 ? res.data.maxPercentPerBooking : res.status;
  };

  expect(await save("35")).toBe(35);
  expect(await save("")).toBe(400); // a cleared box is refused, not read as 0
  expect(await save(150)).toBe(400);
  expect(await save(0)).toBe(0);
});

test("refuses more than ₹500, fractions, and a missing reason", async () => {
  const user = await customer();
  const token = await tokenFor("SuperAdmin");
  for (const body of [add(501), add(0), add(10.5), add(100, "")]) {
    expect((await api("POST", `/customers/${user._id}/wallet`, token, body)).status).toBe(400);
  }
  expect((await api("GET", `/customers/${user._id}/wallet`, token)).data.balance).toBe(0);
});
