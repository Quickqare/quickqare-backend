/**
 * Fixes from the 18 Dec 2026 admin audit, driven over real HTTP:
 *   1. a blocked partner's booked jobs show up in the admin alert bell;
 *   2. rejecting a blocked partner doesn't unblock them;
 *   3. the same credit adjustment sent twice is applied once.
 */
Object.assign(process.env, {
  R2_ACCOUNT_ID: "testaccount",
  R2_ACCESS_KEY_ID: "test-access-key",
  R2_SECRET_ACCESS_KEY: "test-secret-key",
  R2_BUCKET_NAME: "test-bucket",
  R2_PUBLIC_URL: "https://media.quickqare.test",
  JWT_SECRET: "test-jwt-secret",
  ADMIN_JWT_ACCESS_SECRET: "test-admin-access-secret",
  ADMIN_JWT_REFRESH_SECRET: "test-admin-refresh-secret",
  RESEND_API_KEY: "re_test",
});

jest.mock("../services/pushNotification.service", () => new Proxy({ JOB_ALERTS_CHANNEL: "job_alerts" }, {
  get: (t, k) => (k in t ? t[k] : (t[k] = jest.fn().mockResolvedValue(undefined))),
  has: () => true,
}));

const express = require("express");
const mongoose = require("mongoose");
const AdminUser = require("../admin/models/AdminUser");
const AdminSession = require("../admin/models/AdminSession");
const { signAccessToken } = require("../admin/utils/tokens");
const Booking = require("../models/Booking");
const Partner = require("../models/Partner");
const User = require("../models/User");
const UserWallet = require("../models/UserWallet");
const UserWalletTransaction = require("../models/UserWalletTransaction");

const id = () => new mongoose.Types.ObjectId();
let server;
let base;

beforeAll(async () => {
  await Promise.all([UserWallet.init(), UserWalletTransaction.init()]);
  const app = express();
  app.use(express.json());
  app.use("/api/v1/admin", require("../admin/routes/v1"));
  await new Promise((resolve) => {
    server = app.listen(0, resolve);
  });
  base = `http://127.0.0.1:${server.address().port}/api/v1/admin`;
});

afterAll(() => server && server.close());

async function as(role) {
  const adminUserId = id();
  const sessionId = id();
  await AdminUser.collection.insertOne({ _id: adminUserId, email: `${sessionId}@t.test`, name: role, role, isActive: true, passwordHash: "x" });
  await AdminSession.collection.insertOne({ _id: sessionId, adminUserId, isRevoked: false, refreshExpiresAt: new Date(Date.now() + 1e7) });
  const token = signAccessToken({ adminUserId: String(adminUserId), role, sessionId: String(sessionId) });
  return async (method, path, body) => {
    const r = await fetch(base + path, {
      method,
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: r.status, body: await r.json() };
  };
}

async function partner(fields = {}) {
  const _id = id();
  await Partner.collection.insertOne({ _id, name: "Partner", phone: String(_id), approvalStatus: "APPROVED", isBlocked: false, ...fields });
  return _id;
}
async function customer(fields = {}) {
  const _id = id();
  await User.collection.insertOne({ _id, name: "Asha", phone: String(_id), status: "ACTIVE", ...fields });
  return _id;
}
async function booking(fields) {
  const _id = id();
  await Booking.collection.insertOne({ _id, services: [{ name: "AC Repair" }], scheduledStartAt: new Date(Date.now() + 864e5), totalAmount: 499, payment: { status: "PAID" }, createdAt: new Date(), ...fields });
  return String(_id);
}

describe("1. jobs held by a blocked partner", () => {
  const alerts = async (call) => (await call("GET", "/bookings/alerts")).body.data;

  it.each(["ASSIGNED", "CONFIRMED", "PARTNER_ACCEPTED", "ON_THE_WAY", "ARRIVED"])("alerts for a %s job as soon as the partner is blocked", async (status) => {
    const ops = await as("OpsAdmin");
    const p = await partner();
    const b = await booking({ user: await customer(), partner: p, status });
    expect((await alerts(ops)).count).toBe(0);
    expect((await ops("PATCH", `/partners/${p}/status`, { status: "BLOCKED" })).status).toBe(200);
    const data = await alerts(ops);
    expect(data.count).toBe(1);
    expect(data.bookings[0].id).toBe(b);
    expect(data.bookings[0].service).toMatch(/partner blocked/i);
  });

  it("alerts when the blocked partner is a team member", async () => {
    const ops = await as("OpsAdmin");
    await booking({ user: await customer(), partner: await partner(), additionalPartners: [await partner({ isBlocked: true })], status: "CONFIRMED" });
    expect((await alerts(ops)).count).toBe(1);
  });

  it.each(["COMPLETED", "CANCELLED"])("stays quiet for a %s job", async (status) => {
    const ops = await as("OpsAdmin");
    await booking({ user: await customer(), partner: await partner({ isBlocked: true }), status });
    expect((await alerts(ops)).count).toBe(0);
  });

  it("still alerts for bookings with no partner, without the blocked label", async () => {
    const ops = await as("OpsAdmin");
    await booking({ user: await customer(), status: "NO_PARTNER_AVAILABLE" });
    const data = await alerts(ops);
    expect(data.count).toBe(1);
    expect(data.bookings[0].service).toBe("AC Repair");
  });
});

describe("2. a block is only lifted on purpose", () => {
  const stored = (p) => Partner.collection.findOne({ _id: p });

  it.each([
    ["approval", "REJECTED"],
    ["status", "REJECTED"],
    ["status", "PENDING"],
  ])("PATCH /%s with %s is refused while blocked", async (route, status) => {
    const ops = await as("OpsAdmin");
    const p = await partner({ isBlocked: true });
    const r = await ops("PATCH", `/partners/${p}/${route}`, { status });
    expect(r.status).toBe(409);
    expect(r.body.error.code).toBe("PARTNER_BLOCKED");
    expect(await stored(p)).toMatchObject({ isBlocked: true, approvalStatus: "APPROVED" });
  });

  it.each(["approval", "status"])("PATCH /%s with APPROVED still unblocks", async (route) => {
    const ops = await as("OpsAdmin");
    const p = await partner({ isBlocked: true });
    expect((await ops("PATCH", `/partners/${p}/${route}`, { status: "APPROVED" })).status).toBe(200);
    expect((await stored(p)).isBlocked).toBe(false);
  });

  it("a partner who isn't blocked can still be rejected", async () => {
    const ops = await as("OpsAdmin");
    const p = await partner({ approvalStatus: "PENDING" });
    expect((await ops("PATCH", `/partners/${p}/approval`, { status: "REJECTED" })).status).toBe(200);
    expect((await stored(p)).approvalStatus).toBe("REJECTED");
  });
});

describe("3. credit adjustments are not applied twice", () => {
  const add = { direction: "add", amount: 500, note: "goodwill" };
  const balance = async (u) => (await UserWallet.findOne({ userId: u }).lean())?.balance || 0;

  it("refuses the same add sent again", async () => {
    const call = await as("SuperAdmin");
    const u = await customer();
    expect((await call("POST", `/customers/${u}/wallet`, add)).status).toBe(200);
    const again = await call("POST", `/customers/${u}/wallet`, add);
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe("DUPLICATE_ADJUSTMENT");
    expect(await balance(u)).toBe(500);
  });

  it("applies one of two that arrive together", async () => {
    const call = await as("SuperAdmin");
    const u = await customer();
    await UserWallet.collection.insertOne({ userId: u, balance: 0 });
    const both = await Promise.all([call("POST", `/customers/${u}/wallet`, add), call("POST", `/customers/${u}/wallet`, add)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await balance(u)).toBe(500);
  });

  it("refuses the same removal sent again", async () => {
    const call = await as("SuperAdmin");
    const u = await customer();
    await call("POST", `/customers/${u}/wallet`, { ...add, amount: 500, note: "start" });
    const remove = { direction: "remove", amount: 200, note: "given by mistake" };
    expect((await call("POST", `/customers/${u}/wallet`, remove)).status).toBe(200);
    expect((await call("POST", `/customers/${u}/wallet`, remove)).status).toBe(409);
    expect(await balance(u)).toBe(300);
  });

  it("allows a different reason, a different amount, or another customer", async () => {
    const call = await as("SuperAdmin");
    const u = await customer();
    for (const body of [add, { ...add, note: "late arrival" }, { ...add, amount: 100 }]) {
      expect((await call("POST", `/customers/${u}/wallet`, body)).status).toBe(200);
    }
    expect((await call("POST", `/customers/${await customer()}/wallet`, add)).status).toBe(200);
    expect(await balance(u)).toBe(1100);
  });

  it("allows the same one again once the window has passed", async () => {
    const call = await as("SuperAdmin");
    const u = await customer();
    await call("POST", `/customers/${u}/wallet`, add);
    await UserWalletTransaction.collection.updateMany({ userId: u }, { $set: { createdAt: new Date(Date.now() - 3 * 60 * 1000) } });
    expect((await call("POST", `/customers/${u}/wallet`, add)).status).toBe(200);
    expect(await balance(u)).toBe(1000);
  });
});

describe("4. admin responses leave out what the role has no use for", () => {
  const PUSH = "device-push-token";

  it.each(["SupportAdmin", "OpsAdmin", "SuperAdmin"])("%s gets a customer without the job start code or push token", async (role) => {
    const call = await as(role);
    const u = await customer({ fcmToken: PUSH });
    await booking({ user: u, status: "CONFIRMED", serviceStartCode: "4821" });
    const r = await call("GET", `/customers/${u}`);
    expect(r.status).toBe(200);
    expect(r.body.data.name).toBe("Asha");
    expect(r.body.data.bookings).toHaveLength(1);
    expect(JSON.stringify(r.body)).not.toMatch(/4821|device-push-token|serviceStartCode|fcmToken/);
  });

  it("the booking detail leaves them out too, including inside populated records", async () => {
    const ops = await as("OpsAdmin");
    const b = await booking({ user: await customer({ fcmToken: PUSH }), partner: await partner({ fcmToken: PUSH }), status: "CONFIRMED", serviceStartCode: "4821" });
    const r = await ops("GET", `/bookings/${b}`);
    expect(r.status).toBe(200);
    expect(r.body.data.status).toBe("CONFIRMED");
    expect(JSON.stringify(r.body)).not.toMatch(/4821|device-push-token|serviceStartCode|fcmToken/);
  });

  it("OpsAdmin doesn't get bank details on a partner, on read or in the reply to a change", async () => {
    const ops = await as("OpsAdmin");
    const p = await partner({ fcmToken: PUSH, bankDetails: { accountNumber: "123456789012", ifsc: "TEST0001" } });
    for (const r of [await ops("GET", `/partners/${p}`), await ops("PATCH", `/partners/${p}/status`, { status: "BLOCKED" })]) {
      expect(r.status).toBe(200);
      expect(JSON.stringify(r.body)).not.toMatch(/123456789012|bankDetails|device-push-token/);
    }
  });

  it("a role that pays partners still gets bank details", async () => {
    const call = await as("SuperAdmin");
    const p = await partner({ bankDetails: { accountNumber: "123456789012" } });
    const r = await call("GET", `/partners/${p}`);
    expect(r.body.data.bankDetails.accountNumber).toBe("123456789012");
  });
});

describe("6. the login code stays out of the email's subject and preview", () => {
  it("puts the code only in the body, after a preview line without it", async () => {
    let sent;
    jest.isolateModules(() => {
      jest.doMock("resend", () => ({ Resend: function () { return { emails: { send: async (m) => { sent = m; } } }; } }));
      require("../admin/services/email.service").sendAdminTwoFaCode("a@t.test", "739204");
    });
    jest.dontMock("resend");
    expect(sent.subject).not.toContain("739204");
    expect(sent.html).toContain("739204");
    const visibleStart = sent.html.replace(/<[^>]+>/g, " ").replace(/&[#a-z0-9]+;/gi, " ").replace(/\s+/g, " ").trim();
    expect(visibleStart.indexOf("Open this email to see your login code")).toBe(0);
  });
});

describe("7. sign-in and server errors give nothing away", () => {
  afterEach(() => jest.restoreAllMocks());

  it("an unknown email costs the same password check as a wrong password", async () => {
    const bcrypt = require("bcrypt");
    const compare = jest.spyOn(bcrypt, "compare");
    const email = `real-${id()}@t.test`;
    await AdminUser.create({ email, name: "R", role: "OpsAdmin", passwordHash: await AdminUser.hashPassword("Correct-Horse-1") });
    const login = (e) => fetch(`${base}/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: e, password: "wrong-password" }) });

    const wrong = await login(email);
    expect(compare).toHaveBeenCalledTimes(1);
    compare.mockClear();
    const unknown = await login(`nobody-${id()}@t.test`);
    expect(compare).toHaveBeenCalledTimes(1);
    expect(compare.mock.calls[0][1]).toMatch(/^\$2[aby]\$10\$/);

    expect(unknown.status).toBe(401);
    expect((await unknown.json()).error).toEqual((await wrong.json()).error);
  });

  it("a 500 doesn't carry the underlying error text", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const ops = await as("OpsAdmin");
    jest.spyOn(Partner, "find").mockImplementation(() => {
      throw new Error("secret-internal-hostname:27017");
    });
    const r = await ops("GET", "/partners");
    expect(r.status).toBe(500);
    expect(r.body.error.code).toBe("PARTNERS_LIST_FAILED");
    expect(JSON.stringify(r.body)).not.toContain("secret-internal-hostname");
  });

  it("nor do the older routes that put it in `message`", async () => {
    jest.spyOn(console, "error").mockImplementation(() => {});
    const call = await as("SuperAdmin");
    jest.spyOn(require("../models/Policy"), "findOne").mockImplementation(() => {
      throw new Error("secret-internal-hostname:27017");
    });
    const r = await call("GET", "/policies/privacy");
    expect(r.status).toBe(500);
    expect(JSON.stringify(r.body)).not.toContain("secret-internal-hostname");
  });

  it("a garbage refresh token doesn't get the JWT library's message back", async () => {
    const r = await fetch(`${base}/auth/refresh`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ refreshToken: "garbage" }) });
    expect(r.status).toBe(401);
    expect((await r.json()).error.details).toBeNull();
  });
});

describe("8. a disallowed website origin gets a 403", () => {
  const request = async (error) => {
    const app = express();
    app.use((req, res, next) => next(error));
    app.use(require("../middlewares/corsDenied").handleCorsDenied);
    app.use((err, req, res, _next) => res.status(500).json({ passedOn: err.message }));
    const s = await new Promise((resolve) => { const x = app.listen(0, () => resolve(x)); });
    try {
      const r = await fetch(`http://127.0.0.1:${s.address().port}/`);
      return { status: r.status, body: await r.json() };
    } finally {
      s.close();
    }
  };

  it("answers 403 for an origin refusal", async () => {
    const { corsDeniedError } = require("../middlewares/corsDenied");
    const r = await request(corsDeniedError());
    expect(r).toEqual({ status: 403, body: { success: false, code: "ORIGIN_NOT_ALLOWED", message: "Origin not allowed" } });
  });

  it("leaves every other error alone", async () => {
    expect(await request(new Error("something else"))).toEqual({ status: 500, body: { passedOn: "something else" } });
  });
});
