/**
 * =====================================================
 * PRODUCTION PRICING ENGINE
 * Backend is the source of truth for money
 *
 * Supports:
 * - single service booking
 * - multi-service cart
 * - quantity per service
 * - GST calculation
 * - coupon discounts
 * - invoice breakdown
 * =====================================================
 */

const DEFAULT_TAX_PERCENT = 18;

/*
=====================================================
LOAD PRICING SETTINGS FROM ADMIN
Returns sane defaults (0 platform fee, 18% tax)
when no settings document exists.
=====================================================
*/
async function getPricingSettings() {
  const AdminSetting = require("../admin/models/AdminSetting");
  const settings = await AdminSetting.findOne().lean();
  return {
    platformFeePercent: Number(settings?.pricing?.platformFeePercent) || 0,
    platformFeeFlatInr: Number(settings?.pricing?.platformFeeFlatInr) || 0,
    taxPercent:         Number(settings?.pricing?.taxPercent ?? DEFAULT_TAX_PERCENT),
  };
}
exports.getPricingSettings = getPricingSettings;

/*
=====================================================
GET EFFECTIVE PRICING SETTINGS FOR A SPECIFIC SERVICE
If the service has per-service overrides (non-null),
they take precedence over the global defaults.
=====================================================
*/
async function getServicePricingSettings(service) {
  const global = await getPricingSettings();
  return {
    platformFeePercent: service?.platformFeePercent != null ? Number(service.platformFeePercent) : global.platformFeePercent,
    platformFeeFlatInr: service?.platformFeeFlatInr != null ? Number(service.platformFeeFlatInr) : global.platformFeeFlatInr,
    taxPercent:         service?.taxPercent         != null ? Number(service.taxPercent)         : global.taxPercent,
  };
}
exports.getServicePricingSettings = getServicePricingSettings;

/*
=====================================================
PER-SERVICE GST
Every service can carry its own GST rate (Service.taxPercent); blank (null)
means "use the global default from Settings". A cart that mixes rates is taxed
line by line: the coupon discount and the platform fee are spread over the
lines in proportion to their amounts, and each line is taxed at its own rate.
Summed up, that is ONE rate applied to (taxable + platform fee) — the
amount-weighted average of the line rates, which blendTaxPercent returns.

The customer apps mirror blendTaxPercent exactly (QuickQare utils/taxPricing.ts,
web utils/taxPricing.ts) so the bill shown at checkout equals what is charged.
Change one, change all three.
=====================================================
*/

// A service's own rate when it has a usable one, else `fallback`.
function resolveTaxPercent(service, fallback) {
  const raw = service?.taxPercent;
  if (raw === null || raw === undefined || raw === "") return fallback;
  const rate = Number(raw);
  if (!Number.isFinite(rate)) return fallback;
  return Math.min(Math.max(rate, 0), 100);
}
exports.resolveTaxPercent = resolveTaxPercent;

/*
lines = [{ amount, taxPercent }]  (amount = the line's price before discount;
taxPercent null/undefined = the fallback rate)
Returns a single GST % to apply to (taxable + platform fee).
*/
function blendTaxPercent(lines, fallback = DEFAULT_TAX_PERCENT) {
  const rows = (Array.isArray(lines) ? lines : []).map((line) => {
    const rate = Number(line?.taxPercent);
    return {
      amount: Math.max(Number(line?.amount) || 0, 0),
      rate:
        line?.taxPercent === null || line?.taxPercent === undefined || !Number.isFinite(rate)
          ? fallback
          : rate,
    };
  });
  if (!rows.length) return fallback;

  // One rate across the cart (the common case): use it as-is, no arithmetic —
  // exactly what a single global rate always produced.
  const first = rows[0].rate;
  if (rows.every((row) => row.rate === first)) return first;

  const total = rows.reduce((sum, row) => sum + row.amount, 0);
  if (total <= 0) return fallback;
  const weighted = rows.reduce((sum, row) => sum + row.rate * row.amount, 0);
  // 4 decimals: far finer than a rupee on any real bill, and it keeps the
  // server and the apps from disagreeing over float noise in the sum.
  return Math.round((weighted / total) * 10000) / 10000;
}
exports.blendTaxPercent = blendTaxPercent;

/*
Effective GST % for a set of services, resolved against the global default.
Returns { defaultTaxPercent, rates: Map<serviceId, percent> } — an id that is
not in `rates` (unknown service) should be taxed at defaultTaxPercent.
*/
async function getServiceTaxRates(serviceIds = []) {
  const mongoose = require("mongoose");
  const Service = require("../models/service.model");
  const { taxPercent: defaultTaxPercent } = await getPricingSettings();

  const ids = [
    ...new Set(
      (Array.isArray(serviceIds) ? serviceIds : [])
        .map((id) => String(id?._id || id || ""))
        .filter((id) => mongoose.Types.ObjectId.isValid(id))
    ),
  ];
  const rows = ids.length
    ? await Service.find({ _id: { $in: ids } }).select("taxPercent").lean()
    : [];

  const rates = new Map(
    rows.map((row) => [String(row._id), resolveTaxPercent(row, defaultTaxPercent)])
  );
  return { defaultTaxPercent, rates };
}
exports.getServiceTaxRates = getServiceTaxRates;

/*
GST rate for the extra work a partner quotes on site (the estimate). The quote
belongs to the booking, so it follows the booking's PRIMARY service — the job
being done — falling back to the first booked service, then the global rate.
*/
async function getBookingTaxPercent(booking) {
  const lines = Array.isArray(booking?.services) ? booking.services : [];
  const serviceId = booking?.primaryService || lines[0]?.serviceId || booking?.serviceId;
  const { defaultTaxPercent, rates } = await getServiceTaxRates(serviceId ? [serviceId] : []);
  return rates.get(String(serviceId?._id || serviceId || "")) ?? defaultTaxPercent;
}
exports.getBookingTaxPercent = getBookingTaxPercent;

function normalizeText(value = "") {
  return String(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

/*
=====================================================
MEHENDI HAND-PACKAGE PRICING
Tiered price by number of hands (index = hands - 1);
beyond the last tier the total falls back to
round(hands × overflowPerHand) — the per-hand bulk
rate. The tables below are the CODE DEFAULTS; admin
can override any of them via
AdminSetting.mehendiHandsPricing without a deploy
(see getMehendiHandsPriceWithSettings).
=====================================================
*/
const DEFAULT_MEHENDI_HANDS_PRICING = {
  mehendi_minimal_hands: {
    tierPrices: [399, 699, 999, 1199],
    overflowPerHand: 299,
  },
  mehendi_palm_length_hands: {
    tierPrices: [499, 798, 1149, 1499],
    overflowPerHand: 399,
  },
  mehendi_bangle_length_hands: {
    tierPrices: [799, 1199, 1699, 2199],
    overflowPerHand: 569.05, // 599 × 0.95 bulk rate
  },
  mehendi_mid_length_hands: {
    tierPrices: [999, 1499, 2099, 2599],
    overflowPerHand: 629,
  },
  mehendi_elbow_bridal_hands: {
    tierPrices: [1799, 3000],
    overflowPerHand: 1349.25, // 1799 × 0.75 bulk rate
  },
  mehendi_above_elbow_bridal_hands: {
    tierPrices: [2000, 3500],
    // 25% bulk discount on the per-hand rate, mirroring the elbow-length
    // curve. Previously returned null → callers hit `price <= 0` and the
    // booking was rejected with no useful explanation.
    overflowPerHand: 1500, // 2000 × 0.75 bulk rate
  },
};

const MEHENDI_PRICING_RULE_KEYS = Object.keys(DEFAULT_MEHENDI_HANDS_PRICING);

function resolveMehendiHandsPriceFromTable(table, hands = 1) {
  const quantity = Math.max(Number(hands) || 1, 1);
  const tierPrice = Array.isArray(table?.tierPrices)
    ? Number(table.tierPrices[quantity - 1])
    : NaN;
  if (Number.isFinite(tierPrice) && tierPrice > 0) return tierPrice;
  const overflowPerHand = Number(table?.overflowPerHand);
  if (!Number.isFinite(overflowPerHand) || overflowPerHand <= 0) return null;
  return Math.round(quantity * overflowPerHand);
}

// Name-based fallback detection. Only used when the Service record has no
// explicit pricingRuleKey (legacy rows) — an admin rename would silently
// break this matching, which is exactly why pricingRuleKey exists.
function getMehendiPricingRuleKey(serviceName = "") {
  const normalized = normalizeText(serviceName);

  if (normalized.includes("minimal mehendi")) {
    return "mehendi_minimal_hands";
  }

  if (normalized.includes("palm length mehendi")) {
    return "mehendi_palm_length_hands";
  }

  if (normalized.includes("bangle length mehendi")) {
    return "mehendi_bangle_length_hands";
  }

  if (normalized.includes("mid length mehendi")) {
    return "mehendi_mid_length_hands";
  }

  if (normalized.includes("elbow length bridal mehendi")) {
    return "mehendi_elbow_bridal_hands";
  }

  if (normalized.includes("above elbow bridal mehendi")) {
    return "mehendi_above_elbow_bridal_hands";
  }

  return null;
}

// Sync variant — code defaults only. Kept for tests/back-compat; booking
// pricing should use getMehendiHandsPriceWithSettings so admin overrides apply.
function getMehendiHandsPrice(pricingRuleKey, hands = 1) {
  const table = DEFAULT_MEHENDI_HANDS_PRICING[pricingRuleKey];
  if (!table) return null;
  return resolveMehendiHandsPriceFromTable(table, hands);
}

// The table in force for one rule: the admin's override when it has at least
// one positive tier price, otherwise the code default — so a blank or half-filled
// admin form can never zero out live pricing. The charge (below) and what the
// customer app is shown (resolveEffectiveMehendiHandsPricing) both go through
// this, so the price on screen and the price charged cannot drift apart.
function effectiveMehendiHandsTable(pricingRuleKey, override) {
  const hasUsableOverride =
    Array.isArray(override?.tierPrices) &&
    override.tierPrices.some((p) => Number(p) > 0);
  return hasUsableOverride ? override : DEFAULT_MEHENDI_HANDS_PRICING[pricingRuleKey];
}

// Every rule's table in force, as plain numbers, for GET /api/app-config.
// `overrides` is AdminSetting.mehendiHandsPricing (or null for the defaults).
function resolveEffectiveMehendiHandsPricing(overrides) {
  const tables = {};
  for (const key of MEHENDI_PRICING_RULE_KEYS) {
    const table = effectiveMehendiHandsTable(key, overrides?.[key]);
    tables[key] = {
      tierPrices: Array.isArray(table?.tierPrices) ? table.tierPrices.map(Number) : [],
      overflowPerHand: Number(table?.overflowPerHand) || 0,
    };
  }
  return tables;
}

// Admin-overridable variant. Reads AdminSetting.mehendiHandsPricing with a
// 60s cache (same pattern as the useH3Zones flag).
let _mehendiPricingCache = { value: null, expiresAt: 0 };
async function getMehendiHandsPriceWithSettings(pricingRuleKey, hands = 1) {
  if (!DEFAULT_MEHENDI_HANDS_PRICING[pricingRuleKey]) return null;

  if (Date.now() >= _mehendiPricingCache.expiresAt) {
    try {
      const AdminSetting = require("../admin/models/AdminSetting");
      const settings = await AdminSetting.findOne()
        .select("mehendiHandsPricing")
        .lean();
      _mehendiPricingCache = {
        value: settings?.mehendiHandsPricing || null,
        expiresAt: Date.now() + 60_000,
      };
    } catch {
      _mehendiPricingCache.expiresAt = Date.now() + 10_000;
    }
  }

  const table = effectiveMehendiHandsTable(
    pricingRuleKey,
    _mehendiPricingCache.value?.[pricingRuleKey]
  );
  return resolveMehendiHandsPriceFromTable(table, hands);
}

/*
=====================================================
SAFE ROUND (avoid floating errors)
=====================================================
*/
function round(amount) {
  return Math.round(amount);
}

/*
=====================================================
CALCULATE CART BASE AMOUNT
services = [
  { price: 500, quantity: 2 }
]
=====================================================
*/
function calculateBaseAmount(services = []) {
  if (!services.length) return 0;

  return services.reduce((total, item) => {
    const price = Number(item.price || 0);
    const quantity = Number(item.quantity || 1);
    return total + price * quantity;
  }, 0);
}

/*
=====================================================
MAIN PRICING FUNCTION
Supports:
- old → baseAmount
- new → services[]
=====================================================
*/
exports.calculatePricing = ({
  baseAmount = 0,
  services = [],
  discount = 0,
  pricing = {},
  // Optional per-line GST: [{ amount, taxPercent }] (see blendTaxPercent). Left
  // out, the whole bill is taxed at pricing.taxPercent as before.
  taxLines = null,
}) => {
  /*
  =====================================
  DETERMINE BASE AMOUNT
  =====================================
  */
  let calculatedBase = baseAmount;

  if (services?.length) {
    calculatedBase = calculateBaseAmount(services);
  }

  calculatedBase = round(calculatedBase);

  /*
  =====================================
  APPLY DISCOUNT
  =====================================
  */
  const discountAmount = Math.min(
    round(discount),
    calculatedBase
  );

  const taxableAmount = Math.max(
    calculatedBase - discountAmount,
    0
  );

  /*
  =====================================
  PLATFORM FEE  (flat ₹ + % of taxable)
  =====================================
  */
  const platformFeePercent = Number(pricing?.platformFeePercent) || 0;
  const platformFeeFlatInr = Number(pricing?.platformFeeFlatInr) || 0;
  const platformFeeAmount = round(
    (taxableAmount * platformFeePercent) / 100 + platformFeeFlatInr
  );

  /*
  =====================================
  TAX  (% of taxable + platform fee)
  Stored as `gstAmount` for backwards
  compatibility — customer-facing
  label is "Fees and Taxes".
  =====================================
  */
  const fallbackTaxPercent = Number(pricing?.taxPercent ?? DEFAULT_TAX_PERCENT);
  const taxPercent = Array.isArray(taxLines) && taxLines.length
    ? blendTaxPercent(taxLines, fallbackTaxPercent)
    : fallbackTaxPercent;
  const gstAmount = round(
    ((taxableAmount + platformFeeAmount) * taxPercent) / 100
  );

  /*
  =====================================
  FINAL TOTAL
  =====================================
  */
  const totalAmount = round(taxableAmount + platformFeeAmount + gstAmount);

  return {
    baseAmount: calculatedBase,
    discountAmount,
    platformFeeAmount,
    gstAmount,
    totalAmount,

    breakdown: {
      taxableAmount,
      platformFeePercent,
      platformFeeFlatInr,
      taxPercent,
      itemCount: services?.length || 1,
    },
  };
};

exports.DEFAULT_MEHENDI_HANDS_PRICING = DEFAULT_MEHENDI_HANDS_PRICING;
exports.MEHENDI_PRICING_RULE_KEYS = MEHENDI_PRICING_RULE_KEYS;
exports.getMehendiPricingRuleKey = getMehendiPricingRuleKey;
exports.getMehendiHandsPrice = getMehendiHandsPrice;
exports.getMehendiHandsPriceWithSettings = getMehendiHandsPriceWithSettings;
exports.resolveEffectiveMehendiHandsPricing = resolveEffectiveMehendiHandsPricing;
