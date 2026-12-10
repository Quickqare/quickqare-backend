/**
 * A multi-service cart with no slots says which service is the problem, so the
 * customer can remove it and book the rest.
 */
const Partner = require("../models/Partner");
const Category = require("../models/Category");
const Service = require("../models/service.model");
const Zone = require("../models/zone.model");
const { getAvailableSlots, explainNoSlots } = require("../services/slotAvailability_service");

const PINCODE = "700001";
const DATE = "2027-03-10";

async function setup() {
  await Zone.create({ name: "Central", pincode: PINCODE });
  const ac = await Category.create({ name: "AC", slug: "ac", categoryType: "AC" });
  const salon = await Category.create({ name: "Salon for Women", slug: "salon-for-women" });
  const cleaning = await Service.create({ name: "Split AC cleaning", price: 499, category: ac._id, duration: 60 });
  const detan = await Service.create({ name: "Face detan", price: 299, category: salon._id, duration: 30 });
  return { cleaning, detan };
}

function partnerFor(service, phone) {
  return Partner.create({
    name: "Test Partner",
    phone,
    password: "hashed-irrelevant",
    approvalStatus: "APPROVED",
    serviceAreas: [PINCODE],
    services: [{ serviceId: service._id, name: service.name, isActive: true }],
  });
}

const cart = (...services) => ({
  pincode: PINCODE,
  services: services.map((s) => ({ serviceId: String(s._id), quantity: 1 })),
});

test("names the service nobody can do", async () => {
  const { cleaning, detan } = await setup();
  await partnerFor(cleaning, "9000000001");

  expect(await getAvailableSlots(DATE, null, "ac", cart(cleaning, detan))).toEqual([]);
  expect(await explainNoSlots(DATE, cart(cleaning, detan))).toEqual({
    unavailableServices: [{ serviceId: String(detan._id), name: "Face detan" }],
  });
});

test("says when both are available but not in one visit", async () => {
  const { cleaning, detan } = await setup();
  await partnerFor(cleaning, "9000000001");
  await partnerFor(detan, "9000000002");

  expect(await explainNoSlots(DATE, cart(cleaning, detan))).toEqual({ cannotCombine: true });
});

test("suggests nothing when removing services wouldn't help", async () => {
  const { cleaning, detan } = await setup();

  expect(await explainNoSlots(DATE, cart(cleaning, detan))).toEqual({});
  expect(await explainNoSlots(DATE, cart(cleaning))).toEqual({});
});
