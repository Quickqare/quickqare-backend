/**
 * Partner app job flow: what the partner sees on job cards and how the
 * lifecycle endpoints behave for team jobs.
 *
 * - Job cards show what the job pays THIS partner after commission (the app
 *   labels it "Earnings"), never the customer's total.
 * - A team member who finished their own part sees the job as COMPLETED.
 * - on-the-way / arrived / start are idempotent once the booking is already
 *   at or past that step (a teammate got there first, or a retry).
 * - A customer cancellation reaches the partner as "job_cancelled", the event
 *   the partner app listens for.
 */
jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendJobCompletedPush: jest.fn(),
  sendBookingStatusPush: jest.fn(),
  sendPushNotification: jest.fn(),
}));

const Booking = require("../models/Booking");
const Partner = require("../models/Partner");
const User = require("../models/User");
const Service = require("../models/service.model");
const Category = require("../models/Category");
const { getPartnerBookings } = require("../controllers/partner.controller");
const {
  markOnTheWay,
  markArrived,
  startService,
  completeBooking,
  cancelBookingByUser,
} = require("../controllers/booking.controller");

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

const call = async (handler, req) => {
  const res = mockRes();
  await handler(req, res);
  return res;
};

let user;
let service;
let tech;
let helper;

beforeEach(async () => {
  const category = await Category.create({ name: "AC Repair" });
  service = await Service.create({ name: "Split AC Service", price: 1000, category: category._id, isActive: true, commissionPercent: 20 });
  user = await User.create({ name: "Asha", phone: "9876500101" });
  const base = { password: "Secret123", approvalStatus: "APPROVED", serviceCategories: ["AC Repair"] };
  tech = await Partner.create({ ...base, name: "Ravi", phone: "9876500001", skillTier: 2 });
  helper = await Partner.create({ ...base, name: "Amit", phone: "9876500002" });
});

const makeBooking = (extra = {}) =>
  Booking.create({
    user: user._id,
    services: [{ serviceId: service._id, name: service.name, quantity: 1, price: 1000, lineTotal: 1000 }],
    serviceId: service._id,
    serviceCategory: "AC Repair",
    baseAmount: 1000,
    discountAmount: 0,
    totalAmount: 1180, // incl. 18% GST
    scheduledDate: new Date(),
    scheduledTime: "10:00 AM",
    location: { type: "Point", coordinates: [88.36, 22.57] },
    pincode: "700016",
    address: "12 Park Street",
    payment: { status: "PAID" },
    serviceStartCode: "4821",
    ...extra,
  });

const teamBooking = () =>
  makeBooking({
    status: "CONFIRMED",
    partner: tech._id,
    additionalPartners: [helper._id],
    teamAllocations: [
      { partnerId: tech._id, payoutRatio: 0.6, isPrimary: true },
      { partnerId: helper._id, payoutRatio: 0.4, isPrimary: false },
    ],
  });

const jobsFor = async (partner) => (await call(getPartnerBookings, { partner, query: {} })).body.bookings;
const asPartner = (partner, bookingId, body = {}) => ({ partner, params: { bookingId: String(bookingId) }, body });

test("job cards show the partner's earning after commission, not the customer's total", async () => {
  await makeBooking({ status: "ASSIGNED", partner: tech._id });
  const [job] = await jobsFor(tech);
  expect(job.amount).toBe(800); // ₹1000 base − 20% commission (customer paid ₹1180 incl. GST)
  expect(job.price).toBe(800);
});

test("a partner's own commission rate applies when the service has none", async () => {
  await Service.updateOne({ _id: service._id }, { $unset: { commissionPercent: 1 } });
  await Partner.updateOne({ _id: tech._id }, { $set: { commissionPercent: 10 } });
  await makeBooking({ status: "ASSIGNED", partner: tech._id });
  const [job] = await jobsFor(tech);
  expect(job.amount).toBe(900);
});

test("team members each see their own share", async () => {
  await teamBooking();
  expect((await jobsFor(tech))[0].amount).toBe(480);
  expect((await jobsFor(helper))[0].amount).toBe(320);
});

test("team flow: steps are idempotent for the second partner and a finished member sees COMPLETED", async () => {
  const booking = await teamBooking();

  expect((await call(markOnTheWay, asPartner(tech, booking._id))).statusCode).toBe(200);
  const helperOnTheWay = await call(markOnTheWay, asPartner(helper, booking._id));
  expect(helperOnTheWay.statusCode).toBe(200);
  expect(helperOnTheWay.body.status).toBe("ON_THE_WAY");

  expect((await call(markArrived, asPartner(tech, booking._id))).statusCode).toBe(200);
  expect((await call(markArrived, asPartner(helper, booking._id))).statusCode).toBe(200);

  expect((await call(startService, asPartner(tech, booking._id, { startCode: "4821" }))).statusCode).toBe(200);
  const helperStart = await call(startService, asPartner(helper, booking._id));
  expect(helperStart.statusCode).toBe(200);
  expect(helperStart.body.status).toBe("IN_PROGRESS");

  expect((await call(completeBooking, asPartner(tech, booking._id))).statusCode).toBe(200);
  expect((await jobsFor(tech))[0].status).toBe("COMPLETED");
  expect((await jobsFor(tech))[0].amount).toBe(480); // the credited amount
  expect((await jobsFor(helper))[0].status).toBe("IN_PROGRESS");

  expect((await call(completeBooking, asPartner(helper, booking._id))).statusCode).toBe(200);
  expect((await jobsFor(helper))[0].status).toBe("COMPLETED");
});

test("the customer's phone is shown during a job and withheld once it's finished", async () => {
  const active = await makeBooking({ status: "PARTNER_ACCEPTED", partner: tech._id, scheduledStartAt: new Date() });
  const completed = await makeBooking({ status: "COMPLETED", partner: tech._id });
  const cancelled = await makeBooking({ status: "CANCELLED", partner: tech._id });

  const byId = new Map((await jobsFor(tech)).map((j) => [j.bookingId, j]));
  expect(byId.get(String(active._id)).customerPhone).toBe("9876500101");
  expect(byId.get(String(completed._id)).customerPhone).toBe("");
  expect(byId.get(String(cancelled._id)).customerPhone).toBe("");
  // The rest of the job record stays for the partner's history.
  expect(byId.get(String(completed._id))).toMatchObject({ customerName: "Customer", address: "", customerLatitude: null });
});

test("on a team job the phone is withheld only from the member who has finished", async () => {
  const booking = await teamBooking();
  await call(markOnTheWay, asPartner(tech, booking._id));
  await call(markArrived, asPartner(tech, booking._id));
  await call(startService, asPartner(tech, booking._id, { startCode: "4821" }));
  await call(completeBooking, asPartner(tech, booking._id));

  expect((await jobsFor(tech))[0].customerPhone).toBe("");
  expect((await jobsFor(helper))[0].customerPhone).toBe("9876500101");
});

test("starting a job that hasn't started still needs the customer's code", async () => {
  const booking = await makeBooking({ status: "ARRIVED", partner: tech._id });
  const noCode = await call(startService, asPartner(tech, booking._id));
  expect(noCode.statusCode).toBe(400);
  expect((await Booking.findById(booking._id)).status).toBe("ARRIVED");
});

test("a customer cancellation reaches the partner as job_cancelled", async () => {
  const emitted = [];
  global.io = { to: (room) => ({ emit: (event, payload) => emitted.push({ room, event, payload }) }) };
  try {
    const booking = await makeBooking({ status: "CONFIRMED", partner: tech._id });
    const res = await call(cancelBookingByUser, {
      user: { _id: user._id },
      params: { bookingId: String(booking._id) },
      body: { reason: "Change of plans" },
    });
    expect(res.statusCode).toBe(200);
    const toPartner = emitted.filter((e) => e.room === `partner_${tech._id}`);
    expect(toPartner.map((e) => e.event)).toContain("job_cancelled");
    expect(toPartner.map((e) => e.event)).not.toContain("booking_cancelled");
  } finally {
    delete global.io;
  }
});

test("offers and future visits only disclose the area", async () => {
  for (const status of ["ASSIGNED", "CONFIRMED", "PARTNER_ACCEPTED"]) {
    await makeBooking({ status, partner: tech._id, scheduledStartAt: new Date(Date.now() + 86400000) });
  }
  const jobs = await jobsFor(tech);
  expect(jobs).toHaveLength(3);
  for (const job of jobs) expect(job).toMatchObject({
    pincode: "700016", customerName: "Customer", customerPhone: "", customerLatitude: null,
    customerLongitude: null, address: "", houseDetails: null, landmark: null,
  });
});

test("tracking uses only a recent point from this trip, never the matching location", async () => {
  const { getPartnerLiveLocation } = require("../controllers/booking.controller");
  const booking = await makeBooking({ status: "PARTNER_ACCEPTED", partner: tech._id });
  const other = await makeBooking({ status: "CONFIRMED", partner: tech._id });
  const read = async (b) => (await call(getPartnerLiveLocation, { user, params: { bookingId: b._id } })).body;
  expect((await read(booking)).trackingAvailable).toBe(false);
  await call(markOnTheWay, asPartner(tech, booking._id, { latitude: 22.5, longitude: 88.4 }));
  expect((await read(booking)).partnerLocation).toEqual({ latitude: 22.5, longitude: 88.4, updatedAt: expect.any(Date) });
  expect((await read(other)).trackingAvailable).toBe(false);
  await Booking.updateOne({ _id: booking._id }, { additionalPartners: [helper._id] });
  await require("../services/tripLocation").publishTripPoint(booking._id, helper._id, 22, 88, new Date());
  expect(await require("mongoose").model("TripPoint").exists({ _id: helper._id })).toBeNull();
  await Booking.updateOne({ _id: booking._id }, { partner: helper._id });
  expect((await read(booking)).trackingAvailable).toBe(false);
  await Booking.updateOne({ _id: booking._id }, { partner: tech._id, status: "ARRIVED" });
  expect((await read(booking)).trackingAvailable).toBe(false);
  await Booking.updateOne({ _id: booking._id }, { status: "ON_THE_WAY" });
  await require("mongoose").model("TripPoint").updateOne({ _id: tech._id }, { updatedAt: new Date(Date.now() - 180000) });
  expect((await read(booking)).trackingAvailable).toBe(false);
});

test("logout detaches only this session's push registration", async () => {
  const { logoutPartner } = require("../controllers/partnerAuth.controller");
  const { hashToken, isTokenRevoked } = require("../utils/tokenRevocation");
  const jwt = require("jsonwebtoken");
  const oldSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "local-test-only";
  try {
    const session = (jwtid) => jwt.sign({ id: tech._id, role: "partner" }, process.env.JWT_SECRET, { expiresIn: "1h", jwtid });
    const current = session("current");
    const logout = token => call(logoutPartner, { headers: { authorization: "Bearer " + token } });
    await Partner.updateOne({ _id: tech._id }, { fcmToken: "test-device", fcmSessionHash: hashToken(current) });
    await logout(session("previous"));
    expect((await Partner.findById(tech._id)).fcmToken).toBe("test-device");
    await logout(current);
    expect(await isTokenRevoked(current)).toBe(true);
    expect((await Partner.findById(tech._id)).fcmToken).toBe("");
  } finally {
    if (oldSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = oldSecret;
  }
});

test("approval is not capture, including after reconnect and a failed payment", async () => {
  const booking = await makeBooking({ partner: tech._id, status: "IN_PROGRESS", estimateStatus: "pending", estimateTotal: 300, estimateVersion: 1 });
  const { respondToEstimate } = require("../controllers/booking.controller");
  const respond = version => call(respondToEstimate, { user, params: { bookingId: booking._id }, body: { approved: true, version } });
  const complete = () => call(completeBooking, asPartner(tech, booking._id));
  expect((await complete()).statusCode).toBe(409);
  expect((await respond(2)).statusCode).toBe(409);
  expect((await respond(1)).statusCode).toBe(200);
  for (const status of ["NONE", "PENDING", "FAILED"]) {
    await Booking.updateOne({ _id: booking._id }, { "estimatePayment.status": status });
    expect((await jobsFor(tech))[0].estimate).toMatchObject({ version: 1, amount: 300, status: "approved", paymentStatus: status });
    expect((await complete()).statusCode).toBe(409);
  }
  const withdraw = partner => call(require("../controllers/partner.controller").withdrawEstimate, { partner, body: { bookingId: booking._id, version: 1 } });
  expect((await withdraw(helper)).statusCode).toBe(409);
  expect((await withdraw(tech)).statusCode).toBe(200);
  expect((await complete()).statusCode).toBe(200);
});

test("paid extras cannot be removed", async () => {
  const booking = await makeBooking({ partner: tech._id, status: "IN_PROGRESS", estimateStatus: "approved", estimateTotal: 300, estimatePayment: { status: "PAID" } });
  const res = await call(require("../controllers/partner.controller").withdrawEstimate, { partner: tech, body: { bookingId: booking._id, version: 1 } });
  expect(res.statusCode).toBe(409);
  expect((await jobsFor(tech))[0].estimate.paymentStatus).toBe("PAID");
  expect((await call(completeBooking, asPartner(tech, booking._id))).statusCode).toBe(200);
});

test("closure requires fresh proof, a clear wallet and removes profile fields", async () => {
  const { deletePartnerAccount } = require("../controllers/partner.controller");
  const close = currentPassword => call(deletePartnerAccount, { partner: tech, body: { currentPassword } });
  const id = tech._id;
  await Partner.updateOne({ _id: id }, { currentAddress: "Test", dateOfBirth: new Date(), fcmToken: "test" });
  expect((await close("wrong")).statusCode).toBe(403);
  const Wallet = require("../models/PartnerWallet");
  await Wallet.updateOne({ partnerId: id }, { pendingBalance: 12 });
  expect((await close("Secret123")).statusCode).toBe(409);
  await Wallet.updateOne({ partnerId: id }, { pendingBalance: 0 });
  expect((await close("Secret123")).body.receipt).toBe(String(id));
  const row = await Partner.findById(id).select("+password +closureCleanupPending").lean();
  expect(row.isDeleted).toBe(true);
  for (const k of ["currentAddress", "dateOfBirth", "location", "password", "closureCleanupPending"]) expect(row[k]).toBeUndefined();
});
