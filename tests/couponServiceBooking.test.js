/**
 * A coupon limited to certain services discounts only those services when a mixed cart is booked.
 */
process.env.JWT_SECRET = "test-jwt-secret";
process.env.MSG91_SKIP_ACCESS_TOKEN_VERIFY = "true";

jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
  notifyCustomerOfBookingStatus: jest.fn(),
  sendJobCancelledPush: jest.fn(),
  sendJobAssignedPush: jest.fn(),
  sendJobCompletedPush: jest.fn(),
  sendBookingStatusPush: jest.fn(),
  sendPushNotification: jest.fn(),
}));

const { stubTransactions } = require("./helpers/noTransactionSession");
const Booking = require("../models/Booking");
const Category = require("../models/Category");
const Service = require("../models/service.model");
const Partner = require("../models/Partner");
const User = require("../models/User");
const Zone = require("../models/zone.model");
const Coupon = require("../models/coupon");
const { createBooking } = require("../controllers/booking.controller");

const DAY = 24 * 60 * 60 * 1000;

beforeEach(() => {
  stubTransactions();
});
afterEach(() => jest.restoreAllMocks());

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
    cookie() {
      return this;
    },
    setHeader() {},
  };
}

const dateInDays = (n) => {
  const d = new Date(Date.now() + n * DAY);
  const pad = (v) => String(v).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

let user;
let tap;
let bulb;

beforeEach(async () => {
  const category = await Category.create({ name: "Plumbing", slug: "plumbing" });
  await Zone.create({ pincode: "700016" });
  user = await User.create({ name: "Asha Roy", phone: "9876500001" });
  tap = await Service.create({ name: "Tap repair", price: 500, category: category._id, duration: 60, isActive: true });
  bulb = await Service.create({ name: "Bulb fitting", price: 300, category: category._id, duration: 60, isActive: true });
  await Partner.create({
    name: "Both Partner",
    phone: "9000000001",
    password: "x",
    approvalStatus: "APPROVED",
    serviceAreas: ["700016"],
    services: [tap, bulb].map((s) => ({ serviceId: s._id, name: s.name, isActive: true })),
  });
});

const book = async (couponCode, services) => {
  const res = mockRes();
  await createBooking(
    {
      user,
      body: {
        services,
        serviceCategory: "plumbing",
        scheduledDate: dateInDays(3),
        scheduledTime: "10:00",
        pincode: "700016",
        address: "12 Park Street",
        location: { type: "Point", coordinates: [88.3525, 22.5526] },
        couponCode,
      },
    },
    res
  );
  return res;
};
const both = () => [
  { serviceId: String(tap._id), quantity: 1 },
  { serviceId: String(bulb._id), quantity: 1 },
];
const coupon = (over) =>
  Coupon.create({
    code: "TAPONLY",
    discountType: "percent",
    discountValue: 20,
    expiresAt: new Date(Date.now() + 30 * DAY),
    isActive: true,
    perUserLimit: 5,
    ...over,
  });

test("20% off a tap-repair-only coupon on tap 500 + bulb 300 takes off 100, not 160", async () => {
  await coupon({ applicableServices: [tap._id] });

  const res = await book("TAPONLY", both());

  expect(res.statusCode).toBe(201);
  expect(res.body.booking.baseAmount).toBe(800);
  expect(res.body.booking.couponDiscountAmount).toBe(100);
});

test("a coupon for every service still discounts the whole cart", async () => {
  await coupon({ code: "ALLSVC" });

  const res = await book("ALLSVC", both());

  expect(res.statusCode).toBe(201);
  expect(res.body.booking.couponDiscountAmount).toBe(160);
});

test("a cart with none of the coupon's services is refused", async () => {
  await coupon({ applicableServices: [tap._id] });

  const res = await book("TAPONLY", [{ serviceId: String(bulb._id), quantity: 1 }]);

  expect(res.statusCode).toBeGreaterThanOrEqual(400);
  expect(JSON.stringify(res.body)).toMatch(/not valid for the selected services/);
});
