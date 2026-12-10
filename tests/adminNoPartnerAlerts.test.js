/**
 * The admin panel's alert bell (bookings with no partner), and the warning when
 * an admin assigns a partner who blocked that day off.
 */
Object.assign(process.env, {
  R2_ACCOUNT_ID: "testaccount",
  R2_ACCESS_KEY_ID: "test-access-key",
  R2_SECRET_ACCESS_KEY: "test-secret-key",
  R2_BUCKET_NAME: "test-bucket",
  JWT_SECRET: "test-jwt-secret",
  ADMIN_JWT_ACCESS_SECRET: "test-admin-access-secret",
  ADMIN_JWT_REFRESH_SECRET: "test-admin-refresh-secret",
  RESEND_API_KEY: "re_test",
});

jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendPushNotification: jest.fn(),
}));

const express = require("express");
const jwt = require("jsonwebtoken");
const AdminUser = require("../admin/models/AdminUser");
const AdminSession = require("../admin/models/AdminSession");
const Booking = require("../models/Booking");
const Partner = require("../models/Partner");
const User = require("../models/User");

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

let seq = 0;
async function tokenFor(role = "SuperAdmin") {
  seq += 1;
  const admin = await AdminUser.create({
    name: role,
    email: `alerts${seq}@test.local`,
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

const HOUR = 60 * 60 * 1000;
const VISIT_DAY = "2027-03-10";

const customer = () => User.create({ name: "Asha Roy", phone: `98765${String(10000 + ++seq)}` });
async function booking(status, hoursAway = 48) {
  return Booking.create({
    user: (await customer())._id,
    services: [],
    baseAmount: 500,
    totalAmount: 590,
    scheduledDate: new Date(VISIT_DAY),
    scheduledTime: "10:00",
    scheduledStartAt: new Date(Date.now() + hoursAway * HOUR),
    location: { type: "Point", coordinates: [88.3525, 22.5526] },
    pincode: "700016",
    status,
    payment: { status: "PAID" },
  });
}
const partner = (extra = {}) =>
  Partner.create({
    name: "Ravi",
    phone: `90000${String(10000 + ++seq)}`,
    password: "x",
    approvalStatus: "APPROVED",
    ...extra,
  });

describe("alerts: bookings with no partner", () => {
  test("lists only those, soonest visit first", async () => {
    const later = await booking("NO_PARTNER_AVAILABLE", 72);
    const sooner = await booking("NO_PARTNER_AVAILABLE", 5);
    await booking("SEARCHING");
    await booking("ASSIGNED");
    await booking("CANCELLED");

    const res = await api("GET", "/bookings/alerts", await tokenFor());

    expect(res.status).toBe(200);
    expect(res.data.count).toBe(2);
    expect(res.data.bookings.map((b) => b.id)).toEqual([String(sooner._id), String(later._id)]);
    expect(res.data.bookings[0]).toMatchObject({ customer: "Asha Roy", totalAmount: 590, scheduledTime: "10:00" });
  });

  test("an alert goes away once a partner is assigned", async () => {
    const stuck = await booking("NO_PARTNER_AVAILABLE");
    const token = await tokenFor();

    await api("POST", `/bookings/${stuck._id}/assign`, token, { partnerId: String((await partner())._id) });

    expect((await api("GET", "/bookings/alerts", token)).data.count).toBe(0);
  });

  test("is only for admins who can assign bookings", async () => {
    expect((await api("GET", "/bookings/alerts", await tokenFor("FinanceAdmin"))).status).toBe(403);
    expect((await api("GET", "/bookings/alerts", await tokenFor("OpsAdmin"))).status).toBe(200);
  });
});

describe("assigning a partner who marked that day off", () => {
  const assign = async (route, extra = {}, partnerFields = { unavailableDates: [new Date(VISIT_DAY)] }) => {
    const stuck = await booking("NO_PARTNER_AVAILABLE");
    const chosen = await partner(partnerFields);
    const res = await api("POST", `/bookings/${stuck._id}/${route}`, await tokenFor(), {
      partnerId: String(chosen._id),
      reason: "Called the partner",
      ...extra,
    });
    return { res, after: await Booking.findById(stuck._id).lean() };
  };

  test.each(["assign", "reassign"])("%s is stopped with a warning", async (route) => {
    const { res, after } = await assign(route);

    expect(res.status).toBe(409);
    expect(res.error).toMatchObject({ code: "PARTNER_DAY_OFF" });
    expect(res.error.message).toBe("Ravi has marked 2027-03-10 as a day off");
    expect(after.status).toBe("NO_PARTNER_AVAILABLE");
  });

  test.each(["assign", "reassign"])("%s goes through when the admin says assign anyway", async (route) => {
    const { res, after } = await assign(route, { assignAnyway: true });

    expect(res.status).toBe(200);
    expect(after.status).toBe("ASSIGNED");
  });

  test("a day off on another date doesn't matter", async () => {
    const { res } = await assign("assign", {}, { unavailableDates: [new Date("2027-03-11")] });

    expect(res.status).toBe(200);
  });
});
