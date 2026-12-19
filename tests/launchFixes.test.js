/**
 * Pre-launch customer problems (Dec 2026):
 *   - cancelling a booking we couldn't staff is refunded in full;
 *   - a retried checkout isn't blocked by the customer's own abandoned one;
 *   - a referral code entered on the second sign-up step is recorded;
 *   - referral history doesn't reveal friends' phone numbers.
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
const Referral = require("../models/Referral");
const { createBooking, cancelBookingByUser } = require("../controllers/booking.controller");
const { exchangeMsg91AccessToken } = require("../controllers/userOtp.controller");
const { getReferralHistory } = require("../controllers/referral.controller");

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

describe("cancelling a booking we couldn't find a partner for", () => {
  const stuck = async (hoursAway) => {
    const user = await User.create({ name: "Asha Roy", phone: "9876500001" });
    const booking = await Booking.create({
      user: user._id,
      baseAmount: 500,
      totalAmount: 590,
      scheduledDate: new Date(Date.now() + hoursAway * 3600000),
      scheduledTime: "10:00",
      scheduledStartAt: new Date(Date.now() + hoursAway * 3600000),
      location: { type: "Point", coordinates: [88.3525, 22.5526] },
      pincode: "700016",
      status: "NO_PARTNER_AVAILABLE",
      payment: { status: "PAID" },
    });
    return { user, booking };
  };

  test.each([
    ["15 hours before the visit", 15],
    ["30 minutes before the visit", 0.5],
    ["after the visit time has passed", -3],
  ])("refunds everything %s", async (_label, hours) => {
    const { user, booking } = await stuck(hours);
    const res = mockRes();

    await cancelBookingByUser({ user, params: { bookingId: String(booking._id) }, body: {} }, res);

    expect(res.statusCode).toBe(200);
    const after = await Booking.findById(booking._id).lean();
    expect(after.status).toBe("CANCELLED");
    expect(after.refundAmount).toBe(590);
  });
});

describe("a retried checkout", () => {
  let user;
  let service;

  beforeEach(async () => {
    const category = await Category.create({ name: "Plumbing", slug: "plumbing" });
    await Zone.create({ pincode: "700016" });
    user = await User.create({ name: "Asha Roy", phone: "9876500001" });
    service = await Service.create({ name: "Tap repair", price: 500, category: category._id, duration: 60, isActive: true });
    // One partner: the slot holds exactly one booking.
    await Partner.create({
      name: "Only Partner",
      phone: "9000000001",
      password: "x",
      approvalStatus: "APPROVED",
      serviceAreas: ["700016"],
      services: [{ serviceId: service._id, name: service.name, isActive: true }],
    });
  });

  const pay = async (extra = {}, who = user) => {
    const res = mockRes();
    await createBooking(
      {
        user: who,
        body: {
          services: [{ serviceId: String(service._id), quantity: 1 }],
          serviceCategory: "plumbing",
          scheduledDate: dateInDays(3),
          scheduledTime: "10:00",
          pincode: "700016",
          address: "12 Park Street",
          location: { type: "Point", coordinates: [88.3525, 22.5526] },
          ...extra,
        },
      },
      res
    );
    return res;
  };
  const unpaid = () => Booking.countDocuments({ user: user._id, status: "PENDING_PAYMENT" });

  test("gets the same slot again, however many times", async () => {
    // Each attempt changes the cart (a different address), so each is a new checkout
    // that replaces the last; an identical repeat is returned as the same booking
    // instead (tests/checkoutIdempotency.test.js).
    for (let attempt = 1; attempt <= 5; attempt += 1) {
      expect((await pay({ address: `${attempt} Park Street` })).statusCode).toBe(201);
    }
    expect(await unpaid()).toBe(1);
    expect(await Booking.countDocuments({ user: user._id, cancelReason: "Replaced by a new checkout" })).toBe(4);
  });

  test("can use its one-use coupon again", async () => {
    await Coupon.create({
      code: "WELCOME",
      discountType: "flat",
      discountValue: 50,
      expiresAt: new Date(Date.now() + 30 * DAY),
      isActive: true,
      perUserLimit: 1,
    });

    expect((await pay({ couponCode: "WELCOME" })).statusCode).toBe(201);
    const again = await pay({ couponCode: "WELCOME" });

    expect(again.statusCode).toBe(201);
    expect(again.body.booking.couponCode).toBe("WELCOME");
  });

  test("never cancels a booking that has been paid", async () => {
    const first = await pay();
    await Booking.updateOne(
      { _id: first.body.booking._id },
      { $set: { status: "QUEUED", "payment.status": "PAID" } }
    );

    await pay(); // the slot is taken by the paid booking

    expect((await Booking.findById(first.body.booking._id).lean()).status).toBe("QUEUED");
  });

  test("leaves another time slot's unpaid booking and other customers alone", async () => {
    const first = await pay();
    const other = await User.create({ name: "Other", phone: "9876500002" });

    await pay({ scheduledTime: "14:00" });
    const theirs = await pay({}, other);

    expect(theirs.statusCode).toBe(409); // still held by the first customer
    expect((await Booking.findById(first.body.booking._id).lean()).status).toBe("PENDING_PAYMENT");
    expect(await unpaid()).toBe(2);
  });
});

describe("referral code entered on the sign-up form", () => {
  const exchange = async (body) => {
    const res = mockRes();
    await exchangeMsg91AccessToken({ body, headers: {} }, res);
    return res;
  };
  const referrer = () =>
    User.create({ name: "Referrer", phone: "9876500009", referralCode: "FRIEND01", status: "ACTIVE" });
  // What the app does: the OTP screen creates the account, the form follows.
  const signUp = async (phone = "9876500010") => {
    await exchange({ phone, accessToken: "t" });
    return () => exchange({ phone, accessToken: "t", name: "New Friend", referralCode: "FRIEND01" });
  };

  test("is recorded", async () => {
    const from = await referrer();
    const submitForm = await signUp();

    expect((await submitForm()).statusCode).toBe(200);

    const friend = await User.findOne({ phone: "9876500010" }).lean();
    expect(String(friend.referredBy)).toBe(String(from._id));
    expect(await Referral.countDocuments()).toBe(1);
  });

  test("only once, however often the form is sent", async () => {
    await referrer();
    const submitForm = await signUp();
    await submitForm();
    await submitForm();

    expect(await Referral.countDocuments()).toBe(1);
  });

  test("is ignored for an account older than a day", async () => {
    await referrer();
    const submitForm = await signUp();
    await User.collection.updateOne({ phone: "9876500010" }, { $set: { createdAt: new Date(Date.now() - 2 * DAY) } });

    await submitForm();

    expect(await Referral.countDocuments()).toBe(0);
  });

  test("is ignored once the customer has booked", async () => {
    await referrer();
    const submitForm = await signUp();
    const friend = await User.findOne({ phone: "9876500010" }).lean();
    await Booking.collection.insertOne({ user: friend._id, status: "COMPLETED" });

    await submitForm();

    expect(await Referral.countDocuments()).toBe(0);
  });
});

test("referral history shows only the last four digits of a friend's number", async () => {
  const me = await User.create({ name: "Referrer", phone: "9876500009" });
  const friend = await User.create({ name: "Friend", phone: "9812345678" });
  await Referral.create({ referrerId: me._id, referredId: friend._id, status: "PENDING" });
  const res = mockRes();

  await getReferralHistory({ user: { id: String(me._id) }, query: {} }, res);

  expect(res.body.referrals[0].referredId).toMatchObject({ name: "Friend", phone: "••••••5678" });
  expect(JSON.stringify(res.body)).not.toContain("9812345678");
});
