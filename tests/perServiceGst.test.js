/**
 * Per-service GST (Nov 2026).
 *
 * Every service can carry its own GST rate (Service.taxPercent; null = the global
 * default from Settings). Before this, a cart was taxed at ONE rate — the primary
 * service's — whatever else was in it, and an on-site estimate always used the
 * global rate:
 *  1. a cart that mixes rates is taxed line by line (blendTaxPercent);
 *  2. the customer apps are told each service's effective rate (GET
 *     /api/services/tax-rates) so the checkout bill is the one the server charges;
 *  3. an on-site estimate follows the booking's own service.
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

// Mongo transactions aren't available in the in-memory database (no replica set).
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

// Razorpay isn't reachable in tests — what matters is the amount asked for.
const mockOrdersCreate = jest.fn(async (args) => ({ id: "order_test_1", currency: "INR", ...args }));
jest.mock("razorpay", () =>
  jest.fn().mockImplementation(() => ({ orders: { create: (...args) => mockOrdersCreate(...args) } }))
);

const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Category = require("../models/Category");
const Service = require("../models/service.model");
const User = require("../models/User");
const Zone = require("../models/zone.model");
const AdminSetting = require("../admin/models/AdminSetting");
const {
  createBooking,
  getEstimate,
  createEstimateOrder,
} = require("../controllers/booking.controller");
const { getTaxRates } = require("../controllers/service.controller");
const { createGuestAddon } = require("../controllers/guestAddon.controller");
const {
  blendTaxPercent,
  resolveTaxPercent,
  calculatePricing,
  getServiceTaxRates,
  getBookingTaxPercent,
} = require("../utils/pricing");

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

const DAY = 24 * 60 * 60 * 1000;

/* ---------- the arithmetic ---------- */

describe("blendTaxPercent", () => {
  test("one rate across the cart is used exactly as it is", () => {
    expect(blendTaxPercent([{ amount: 500, taxPercent: 18 }], 12)).toBe(18);
    expect(
      blendTaxPercent(
        [
          { amount: 333, taxPercent: 12.5 },
          { amount: 667, taxPercent: 12.5 },
        ],
        18
      )
    ).toBe(12.5);
  });

  test("mixed rates are weighted by what each line costs", () => {
    expect(
      blendTaxPercent(
        [
          { amount: 500, taxPercent: 18 },
          { amount: 500, taxPercent: 5 },
        ],
        18
      )
    ).toBe(11.5);
    expect(
      blendTaxPercent(
        [
          { amount: 900, taxPercent: 18 },
          { amount: 100, taxPercent: 0 },
        ],
        18
      )
    ).toBe(16.2);
  });

  test("a line with no rate is taxed at the fallback; 0% is a real rate", () => {
    expect(
      blendTaxPercent(
        [
          { amount: 500, taxPercent: 5 },
          { amount: 500, taxPercent: null },
        ],
        18
      )
    ).toBe(11.5);
    expect(blendTaxPercent([{ amount: 500, taxPercent: 0 }], 18)).toBe(0);
    expect(
      blendTaxPercent(
        [
          { amount: 500, taxPercent: 0 },
          { amount: 500, taxPercent: 18 },
        ],
        18
      )
    ).toBe(9);
  });

  test("an empty cart, or one that costs nothing, falls back", () => {
    expect(blendTaxPercent([], 18)).toBe(18);
    expect(blendTaxPercent(undefined, 18)).toBe(18);
    expect(
      blendTaxPercent(
        [
          { amount: 0, taxPercent: 5 },
          { amount: 0, taxPercent: 18 },
        ],
        12
      )
    ).toBe(12);
  });

  test("rounded to 4 decimals so server and apps can't disagree over float noise", () => {
    expect(
      blendTaxPercent(
        [
          { amount: 100, taxPercent: 18 },
          { amount: 200, taxPercent: 5 },
        ],
        18
      )
    ).toBe(9.3333);
    expect(
      blendTaxPercent(
        [
          { amount: 200, taxPercent: 18 },
          { amount: 100, taxPercent: 5 },
        ],
        18
      )
    ).toBe(13.6667);
  });
});

describe("resolveTaxPercent", () => {
  test("a service's own rate wins; blank means the fallback", () => {
    expect(resolveTaxPercent({ taxPercent: 5 }, 18)).toBe(5);
    expect(resolveTaxPercent({ taxPercent: 0 }, 18)).toBe(0);
    expect(resolveTaxPercent({ taxPercent: "12" }, 18)).toBe(12);
    for (const blank of [null, undefined, "", "abc"]) {
      expect(resolveTaxPercent({ taxPercent: blank }, 18)).toBe(18);
    }
    expect(resolveTaxPercent(null, 18)).toBe(18);
  });

  test("never outside 0–100", () => {
    expect(resolveTaxPercent({ taxPercent: 250 }, 18)).toBe(100);
    expect(resolveTaxPercent({ taxPercent: -3 }, 18)).toBe(0);
  });
});

describe("calculatePricing with per-line GST", () => {
  const pricing = { platformFeePercent: 2, platformFeeFlatInr: 10, taxPercent: 18 };

  test("without lines nothing changes: one rate on (taxable + fee)", () => {
    const p = calculatePricing({ baseAmount: 1000, discount: 100, pricing });
    expect(p.platformFeeAmount).toBe(28); // 900 × 2% + 10
    expect(p.gstAmount).toBe(167); // (900 + 28) × 18% = 167.04
    expect(p.totalAmount).toBe(1095);
    expect(p.breakdown.taxPercent).toBe(18);
  });

  test("lines that all carry the same rate give exactly the same bill", () => {
    const plain = calculatePricing({ baseAmount: 1000, discount: 100, pricing });
    const lined = calculatePricing({
      baseAmount: 1000,
      discount: 100,
      pricing,
      taxLines: [
        { amount: 250, taxPercent: 18 },
        { amount: 750, taxPercent: 18 },
      ],
    });
    expect(lined).toEqual(plain);
  });

  test("lines at their own rate replace the global rate", () => {
    const p = calculatePricing({
      baseAmount: 500,
      pricing: { taxPercent: 18 },
      taxLines: [{ amount: 500, taxPercent: 5 }],
    });
    expect(p.gstAmount).toBe(25);
    expect(p.totalAmount).toBe(525);
    expect(p.breakdown.taxPercent).toBe(5);
  });

  test("a mixed cart: each line taxed at its own rate, discount and fee shared by amount", () => {
    const p = calculatePricing({
      baseAmount: 1000,
      discount: 100,
      pricing,
      taxLines: [
        { amount: 500, taxPercent: 18 },
        { amount: 500, taxPercent: 5 },
      ],
    });
    expect(p.platformFeeAmount).toBe(28);
    // Line by line: each line is 450 taxable + 14 fee = 464.
    //   464 × 18% = 83.52   464 × 5% = 23.20   → 106.72
    expect(p.gstAmount).toBe(107);
    expect(p.totalAmount).toBe(1035);
    expect(p.breakdown.taxPercent).toBe(11.5);
  });

  test("a bigger line pulls the GST toward its own rate", () => {
    const p = calculatePricing({
      baseAmount: 1000,
      pricing: { taxPercent: 18 },
      taxLines: [
        { amount: 900, taxPercent: 18 },
        { amount: 100, taxPercent: 0 },
      ],
    });
    expect(p.gstAmount).toBe(162); // 16.2% of 1000
  });

  test("a 100% coupon leaves nothing to tax but the platform fee", () => {
    const p = calculatePricing({
      baseAmount: 1000,
      discount: 1000,
      pricing: { platformFeeFlatInr: 20, taxPercent: 18 },
      taxLines: [
        { amount: 500, taxPercent: 18 },
        { amount: 500, taxPercent: 5 },
      ],
    });
    expect(p.platformFeeAmount).toBe(20);
    expect(p.gstAmount).toBe(Math.round((20 * 11.5) / 100)); // 2
  });
});

/* ---------- which rate each service has ---------- */

describe("getServiceTaxRates", () => {
  test("a service's own rate, else the global default; unknown ids are left out", async () => {
    await AdminSetting.create({ pricing: { taxPercent: 12 } });
    const own = await Service.create({ name: "Facial", price: 500, taxPercent: 5 });
    const zero = await Service.create({ name: "Haircut", price: 300, taxPercent: 0 });
    const plain = await Service.create({ name: "Waxing", price: 400 });

    const { defaultTaxPercent, rates } = await getServiceTaxRates([
      own._id,
      String(zero._id),
      plain._id,
      new mongoose.Types.ObjectId(),
      "not-an-id",
    ]);

    expect(defaultTaxPercent).toBe(12);
    expect(rates.get(String(own._id))).toBe(5);
    expect(rates.get(String(zero._id))).toBe(0);
    expect(rates.get(String(plain._id))).toBe(12);
    expect(rates.size).toBe(3);
  });

  test("with no settings saved yet the default is 18%", async () => {
    const plain = await Service.create({ name: "Waxing", price: 400 });
    const { defaultTaxPercent, rates } = await getServiceTaxRates([plain._id]);
    expect(defaultTaxPercent).toBe(18);
    expect(rates.get(String(plain._id))).toBe(18);
  });
});

describe("GET /api/services/tax-rates", () => {
  test("hands the apps each service's effective rate and the default", async () => {
    await AdminSetting.create({ pricing: { taxPercent: 18 } });
    const own = await Service.create({ name: "Facial", price: 500, taxPercent: 5 });
    const plain = await Service.create({ name: "Waxing", price: 400 });

    const res = await call(getTaxRates, {
      query: { ids: `${own._id}, ${plain._id},junk,` },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      success: true,
      defaultTaxPercent: 18,
      rates: { [String(own._id)]: 5, [String(plain._id)]: 18 },
    });
  });

  test("no ids is fine", async () => {
    const res = await call(getTaxRates, { query: {} });
    expect(res.body).toEqual({ success: true, defaultTaxPercent: 18, rates: {} });
  });
});

/* ---------- 1. creating a booking ---------- */

describe("creating a booking with services at different GST rates", () => {
  let user;
  let category;
  let inserted;

  beforeEach(async () => {
    category = await Category.create({ name: "Salon for Women" });
    await Zone.create({ pincode: "700016" });
    user = await User.create({ name: "Asha Roy", phone: "9876500001" });

    inserted = null;
    jest.spyOn(mongoose, "startSession").mockResolvedValue({
      withTransaction: async (fn) => fn(),
      endSession: async () => {},
    });
    jest.spyOn(Booking, "create").mockImplementation(async ([payload]) => {
      inserted = payload;
      return [{ ...payload, _id: new mongoose.Types.ObjectId() }];
    });
  });

  afterEach(() => jest.restoreAllMocks());

  const service = (extra) =>
    Service.create({ price: 500, category: category._id, isActive: true, ...extra });

  const inTwoDays = () => {
    const d = new Date(Date.now() + 2 * DAY);
    const pad = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  };

  const create = (services, extra = {}) =>
    call(createBooking, {
      user,
      body: {
        services: services.map((s) => ({ serviceId: String(s._id), quantity: 1 })),
        serviceCategory: "Salon for Women",
        scheduledDate: inTwoDays(),
        scheduledTime: "10:00 AM",
        pincode: "700016",
        address: "12 Park Street",
        houseDetails: "Flat 4B",
        location: { type: "Point", coordinates: [88.3525, 22.5526] },
        ...extra,
      },
    });

  test("services with no rate of their own are taxed at the global default, as before", async () => {
    const a = await service({ name: "Facial" });
    const res = await create([a]);

    expect(res.statusCode).toBeLessThan(300);
    expect(inserted.gstAmount).toBe(90); // 500 × 18%
    expect(inserted.totalAmount).toBe(590);
    expect(inserted.services[0].taxPercent).toBe(18);
  });

  test("a service with its own rate is taxed at it", async () => {
    const a = await service({ name: "Facial", taxPercent: 5 });
    await create([a]);

    expect(inserted.gstAmount).toBe(25);
    expect(inserted.totalAmount).toBe(525);
    expect(inserted.services[0].taxPercent).toBe(5);
  });

  test("the global default is whatever Settings says", async () => {
    await AdminSetting.create({ pricing: { taxPercent: 12 } });
    const a = await service({ name: "Facial" });
    await create([a]);

    expect(inserted.gstAmount).toBe(60);
    expect(inserted.services[0].taxPercent).toBe(12);
  });

  test("a cart mixing rates is taxed per service, not at the first service's rate", async () => {
    const a = await service({ name: "Facial", taxPercent: 18 });
    const b = await service({ name: "Haircut", taxPercent: 5 });
    await create([a, b]);

    // Before: both at the primary service's 18% → ₹180. Now 18% on ₹500 + 5% on ₹500.
    expect(inserted.gstAmount).toBe(115);
    expect(inserted.totalAmount).toBe(1115);
    expect(inserted.services.map((s) => s.taxPercent)).toEqual([18, 5]);
  });

  test("the order of the cart doesn't change the bill", async () => {
    const a = await service({ name: "Facial", taxPercent: 18 });
    const b = await service({ name: "Haircut", taxPercent: 5 });
    await create([b, a]);

    expect(inserted.gstAmount).toBe(115);
    expect(inserted.services.map((s) => s.taxPercent)).toEqual([5, 18]);
  });

  test("a service with no rate beside one with its own: the default fills in", async () => {
    await AdminSetting.create({ pricing: { taxPercent: 18 } });
    const a = await service({ name: "Facial" });
    const b = await service({ name: "Haircut", taxPercent: 0 });
    await create([a, b]);

    expect(inserted.gstAmount).toBe(90); // (18% + 0%) / 2 of ₹1000
    expect(inserted.services.map((s) => s.taxPercent)).toEqual([18, 0]);
  });

  test("quantity counts: two of a 5% service outweigh one 18% service", async () => {
    const a = await service({ name: "Facial", taxPercent: 18 });
    const b = await service({ name: "Haircut", taxPercent: 5 });
    await call(createBooking, {
      user,
      body: {
        services: [
          { serviceId: String(a._id), quantity: 1 },
          { serviceId: String(b._id), quantity: 3 },
        ],
        serviceCategory: "Salon for Women",
        scheduledDate: inTwoDays(),
        scheduledTime: "10:00 AM",
        pincode: "700016",
        address: "12 Park Street",
        houseDetails: "Flat 4B",
        location: { type: "Point", coordinates: [88.3525, 22.5526] },
      },
    });

    // 500 @ 18% + 1500 @ 5% = 90 + 75
    expect(inserted.baseAmount).toBe(2000);
    expect(inserted.gstAmount).toBe(165);
    expect(inserted.totalAmount).toBe(2165);
  });

  test("the platform fee is taxed too, at the same weighted rate", async () => {
    await AdminSetting.create({ pricing: { platformFeeFlatInr: 20, taxPercent: 18 } });
    const a = await service({ name: "Facial", taxPercent: 18 });
    const b = await service({ name: "Haircut", taxPercent: 5 });
    await create([a, b]);

    expect(inserted.platformFeeAmount).toBe(20);
    expect(inserted.gstAmount).toBe(Math.round((1020 * 11.5) / 100)); // 117
  });
});

/* ---------- 3. on-site estimates ---------- */

describe("an on-site estimate", () => {
  let user;
  let partnerId;

  beforeEach(async () => {
    process.env.RAZORPAY_KEY_ID = "rzp_test_key";
    process.env.RAZORPAY_KEY_SECRET = "rzp_test_secret";
    mockOrdersCreate.mockClear();
    user = await User.create({ name: "Asha Roy", phone: "9876500001" });
    partnerId = new mongoose.Types.ObjectId();
  });

  const bookingFor = async (services, extra = {}) =>
    Booking.create({
      user: user._id,
      partner: partnerId,
      services: services.map((s) => ({
        serviceId: s._id,
        name: s.name,
        price: s.price,
        lineTotal: s.price,
        quantity: 1,
      })),
      primaryService: services[0]._id,
      baseAmount: 500,
      totalAmount: 590,
      scheduledDate: new Date(),
      scheduledTime: "10:00 AM",
      pincode: "700016",
      address: "12 Park Street",
      location: { type: "Point", coordinates: [88.3525, 22.5526] },
      status: "IN_PROGRESS",
      estimateStatus: "approved",
      estimateItems: [{ name: "Gas refill", price: 1000, quantity: 1, lineTotal: 1000 }],
      estimateTotal: 1000,
      ...extra,
    });

  const quote = (booking) =>
    call(getEstimate, { user, params: { bookingId: String(booking._id) } });

  test("a service with its own GST rate: the estimate is taxed at it, not at the global rate", async () => {
    const svc = await Service.create({ name: "AC repair", price: 500, taxPercent: 5 });
    const booking = await bookingFor([svc]);

    const res = await quote(booking);

    expect(res.statusCode).toBe(200);
    expect(res.body.estimate.baseAmount).toBe(1000);
    expect(res.body.estimate.gstAmount).toBe(50);
    expect(res.body.estimate.totalAmount).toBe(1050);
  });

  test("a service with no rate of its own: the global rate, as before", async () => {
    const svc = await Service.create({ name: "AC repair", price: 500 });
    const booking = await bookingFor([svc]);

    const res = await quote(booking);

    expect(res.body.estimate.gstAmount).toBe(180);
    expect(res.body.estimate.totalAmount).toBe(1180);
  });

  test("a booking of several services follows its primary one", async () => {
    const repair = await Service.create({ name: "AC repair", price: 500, taxPercent: 5 });
    const clean = await Service.create({ name: "AC cleaning", price: 500, taxPercent: 18 });
    const booking = await bookingFor([repair, clean]);

    expect((await quote(booking)).body.estimate.gstAmount).toBe(50);

    const other = await bookingFor([clean, repair]);
    expect((await quote(other)).body.estimate.gstAmount).toBe(180);
  });

  test("the payment order charges the same GST the customer was quoted", async () => {
    const svc = await Service.create({ name: "AC repair", price: 500, taxPercent: 5 });
    const booking = await bookingFor([svc]);
    const quoted = (await quote(booking)).body.estimate;

    const res = await call(createEstimateOrder, {
      user,
      params: { bookingId: String(booking._id) },
    });

    expect(res.statusCode).toBe(200);
    expect(res.body.estimate.gstAmount).toBe(quoted.gstAmount);
    expect(res.body.estimate.totalAmount).toBe(quoted.totalAmount);
    expect(mockOrdersCreate).toHaveBeenCalledWith(expect.objectContaining({ amount: 105000 }));

    const saved = await Booking.findById(booking._id).lean();
    expect(saved.estimatePayment.gstAmount).toBe(50);
    expect(saved.estimatePayment.totalAmount).toBe(1050);
  });

  test("getBookingTaxPercent: primary service, else the first booked, else the default", async () => {
    await AdminSetting.create({ pricing: { taxPercent: 12 } });
    const svc = await Service.create({ name: "AC repair", price: 500, taxPercent: 5 });
    const plain = await Service.create({ name: "AC cleaning", price: 500 });

    expect(await getBookingTaxPercent({ primaryService: svc._id })).toBe(5);
    expect(await getBookingTaxPercent({ services: [{ serviceId: svc._id }] })).toBe(5);
    expect(await getBookingTaxPercent({ serviceId: svc._id })).toBe(5);
    expect(await getBookingTaxPercent({ primaryService: plain._id })).toBe(12);
    expect(await getBookingTaxPercent({})).toBe(12);
    expect(await getBookingTaxPercent({ primaryService: new mongoose.Types.ObjectId() })).toBe(12);
  });
});

/* ---------- guest mehendi add-on ---------- */

describe("guest mehendi add-on", () => {
  test("is taxed at the guest service's own rate and records it on the line", async () => {
    const guest = await Service.create({
      name: "Mehendi for guests",
      price: 200,
      taxPercent: 5,
      isActive: true,
    });
    const user = await User.create({ name: "Asha Roy", phone: "9876500001" });
    const partnerId = new mongoose.Types.ObjectId();
    const parent = await Booking.create({
      user: user._id,
      partner: partnerId,
      services: [{ name: "Bridal mehendi", price: 5000, lineTotal: 5000, quantity: 1, category: "mehendi" }],
      serviceCategory: "mehendi",
      baseAmount: 5000,
      totalAmount: 5900,
      scheduledDate: new Date(),
      scheduledTime: "10:00 AM",
      pincode: "700016",
      address: "12 Park Street",
      location: { type: "Point", coordinates: [88.3525, 22.5526] },
      status: "IN_PROGRESS",
    });

    const res = await call(createGuestAddon, {
      partner: { _id: partnerId },
      body: { parentBookingId: String(parent._id), quantity: 3 },
    });

    expect(res.statusCode).toBe(200);
    const addon = await Booking.findById(res.body.booking.id).lean();
    expect(addon.baseAmount).toBe(600);
    expect(addon.gstAmount).toBe(30); // 5% of 600, not 18%
    expect(addon.totalAmount).toBe(630);
    expect(addon.services[0].taxPercent).toBe(5);
    expect(String(guest._id)).toBe(String(addon.services[0].serviceId));
  });
});
