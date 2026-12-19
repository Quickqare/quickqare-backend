/**
 * Backend idempotency (Phase 11 audit): the same cart submitted twice at once,
 * from a second device, or retried after a dropped connection is ONE booking and
 * ONE Razorpay order.
 */
process.env.JWT_SECRET = "test-jwt-secret";
process.env.MSG91_SKIP_ACCESS_TOKEN_VERIFY = "true";
process.env.RAZORPAY_KEY_ID = "rzp_test_key";
process.env.RAZORPAY_KEY_SECRET = "test_secret_key";
process.env.ORDER_CLAIM_WAIT_MS = "2000";

jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendJobCompletedPush: jest.fn(),
  sendBookingStatusPush: jest.fn(),
  sendPushNotification: jest.fn(),
}));

let mockOrderSeq = 0;
const mockOrders = new Map();
const mockOrdersCreate = jest.fn(async ({ amount }) => {
  await new Promise((r) => setTimeout(r, 40));
  mockOrderSeq += 1;
  const order = { id: `order_${mockOrderSeq}`, amount, currency: "INR", status: "created" };
  mockOrders.set(order.id, order);
  return order;
});
const mockOrdersFetch = jest.fn(async (id) => mockOrders.get(id));
jest.mock("razorpay", () =>
  jest.fn().mockImplementation(() => ({
    orders: { create: (...a) => mockOrdersCreate(...a), fetch: (...a) => mockOrdersFetch(...a) },
  }))
);

const { stubTransactions } = require("./helpers/noTransactionSession");
const Booking = require("../models/Booking");
const Category = require("../models/Category");
const Service = require("../models/service.model");
const Partner = require("../models/Partner");
const User = require("../models/User");
const Zone = require("../models/zone.model");
const PaymentOrder = require("../models/PaymentOrder");
const { createBooking } = require("../controllers/booking.controller");
const { releaseSlotCapacityByBookingId } = require("../services/slotCapacity.service");
const { createOrder } = require("../controllers/payment.controller");
const { buildCheckoutKey } = require("../utils/checkoutKey");

const DAY = 24 * 60 * 60 * 1000;
const pad = (v) => String(v).padStart(2, "0");
const dateInDays = (n) => {
  const d = new Date(Date.now() + n * DAY);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};
function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(p) { this.body = p; return this; },
    cookie() { return this; },
    setHeader() {},
  };
}

let user;
let tap;
beforeEach(async () => {
  stubTransactions();
  mockOrderSeq = 0;
  mockOrders.clear();
  jest.clearAllMocks();
  await Booking.syncIndexes();
  const category = await Category.create({ name: "Plumbing", slug: "plumbing" });
  await Zone.create({ pincode: "700016" });
  user = await User.create({ name: "Asha Roy", phone: "9876500001" });
  tap = await Service.create({ name: "Tap repair", price: 500, category: category._id, duration: 60, isActive: true });
  await Partner.create({
    name: "P", phone: "9000000001", password: "x", approvalStatus: "APPROVED",
    serviceAreas: ["700016"], services: [{ serviceId: tap._id, name: tap.name, isActive: true }],
  });
});
afterEach(() => jest.restoreAllMocks());

const body = (over = {}) => ({
  services: [{ serviceId: String(tap._id), quantity: 1 }],
  serviceCategory: "plumbing",
  scheduledDate: dateInDays(3),
  scheduledTime: "10:00",
  pincode: "700016",
  address: "12 Park Street",
  location: { type: "Point", coordinates: [88.3525, 22.5526] },
  ...over,
});
const book = async (b = body(), headers = {}) => {
  const res = mockRes();
  await createBooking({ user, body: b, get: (h) => headers[h.toLowerCase()] }, res);
  return res;
};

describe("checkout key", () => {
  test("ignores field order and line-item order; changes with the cart", () => {
    const a = buildCheckoutKey("u1", { pincode: "1", services: [{ serviceId: "a", quantity: 1 }, { serviceId: "b", quantity: 2 }] });
    const b = buildCheckoutKey("u1", { services: [{ quantity: 2, serviceId: "b" }, { quantity: 1, serviceId: "a" }], pincode: "1" });
    const c = buildCheckoutKey("u1", { pincode: "1", services: [{ serviceId: "a", quantity: 2 }] });
    expect(a).toBe(b);
    expect(a).not.toBe(c);
    expect(buildCheckoutKey("u2", { pincode: "1" })).not.toBe(buildCheckoutKey("u1", { pincode: "1" }));
    expect(buildCheckoutKey("u1", { pincode: "1" }, "x")).not.toBe(buildCheckoutKey("u1", { pincode: "1" }));
  });
});

describe("createBooking", () => {
  test("a repeat of the same cart returns the open booking, not a second one", async () => {
    const first = await book();
    const second = await book();
    expect(first.statusCode).toBe(201);
    expect(second.statusCode).toBe(201);
    expect(second.body.idempotentReplay).toBe(true);
    expect(String(second.body.booking._id)).toBe(String(first.body.booking._id));
    expect(await Booking.countDocuments({ user: user._id })).toBe(1);
  });

  test("simultaneous identical requests make exactly one booking", async () => {
    const results = await Promise.all([book(), book(), book()]);
    const ids = new Set(results.filter((r) => r.statusCode === 201).map((r) => String(r.body.booking._id)));
    expect(ids.size).toBe(1);
    expect(await Booking.countDocuments({ user: user._id, status: "PENDING_PAYMENT" })).toBe(1);
    for (const r of results) expect([201, 409]).toContain(r.statusCode);
  });

  test("a different cart for the same slot still replaces the earlier checkout", async () => {
    const first = await book();
    const second = await book(body({ address: "99 Other Road" }));
    expect(second.statusCode).toBe(201);
    expect(second.body.idempotentReplay).toBeUndefined();
    expect(String(second.body.booking._id)).not.toBe(String(first.body.booking._id));
    expect((await Booking.findById(first.body.booking._id)).status).toBe("CANCELLED");
  });

  test("once the booking is cancelled the same cart can be booked again", async () => {
    const first = await book();
    await Booking.updateOne({ _id: first.body.booking._id }, { $set: { status: "CANCELLED" } });
    await releaseSlotCapacityByBookingId(first.body.booking._id, { releaseReason: "test" });
    const again = await book();
    expect(again.statusCode).toBe(201);
    expect(String(again.body.booking._id)).not.toBe(String(first.body.booking._id));
  });
});

describe("createOrder", () => {
  const order = async (bookingId) => {
    const res = mockRes();
    await createOrder({ user, body: { bookingId: String(bookingId) } }, res);
    return res;
  };

  test("simultaneous order requests open one Razorpay order", async () => {
    const created = await book();
    const results = await Promise.all([order(created.body.booking._id), order(created.body.booking._id), order(created.body.booking._id)]);
    const ok = results.filter((r) => r.body?.success);
    expect(ok.length).toBeGreaterThanOrEqual(1);
    expect(new Set(ok.map((r) => r.body.order.id)).size).toBe(1);
    expect(mockOrdersCreate).toHaveBeenCalledTimes(1);
    expect(await PaymentOrder.countDocuments({ bookingId: created.body.booking._id })).toBe(1);
  });

  test("a later request (another device) gets the same open order back", async () => {
    const created = await book();
    const a = await order(created.body.booking._id);
    const b = await order(created.body.booking._id);
    expect(b.body.order.id).toBe(a.body.order.id);
    expect(mockOrdersCreate).toHaveBeenCalledTimes(1);
  });
});
