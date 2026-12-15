/** Admin: credits for every customer at once, and the sign-up bonus. */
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

const UserWallet = require("../models/UserWallet");
const UserWalletTransaction = require("../models/UserWalletTransaction");
const AdminSetting = require("../admin/models/AdminSetting");
const { grantSignupBonus } = require("../services/userWallet.service");

beforeAll(async () => {
  await UserWalletTransaction.syncIndexes(); // the once-only guards are unique indexes
});

const phone = () => `98766${String(10000 + ++seq)}`;
const grant = (token, over = {}) =>
  api("POST", "/customers/wallet/grant-all", token, {
    amount: 50,
    note: "Festival gift",
    campaignId: "campaign-0001",
    ...over,
  });
const balanceOf = async (id) => (await UserWallet.findOne({ userId: id }).lean())?.balance || 0;

test("a SuperAdmin gives every active customer credits; blocked and deleted ones get none", async () => {
  const a = await User.create({ name: "A", phone: phone() });
  const b = await User.create({ name: "B", phone: phone() });
  const blocked = await User.create({ name: "C", phone: phone(), status: "BLOCKED" });
  const gone = await User.create({ name: "D", phone: phone(), isDeleted: true });
  const token = await tokenFor("SuperAdmin");

  const res = await grant(token);

  expect(res.status).toBe(200);
  expect(res.data.granted).toBeGreaterThanOrEqual(2);
  expect(await balanceOf(a._id)).toBe(50);
  expect(await balanceOf(b._id)).toBe(50);
  expect(await balanceOf(blocked._id)).toBe(0);
  expect(await balanceOf(gone._id)).toBe(0);
  expect(await AuditLog.countDocuments({ action: "admin.customers.wallet.grantAll" })).toBe(1);
});

test("running the same campaign again pays nobody twice", async () => {
  const a = await User.create({ name: "A", phone: phone() });
  const token = await tokenFor("SuperAdmin");

  await grant(token, { campaignId: "campaign-repeat" });
  const again = await grant(token, { campaignId: "campaign-repeat" });

  expect(again.data.granted).toBe(0);
  expect(again.data.skipped).toBeGreaterThanOrEqual(1);
  expect(await balanceOf(a._id)).toBe(50);

  await grant(token, { campaignId: "campaign-second" }); // a new campaign pays again
  expect(await balanceOf(a._id)).toBe(100);
});

test("only a SuperAdmin may, and the amount and reason are checked", async () => {
  const token = await tokenFor("SuperAdmin");
  expect((await grant(await tokenFor("OpsAdmin"))).status).toBe(403);
  for (const over of [{ amount: 501 }, { amount: 0 }, { amount: 5.5 }, { note: "" }, { campaignId: "x" }]) {
    expect((await grant(token, over)).status).toBe(400);
  }
});

test("the sign-up bonus is set in settings, given once, and does nothing when 0", async () => {
  const token = await tokenFor("SuperAdmin");
  const save = async (value) => {
    const res = await api("PATCH", "/credits/rules", token, { signupBonusAmount: value });
    return res.status === 200 ? res.data.signupBonusAmount : res.status;
  };
  const user = await User.create({ name: "New", phone: phone() });

  expect(await save(0)).toBe(0);
  expect(await grantSignupBonus(user._id)).toBe(0);

  expect(await save("100")).toBe(100);
  expect(await save("")).toBe(400); // a cleared box is refused
  expect(await grantSignupBonus(user._id)).toBe(100);
  expect(await grantSignupBonus(user._id)).toBe(0); // second sign-in: nothing
  expect(await balanceOf(user._id)).toBe(100);
  expect(await save(9999)).toBe(400);
  expect(await save(10.5)).toBe(400);
});

test("the admin picks how long credits last: 1, 3, 6 or 12 months only", async () => {
  const token = await tokenFor("SuperAdmin");
  const save = async (value) => {
    const res = await api("PATCH", "/credits/rules", token, { expiryDays: value });
    return res.status === 200 ? res.data.expiryDays : res.status;
  };

  expect(await save(30)).toBe(30);
  expect(await save(45)).toBe(400); // not one of the four: refused
  expect(await save(180)).toBe(180);

  const user = await User.create({ name: "E", phone: phone() });
  await api("PATCH", "/credits/rules", token, { signupBonusAmount: 10 });
  await grantSignupBonus(user._id);
  const lot = await UserWalletTransaction.findOne({ userId: user._id, reason: "signup_bonus" }).lean();
  const days = Math.round((lot.expiresAt - Date.now()) / 86400000);
  expect(days).toBe(180);
});

test("the credits page overview: rules, totals and recent activity; SuperAdmin only", async () => {
  const token = await tokenFor("SuperAdmin");
  const a = await User.create({ name: "Overview Asha", phone: phone() });
  await api("POST", `/customers/${a._id}/wallet`, token, { direction: "add", amount: 120, note: "Goodwill gift" });

  const res = await api("GET", "/credits/overview", token);

  expect(res.status).toBe(200);
  expect(res.data.rules).toMatchObject({ enabled: true, maxPercentPerBooking: expect.any(Number) });
  expect(res.data.expiryChoices).toEqual([30, 90, 180, 365]);
  expect(res.data.totals.outstanding).toBeGreaterThanOrEqual(120);
  expect(res.data.totals.credited.adjustment.total).toBeGreaterThanOrEqual(120);
  expect(res.data.activity[0]).toMatchObject({
    amount: 120,
    reason: "adjustment",
    customer: { name: "Overview Asha" },
  });
  expect((await api("GET", "/credits/overview", await tokenFor("OpsAdmin"))).status).toBe(403);
  expect((await api("PATCH", "/credits/rules", await tokenFor("FinanceAdmin"), { enabled: false })).status).toBe(403);
});

test("credits can be switched off and on again", async () => {
  const token = await tokenFor("SuperAdmin");
  expect((await api("PATCH", "/credits/rules", token, { enabled: false })).data.enabled).toBe(false);
  expect((await api("PATCH", "/credits/rules", token, { enabled: true })).data.enabled).toBe(true);
  expect((await api("PATCH", "/credits/rules", token, {})).status).toBe(400);
});
