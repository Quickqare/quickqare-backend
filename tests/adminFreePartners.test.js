/**
 * The admin panel's "Assign a partner" list: only partners who can really take
 * the booking at that time, from any area.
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
const Category = require("../models/Category");
const Partner = require("../models/Partner");
const Service = require("../models/service.model");
const User = require("../models/User");
const Zone = require("../models/zone.model");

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
    email: `free${seq}@test.local`,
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

const VISIT_DAY = "2027-03-10";
let tap;
let paint;
let stuck;

const partner = (name, extra = {}) =>
  Partner.create({
    name,
    phone: `90000${String(10000 + ++seq)}`,
    password: "x",
    approvalStatus: "APPROVED",
    serviceAreas: ["700016"],
    services: [{ serviceId: tap._id, name: tap.name, isActive: true }],
    ...extra,
  });

const booking = async (extra = {}) =>
  Booking.create({
    user: (await User.create({ name: "Asha Roy", phone: `98765${String(10000 + ++seq)}` }))._id,
    services: [{ serviceId: tap._id, name: tap.name, quantity: 1, price: 500, lineTotal: 500 }],
    baseAmount: 500,
    totalAmount: 590,
    scheduledDate: new Date(VISIT_DAY),
    scheduledTime: "10:00",
    location: { type: "Point", coordinates: [88.3525, 22.5526] },
    pincode: "700016",
    status: "NO_PARTNER_AVAILABLE",
    payment: { status: "PAID" },
    ...extra,
  });

const freeFor = async (b, role) => api("GET", `/bookings/${b._id}/free-partners`, await tokenFor(role));
const names = (res) => res.data.partners.map((p) => p.name);

beforeEach(async () => {
  await Zone.create({ pincode: "700016" });
  const category = await Category.create({ name: "Plumbing", slug: "plumbing" });
  tap = await Service.create({ name: "Tap repair", price: 500, category: category._id, duration: 60, isActive: true });
  paint = await Service.create({ name: "Wall paint", price: 900, category: category._id, duration: 60, isActive: true });
  stuck = await booking();
});

test("lists free partners who do the service: own area first, then other areas", async () => {
  await partner("Far", { serviceAreas: ["700099"] });
  await partner("Near");

  const res = await freeFor(stuck);

  expect(res.status).toBe(200);
  expect(res.data.partners.map((p) => [p.name, p.inArea])).toEqual([
    ["Near", true],
    ["Far", false],
  ]);
});

test("leaves out anyone who can't take it", async () => {
  await partner("Free");
  await partner("Day off", { unavailableDates: [new Date(VISIT_DAY)] });
  await partner("Different work", { services: [{ serviceId: paint._id, name: paint.name, isActive: true }] });
  await partner("Blocked", { isBlocked: true });
  await partner("Not approved", { approvalStatus: "PENDING" });
  await partner("Suspended", { suspendedUntil: new Date(Date.now() + 86400000) });
  await partner("Full", { activeJobs: 3, maxJobsLimit: 3 });
  const busy = await partner("Busy at that time");
  await booking({ partner: busy._id, status: "CONFIRMED" });

  expect(names(await freeFor(stuck))).toEqual(["Free"]);
});

test("a job at another time that day doesn't make a partner busy", async () => {
  const later = await partner("Evening job");
  await booking({ partner: later._id, status: "CONFIRMED", scheduledTime: "17:00" });

  expect(names(await freeFor(stuck))).toEqual(["Evening job"]);
});

test("everyone listed can really be assigned", async () => {
  await partner("Near");
  await partner("Far", { serviceAreas: ["700099"] });
  const token = await tokenFor();

  for (const listed of (await freeFor(stuck)).data.partners) {
    const another = await booking({ scheduledDate: new Date("2027-04-01") });
    const res = await api("POST", `/bookings/${another._id}/assign`, token, { partnerId: listed.id });
    expect(res.status).toBe(200);
  }
});

test("the partner already on the booking isn't offered again", async () => {
  const current = await partner("Current");
  await partner("Other");
  const assigned = await booking({ partner: current._id, status: "ASSIGNED", scheduledDate: new Date("2027-04-02") });

  expect(names(await freeFor(assigned))).toEqual(["Other"]);
});

test("a finished booking offers nobody", async () => {
  await partner("Free");
  const done = await booking({ status: "COMPLETED" });

  expect((await freeFor(done)).data).toMatchObject({ assignable: false, partners: [] });
});

test("is only for admins who can assign bookings", async () => {
  expect((await freeFor(stuck, "FinanceAdmin")).status).toBe(403);
  expect((await freeFor(stuck, "OpsAdmin")).status).toBe(200);
});
