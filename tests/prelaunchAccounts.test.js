/**
 * Pre-launch fixes (audit 2026-12, fourth batch) not covered elsewhere:
 *   3. The unpaid-booking limit is enforced INSIDE the reservation
 *      transaction, behind a write to the customer's own record, so
 *      simultaneous checkouts can't all pass a count taken before any of them
 *      saved.
 *   6. A job-spot selfie is accepted only after the assignment/status check:
 *      a refused request leaves no file in storage, and a retake removes the
 *      photo it replaces.
 * (Withdrawals: payoutAccount.test.js. Account deletion: accountDeletion.test.js.)
 */
const fs = require("fs");
const path = require("path");

// Local-disk uploads (chosen when config/multer is first required).
process.env.USE_LOCAL_UPLOADS = "true";
process.env.JWT_SECRET = process.env.JWT_SECRET || "test-jwt-secret";

jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendJobCompletedPush: jest.fn(),
  sendBookingStatusPush: jest.fn(),
  sendPushNotification: jest.fn(),
}));

const mockPrepare = jest.fn(async () => ({}));
const mockCommit = jest.fn(async () => ({
  lock: { _id: "lock-1" },
  requiredCount: 1,
  expiresAt: new Date(Date.now() + 10 * 60 * 1000),
}));
jest.mock("../services/slotCapacity.service", () => ({
  ...jest.requireActual("../services/slotCapacity.service"),
  prepareSlotReservation: (...args) => mockPrepare(...args),
  commitSlotReservation: (...args) => mockCommit(...args),
}));

const express = require("express");
const jwt = require("jsonwebtoken");
const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Category = require("../models/Category");
const Service = require("../models/service.model");
const User = require("../models/User");
const Zone = require("../models/zone.model");
const Partner = require("../models/Partner");
const { createBooking } = require("../controllers/booking.controller");
const { stubTransactions } = require("./helpers/noTransactionSession");

const UPLOADS = path.join(__dirname, "..", "uploads");
const DAY = 24 * 60 * 60 * 1000;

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

/* =====================================================
   3. Unpaid-booking limit inside the transaction
===================================================== */
describe("unpaid-booking limit", () => {
  let user;
  let service;

  beforeEach(async () => {
    const category = await Category.create({ name: "Salon for Women" });
    await Zone.create({ pincode: "700016" });
    user = await User.create({ name: "Asha Roy", phone: "9876500001" });
    service = await Service.create({ name: "Facial", price: 500, category: category._id, isActive: true });
    stubTransactions();
  });
  afterEach(() => jest.restoreAllMocks());

  const inTwoDays = () => {
    const d = new Date(Date.now() + 2 * DAY);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };
  let checkoutCount = 0;
  const checkout = async () => {
    checkoutCount += 1; // a different address each time: an identical repeat is replayed, not a new checkout
    const res = mockRes();
    await createBooking(
      {
        user,
        body: {
          services: [{ serviceId: String(service._id), quantity: 1 }],
          serviceCategory: "Salon for Women",
          scheduledDate: inTwoDays(),
          scheduledTime: "10:00",
          pincode: "700016",
          address: `${checkoutCount} Park Street`,
          location: { type: "Point", coordinates: [88.3525, 22.5526] },
        },
      },
      res
    );
    return res;
  };
  const unpaid = () =>
    Booking.create({
      user: user._id,
      baseAmount: 500,
      totalAmount: 590,
      scheduledDate: new Date(Date.now() + DAY),
      scheduledTime: "10:00",
      location: { type: "Point", coordinates: [88.3525, 22.5526] },
      pincode: "700016",
      status: "PENDING_PAYMENT",
      payment: { status: "PENDING" },
      lockedUntil: new Date(Date.now() + 10 * 60 * 1000),
    });

  test("checkouts that all passed the early count are still stopped at the limit inside the transaction", async () => {
    // The early count ran before these 3 holds were saved (a simultaneous
    // checkout) — it saw 0. The in-transaction count is the one that binds.
    await unpaid();
    await unpaid();
    await unpaid();
    const realCount = Booking.countDocuments.bind(Booking);
    jest
      .spyOn(Booking, "countDocuments")
      .mockImplementationOnce(() => ({ then: (ok) => ok(0) })) // the early, racy read
      .mockImplementation((...args) => realCount(...args));
    const create = jest.spyOn(Booking, "create");

    const res = await checkout();

    expect(res.statusCode).toBe(429);
    expect(res.body.message).toMatch(/awaiting payment/);
    expect(create).not.toHaveBeenCalled();
    expect(mockCommit).not.toHaveBeenCalled();
  });

  test("each checkout writes the customer's record inside the transaction (the conflict point)", async () => {
    await checkout();
    await checkout();
    const stored = await User.findById(user._id).select("+checkoutSeq").lean();
    expect(stored.checkoutSeq).toBe(2);
  });
});

/* =====================================================
   6. Job-spot selfie upload
===================================================== */
describe("job-spot selfie upload", () => {
  let server;
  let base;
  let assigned;
  let stranger;

  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]);
  const files = () => (fs.existsSync(UPLOADS) ? fs.readdirSync(UPLOADS) : []);
  let before;

  beforeAll(async () => {
    const app = express();
    app.use(express.json());
    app.use("/booking", require("../routes/booking.routes"));
    await new Promise((resolve) => {
      server = app.listen(0, "127.0.0.1", resolve);
    });
    base = `http://127.0.0.1:${server.address().port}/booking`;
  });
  afterAll(() => new Promise((resolve) => server.close(resolve)));

  beforeEach(async () => {
    before = new Set(files());
    assigned = await Partner.create({ name: "Ravi", phone: "9000000801", password: "secret123" });
    stranger = await Partner.create({ name: "Other", phone: "9000000802", password: "secret123" });
  });
  afterEach(() => {
    // Remove only what these tests created.
    for (const f of files()) if (!before.has(f)) fs.unlinkSync(path.join(UPLOADS, f));
  });

  const tokenFor = (p) => jwt.sign({ id: String(p._id), role: "partner" }, process.env.JWT_SECRET, { expiresIn: "1h" });
  const makeBooking = (overrides = {}) =>
    Booking.create({
      user: new mongoose.Types.ObjectId(),
      partner: assigned._id,
      baseAmount: 500,
      totalAmount: 590,
      scheduledDate: new Date(),
      scheduledTime: "10:00",
      location: { type: "Point", coordinates: [88.3525, 22.5526] },
      pincode: "700016",
      status: "ON_THE_WAY",
      payment: { status: "PAID" },
      ...overrides,
    });
  const upload = async (booking, partner) => {
    const form = new FormData();
    form.append("selfie", new Blob([JPEG], { type: "image/jpeg" }), "selfie.jpg");
    form.append("latitude", "22.5526");
    form.append("longitude", "88.3525");
    const res = await fetch(`${base}/start-selfie/${booking._id}`, {
      method: "POST",
      headers: { Authorization: `Bearer ${tokenFor(partner)}` },
      body: form,
    });
    return { status: res.status, body: await res.json() };
  };
  const newFiles = () => files().filter((f) => !before.has(f));

  test("a partner not assigned to the booking is refused and nothing is stored", async () => {
    const booking = await makeBooking();
    const res = await upload(booking, stranger);
    expect(res.status).toBe(403);
    expect(newFiles()).toHaveLength(0);
  });

  test("a booking that isn't on the way / arrived is refused and nothing is stored", async () => {
    const booking = await makeBooking({ status: "COMPLETED" });
    const res = await upload(booking, assigned);
    expect(res.status).toBe(400);
    expect(newFiles()).toHaveLength(0);
  });

  test("an accepted selfie is stored once; a retake removes the photo it replaces", async () => {
    const booking = await makeBooking();

    const first = await upload(booking, assigned);
    expect(first.status).toBe(200);
    expect(newFiles()).toHaveLength(1);
    const firstUrl = (await Booking.findById(booking._id).lean()).startSelfieUrl;

    const second = await upload(booking, assigned);
    expect(second.status).toBe(200);
    const secondUrl = (await Booking.findById(booking._id).lean()).startSelfieUrl;
    expect(secondUrl).not.toBe(firstUrl);
    expect(newFiles()).toHaveLength(1); // the first photo is gone
    expect(secondUrl.endsWith(newFiles()[0])).toBe(true);
  });
});
