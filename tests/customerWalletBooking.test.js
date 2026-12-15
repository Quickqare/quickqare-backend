/**
 * Booking creation with QuickQare credits: what's left to pay in money drops by
 * the credits used, and only when the customer asked.
 */
jest.mock("../services/slotCapacity.service", () => ({
  ...jest.requireActual("../services/slotCapacity.service"),
  prepareSlotReservation: async () => ({}),
  commitSlotReservation: async () => ({
    lock: { _id: new (require("mongoose").Types.ObjectId)() },
    requiredCount: 1,
    expiresAt: new Date(Date.now() + 10 * 60 * 1000),
  }),
}));

const { stubTransactions } = require("./helpers/noTransactionSession");
const Booking = require("../models/Booking");
const Category = require("../models/Category");
const Service = require("../models/service.model");
const User = require("../models/User");
const Zone = require("../models/zone.model");
const UserWallet = require("../models/UserWallet");
const AdminSetting = require("../admin/models/AdminSetting");
const { createBooking } = require("../controllers/booking.controller");
const { addCredit } = require("../services/userWallet.service");

beforeEach(() => {
  stubTransactions();
});
afterEach(() => jest.restoreAllMocks());

async function book(extra) {
  const category = await Category.create({ name: "Salon for Women" });
  await Zone.create({ pincode: "700016" });
  await AdminSetting.create({ pricing: { taxPercent: 18, platformFeePercent: 0, platformFeeFlatInr: 0 } });
  const user = await User.create({ name: "Asha Roy", phone: "9876500001" });
  const facial = await Service.create({ name: "Facial", price: 500, category: category._id, isActive: true });
  await addCredit({ userId: user._id, amount: 300, reason: "referral_reward" });

  const day = new Date(Date.now() + 2 * 24 * 60 * 60 * 1000);
  const pad = (n) => String(n).padStart(2, "0");
  const res = {
    statusCode: 200,
    status(code) { this.statusCode = code; return this; },
    json(body) { this.body = body; return this; },
  };
  await createBooking(
    {
      user,
      body: {
        services: [{ serviceId: String(facial._id), quantity: 1 }],
        serviceCategory: "Salon for Women",
        scheduledDate: `${day.getFullYear()}-${pad(day.getMonth() + 1)}-${pad(day.getDate())}`,
        scheduledTime: "10:00",
        pincode: "700016",
        address: "12 Park Street",
        location: { type: "Point", coordinates: [88.3525, 22.5526] },
        ...extra,
      },
    },
    res
  );
  expect(res.statusCode).toBe(201);
  const stored = await Booking.findById(res.body.booking._id).lean();
  const wallet = await UserWallet.findOne({ userId: user._id }).lean();
  return { stored, wallet };
}

test("with useCredits, 20% of the ₹500 service price comes from credits — not of fees and taxes", async () => {
  const { stored, wallet } = await book({ useCredits: true });

  // ₹500 service + ₹90 GST = ₹590. 20% of 590 would be ₹118; credits cover
  // 20% of the ₹500 only.
  expect(stored.walletAmount).toBe(100);
  expect(stored.totalAmount).toBe(490);
  expect(stored.gstAmount).toBe(90); // tax is on the full price
  expect(wallet.balance).toBe(200);
});

test("without it (older app versions), nothing is spent", async () => {
  const { stored, wallet } = await book({});

  expect(stored.walletAmount).toBe(0);
  expect(stored.totalAmount).toBe(590);
  expect(wallet.balance).toBe(300);
});
