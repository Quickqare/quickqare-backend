/** Admin coupons: everyone vs chosen customers, expiry, services, flat vs percent - and what customers then see. */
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

const mockSend = jest.fn().mockResolvedValue("ok");
jest.mock("../config/firebase", () => ({ apps: [{}], messaging: () => ({ send: mockSend }) }));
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

const Coupon = require("../models/coupon");
const { listApplicableCoupons, validateCouponForAmount } = require("../services/coupon.service");

const inDays = (n) => new Date(Date.now() + n * 86400000).toISOString();
const phone = () => `98780${String(10000 + ++seq)}`;
const create = (token, over = {}) =>
  api("POST", "/coupons", token, {
    code: `T${++seq}X${Date.now() % 100000}`,
    discountType: "percent",
    discountValue: 10,
    expiresAt: inDays(30),
    usageLimit: 100,
    minOrder: 0,
    perUserLimit: 1,
    ...over,
  });
const codesFor = async (customerId, extra = {}) =>
  (await listApplicableCoupons({ amount: 1000, customerId, ...extra })).map((c) => c.code);

test("a coupon for everyone shows to guests and every customer", async () => {
  const token = await tokenFor("SuperAdmin");
  const a = await User.create({ name: "A", phone: phone() });
  const res = await create(token, { code: "EVERYONE10", visibility: "all" });

  expect(res.status).toBe(200);
  expect(await codesFor(null)).toContain("EVERYONE10");
  expect(await codesFor(a._id)).toContain("EVERYONE10");
});

test("a coupon for selected customers shows and works only for them", async () => {
  const token = await tokenFor("SuperAdmin");
  const [a, b, outsider] = await Promise.all(
    ["A", "B", "C"].map((name) => User.create({ name, phone: phone() }))
  );
  const res = await create(token, { code: "ONLYAB", visibility: "selected", assignedUsers: [a._id, b._id] });
  expect(res.status).toBe(200);

  expect(await codesFor(a._id)).toContain("ONLYAB");
  expect(await codesFor(b._id)).toContain("ONLYAB");
  expect(await codesFor(outsider._id)).not.toContain("ONLYAB");
  expect(await codesFor(null)).not.toContain("ONLYAB");

  expect((await validateCouponForAmount({ code: "ONLYAB", amount: 1000, customerId: a._id })).discount).toBe(100);
  for (const customerId of [outsider._id, null]) {
    await expect(validateCouponForAmount({ code: "ONLYAB", amount: 1000, customerId })).rejects.toThrow("Invalid coupon");
  }
});

test("selected needs at least one real customer; bad ids are refused", async () => {
  const token = await tokenFor("SuperAdmin");
  expect((await create(token, { visibility: "selected", assignedUsers: [] })).status).toBe(400);
  const ghost = new (require("mongoose").Types.ObjectId)();
  expect((await create(token, { visibility: "selected", assignedUsers: [String(ghost)] })).status).toBe(400);
});

test("an admin can switch a coupon between everyone and selected customers", async () => {
  const token = await tokenFor("SuperAdmin");
  const a = await User.create({ name: "A", phone: phone() });
  const other = await User.create({ name: "O", phone: phone() });
  const made = await create(token, { code: "SWITCHME", visibility: "all" });

  await api("PATCH", `/coupons/${made.data._id}`, token, { visibility: "selected", assignedUsers: [a._id] });
  expect(await codesFor(other._id)).not.toContain("SWITCHME");
  expect(await codesFor(a._id)).toContain("SWITCHME");

  await api("PATCH", `/coupons/${made.data._id}`, token, { visibility: "all" });
  expect(await codesFor(other._id)).toContain("SWITCHME");

  const list = await api("GET", "/coupons", token);
  expect(list.status).toBe(200);
});

test("a coupon limited to services is listed and accepted only for a cart with one of them", async () => {
  const token = await tokenFor("SuperAdmin");
  const ac = { _id: new (require("mongoose").Types.ObjectId)() };
  const plumbing = { _id: new (require("mongoose").Types.ObjectId)() };
  await create(token, { code: "ACONLY", applicableServices: [ac._id] });

  expect(await codesFor(null, { serviceIds: [String(ac._id)] })).toContain("ACONLY");
  expect(await codesFor(null, { serviceIds: [String(plumbing._id)] })).not.toContain("ACONLY");
  await expect(
    validateCouponForAmount({ code: "ACONLY", amount: 1000, serviceIds: [String(plumbing._id)] })
  ).rejects.toThrow("not valid for the selected services");
});

test("a flat coupon takes off rupees, a percent coupon a share, and expired ones disappear", async () => {
  const token = await tokenFor("SuperAdmin");
  await create(token, { code: "FLAT75", discountType: "flat", discountValue: 75 });
  await create(token, { code: "PCT20", discountType: "percent", discountValue: 20, maxDiscount: 150 });
  const list = await listApplicableCoupons({ amount: 1000 });
  expect(list.find((c) => c.code === "FLAT75").estimatedDiscount).toBe(75);
  expect(list.find((c) => c.code === "PCT20").estimatedDiscount).toBe(150); // capped by max discount

  const old = await create(token, { code: "LATE", expiresAt: inDays(1) });
  await Coupon.updateOne({ _id: old.data._id }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
  expect(await codesFor(null)).not.toContain("LATE");
  await expect(validateCouponForAmount({ code: "LATE", amount: 1000 })).rejects.toThrow("expired");
});

describe("service-limited coupons discount only their services", () => {
  const Types = require("mongoose").Types;
  const ac = String(new Types.ObjectId());
  const plumbing = String(new Types.ObjectId());
  const lines = [{ serviceId: ac, amount: 400 }, { serviceId: plumbing, amount: 600 }];

  test("20% off an AC-only coupon on an AC 400 + plumbing 600 cart is 80, not 200", async () => {
    const token = await tokenFor("SuperAdmin");
    await create(token, { code: "AC20", discountValue: 20, applicableServices: [ac] });

    const result = await validateCouponForAmount({ code: "AC20", amount: 1000, lines });
    expect(result.discount).toBe(80);
    expect(result.finalAmount).toBe(920);

    const listed = (await listApplicableCoupons({ amount: 1000, lines })).find((c) => c.code === "AC20");
    expect(listed).toMatchObject({ estimatedDiscount: 80, eligibleAmount: 400, eligible: true });
  });

  test("a flat coupon never takes off more than the eligible services cost", async () => {
    const token = await tokenFor("SuperAdmin");
    await create(token, { code: "FLAT500AC", discountType: "flat", discountValue: 500, applicableServices: [ac] });
    expect((await validateCouponForAmount({ code: "FLAT500AC", amount: 1000, lines })).discount).toBe(400);
  });

  test("a cart without any eligible service is refused, and an older app (no lines) still gets the old whole-cart estimate", async () => {
    const token = await tokenFor("SuperAdmin");
    await create(token, { code: "ACLEGACY", discountValue: 10, applicableServices: [ac] });
    await expect(
      validateCouponForAmount({ code: "ACLEGACY", amount: 600, lines: [{ serviceId: plumbing, amount: 600 }] })
    ).rejects.toThrow("not valid for the selected services");
    expect((await validateCouponForAmount({ code: "ACLEGACY", amount: 1000, serviceIds: [ac] })).discount).toBe(100);
  });

  test("the public endpoints take the line amounts", async () => {
    const token = await tokenFor("SuperAdmin");
    await create(token, { code: "ACHTTP", discountValue: 25, applicableServices: [ac] });
    const app = express();
    app.use(express.json());
    app.use("/api/coupons", require("../routes/coupon.routes"));
    const srv = await new Promise((resolve) => { const x = app.listen(0, "127.0.0.1", () => resolve(x)); });
    try {
      const url = `http://127.0.0.1:${srv.address().port}/api/coupons/available?amount=1000&lines=${ac}:400,${plumbing}:600`;
      const body = await (await fetch(url)).json();
      expect(body.coupons.find((c) => c.code === "ACHTTP").estimatedDiscount).toBe(100);
    } finally {
      await new Promise((resolve) => srv.close(resolve));
    }
  });
});

describe("coupons below the minimum order", () => {
  test("hidden by default, shown greyed out with how much more to add for apps that ask", async () => {
    const token = await tokenFor("SuperAdmin");
    await create(token, { code: "MIN800", discountType: "flat", discountValue: 100, minOrder: 800 });
    await create(token, { code: "MIN200", discountType: "flat", discountValue: 20, minOrder: 200 });

    const hidden = (await listApplicableCoupons({ amount: 500 })).map((c) => c.code);
    expect(hidden).toContain("MIN200");
    expect(hidden).not.toContain("MIN800");

    const all = await listApplicableCoupons({ amount: 500, includeLocked: true });
    const locked = all.find((c) => c.code === "MIN800");
    expect(locked).toMatchObject({ eligible: false, shortBy: 300 });
    expect(all.find((c) => c.code === "MIN200").eligible).toBe(true);
    // usable first
    expect(all.findIndex((c) => c.code === "MIN200")).toBeLessThan(all.findIndex((c) => c.code === "MIN800"));
  });

  test("a locked coupon still can't be applied", async () => {
    const token = await tokenFor("SuperAdmin");
    await create(token, { code: "MIN900", discountType: "flat", discountValue: 100, minOrder: 900 });
    await expect(validateCouponForAmount({ code: "MIN900", amount: 500 })).rejects.toThrow("Minimum order");
  });
});

describe("telling the chosen customers", () => {
  const withToken = (name, token) => User.create({ name, phone: phone(), fcmToken: token });
  const pushes = () => new Promise((resolve) => setTimeout(() => resolve(mockSend.mock.calls.map((c) => c[0])), 50));
  beforeEach(() => mockSend.mockClear());

  test("a new coupon for selected customers can notify them, on the promotions channel", async () => {
    const token = await tokenFor("SuperAdmin");
    const [a, b] = [await withToken("A", "tok-a"), await withToken("B", "tok-b")];
    await User.create({ name: "NoDevice", phone: phone() });

    const res = await create(token, { code: "GIFT100", discountType: "flat", discountValue: 100,
      visibility: "selected", assignedUsers: [a._id, b._id], notify: true });

    expect(res.meta.notified).toBe(2);
    const sent = await pushes();
    expect(sent.map((m) => m.token).sort()).toEqual(["tok-a", "tok-b"]);
    expect(sent[0].notification.body).toContain("GIFT100");
    expect(sent[0].android.notification.channelId).toBe("promotions");
    expect(sent[0].data.type).toBe("COUPON");
  });

  test("nothing is sent unless asked, and never for a coupon for everyone", async () => {
    const token = await tokenFor("SuperAdmin");
    const a = await withToken("A", "tok-quiet");
    await create(token, { code: "QUIET1", visibility: "selected", assignedUsers: [a._id] });
    await create(token, { code: "QUIET2", visibility: "all", notify: true });
    expect(await pushes()).toEqual([]);
  });

  test("adding a customer later tells only the new one", async () => {
    const token = await tokenFor("SuperAdmin");
    const [a, b] = [await withToken("A", "tok-old"), await withToken("B", "tok-new")];
    const made = await create(token, { code: "ADDLATER", visibility: "selected", assignedUsers: [a._id] });
    mockSend.mockClear();

    const res = await api("PATCH", `/coupons/${made.data._id}`, token, {
      visibility: "selected", assignedUsers: [a._id, b._id], notify: true });

    expect(res.meta.notified).toBe(1);
    expect((await pushes()).map((m) => m.token)).toEqual(["tok-new"]);
  });
});
