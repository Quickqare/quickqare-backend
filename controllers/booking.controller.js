const Booking = require("../models/Booking");
const Partner = require("../models/Partner");
const Service = require("../models/service.model");
const mongoose = require("mongoose");
const Category = require("../models/Category");
const SubCategory = require("../models/SubCategory");
const { creditWallet, debitWallet } = require("./partnerWallet.controller");
const { getAvailableSlots, explainNoSlots } = require("../services/slotAvailability_service");
const {
  spendCredits,
  restorePendingForUser,
  getCreditRefundOffer,
  issueCancellationCredits,
} = require("../services/userWallet.service");
const { payPartnerCancellationShare } = require("../services/cancellationCompensation.service");
const { assignBooking, reassignBooking } = require("../services/assignmentEngine");
const { deriveH3Cell } = require("../utils/h3");
const { getSensitiveFileUrl } = require("../utils/sensitiveFileUrl");
const { parseReceiverContact, bookingReceiverFields } = require("../utils/receiverContact");
const { forwardGeocode } = require("../services/geocode.service");
const {
  getZoneServiceKeysFromValues,
  isZoneServiceEnabled,
  resolveZoneForPincode,
  resolveHubForLocation,
  resolveBookingCategories,
} = require("../services/zone.service");
const { getUseH3Flag } = require("../services/assignmentEngine");
const {
  buildDateTime,
  clearSlotCache,
  syncPartnerOperationalState,
  isACCategory,
  calculateDurationForServices,
  isBookableSlotStart,
} = require("../services/scheduling_service");

// Only start times the slot listing offers (see scheduling_service SLOT GRID).
const OFF_GRID_SLOT_MESSAGE = "Please choose one of the available time slots";
const {
  calculatePricing,
  getPricingSettings,
  getServicePricingSettings,
  getServiceTaxRates,
  getBookingTaxPercent,
  getMehendiPricingRuleKey,
  getMehendiHandsPriceWithSettings,
} = require("../utils/pricing");
const { validateCouponForAmount } = require("../services/coupon.service");
const {
  createGraceCollector,
  computeFreeCancelFields,
  isFreeCancelActive,
} = require("../services/cancellationGrace.service");
const {
  SLOT_LOCK_MINUTES,
  commitSlotReservation,
  markSlotLockPaid,
  prepareSlotReservation,
  releaseSlotCapacityByBookingId,
  reserveSlotCapacityForBooking,
} = require("../services/slotCapacity.service");
const {
  sendJobCancelledPush,
  notifyCustomerOfBookingStatus,
} = require("../services/pushNotification.service");

const { buildCheckoutKey } = require("../utils/checkoutKey");

const PAYMENT_LOCK_MINUTES = SLOT_LOCK_MINUTES;

// Max concurrent unpaid (PENDING_PAYMENT, still-locked) bookings a single
// customer may hold. Guards slot inventory against a script/abuser reserving
// every window without paying. Tunable via env without a code change.
const MAX_ACTIVE_UNPAID_BOOKINGS = Math.max(
  1,
  Number(process.env.MAX_ACTIVE_UNPAID_BOOKINGS || 3)
);

// Sanity caps on a single booking's cart. Without them a request could send
// hundreds of line items or a quantity of 1e9, ballooning the booking document,
// the settlement math, and slot-capacity computations. Generous enough that no
// real customer hits them.
const MAX_CART_ITEMS = Math.max(1, Number(process.env.MAX_CART_ITEMS || 20));
const MAX_ITEM_QUANTITY = Math.max(1, Number(process.env.MAX_ITEM_QUANTITY || 50));

const AdminSetting = require("../admin/models/AdminSetting");

// Admin flag: job-spot selfie verification (60s cache, same pattern as useH3Zones)
let _jobSelfieFlagCache = { value: false, expiresAt: 0 };
async function getJobSelfieFlag() {
  if (Date.now() < _jobSelfieFlagCache.expiresAt) return _jobSelfieFlagCache.value;
  try {
    const s = await AdminSetting.findOne().select("jobSelfieVerificationEnabled").lean();
    _jobSelfieFlagCache = {
      value: Boolean(s?.jobSelfieVerificationEnabled),
      expiresAt: Date.now() + 60_000,
    };
  } catch {
    _jobSelfieFlagCache.expiresAt = Date.now() + 10_000;
  }
  return _jobSelfieFlagCache.value;
}

// Admin-configurable flat penalty (₹) charged when a partner cancels after
// arriving. Cached 60s; falls back to the default if settings are unreachable.
// Live value lives in AdminSetting.cancellation.arrivedCancelPenaltyInr.
const DEFAULT_ARRIVED_CANCEL_PENALTY_INR = 100;
let _arrivedCancelPenaltyCache = { value: DEFAULT_ARRIVED_CANCEL_PENALTY_INR, expiresAt: 0 };
async function getArrivedCancelPenalty() {
  if (Date.now() < _arrivedCancelPenaltyCache.expiresAt) return _arrivedCancelPenaltyCache.value;
  try {
    const s = await AdminSetting.findOne().select("cancellation.arrivedCancelPenaltyInr").lean();
    const raw = s?.cancellation?.arrivedCancelPenaltyInr;
    _arrivedCancelPenaltyCache = {
      value: Number.isFinite(Number(raw)) ? Math.max(0, Number(raw)) : DEFAULT_ARRIVED_CANCEL_PENALTY_INR,
      expiresAt: Date.now() + 60_000,
    };
  } catch {
    _arrivedCancelPenaltyCache.expiresAt = Date.now() + 10_000;
  }
  return _arrivedCancelPenaltyCache.value;
}

const normalizeText = (value = "") =>
  String(value).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

const roundAmount = (value) =>
  Math.round((Number(value || 0) + Number.EPSILON) * 100) / 100;

// Commission / partner-share maths lives in partnerSettlement.service so the
// wallet credit here and the earnings shown in the partner app share one source.
const { calculatePartnerSettlement } = require("../services/partnerSettlement.service");
const { alertOps } = require("../services/opsAlert.service");

/* =======================
   UNPAID-BOOKING LIMIT
   The count used to run only BEFORE the reservation transaction, so
   simultaneous checkouts for different slots each counted the same N and all
   went through — tying up more capacity than the limit allows. Inside the
   transaction every checkout of one customer first writes that customer's own
   User document: concurrent transactions conflict on it, MongoDB retries the
   loser (withTransaction), and the retry counts the winner's booking.
======================= */
const UNPAID_LIMIT_MESSAGE =
  "You have bookings awaiting payment. Please complete or cancel them before creating a new one.";

const activeUnpaidFilter = (userId) => ({
  user: userId,
  status: "PENDING_PAYMENT",
  origin: { $ne: "partner_onspot" },
  lockedUntil: { $gt: new Date() },
});

/* =======================
   A RETRIED CHECKOUT REPLACES THE ABANDONED ONE
   A customer who closes the payment window (or whose app is killed there) and
   books the same slot again used to be blocked by their own unpaid booking: it
   still held the slot, still counted as a use of their coupon, and counted
   toward the unpaid limit. The new checkout cancels it first. If the old payment
   still goes through afterwards, it is refunded like any payment on a cancelled
   booking (services/paymentCapture.service).
======================= */
async function releaseAbandonedCheckouts(userId, scheduledStartAt) {
  if (Number.isNaN(scheduledStartAt?.getTime?.())) return;
  const earlier = await Booking.find({
    ...activeUnpaidFilter(userId),
    "payment.status": { $ne: "PAID" },
    scheduledStartAt,
  })
    .select("_id")
    .lean();

  for (const { _id } of earlier) {
    const cancelled = await Booking.updateOne(
      { _id, status: "PENDING_PAYMENT", "payment.status": { $ne: "PAID" } },
      {
        $set: {
          status: "CANCELLED",
          cancelledBy: "system",
          cancelledAt: new Date(),
          cancelReason: "Replaced by a new checkout",
        },
      }
    );
    if (cancelled.modifiedCount) {
      await releaseSlotCapacityByBookingId(_id, { releaseReason: "replaced_by_new_checkout" });
    }
  }
}

async function assertUnpaidLimitInTransaction(userId, session) {
  const User = require("../models/User");
  await User.updateOne({ _id: userId }, { $inc: { checkoutSeq: 1 } }, { session });
  const unpaid = await Booking.countDocuments(activeUnpaidFilter(userId)).session(session);
  if (unpaid >= MAX_ACTIVE_UNPAID_BOOKINGS) {
    const err = new Error(UNPAID_LIMIT_MESSAGE);
    err.statusCode = 429;
    throw err;
  }
}

/* =======================
   PRIMARY SERVICE OF A CART
   The line worth the most — the main service of the visit — with ties broken
   by service id, so the result never depends on the order the client lists
   the cart in. Only ever called on server-validated booking lines.
======================= */
function pickPrimaryServiceId(lines = []) {
  let best = null;
  for (const line of lines) {
    if (!line?.serviceId) continue;
    const value = Number(line.lineTotal || 0);
    if (
      !best ||
      value > best.value ||
      (value === best.value && String(line.serviceId) < String(best.serviceId))
    ) {
      best = { value, serviceId: line.serviceId };
    }
  }
  return best ? best.serviceId : null;
}
exports.pickPrimaryServiceId = pickPrimaryServiceId;

/* =======================
   USER CREATES BOOKING
======================= */
exports.createBooking = async (req, res) => {
  try {
    const AdminSetting = require("../admin/models/AdminSetting");
    const settings = await AdminSetting.findOne().lean();
    if (settings?.emergencyLockdown || settings?.bookingsDisabled) {
      return res.status(503).json({
        success: false,
        message: settings?.emergencyLockdown
          ? "Service temporarily unavailable. Please try again later."
          : "New bookings are temporarily disabled. Please try again later.",
      });
    }

    // The same cart, slot and address already open for this customer (a double
    // tap, a retry after a dropped connection, or the same cart sent from a
    // second device) is ONE booking: hand the open one back instead of cancelling
    // it and making another, so every device pays the same order.
    const checkoutKey =
      req.body?.scheduledDate && req.body?.scheduledTime && req.body?.pincode
        ? buildCheckoutKey(req.user._id, req.body, req.get?.("idempotency-key") || "")
        : null;
    if (checkoutKey) {
      const open = await Booking.findOne({
        ...activeUnpaidFilter(req.user._id),
        "payment.status": { $ne: "PAID" },
        openCheckoutKey: checkoutKey,
      });
      if (open) {
        return res.status(201).json({
          success: true,
          message: "Booking created. Proceed to payment.",
          booking: open,
          idempotentReplay: true,
        });
      }
    }

    if (req.body?.scheduledDate && req.body?.scheduledTime) {
      await releaseAbandonedCheckouts(
        req.user._id,
        buildDateTime(req.body.scheduledDate, req.body.scheduledTime)
      );
    }

    // Cap how many unpaid, slot-holding bookings one account may have open at
    // once. Each PENDING_PAYMENT booking reserves real SlotCapacity for the
    // payment-lock window, so without a cap a single user (or a runaway client
    // retry loop) could reserve every window in a zone and simply never pay,
    // locking out real customers. Only live-locked, customer-initiated carts
    // count — expired locks and partner_onspot add-ons are excluded.
    // This early check is only the cheap fast path; the binding one runs
    // inside the reservation transaction (assertUnpaidLimitInTransaction).
    const activeUnpaidCount = await Booking.countDocuments(activeUnpaidFilter(req.user._id));
    if (activeUnpaidCount >= MAX_ACTIVE_UNPAID_BOOKINGS) {
      return res.status(429).json({ success: false, message: UNPAID_LIMIT_MESSAGE });
    }

    const {
      services, // NEW (array)
      // primaryService is deliberately NOT read: the server derives it from
      // the cart (it sets the platform fee).
      serviceCategory, // (fallback for old flow)
      serviceId, // (fallback for old flow)
      scheduledDate,
      scheduledTime,
      location,
      pincode,
      address,
      houseDetails,
      landmark,
      receiverName,
      receiverPhone,
      couponCode,
    } = req.body;

    if (!pincode) {
      return res.status(400).json({ success: false, message: "pincode is required" });
    }

    // Who the professional should ask for and call at the door, when the customer
    // booked for someone else. Checked up front: a bad number is the customer's to
    // fix, and shouldn't surface after a slot has been held for them.
    const receiverContact = parseReceiverContact(receiverName, receiverPhone);
    if (receiverContact.error) {
      return res.status(400).json({ success: false, message: receiverContact.error });
    }

    if (!scheduledDate || !scheduledTime) {
      return res.status(400).json({ success: false, message: "scheduledDate and scheduledTime are required" });
    }

    // Validate that the date + time form a real future slot before any DB work.
    let _slotCheck;
    try {
      _slotCheck = buildDateTime(scheduledDate, scheduledTime);
    } catch (dtErr) {
      return res.status(400).json({ success: false, message: dtErr.message });
    }
    if (_slotCheck.getTime() < Date.now() - 5 * 60 * 1000) {
      return res.status(400).json({ success: false, message: "Cannot book a slot that is already in the past" });
    }
    // Same grid as the listing, so overlapping jobs share capacity counters.
    if (!isBookableSlotStart(_slotCheck)) {
      return res.status(400).json({ success: false, message: OFF_GRID_SLOT_MESSAGE });
    }

    // When H3 mode resolves coordinates from a pincode (no client GPS), we reuse
    // them for the booking's stored location + h3Cell so assignment routes correctly.
    let effectiveCoords = null; // [lng, lat]
    // Resolved only in pincode/zone mode (useH3 === false). Stays null in hub
    // mode; the zone-service check below is skipped when it is null.
    let zone = null;

    const useH3 = await getUseH3Flag();
    if (useH3) {
      const coords = location?.coordinates;
      const hasClientGps =
        Array.isArray(coords) &&
        coords.length === 2 &&
        Number.isFinite(Number(coords[0])) &&
        Number.isFinite(Number(coords[1])) &&
        (Number(coords[0]) !== 0 || Number(coords[1]) !== 0);

      let lat;
      let lng;
      let ringFallback = false;
      if (hasClientGps) {
        // Precise GPS — strict exact-cell gate.
        lng = Number(coords[0]);
        lat = Number(coords[1]);
      } else {
        // No GPS (e.g. web pincode-only) — geocode the pincode to a centroid and
        // use the lenient ring gate to absorb pincode-boundary fuzz.
        const geo = await forwardGeocode(pincode, "booking_pincode_fallback");
        if (geo.ok) {
          lat = geo.lat;
          lng = geo.lng;
          ringFallback = true;
        }
      }

      // Per-service gate: every service category in the booking must have an
      // active hub covering this spot. Hubs are per-service and can overlap, so
      // an area served for one service is not automatically served for another.
      const neededCategories = await resolveBookingCategories(req.body);
      const gateCategories = neededCategories.length
        ? neededCategories
        : [{ id: null, name: "Service" }];

      const hasCoords = Number.isFinite(lat) && Number.isFinite(lng);
      for (const cat of gateCategories) {
        const hub = hasCoords
          ? await resolveHubForLocation(lat, lng, { ringFallback, categoryId: cat.id })
          : null;

        if (!hub || hub.isActive === false) {
          return res.status(403).json({
            success: false,
            message: cat.id
              ? `${cat.name} is not available in this area`
              : "Service not available in this area",
          });
        }
        if (hub.customerAppEnabled === false) {
          return res.status(403).json({
            success: false,
            message: "Bookings are currently paused for this area",
          });
        }
        if (hub.partnerAppEnabled === false) {
          return res.status(403).json({
            success: false,
            message: cat.id
              ? `${cat.name} is currently unavailable in this area`
              : "Service is currently unavailable in this area",
          });
        }
      }

      if (hasCoords) {
        effectiveCoords = [lng, lat];
      }
    } else {
      zone = await resolveZoneForPincode(pincode);
      if (!zone || zone.isActive === false) {
        return res.status(403).json({
          success: false,
          message: "Service not available in this pincode",
        });
      }
      if (zone.customerAppEnabled === false) {
        return res.status(403).json({
          success: false,
          message: "Bookings are currently paused for this pincode",
        });
      }
      if (zone.partnerAppEnabled === false) {
        return res.status(403).json({
          success: false,
          message: "Service is currently unavailable in this pincode",
        });
      }
    }

    let bookingServices = [];
    let baseAmount = 0;
    // Never the client's primaryService — see pickPrimaryServiceId below.
    let finalPrimaryService = null;
    const categorySlugCache = new Map();
    const allServiceCancellationTiers = [];
    // Most lenient free-cancel (grace) config across booked services.
    const {
      collect: collectCancellationGrace,
      merged: mergedCancellationGrace,
    } = createGraceCollector();
    // Add-ons that can't be booked on their own — they need a Mehendi hand
    // design in the same booking. "Mehendi for guests" isn't a feet option but
    // shares the same restriction (a guest add-on with no main design is not a
    // real booking). It is still excluded from counting AS a hand design below,
    // so it can never satisfy its own requirement.
    const mehendiRestrictedFeetOnly = new Set(["feet", "basic feet", "ankle", "above ankle", "mehendi for guests"]);
    const mehendiAllFeetOptions = new Set([
      "feet",
      "basic feet",
      "ankle",
      "above ankle",
      "mid leg",
      "below knee",
    ]);

    const resolveServiceCategorySlug = async (service) => {
      const legacyCategory = String(service?.legacyCategory || "").toLowerCase().trim();
      if (legacyCategory) {
        return legacyCategory;
      }

      const categoryId = String(service?.category || "").trim();
      if (!mongoose.Types.ObjectId.isValid(categoryId)) {
        return "";
      }

      if (categorySlugCache.has(categoryId)) {
        return categorySlugCache.get(categoryId);
      }

      const category = await Category.findById(categoryId).select("slug name").lean();
      const resolved = String(category?.slug || category?.name || "")
        .toLowerCase()
        .trim();
      categorySlugCache.set(categoryId, resolved);
      return resolved;
    };

    // Admin can switch off a service, its sub-category or its category (the
    // category switch does not cascade to services). Listings hide switched-off
    // services, but a stale cart or a direct API call can still send one.
    const switchedOffCache = new Map();
    const isSwitchedOff = async (service) => {
      if (service?.isActive === false) return true;
      for (const [Model, ref] of [[Category, service?.category], [SubCategory, service?.subCategory]]) {
        const id = String(ref || "").trim();
        if (!mongoose.Types.ObjectId.isValid(id)) continue;
        if (!switchedOffCache.has(id)) {
          const row = await Model.findById(id).select("isActive").lean();
          switchedOffCache.set(id, row?.isActive === false);
        }
        if (switchedOffCache.get(id)) return true;
      }
      return false;
    };

    /* =====================
       NEW MULTI-SERVICE FLOW
    ===================== */
    if (services && services.length > 0) {
      const Service = require("../models/service.model");

      // Cap cart size before any per-item work.
      if (services.length > MAX_CART_ITEMS) {
        return res.status(400).json({
          success: false,
          message: `A booking can contain at most ${MAX_CART_ITEMS} services.`,
        });
      }

      for (const item of services) {
        const incomingServiceId = String(item?.serviceId || "");

        if (!mongoose.Types.ObjectId.isValid(incomingServiceId)) {
          return res.status(400).json({
            success: false,
            message: `Invalid serviceId: ${incomingServiceId}`,
          });
        }

        const service = await Service.findById(incomingServiceId);

        if (!service) {
          return res.status(404).json({
            success: false,
            message: `Service not found: ${incomingServiceId}`,
          });
        }

        if (await isSwitchedOff(service)) {
          return res.status(400).json({
            success: false,
            message: `${service.name} is currently unavailable`,
          });
        }

        const categorySlug = await resolveServiceCategorySlug(service);
        const quantity = Math.min(Math.max(Number(item.quantity || 1), 1), MAX_ITEM_QUANTITY);
        // Pricing is ALWAYS taken from the server-side Service record. The
        // client-supplied price is never trusted — a tampered request could
        // otherwise set an arbitrary amount. A service with no valid configured
        // price is rejected outright rather than falling back to client input.
        const price = Number(service.price || 0);

        if (price <= 0) {
          return res.status(400).json({
            success: false,
            message: `Invalid price configured for service: ${service._id}`,
          });
        }

        // Mehendi hand designs use tiered "package" pricing by number of hands
        // (e.g. 2 hands of Minimal Mehendi = ₹699, not 2 × ₹399 = ₹798). The
        // per-hand base price stays in `price`; only the line total is tiered.
        // Everything else falls back to plain price × quantity.
        // The explicit Service.pricingRuleKey wins; name matching is the
        // legacy fallback and breaks silently if the service is renamed.
        const mehendiPricingRuleKey =
          service.pricingRuleKey || getMehendiPricingRuleKey(service.name);
        const mehendiPackageTotal = mehendiPricingRuleKey
          ? await getMehendiHandsPriceWithSettings(mehendiPricingRuleKey, quantity)
          : null;
        const itemTotal = mehendiPackageTotal != null
          ? mehendiPackageTotal
          : price * quantity;
        const categoryValue =
          categorySlug || (service.category ? String(service.category) : "");
        const subCategoryValue = service.subCategory
          ? String(service.subCategory)
          : "";

        baseAmount += itemTotal;

        bookingServices.push({
          serviceId: service._id,
          name: service.name,
          price,
          lineTotal: itemTotal,
          quantity,
          category: categoryValue,
          subCategory: subCategoryValue,
        });

        // Collect cancellation tiers from each service for snapshot
        if (Array.isArray(service.cancellationTiers) && service.cancellationTiers.length > 0) {
          allServiceCancellationTiers.push(service.cancellationTiers);
        }
        collectCancellationGrace(service);
      }

      const normalizedMehendiNames = bookingServices
        .filter((item) => String(item.category || "").toLowerCase().includes("mehendi"))
        .map((item) => String(item.name || "").toLowerCase().trim());

      const hasRestrictedFeetOnly = normalizedMehendiNames.some((name) =>
        mehendiRestrictedFeetOnly.has(name)
      );
      const hasHandDesign = normalizedMehendiNames.some((name) => {
        if (name === "mehendi for guests") return false;
        if (mehendiAllFeetOptions.has(name)) return false;
        return true;
      });
      const hasBridalDesign = normalizedMehendiNames.some((name) =>
        name.includes("bridal mehendi")
      );

      if (hasRestrictedFeetOnly && !hasHandDesign) {
        return res.status(400).json({
          success: false,
          message:
            "Guest mehendi, Basic Feet, Ankle, and Above Ankle add-ons require a Mehendi hand design. Mid Leg and Below Knee can be booked separately.",
        });
      }

      if (hasHandDesign || hasBridalDesign) {
        baseAmount = 0;
        bookingServices = bookingServices.map((item) => {
          const normalizedItemName = normalizeText(item.name);
          if (
            hasBridalDesign &&
            (normalizedItemName === "basic feet" || normalizedItemName === "feet")
          ) {
            return {
              ...item,
              lineTotal: 0,
            };
          }
          const isDiscountedLegAddon =
            normalizedItemName === "mid leg" || normalizedItemName === "below knee";
          if (!isDiscountedLegAddon) {
            baseAmount += Number(item.lineTotal || 0);
            return item;
          }

          const discountedLineTotal = Math.round(
            Number(item.price || 0) * Math.max(Number(item.quantity || 1), 1) * 0.66
          );

          baseAmount += discountedLineTotal;
          return {
            ...item,
            lineTotal: discountedLineTotal,
          };
        });
      }

    }

    /* =====================
       OLD SINGLE SERVICE FLOW
       (BACKWARD COMPATIBILITY)
    ===================== */
    else if (serviceId) {
      if (!mongoose.Types.ObjectId.isValid(String(serviceId))) {
        return res.status(400).json({
          success: false,
          message: "Invalid serviceId",
        });
      }

      // Fetch the service so the zone-service validation below has its
      // category/name to inspect. Without this, legacy single-service bookings
      // bypass the zone-service-enablement check entirely.
      const Service = require("../models/service.model");
      const legacyService = await Service.findById(serviceId).lean();
      if (!legacyService) {
        return res.status(404).json({
          success: false,
          message: `Service not found: ${serviceId}`,
        });
      }

      // Same switched-off rule as the multi-service flow.
      if (await isSwitchedOff(legacyService)) {
        return res.status(400).json({
          success: false,
          message: `${legacyService.name} is currently unavailable`,
        });
      }

      const legacyCategorySlug = await resolveServiceCategorySlug(legacyService);

      // Restricted Mehendi add-ons (guest mehendi, basic feet, ankle, above
      // ankle) can never be booked on their own — they require a hand design in
      // the same booking, which the single-service format can't carry. The
      // multi-service flow rejects this too; this closes the legacy loophole so
      // the restriction holds no matter which booking format a client uses.
      if (
        String(legacyCategorySlug || "").toLowerCase().includes("mehendi") &&
        mehendiRestrictedFeetOnly.has(normalizeText(legacyService.name))
      ) {
        return res.status(400).json({
          success: false,
          message:
            "Guest mehendi, Basic Feet, Ankle, and Above Ankle add-ons require a Mehendi hand design and can't be booked on their own.",
        });
      }

      // Pricing is ALWAYS taken from the server-side Service record — same
      // rule as the multi-service flow. This path previously hardcoded ₹500,
      // which let a replayed legacy-format request book ANY service at a flat
      // ₹500 regardless of its real price.
      const legacyPrice = Number(legacyService.price || 0);
      if (legacyPrice <= 0) {
        return res.status(400).json({
          success: false,
          message: `Invalid price configured for service: ${legacyService._id}`,
        });
      }
      bookingServices.push({
        serviceId: legacyService._id,
        name: legacyService.name,
        price: legacyPrice,
        lineTotal: legacyPrice,
        quantity: 1,
        category:
          legacyCategorySlug ||
          (legacyService.category ? String(legacyService.category) : ""),
        subCategory: legacyService.subCategory
          ? String(legacyService.subCategory)
          : "",
      });

      baseAmount = legacyPrice;

      // Same cancellation-tier snapshot rule as the multi-service flow.
      if (
        Array.isArray(legacyService.cancellationTiers) &&
        legacyService.cancellationTiers.length > 0
      ) {
        allServiceCancellationTiers.push(legacyService.cancellationTiers);
      }
      collectCancellationGrace(legacyService);
    }

    else {
      return res.status(400).json({
        success: false,
        message: "Services or serviceId is required",
      });
    }

    // The primary service decides the platform fee (its override, else the
    // global default) and the GST of any on-site estimate, so it is derived
    // HERE from the validated cart, after every line total is final — never
    // taken from the request. A client-sent primaryService used to be trusted
    // as long as it looked like an id, so any catalog service's (lower) fee
    // could be applied to a cart that didn't contain it, and the cart's order
    // picked between the services that were in it.
    finalPrimaryService = pickPrimaryServiceId(bookingServices);

    const zoneServiceKeys = getZoneServiceKeysFromValues([
      serviceCategory,
      ...bookingServices.map((item) => item.category),
      ...bookingServices.map((item) => item.name),
    ]);

    // Only enforced in pincode/zone mode. In hub mode zone is null and the hub's
    // own availability was already checked above, so skip this gate.
    if (zone && !isZoneServiceEnabled(zone, zoneServiceKeys)) {
      return res.status(403).json({
        success: false,
        message: "Selected service is not enabled in this pincode",
      });
    }

      /* =====================
         COUPON LOGIC
      ===================== */
      let discountAmount = 0;
      let appliedCoupon = null;

      const couponCodeClean = String(couponCode || "").trim();
      if (couponCodeClean) {
        const couponResult = await validateCouponForAmount({
          code: couponCodeClean,
          amount: baseAmount,
          customerId: req.user?._id || null,
          serviceIds: bookingServices.map((s) => String(s.serviceId)),
          // A coupon limited to certain services discounts only those lines.
          lines: bookingServices.map((s) => ({ serviceId: String(s.serviceId), amount: s.lineTotal })),
        });

        discountAmount = couponResult.discount;
        appliedCoupon = couponResult.coupon;
      }

      /* =====================
         PRICE CALCULATION
      ===================== */
      // Platform fee: the primary service's override if set, otherwise the
      // global default.
      const _primaryServiceDoc = finalPrimaryService
        ? await require("../models/service.model").findById(finalPrimaryService).lean()
        : null;
      const pricingSettings = await getServicePricingSettings(_primaryServiceDoc);
      // GST is per service: each line carries its own rate (service override,
      // else the global default) and a cart that mixes rates is taxed line by
      // line — see blendTaxPercent in utils/pricing.js. The rate each line was
      // taxed at is frozen onto it below.
      const { defaultTaxPercent, rates: serviceTaxRates } = await getServiceTaxRates(
        bookingServices.map((item) => item.serviceId)
      );
      const taxedServices = bookingServices.map((item) => ({
        ...item,
        taxPercent: serviceTaxRates.get(String(item.serviceId)) ?? defaultTaxPercent,
      }));
      const pricing = calculatePricing({
      baseAmount,
      discount: discountAmount,
      pricing: pricingSettings,
      taxLines: taxedServices.map((item) => ({
        amount: item.lineTotal,
        taxPercent: item.taxPercent,
      })),
    });

    const scheduledStartAt = buildDateTime(scheduledDate, scheduledTime);

    // Elapsed duration is team-aware: for AC/mehendi the shared packer's
    // makespan applies (multiple partners work in parallel, so the visit is
    // as long as the longest single partner's share, not the sum of all
    // service durations). Other categories keep the summed duration.
    // isACCategory is token-aware — the old raw substring match on "ac" also
    // matched names like "Face pack" ("pack" ⊃ "ac").
    const isAC = [
      serviceCategory,
      ...bookingServices.map((s) => s.category),
      ...bookingServices.map((s) => s.name),
    ].some((v) => isACCategory(String(v || "")));
    const estimatedDurationMinutes = await calculateDurationForServices(
      bookingServices,
      { isAC }
    );

    const scheduledEndAt = new Date(
      scheduledStartAt.getTime() + estimatedDurationMinutes * 60 * 1000
    );

    /* =====================
       CREATE BOOKING + RESERVE SLOT CAPACITY
       The reservation is written before payment starts so two customers cannot
       both pay for the same limited slot.
    ===================== */
    // Compute cancellation tiers snapshot — most lenient refundPercent at each threshold
    // across all booked services. Falls back to [] (global defaults apply at cancel time).
    const cancellationTiersSnapshot = mergeCancellationTiers(allServiceCancellationTiers);

    // Free-cancel window from NOW (every-booking window, longer for
    // last-minute orders, none past the customer's free-cancel limit) —
    // checked ahead of the tiers in cancelBookingByUser.
    const freeCancelFields = await computeFreeCancelFields({
      merged: mergedCancellationGrace,
      scheduledStartAt,
      userId: req.user._id,
    });

    const bookingPayload = {
      user: req.user._id,
      services: taxedServices,
      primaryService: finalPrimaryService,
      serviceCategory:
        typeof serviceCategory === "string" && serviceCategory.trim()
          ? serviceCategory.trim()
          : bookingServices[0]?.category || "general",
      // Validated ids only (a stray client serviceId alongside a cart used to be
      // stored as-is, and it feeds the slot category key + estimate GST).
      serviceId: finalPrimaryService ?? null,
      pincode,
      h3Cell: (() => {
        const coords = effectiveCoords || location?.coordinates;
        if (Array.isArray(coords) && coords.length === 2) {
          return deriveH3Cell(coords[1], coords[0]); // GeoJSON is [lng, lat]
        }
        return null;
      })(),
      address: String(address || "").trim(),
      houseDetails: houseDetails ? String(houseDetails).trim() : null,
      landmark: landmark ? String(landmark).trim() : null,
      ...bookingReceiverFields(receiverContact, req.user),
      couponCode: appliedCoupon ? appliedCoupon.code : null,
      couponId: appliedCoupon ? appliedCoupon._id : null,
      couponDiscountAmount: discountAmount,
      baseAmount: pricing.baseAmount,
      discountAmount: pricing.discountAmount,
      platformFeeAmount: pricing.platformFeeAmount,
      gstAmount: pricing.gstAmount,
      totalAmount: pricing.totalAmount,
      scheduledDate: new Date(scheduledDate),
      scheduledTime,
      scheduledStartAt,
      scheduledEndAt,
      estimatedDurationMinutes,
      // Use the pincode-geocoded coords when the client sent none, so the stored
      // location matches the h3Cell used for assignment.
      location: effectiveCoords
        ? { type: "Point", coordinates: effectiveCoords }
        : location,
      lockedUntil: new Date(Date.now() + PAYMENT_LOCK_MINUTES * 60 * 1000),
      lockedCapacityMinutes: estimatedDurationMinutes,
      payment: { status: "PENDING" },
      status: "PENDING_PAYMENT",
      ...(checkoutKey ? { openCheckoutKey: checkoutKey } : {}),
      cancellationTiersSnapshot,
      cancellationPolicyTypeSnapshot: "BEFORE_SERVICE",
      ...freeCancelFields,
    };

    // PHASE A — expensive per-window eligibility reads + fast availability
    // precheck, OUTSIDE the transaction. A full slot 409s here without ever
    // opening a transaction or inserting a Booking row. The payload has every
    // field the snapshot path reads, so no created document is needed yet.
    // Oversell safety does not depend on this precheck — commitSlotReservation
    // re-checks reservedUnits atomically at write time.
    let preparedReservation;
    try {
      preparedReservation = await prepareSlotReservation(bookingPayload);
    } catch (prepareError) {
      const code = prepareError?.statusCode || 500;
      if (code !== 409) console.error("Booking reservation precheck error:", prepareError);
      return res.status(code).json({
        success: false,
        message:
          code === 409
            ? prepareError.message || "Selected slot is no longer available"
            : prepareError.message || "Booking creation failed",
      });
    }

    // PHASE B — transaction holds only fast atomic writes: Booking insert,
    // guarded $inc per slot window, SlotLock insert, Booking update. Keeping it
    // this small shrinks the write-conflict window when many customers race
    // for the same slot.
    // QuickQare credits, only when the customer asked to use them. Credits held
    // by an earlier cancelled booking come back first.
    const useCredits = req.body?.useCredits === true;
    if (useCredits) await restorePendingForUser(req.user._id);

    const session = await mongoose.startSession();
    let booking = null;

    try {
      await session.withTransaction(async () => {
        await assertUnpaidLimitInTransaction(req.user._id, session);

        const bookingId = new mongoose.Types.ObjectId();
        const walletAmount = useCredits
          ? await spendCredits({
              userId: req.user._id,
              // Credits cover the service price only — never the fees and taxes.
              eligibleAmount: pricing.breakdown?.taxableAmount ?? pricing.baseAmount - pricing.discountAmount,
              bookingId,
              session,
            })
          : 0;

        const [createdBooking] = await Booking.create(
          [
            {
              ...bookingPayload,
              _id: bookingId,
              walletAmount,
              totalAmount: Math.round((pricing.totalAmount - walletAmount) * 100) / 100,
            },
          ],
          { session }
        );
        booking = createdBooking;

        const reservation = await commitSlotReservation(booking, preparedReservation, { session });
        booking.slotLockId = reservation.lock._id;
        booking.slotReservationUnits = reservation.requiredCount;
        booking.slotReservationExpiresAt = reservation.expiresAt;
        booking.lockedUntil = reservation.expiresAt;
        booking.lockedCapacityMinutes = estimatedDurationMinutes;
      });
    } catch (reserveError) {
      const code = reserveError?.statusCode || 500;
      // Lost a race with an identical concurrent request: it won the unique
      // open-checkout key. Return ITS booking (same cart, same order) rather than
      // an error. A stale unpaid booking with an expired lock is released so the
      // retry can proceed.
      if (reserveError?.code === 11000 && checkoutKey && /openCheckoutKey/.test(String(reserveError.message))) {
        const winner = await Booking.findOne({
          user: req.user._id,
          status: "PENDING_PAYMENT",
          "payment.status": { $ne: "PAID" },
          openCheckoutKey: checkoutKey,
        });
        if (winner && winner.lockedUntil && winner.lockedUntil.getTime() > Date.now()) {
          return res.status(201).json({
            success: true,
            message: "Booking created. Proceed to payment.",
            booking: winner,
            idempotentReplay: true,
          });
        }
        if (winner) {
          const expired = await Booking.updateOne(
            { _id: winner._id, status: "PENDING_PAYMENT", "payment.status": { $ne: "PAID" } },
            {
              $set: {
                status: "CANCELLED",
                "payment.status": "FAILED",
                cancelledBy: "system",
                cancelledAt: new Date(),
                cancelReason: "Payment window expired",
              },
            }
          );
          if (expired.modifiedCount) {
            await releaseSlotCapacityByBookingId(winner._id, { releaseReason: "payment_order_expired" });
          }
        }
        return res.status(409).json({
          success: false,
          retryable: true,
          message: "Your previous checkout was just refreshed. Please try again.",
        });
      }
      if (code === 429) {
        return res.status(429).json({ success: false, message: UNPAID_LIMIT_MESSAGE });
      }
      if (code === 409) {
        return res.status(409).json({
          success: false,
          message: reserveError.message || "Selected slot is no longer available",
        });
      }

      console.error("Booking reservation error:", reserveError);
      return res.status(code).json({
        success: false,
        message: reserveError.message || "Booking creation failed",
      });
    } finally {
      await session.endSession();
    }

    // Bust the slot cache for this pincode+date so any other customer
    // immediately sees the updated availability without waiting for TTL.
    clearSlotCache(pincode, scheduledDate);

    return res.status(201).json({
      success: true,
      message: "Booking created. Proceed to payment.",
      booking,
    });
  } catch (error) {
    console.error("Create booking error:", error);
    return res.status(500).json({
      success: false,
      message: error?.message || "Booking creation failed",
    });
  }
};
/* =======================
   GET AVAILABLE SLOTS
======================= */
exports.getAvailableSlots = async (req, res) => {
  try {
    const input = req.method === "POST" ? req.body || {} : req.query || {};
    const date = input.date;
    const serviceCategory = input.serviceCategory;
    const serviceId = input.serviceId;
    const services = Array.isArray(input.services) ? input.services : [];
    const pincode = input.pincode;
    const latitude = Number(input.latitude);
    const longitude = Number(input.longitude);

    if (!date || (!serviceCategory && !serviceId && !services.length)) {
      return res.status(400).json({
        message: "date and serviceId, services, or serviceCategory are required",
      });
    }

    const options = {
      services,
      pincode,
      location:
        Number.isFinite(latitude) && Number.isFinite(longitude)
          ? {
              type: "Point",
              coordinates: [longitude, latitude],
            }
          : null,
    };
    const slots = await getAvailableSlots(date, serviceId, serviceCategory, options);

    res.json({
      success: true,
      date,
      slots,
      ...(slots.length ? {} : await explainNoSlots(date, options)),
    });
  } catch (error) {
    console.error("getAvailableSlots error:", error);
    res.status(500).json({ message: "Unable to load slots. Please try again." });
  }
};

/* =======================
   PARTNER STARTS TRAVEL
   Guards: must be assigned partner; status must be PARTNER_ACCEPTED or CONFIRMED.
   Side effects:
     - estimates ETA from partner location → customer location
     - notifies user via socket
======================= */
exports.markOnTheWay = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const partnerId = req.partner?._id;
    if (!partnerId) return res.status(401).json({ message: "Partner auth required" });

    const booking = await Booking.findById(bookingId).populate(
      "partner",
      "location"
    );
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // Authorization: must be assigned to this booking
    const pid = String(partnerId);
    const isAssigned =
      booking.partner?._id?.toString() === pid ||
      (booking.additionalPartners || []).some((p) => p.toString() === pid);
    if (!isAssigned) {
      return res.status(403).json({ message: "Not assigned to this booking" });
    }

    // Already on the way or further along — a teammate got there first, or a
    // double tap / network retry. Idempotent success, nothing re-notified.
    if (["ON_THE_WAY", "ARRIVED", "IN_PROGRESS"].includes(booking.status)) {
      return res.json({ success: true, message: "Already on the way", status: booking.status });
    }

    // Status guard
    if (!["PARTNER_ACCEPTED", "CONFIRMED"].includes(booking.status)) {
      return res.status(400).json({
        message: `Cannot mark on-the-way from status ${booking.status}`,
      });
    }

    // The app sends where the partner is as they set off — fresher than the
    // last background ping. Store it (the customer's live map starts there).
    const startLat = Number(req.body?.latitude);
    const startLng = Number(req.body?.longitude);
    const hasStartCoords =
      Number.isFinite(startLat) && Number.isFinite(startLng) &&
      Math.abs(startLat) <= 90 && Math.abs(startLng) <= 180 && !(startLat === 0 && startLng === 0);
    if (hasStartCoords) {
      const now = new Date();
      await Partner.updateOne(
        { _id: partnerId },
        {
          $set: {
            location: { type: "Point", coordinates: [startLng, startLat] },
            lastLocationAt: now,
            lastOnlineAt: now,
          },
        }
      );
    }

    // ETA — naive haversine + 3 min/km (Indian traffic baseline)
    let etaMinutes = null;
    let estimatedArrivalAt = null;
    try {
      const partnerCoords = hasStartCoords
        ? [startLng, startLat]
        : booking.partner?.location?.coordinates;
      const customerCoords = booking.location?.coordinates;
      if (
        Array.isArray(partnerCoords) &&
        Array.isArray(customerCoords) &&
        partnerCoords.length === 2 &&
        customerCoords.length === 2
      ) {
        const [pLng, pLat] = partnerCoords.map(Number);
        const [cLng, cLat] = customerCoords.map(Number);
        const toRad = (v) => (v * Math.PI) / 180;
        const R = 6371;
        const dLat = toRad(cLat - pLat);
        const dLng = toRad(cLng - pLng);
        const a =
          Math.sin(dLat / 2) ** 2 +
          Math.cos(toRad(pLat)) *
            Math.cos(toRad(cLat)) *
            Math.sin(dLng / 2) ** 2;
        const km = 2 * R * Math.asin(Math.sqrt(a));
        etaMinutes = Math.max(5, Math.round(km * 3));
        estimatedArrivalAt = new Date(Date.now() + etaMinutes * 60 * 1000);
      }
    } catch (e) {
      // ETA is best-effort; partner can still proceed without it
    }

    // ATOMIC, guarded on the status we validated above — a full-doc save here
    // could overwrite a concurrent transition (cancel, reassignment) with
    // stale state. Same pattern as markArrived/startService.
    const updated = await Booking.findOneAndUpdate(
      { _id: booking._id, status: { $in: ["PARTNER_ACCEPTED", "CONFIRMED"] },
        $or: [{ partner: partnerId }, { additionalPartners: partnerId }] },
      {
        $set: {
          status: "ON_THE_WAY",
          onTheWayAt: new Date(),
          onTheWayPartner: partnerId,
          estimatedArrivalAt,
        },
      },
      { new: true }
    );

    if (!updated) {
      return res.status(409).json({ message: "Booking status changed concurrently — please refresh" });
    }

    if (hasStartCoords) {
      await require("../services/tripLocation").publishTripPoint(
        updated._id, partnerId, startLat, startLng, updated.onTheWayAt
      ).catch(() => console.warn("Initial trip location unavailable"));
    }

    // Notify user with ETA only.
    if (global.io) {
      global.io.to(`user_${booking.user}`).emit("booking_update", {
        bookingId: booking._id.toString(),
        status: "ON_THE_WAY",
        etaMinutes,
        estimatedArrivalAt,
      });
    }

    notifyCustomerOfBookingStatus(booking.user, "ON_THE_WAY", booking._id);

    res.json({
      success: true,
      message: "Partner marked on the way",
      etaMinutes,
      estimatedArrivalAt,
    });
  } catch (err) {
    console.error("markOnTheWay error:", err);
    res.status(500).json({ message: "Failed to update status" });
  }
};

/* =======================
   ARRIVAL PROOF
======================= */
// How close "Arrived" must be to the customer's pinned location.
const ARRIVED_MAX_DISTANCE_METERS = Number(process.env.ARRIVED_MAX_DISTANCE_METERS || 300);
// A stored location ping older than this doesn't count as "where they are now".
const ARRIVAL_LOCATION_FRESH_MS = 10 * 60 * 1000;
// Reported GPS accuracy is credited up to this much (indoor fixes drift).
const ARRIVAL_ACCURACY_SLACK_METERS = 100;

const validLatLng = (lat, lng) =>
  Number.isFinite(lat) && Number.isFinite(lng) &&
  Math.abs(lat) <= 90 && Math.abs(lng) <= 180 && !(lat === 0 && lng === 0);

/**
 * Where the partner is vs the customer's pin.
 * Returns { verified, tooFar, distanceMeters } — distanceMeters is NaN when
 * there was nothing to compare (no fresh location, or the booking has no pin).
 */
function assessArrivalLocation(booking, partner, body = {}, now = Date.now()) {
  const [bLng, bLat] = (booking?.location?.coordinates || []).map(Number);
  if (!validLatLng(bLat, bLng)) return { verified: false, tooFar: false, distanceMeters: NaN };

  let lat = Number(body?.latitude);
  let lng = Number(body?.longitude);
  let accuracy = Number(body?.accuracy);
  if (!validLatLng(lat, lng)) {
    const [pLng, pLat] = (partner?.location?.coordinates || []).map(Number);
    const pingAge = partner?.lastLocationAt ? now - new Date(partner.lastLocationAt).getTime() : Infinity;
    if (!validLatLng(pLat, pLng) || pingAge > ARRIVAL_LOCATION_FRESH_MS) {
      return { verified: false, tooFar: false, distanceMeters: NaN };
    }
    lat = pLat;
    lng = pLng;
    accuracy = NaN;
  }

  const distanceMeters = haversineMeters(lat, lng, bLat, bLng);
  const slack = Number.isFinite(accuracy) ? Math.min(Math.max(accuracy, 0), ARRIVAL_ACCURACY_SLACK_METERS) : 0;
  const tooFar = distanceMeters - slack > ARRIVED_MAX_DISTANCE_METERS;
  return { verified: !tooFar, tooFar, distanceMeters };
}

/* =======================
   PARTNER ARRIVED
   Optional intermediate state — useful for SLA tracking. Requires being
   near the customer (assessArrivalLocation).
======================= */
exports.markArrived = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const partnerId = req.partner?._id;
    if (!partnerId) return res.status(401).json({ message: "Partner auth required" });

    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    const pid = String(partnerId);
    const isAssigned =
      booking.partner?.toString() === pid ||
      (booking.additionalPartners || []).some((p) => p.toString() === pid);
    if (!isAssigned) {
      return res.status(403).json({ message: "Not assigned to this booking" });
    }

    // Already arrived or started (teammate first / retry) — idempotent success.
    if (["ARRIVED", "IN_PROGRESS"].includes(booking.status)) {
      return res.json({ success: true, message: "Arrival already recorded", status: booking.status });
    }

    if (booking.status !== "ON_THE_WAY") {
      return res.status(400).json({
        message: `Cannot mark arrived from status ${booking.status}`,
      });
    }

    // Proof of arrival: the partner must be near the customer. Uses the GPS
    // the app sends with the tap, else their last location ping if it's
    // fresh. Too far → refused. No usable location → allowed but unverified,
    // and an unverified arrival can't close the booking as the customer's
    // fault (no-refund cancel — see cancelBooking).
    const arrival = assessArrivalLocation(booking, req.partner, req.body);
    if (arrival.tooFar) {
      const away =
        arrival.distanceMeters >= 1000
          ? `${(arrival.distanceMeters / 1000).toFixed(1)} km`
          : `${Math.round(arrival.distanceMeters)} m`;
      return res.status(400).json({
        code: "NOT_AT_CUSTOMER",
        message: `You're about ${away} from the customer's address. Tap "Arrived" when you reach their door.`,
        distanceMeters: Math.round(arrival.distanceMeters),
      });
    }

    const arrivedAt = new Date();
    const updated = await Booking.findOneAndUpdate(
      { _id: bookingId, status: "ON_THE_WAY" },
      {
        $set: {
          status: "ARRIVED",
          arrivedAt,
          arrivedLocationVerified: arrival.verified,
          arrivedDistanceMeters: Number.isFinite(arrival.distanceMeters)
            ? Math.round(arrival.distanceMeters)
            : null,
        },
      },
      { new: true }
    );

    if (!updated) {
      return res.status(409).json({ message: "Booking status changed concurrently — please refresh" });
    }

    if (global.io) {
      global.io.to(`user_${updated.user}`).emit("booking_update", {
        bookingId: updated._id.toString(),
        status: "ARRIVED",
        arrivedAt,
      });
    }

    notifyCustomerOfBookingStatus(updated.user, "ARRIVED", updated._id);

    res.json({ success: true, message: "Arrival recorded" });
  } catch (err) {
    console.error("markArrived error:", err);
    res.status(500).json({ message: "Failed to update status" });
  }
};

/* =======================
   PARTNER REPORTS AN ON-SITE ISSUE
   e.g. "customer not available" / "asked me to come later".
   Deliberately minimal: records an audit entry + pings ops. It does NOT
   change booking status, apply fees, or issue refunds — a human decides.
   This exists to (a) give partners a way to flag the problem instead of
   silently cancelling, and (b) measure how often it happens before we
   invest in an automated fee/reschedule rule.
======================= */
const PARTNER_REPORT_ISSUE_TYPES = [
  "CUSTOMER_NOT_AVAILABLE",
  "CUSTOMER_ASKED_LATER",
  "CUSTOMER_NOT_REACHABLE",
  "WRONG_ADDRESS",
  "OTHER",
];

// Subset that means "the customer is the reason the job can't proceed". For
// these, both apps surface a cancel button: customer cancels → no refund;
// partner cancels → penalty. The booking is NOT auto-cancelled.
const CUSTOMER_FAULT_ISSUE_TYPES = ["CUSTOMER_NOT_AVAILABLE", "CUSTOMER_ASKED_LATER"];

// Partner fields a customer is allowed to see on their own booking. Includes the
// onboarding selfie so the customer knows who is coming (and can match the face
// at the door). Shared like name/phone/rating — not gated behind the job-selfie
// verification feature flag.
const CUSTOMER_PARTNER_FIELDS = "name phone rating selfieUrl selfieVerificationStatus";

// Only expose the selfie to the customer once the admin has verified it — they
// should never match against an unverified/rejected photo. Mutates the lean
// partner object in place (blanks the URL; keeps the status for the UI badge).
function gateSelfieForCustomer(p) {
  if (p && String(p.selfieVerificationStatus || "").toUpperCase() !== "APPROVED") {
    p.selfieUrl = "";
  }
  return p;
}

function gateBookingSelfies(booking) {
  require("../utils/customerPrivacy").limitVisitDetails(booking, buildDateTime);
  if (!booking) return booking;
  if (booking.partner) gateSelfieForCustomer(booking.partner);
  if (Array.isArray(booking.additionalPartners)) {
    booking.additionalPartners.forEach(gateSelfieForCustomer);
  }
  return booking;
}

// Partner photos are private uploads: hand the customer a short-lived signed
// link (R2_PRIVATE_UPLOADS) instead of the stored URL. Run after
// gateBookingSelfies, which blanks unapproved ones.
async function signBookingSelfies(booking) {
  if (!booking) return booking;
  const partners = [booking.partner, ...(booking.additionalPartners || [])].filter(
    (p) => p && typeof p === "object"
  );
  for (const p of partners) {
    if (p.selfieUrl) p.selfieUrl = await getSensitiveFileUrl(p.selfieUrl);
  }
  return booking;
}

// A partner's direct phone number is only needed while the service is active.
// Keep it out of customer history/detail responses once the booking is
// terminal, so it cannot be recovered from the network response after the job
// is complete or cancelled.
function hidePartnerPhonesAfterService(booking) {
  if (!booking || !["COMPLETED", "CANCELLED"].includes(booking.status)) return booking;
  if (booking.partner) delete booking.partner.phone;
  if (Array.isArray(booking.additionalPartners)) {
    booking.additionalPartners.forEach((p) => delete p.phone);
  }
  return booking;
}

// Strip ops/partner-internal fields from a lean booking before it ships in a
// customer-facing response. Customer read endpoints (getBookingById,
// getMyBookings) previously returned the raw document, leaking the assignment
// audit (candidate partner ids/scores/distances), rejected-partner ids, the
// partner's private on-site notes to ops, and the admin-review job-spot selfie
// + its GPS. serviceStartCode is deliberately KEPT — the customer reads it to
// the partner to start the job. Mutates and returns the lean object in place.
function sanitizeBookingForCustomer(booking) {
  if (!booking) return booking;
  delete booking.assignmentAudit;
  delete booking.rejectedPartners;
  delete booking.partnerCancellations;
  delete booking.partnerReports;
  delete booking.standbyPartners;
  delete booking.startSelfieUrl;
  delete booking.startSelfieLocation;
  delete booking.startSelfieDistanceMeters;
  delete booking.startSelfieFlagged;
  if (booking.payment) delete booking.payment.razorpay_signature;
  if (booking.estimatePayment) delete booking.estimatePayment.razorpay_signature;
  return booking;
}

exports.reportBookingIssue = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const partnerId = req.partner?._id;
    if (!partnerId) return res.status(401).json({ message: "Partner auth required" });

    const issueType = String(req.body?.issueType || "OTHER").toUpperCase();
    const note = String(req.body?.note || "").trim().slice(0, 500);
    if (!PARTNER_REPORT_ISSUE_TYPES.includes(issueType)) {
      return res.status(400).json({ message: "Invalid issue type" });
    }

    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // Only the assigned partner (or a helper) may report on this booking.
    const pid = String(partnerId);
    const isAssigned =
      booking.partner?.toString() === pid ||
      (booking.additionalPartners || []).some((p) => p.toString() === pid);
    if (!isAssigned) {
      return res.status(403).json({ message: "Not assigned to this booking" });
    }

    const report = {
      partner: partnerId,
      issueType,
      note,
      statusAtReport: booking.status,
      createdAt: new Date(),
    };

    booking.partnerReports = booking.partnerReports || [];
    booking.partnerReports.push(report);
    await booking.save();

    console.warn(
      `[partner-report] Booking ${bookingId} flagged by partner ${pid} — issue=${issueType}, status=${booking.status}, note="${note}"`
    );

    // Ping the ops room so support can follow up — same channel as escalations.
    if (global.io) {
      global.io.to("admin_ops").emit("partner_booking_report", {
        bookingId: String(bookingId),
        partnerId: pid,
        issueType,
        note,
        statusAtReport: booking.status,
        pincode: booking.pincode || "",
        timestamp: report.createdAt.toISOString(),
      });
    }

    // For CUSTOMER_NOT_AVAILABLE / CUSTOMER_ASKED_LATER: notify the customer
    // so the cancel button appears in their app. No status change here — the
    // customer cancels (no refund) or the partner cancels (penalty applies).
    if (CUSTOMER_FAULT_ISSUE_TYPES.includes(issueType)) {
      if (global.io) {
        global.io.to(`user_${booking.user}`).emit("booking_update", {
          bookingId: String(booking._id),
          status: booking.status,
          partnerReportedIssue: issueType,
        });
      }
    }

    return res.json({
      success: true,
      message: "Reported to support. Our team will reach out shortly.",
    });
  } catch (err) {
    console.error("reportBookingIssue error:", err);
    return res.status(500).json({ message: "Failed to report issue" });
  }
};

// Selfies taken further than this from the booking location get flagged
// for admin review (GPS drift indoors is typically well under 100m).
const SELFIE_FLAG_DISTANCE_METERS = 300;

function haversineMeters(lat1, lng1, lat2, lng2) {
  const R = 6371000;
  const dLat = ((lat2 - lat1) * Math.PI) / 180;
  const dLng = ((lng2 - lng1) * Math.PI) / 180;
  const a =
    Math.sin(dLat / 2) ** 2 +
    Math.cos((lat1 * Math.PI) / 180) *
      Math.cos((lat2 * Math.PI) / 180) *
      Math.sin(dLng / 2) ** 2;
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}

/* =======================
   PARTNER UPLOADS ON-SITE SELFIE
   Live selfie taken at the customer's location (front camera, no gallery).
   Required before startService when jobSelfieVerificationEnabled is on.
   GPS sent with the upload is compared against the booking location;
   far-away selfies are flagged for admin review (never blocked).
======================= */
// Who may upload a job selfie for a booking, and when. Returns null when
// allowed, else { status, body } to answer with.
async function startSelfieRefusal(bookingId, partnerId) {
  if (!partnerId) return { status: 401, body: { message: "Partner auth required" } };
  if (!mongoose.Types.ObjectId.isValid(String(bookingId || ""))) {
    return { status: 404, body: { message: "Booking not found" } };
  }
  const booking = await Booking.findById(bookingId).select("partner additionalPartners status").lean();
  if (!booking) return { status: 404, body: { message: "Booking not found" } };
  const pid = String(partnerId);
  const isAssigned =
    booking.partner?.toString() === pid ||
    (booking.additionalPartners || []).some((p) => p.toString() === pid);
  if (!isAssigned) return { status: 403, body: { message: "Not assigned to this booking" } };
  if (!["ON_THE_WAY", "ARRIVED"].includes(booking.status)) {
    return { status: 400, body: { message: `Cannot upload selfie from status ${booking.status}` } };
  }
  return null;
}

/* =======================
   Route guard that runs BEFORE the file is accepted (routes/booking.routes):
   a partner who isn't assigned, or a booking in the wrong state, is refused
   without anything being written to storage. The upload used to be stored
   first and checked after, so every refused request left an orphaned photo.
======================= */
exports.authorizeStartSelfieUpload = async (req, res, next) => {
  try {
    const refusal = await startSelfieRefusal(req.params.bookingId, req.partner?._id);
    if (refusal) return res.status(refusal.status).json(refusal.body);
    return next();
  } catch (err) {
    console.error("authorizeStartSelfieUpload error:", err);
    return res.status(500).json({ success: false, message: "Failed to upload selfie" });
  }
};

exports.uploadStartSelfie = async (req, res) => {
  const { discardUploadedFile, deleteStoredSensitiveFile } = require("../utils/uploadCleanup");
  let keepFile = false;
  try {
    const { bookingId } = req.params;
    const partnerId = req.partner?._id;

    if (!req.file) {
      return res.status(400).json({ success: false, message: "Selfie image is required" });
    }

    // Checked again: the booking may have moved on while the file uploaded.
    const refusal = await startSelfieRefusal(bookingId, partnerId);
    if (refusal) return res.status(refusal.status).json(refusal.body);

    const booking = await Booking.findById(bookingId).select("location").lean();
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // What to store: "r2private:<key>" on the private bucket (no public link
    // exists), else the public URL — see utils/sensitiveFileUrl.
    const { sensitiveFileRef } = require("../utils/sensitiveFileUrl");
    const selfieUrl = sensitiveFileRef(req, req.file);

    // GPS tie-in: multer parses multipart text fields into req.body.
    const latitude = Number(req.body?.latitude);
    const longitude = Number(req.body?.longitude);
    const hasGps =
      Number.isFinite(latitude) && Number.isFinite(longitude) &&
      (latitude !== 0 || longitude !== 0);

    let distanceMeters = null;
    let flagged = false;
    const bCoords = booking.location?.coordinates;
    if (hasGps && Array.isArray(bCoords) && bCoords.length === 2) {
      const bLng = Number(bCoords[0]);
      const bLat = Number(bCoords[1]);
      if (Number.isFinite(bLat) && Number.isFinite(bLng) && (bLat !== 0 || bLng !== 0)) {
        distanceMeters = Math.round(haversineMeters(latitude, longitude, bLat, bLng));
        flagged = distanceMeters > SELFIE_FLAG_DISTANCE_METERS;
      }
    }

    // Targeted write, still guarded on the booking's state; the pre-image
    // tells us exactly which earlier photo (if any) this one replaced.
    const before = await Booking.findOneAndUpdate(
      { _id: booking._id, status: { $in: ["ON_THE_WAY", "ARRIVED"] } },
      {
        $set: {
          startSelfieUrl: selfieUrl,
          startSelfieAt: new Date(),
          startSelfieLocation: {
            latitude: hasGps ? latitude : null,
            longitude: hasGps ? longitude : null,
          },
          startSelfieDistanceMeters: distanceMeters,
          startSelfieFlagged: flagged,
        },
      },
      { new: false }
    )
      .select("startSelfieUrl")
      .lean();
    if (!before) {
      return res.status(400).json({ message: "This booking can no longer take a selfie" });
    }
    keepFile = true;

    // A retake replaces the earlier photo — nothing refers to it any more.
    if (before.startSelfieUrl && before.startSelfieUrl !== selfieUrl) {
      deleteStoredSensitiveFile(before.startSelfieUrl);
    }

    return res.json({ success: true, message: "Selfie uploaded" });
  } catch (err) {
    console.error("uploadStartSelfie error:", err);
    return res.status(500).json({ success: false, message: "Failed to upload selfie" });
  } finally {
    // Refused or failed after the file was stored → remove it.
    if (!keepFile) await discardUploadedFile(req.file);
  }
};

/* =======================
   PARTNER STARTS SERVICE
   Gated by the in-app service start code: the customer reads the 4-digit
   code from their booking screen to the partner. No SMS involved.
   5 wrong codes lock the booking for START_CODE_LOCK_MINUTES (admin can
   reset sooner); routes add a per-partner rate limit (startCodeLimiter).
   Only the first START_CODE_SELF_UNLOCKS lock(s) lift by themselves — after
   that support must reset it — so unsupervised guessing is capped at
   10 of the 9,000 codes per booking instead of 5 every 30 minutes. Every
   lock is raised to ops (timeline + alert).
======================= */
const MAX_START_CODE_ATTEMPTS = 5;
const START_CODE_LOCK_MINUTES = 30;
const START_CODE_SELF_UNLOCKS = 1;
exports.startService = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const partnerId = req.partner?._id;

    if (!partnerId) return res.status(401).json({ message: "Partner auth required" });

    const booking = await Booking.findById(bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    const pid = String(partnerId);
    const isAssigned =
      booking.partner?.toString() === pid ||
      (booking.additionalPartners || []).some((p) => p.toString() === pid);
    if (!isAssigned) {
      return res.status(403).json({ message: "Not assigned to this booking" });
    }

    // Already started — a teammate entered the customer's code, or this is a
    // retry. Nothing to verify: the start-code/selfie gates guard the
    // transition into IN_PROGRESS, which has already happened.
    if (booking.status === "IN_PROGRESS") {
      return res.json({ success: true, message: "Service already started", status: booking.status });
    }

    if (!["ON_THE_WAY", "ARRIVED"].includes(booking.status)) {
      return res.status(400).json({
        message: `Cannot start service from status ${booking.status}`,
      });
    }

    // Job-spot selfie gate (admin-controlled): the partner must have uploaded
    // their on-site selfie via /start-selfie before the start code is accepted.
    if (!booking.startSelfieUrl && (await getJobSelfieFlag())) {
      return res.status(400).json({
        code: "START_SELFIE_REQUIRED",
        message: "Please take your on-site selfie before starting the service.",
      });
    }

    // Verify the start code. Bookings created before this feature have no
    // code stored — they start without one (legacy fallback).
    if (booking.serviceStartCode) {
      const submitted = String(req.body?.startCode || "").trim();
      if (!submitted) {
        return res.status(400).json({
          code: "START_CODE_REQUIRED",
          message: "Ask the customer for the start code shown in their app.",
        });
      }

      // A lock lifts by itself START_CODE_LOCK_MINUTES after it was set —
      // but only the first START_CODE_SELF_UNLOCKS of them (bookings locked
      // before startCodeLockCount existed count as their first lock).
      await Booking.updateOne(
        {
          _id: booking._id,
          startCodeAttempts: { $gte: MAX_START_CODE_ATTEMPTS },
          startCodeLockedAt: { $ne: null, $lte: new Date(Date.now() - START_CODE_LOCK_MINUTES * 60 * 1000) },
          $or: [
            { startCodeLockCount: { $lte: START_CODE_SELF_UNLOCKS } },
            { startCodeLockCount: { $exists: false } },
            { startCodeLockCount: null },
          ],
        },
        { $set: { startCodeAttempts: 0, startCodeLockedAt: null } }
      );

      // Reserve one attempt ATOMICALLY before comparing. The old read-then-$inc
      // let a burst of parallel requests all read "attempts < 5" and try far
      // more than 5 of the 10,000 codes before the lock engaged.
      const reserved = await Booking.findOneAndUpdate(
        {
          _id: booking._id,
          $or: [
            { startCodeAttempts: { $lt: MAX_START_CODE_ATTEMPTS } },
            { startCodeAttempts: null },
          ],
        },
        { $inc: { startCodeAttempts: 1 } },
        { new: true }
      ).select("startCodeAttempts");
      if (!reserved) {
        const supportOnly = Number(booking.startCodeLockCount || 0) > START_CODE_SELF_UNLOCKS;
        return res.status(429).json({
          code: "START_CODE_LOCKED",
          message: supportOnly
            ? "Too many wrong codes. Ask support to reset the start code."
            : `Too many wrong codes. Try again in ${START_CODE_LOCK_MINUTES} minutes, or ask support to reset it.`,
        });
      }

      if (submitted !== booking.serviceStartCode) {
        const used = Number(reserved.startCodeAttempts || 0);
        let lockCount = null;
        if (used >= MAX_START_CODE_ATTEMPTS) {
          // Stamp (and count) the lock once — the startCodeLockedAt: null guard
          // keeps concurrent wrong attempts from counting it twice.
          const locked = await Booking.findOneAndUpdate(
            { _id: booking._id, startCodeLockedAt: null },
            { $set: { startCodeLockedAt: new Date() }, $inc: { startCodeLockCount: 1 } },
            { new: true }
          ).select("startCodeLockCount");
          if (locked) {
            lockCount = Number(locked.startCodeLockCount || 0);
            alertOps({
              event: "start_code_locked",
              timelineEvent: "START_CODE_LOCKED",
              bookingIds: [booking._id],
              subject: `Start code locked on booking ${booking._id}`,
              lines: [
                `Booking ${booking._id}: ${MAX_START_CODE_ATTEMPTS} wrong start codes from partner ${pid}.`,
                lockCount > START_CODE_SELF_UNLOCKS
                  ? `Lock #${lockCount} — stays locked until support resets it. Check with the customer before resetting.`
                  : `Lock #${lockCount} — lifts by itself in ${START_CODE_LOCK_MINUTES} minutes.`,
              ],
              data: { bookingId: String(booking._id), partnerId: pid, lockCount },
            }).catch(() => {});
          }
        }
        const remaining = Math.max(MAX_START_CODE_ATTEMPTS - used, 0);
        const supportOnly = lockCount !== null && lockCount > START_CODE_SELF_UNLOCKS;
        return res.status(400).json({
          code: "START_CODE_INVALID",
          message: remaining
            ? `Incorrect code. ${remaining} attempt${remaining === 1 ? "" : "s"} left.`
            : supportOnly
            ? "Incorrect code. Locked — ask support to reset the start code."
            : `Incorrect code. Locked for ${START_CODE_LOCK_MINUTES} minutes — or ask support to reset it.`,
        });
      }
    }

    // ATOMIC UPDATE: Prevent race conditions
    const updatedBooking = await Booking.findOneAndUpdate(
      { _id: bookingId, status: booking.status },
      {
        $set: {
          status: "IN_PROGRESS",
          inProgressAt: new Date(),
          startCodeAttempts: 0,
          startCodeLockedAt: null,
        }
      },
      { new: true }
    );

    if (!updatedBooking) {
      return res.status(409).json({ message: "Booking state changed. Please refresh." });
    }

    if (global.io) {
      global.io.to(`user_${booking.user}`).emit("booking_update", {
        bookingId: booking._id.toString(),
        status: "IN_PROGRESS",
      });
    }

    res.json({ success: true, message: "Service started" });
  } catch (err) {
    console.error("startService error:", err);
    res.status(500).json({ message: "Failed to start service" });
  }
};

/* =======================
   PARTNER COMPLETES BOOKING
======================= */
exports.completeBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    // Only use the authenticated partner identity — never trust req.body.partnerId
    const partnerId = req.partner?._id;
    if (!partnerId) return res.status(401).json({ message: "Partner auth required" });

    const booking = await Booking.findById(bookingId).populate("partner");

    if (!booking) return res.status(404).json({ message: "Booking not found" });

    // Authorization FIRST — only an assigned partner can complete, or see the
    // settlement. (The idempotent early return below used to run before this
    // check, so any partner could read any completed booking's payout split.)
    const pid = String(partnerId);
    const isAssigned =
      booking.partner?._id?.toString() === pid ||
      (booking.additionalPartners || []).some((p) => p.toString() === pid);
    if (!isAssigned) {
      return res.status(403).json({ message: "Not assigned to this booking" });
    }

    // Idempotency — partner taps "Complete" twice on flaky network.
    if (booking.status === "COMPLETED") {
      return res.json({
        success: true,
        alreadyCompleted: true,
        message: "Booking already completed",
        settlement: booking.partnerSettlement,
      });
    }

    if (booking.status !== "IN_PROGRESS") {
      return res.status(400).json({ message: "Booking not in progress" });
    }

    // Freeze new quotes before any team wallet credit. Pin the settlement snapshot
    // so a concurrent quote or payment forces a fresh calculation.
    const frozen = await Booking.updateOne({
      _id: bookingId, status: "IN_PROGRESS",
      estimateStatus: booking.estimateStatus === "none" ? { $in: [null, "none"] } : booking.estimateStatus,
      $or: [{ partner: partnerId }, { additionalPartners: partnerId }],
      $nor: [
        { estimateStatus: "pending" },
        { estimateStatus: "approved", "estimatePayment.status": { $ne: "PAID" } },
      ],
    }, { $set: { estimateClosed: true } });
    if (!frozen.matchedCount || (booking.estimateStatus === "approved" && booking.estimatePayment?.status !== "PAID")) {
      return res.status(409).json({ code: "ESTIMATE_UNRESOLVED", message: "Refresh the job. Wait for payment or remove unpaid extras before completing." });
    }
    const partner = booking.partner;
    const settlement = await calculatePartnerSettlement(booking, partner);

    const teamAllocations = booking.get("teamAllocations") || [];
    const additionalPartners = booking.additionalPartners || [];

    let currentPartnerShare = 0;

    // --- INDIVIDUAL PAYOUT & COMPLETION ---
    if (partnerId && teamAllocations.length > 0) {
      const allocation = teamAllocations.find(a => a.partnerId?.toString() === partnerId.toString());

      // If we have team allocations but this partner isn't in them, the booking
      // data is inconsistent — fail loudly instead of silently paying ₹0.
      if (!allocation) {
        console.error(
          `[completeBooking] Partner ${partnerId} authorized on booking ${bookingId} but missing from teamAllocations`
        );
        return res.status(409).json({
          success: false,
          message: "Your allocation on this booking is missing. Please contact support.",
        });
      }

      {
        if (allocation.status === "COMPLETED") {
          return res.status(400).json({ success: false, message: "You have already completed your part." });
        }

        // CREDIT BEFORE MARKING COMPLETE (crash safety). creditWallet is
        // idempotent per { partner, booking } via the unique job_payment
        // ledger index, so a concurrent double-tap can only ever write one
        // credit. Crediting first means a crash between the two steps leaves
        // the allocation un-completed — the partner's retry re-runs
        // creditWallet (no-op) and then marks the allocation. The old order
        // (mark COMPLETED first, credit second) permanently lost the
        // partner's share if the process died in between: the COMPLETED
        // allocation blocked the retry and no cron reconciled it.
        currentPartnerShare = roundAmount(settlement.partnerEarningAmount * allocation.payoutRatio);
        await creditWallet({
          partnerId: partnerId,
          amount: currentPartnerShare,
          reason: "job_payment",
          bookingId: booking._id,
          description: `Earning from booking #${booking._id} (Pending 48h Settlement)`,
          bucket: "pending",
        });

        // ATOMIC ARRAY UPDATE: the $elemMatch guard requires this partner's
        // allocation to be not-yet-COMPLETED. Two concurrent completeBooking
        // calls from the same partner therefore can't both pass — only the
        // first flips the element and proceeds. The loser 409s, but the
        // wallet stays correct because the credit above is idempotent.
        // status: "IN_PROGRESS" is also required so a booking cancelled
        // concurrently (e.g. an admin force-cancel between our read and here)
        // can't have an allocation marked COMPLETED under it — the update
        // no-ops and this call 409s instead.
        const arrayUpdate = await Booking.findOneAndUpdate(
          {
            _id: bookingId,
            status: "IN_PROGRESS",
            teamAllocations: { $elemMatch: { partnerId, status: { $ne: "COMPLETED" } } },
          },
          { $set: { "teamAllocations.$.status": "COMPLETED", "teamAllocations.$.completedAt": new Date() } },
          { new: true }
        );

        if (!arrayUpdate) {
          return res.status(409).json({ success: false, message: "Booking state changed. Please refresh." });
        }


        // Free their individual calendar
        await syncPartnerOperationalState(partnerId);

        const pendingPartners = arrayUpdate.teamAllocations.filter(a => a.status !== "COMPLETED");
        if (pendingPartners.length > 0) {
          return res.json({
            success: true,
            message: `Your task is complete! ₹${currentPartnerShare} credited to your wallet. Waiting for teammates.`,
            earning: currentPartnerShare
          });
        }
      }
    }

    // --- FALLBACK (OLD BOOKINGS WITHOUT TEAM ALLOCATIONS) ---
    if (teamAllocations.length === 0) {
      // ATOMIC UPDATE FIRST: Prevent paying out for a booking the user just cancelled.
      // If this findOneAndUpdate returns null, the user beat us — return 409 without crediting wallets.
      const updatedBooking = await Booking.findOneAndUpdate(
        { _id: bookingId, status: "IN_PROGRESS" },
        {
          $set: {
            status: "COMPLETED",
            completedAt: new Date(),
            isPaidToPartner: false,
            requiresRating: true,
            // "pending" until all wallet credits confirm — cron retries if process crashes here
            payoutStatus: "pending",
            partnerSettlement: {
              grossAmount: settlement.grossAmount,
              commissionAmount: settlement.commissionAmount,
              partnerEarningAmount: settlement.partnerEarningAmount,
              status: "UNSETTLED",
              settledAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
              paidOutAt: null,
            },
          },
        },
        { new: true }
      );

      if (!updatedBooking) {
        return res.status(409).json({ message: "Booking state changed during completion. Please refresh." });
      }

      if (!booking.partner) {
        console.error(`[completeBooking] Booking ${bookingId} has no partner reference — skipping wallet credit`);
        return res.status(500).json({ message: "Partner reference missing on booking" });
      }

      const totalPartnersCount = 1 + additionalPartners.length;
      const fallbackSplitAmount = roundAmount(settlement.partnerEarningAmount / totalPartnersCount);

      if (additionalPartners.length > 0) {
        let totalDistributedToGuests = 0;
        for (const additionalPartnerId of additionalPartners) {
          totalDistributedToGuests += fallbackSplitAmount;
          await creditWallet({
            partnerId: additionalPartnerId,
            amount: fallbackSplitAmount,
            reason: "job_payment",
            bookingId: booking._id,
            description: `Earning from booking #${booking._id} (Pending 48h Settlement)`,
            bucket: "pending",
          });
          await syncPartnerOperationalState(additionalPartnerId);
        }
        currentPartnerShare = roundAmount(settlement.partnerEarningAmount - totalDistributedToGuests);
      } else {
        currentPartnerShare = settlement.partnerEarningAmount;
      }

      await creditWallet({
        partnerId: booking.partner._id,
        amount: currentPartnerShare,
        reason: "job_payment",
        bookingId: booking._id,
        description: `Earning from booking #${booking._id} (Pending 48h Settlement)`,
        bucket: "pending",
      });
      await syncPartnerOperationalState(booking.partner._id);

      /* =====================
         PROCESS REFERRAL REWARD
      ===================== */
      const { processReferralReward } = require("../utils/referral");
      await processReferralReward(booking.user, booking._id);

      // All credits succeeded — mark so the retry cron skips this booking
      await Booking.findByIdAndUpdate(bookingId, { $set: { payoutStatus: "credited" } });

      if (global.io) {
        global.io.to(`user_${booking.user}`).emit("jobCompleted", {
          bookingId: booking._id,
          message: "Your service has been completed",
        });
      }

      notifyCustomerOfBookingStatus(booking.user, "COMPLETED", booking._id);

      return res.json({
        success: true,
        message: `Booking completed! ₹${currentPartnerShare} credited to your wallet.`,
        settlement,
      });
    }

    // ATOMIC UPDATE for team-allocation path (all partners already paid individually above)
    const updatedBooking = await Booking.findOneAndUpdate(
      { _id: bookingId, status: "IN_PROGRESS" },
      {
        $set: {
          status: "COMPLETED",
          completedAt: new Date(),
          isPaidToPartner: false,
          requiresRating: true,
          // Individual credits already completed above — mark as credited immediately
          payoutStatus: "credited",
          partnerSettlement: {
            grossAmount: settlement.grossAmount,
            commissionAmount: settlement.commissionAmount,
            partnerEarningAmount: settlement.partnerEarningAmount,
            status: "UNSETTLED",
            settledAt: new Date(Date.now() + 48 * 60 * 60 * 1000),
            paidOutAt: null,
          },
        },
      },
      { new: true }
    );

    if (!updatedBooking) {
      return res.status(409).json({ message: "Booking state changed during completion. Please refresh." });
    }

    // Team-allocation path: referral + notify after all partners complete
    const { processReferralReward } = require("../utils/referral");
    await processReferralReward(booking.user, booking._id);

    if (global.io) {
      global.io.to(`user_${booking.user}`).emit("jobCompleted", {
        bookingId: booking._id,
        message: "Your service has been completed",
      });
    }

    notifyCustomerOfBookingStatus(booking.user, "COMPLETED", booking._id);

    res.json({
      success: true,
      message: `Booking fully completed by your team! Your share of ₹${currentPartnerShare} was credited to your wallet.`,
      settlement,
    });
  } catch (error) {
    console.error("completeBooking error:", { bookingId: req.params?.bookingId, err: error.message });
    res.status(500).json({ message: "Could not complete the job. Please try again." });
  }
};

/* =======================
   PARTNER CANCELS BOOKING
   (MAX 5 PER ROLLING WEEK + AUTO-SUSPEND AT LIMIT)
   Special case: a CUSTOMER-FAULT cancel from ARRIVED status closes the booking
   entirely (no reassignment, no refund) and charges the partner the arrived
   penalty. A partner-fault cancel at ARRIVED (vehicle breakdown, health issue…)
   is a normal voluntary cancel: the booking is released for reassignment so
   the paying customer isn't stripped of their money for the partner's own
   emergency.
======================= */
const {
  getPartnerCancelRules,
  chargePartnerCancelPenalty,
  checkStrikeAllowance,
  recordPartnerStrike,
  isFreeEarlyRelease,
  recordFreeRelease,
  freeReleasesLeft,
  removeTeamMemberFromBooking,
} = require("../services/partnerLifecycle.service");

function freeReleaseMessage(partnerAfter, now, rules) {
  return (
    `Job released with no strike — it was ${rules.freeReleaseMinHours}+ hours before the start. ` +
    `Free releases left this week: ${freeReleasesLeft(partnerAfter, now, rules)}.`
  );
}

// "You can only cancel 1 job per day." / the weekly one — from the admin's limits.
const dailyCancelLimitMessage = (rules) =>
  `You can only cancel ${rules.dailyLimit} job${rules.dailyLimit === 1 ? "" : "s"} per day. Try again tomorrow.`;
const weeklyCancelLimitMessage = (rules) =>
  `Weekly cancel limit reached (${rules.weeklyLimit} per week). New jobs are paused.`;

// The sentence added to a partner's cancel response when a penalty was taken.
const cancelPenaltyNote = (p) =>
  p && p.penalty > 0
    ? ` A ₹${p.penalty} cancellation penalty was ${p.outstanding > 0 ? (p.collected > 0 ? `taken from your wallet (₹${p.collected}); ₹${p.outstanding} is still owed` : "recorded against your wallet") : "taken from your wallet"}.`
    : "";

const PARTNER_CANCEL_REASONS = [
  "Emergency / personal issue",
  "Vehicle breakdown",
  "Customer not reachable",
  "Location too far",
  "Job scope changed",
  "Health issue",
];

// Signals that the CUSTOMER is why the job can't proceed at the door. Only
// these unlock the no-refund close path from ARRIVED: the "Customer not
// reachable" cancel reason, or a previously filed customer-fault on-site
// report (which is what the report-issue flow tells partners to do first).
const CUSTOMER_FAULT_CANCEL_REASONS = ["Customer not reachable"];
// Minimum wait at the door (after a verified "Arrived") before a partner may
// close the booking as the customer's fault.
const CUSTOMER_FAULT_MIN_WAIT_MINUTES = 15;
const ARRIVED_CUSTOMER_FAULT_REPORTS = [
  ...CUSTOMER_FAULT_ISSUE_TYPES,
  "CUSTOMER_NOT_REACHABLE",
];

exports.cancelBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { reason } = req.body || {};

    if (!reason || !PARTNER_CANCEL_REASONS.includes(reason)) {
      return res.status(400).json({
        message: "A valid cancellation reason is required.",
        validReasons: PARTNER_CANCEL_REASONS,
      });
    }

    const booking = await Booking.findById(bookingId);
    const partner = await Partner.findById(req.partner._id);

    if (!booking || !partner)
      return res.status(404).json({ message: "Booking not found" });

    const isPrimary = booking.partner && booking.partner.toString() === partner._id.toString();
    const additionalPartners = booking.get("additionalPartners") || [];
    const isAdditional = additionalPartners.some(id => id.toString() === partner._id.toString());

    if (!isPrimary && !isAdditional) {
      return res.status(403).json({ message: "Unauthorized cancellation" });
    }

    const now = new Date();
    // The admin's limits and penalty (Admin → Cancellations).
    const rules = await getPartnerCancelRules();

    // Free early release: giving the job back rules.freeReleaseMinHours+ before
    // its start (before setting off) costs no strike and skips the daily/weekly
    // limits — capped per week (partnerLifecycle.isFreeEarlyRelease).
    const freeRelease = isFreeEarlyRelease(partner, booking, now, rules);

    /* =====================
       ADDITIONAL TEAM MEMBER → REMOVE ONLY THEM
       One member's exit must not release the whole team: previously this path
       nulled the PRIMARY partner and reassigned everything, destroying a
       confirmed team booking over one member's cancellation. The member is
       removed, struck (voluntary-cancel limits apply), and ops is alerted to
       arrange a replacement. The primary and the rest of the team keep the job.
    ===================== */
    if (!isPrimary) {
      if (!freeRelease) {
        const { dailyExceeded, weeklyExceeded } = checkStrikeAllowance(partner, now, rules);
        if (dailyExceeded) {
          return res.status(400).json({
            message: dailyCancelLimitMessage(rules),
          });
        }
        if (weeklyExceeded) {
          return res.status(400).json({
            message: weeklyCancelLimitMessage(rules),
          });
        }
      }

      const removal = await removeTeamMemberFromBooking(booking._id, partner._id, reason);
      if (!removal.removed) {
        return res.status(409).json({
          success: false,
          message: "Booking state changed during cancellation — please refresh",
        });
      }

      if (freeRelease) {
        const after = await recordFreeRelease(partner._id, now);
        return res.json({
          success: true,
          freeRelease: true,
          message: freeReleaseMessage(after, now, rules),
          weeklyCancelCount: partner.weeklyCancelCount,
        });
      }

      const struck = await recordPartnerStrike(partner._id, { now, rules });
      const memberPenalty = await chargePartnerCancelPenalty({ partnerId: partner._id, booking, now, rules });
      return res.json({
        success: true,
        message:
          "You have been removed from this booking. Our team will arrange a replacement if needed." +
          cancelPenaltyNote(memberPenalty),
        weeklyCancelCount: struck?.weeklyCancelCount ?? partner.weeklyCancelCount,
        ...(memberPenalty.penalty > 0
          ? {
              penalty: memberPenalty.penalty,
              penaltyCollected: memberPenalty.collected,
              penaltyOutstanding: memberPenalty.outstanding,
            }
          : {}),
      });
    }

    /* =====================
       PRIMARY PARTNER — CLASSIFY THE CANCEL

       Customer-fault at the door (ARRIVED + "Customer not reachable" reason, or
       a previously filed customer-fault on-site report — and only after a
       location-verified arrival plus CUSTOMER_FAULT_MIN_WAIT_MINUTES at the
       door) closes the booking with
       no refund and charges the wallet penalty instead of a strike — it must
       NOT consume the daily quota or weekly suspension counter (no double
       penalty for a partner stuck at a refusing customer's door).

       Everything else — including partner-fault reasons at ARRIVED — is a
       voluntary cancel: limits are CHECKED up front (reject if over) but the
       strike is only COMMITTED via commitCancelStrike() after the booking
       actually transitions, so a lost race never penalises the partner for a
       cancellation that didn't happen.
    ===================== */
    // Only a report THIS partner filed at the door during THIS arrival counts —
    // not a teammate's, and not one from an earlier visit/reassignment.
    const arrivedAtMs = booking.arrivedAt ? new Date(booking.arrivedAt).getTime() : null;
    const hasCustomerFaultReport = (booking.partnerReports || []).some(
      (r) =>
        ARRIVED_CUSTOMER_FAULT_REPORTS.includes(r.issueType) &&
        String(r.partner) === String(partner._id) &&
        r.statusAtReport === "ARRIVED" &&
        arrivedAtMs !== null &&
        new Date(r.createdAt).getTime() >= arrivedAtMs
    );
    // The no-refund close needs proof the partner really waited at the door:
    // a location-verified arrival AND CUSTOMER_FAULT_MIN_WAIT_MINUTES since it
    // (the customer got a "your professional is at your door" push then).
    // Before that, it's an ordinary partner cancel — reassigned, with a strike.
    const waitedAtDoor =
      booking.arrivedLocationVerified === true &&
      booking.arrivedAt &&
      now.getTime() - new Date(booking.arrivedAt).getTime() >= CUSTOMER_FAULT_MIN_WAIT_MINUTES * 60 * 1000;
    const isCustomerFaultArrivedCancel =
      booking.status === "ARRIVED" &&
      (CUSTOMER_FAULT_CANCEL_REASONS.includes(reason) || hasCustomerFaultReport) &&
      waitedAtDoor;

    // Default no-op (customer-fault ARRIVED path); redefined for voluntary cancels.
    let commitCancelStrike = async () => {};
    let partnerAfterFreeRelease = null;
    let cancelPenalty = null; // the admin's cancel penalty, when this cancel carries one

    if (!isCustomerFaultArrivedCancel && freeRelease) {
      // Free early release — counted, but no strike and no limit checks.
      commitCancelStrike = async () => {
        partnerAfterFreeRelease = await recordFreeRelease(partner._id, now);
        await syncPartnerOperationalState(partner._id);
      };
    } else if (!isCustomerFaultArrivedCancel) {
      const { dailyExceeded, weeklyExceeded } = checkStrikeAllowance(partner, now, rules);
      if (dailyExceeded) {
        return res.status(400).json({
          message: dailyCancelLimitMessage(rules),
        });
      }
      if (weeklyExceeded) {
        return res.status(400).json({
          message: weeklyCancelLimitMessage(rules),
        });
      }

      commitCancelStrike = async () => {
        const updated = await recordPartnerStrike(partner._id, { now, rules });
        // The admin's penalty (if any) comes with the strike, once the cancel is real.
        cancelPenalty = await chargePartnerCancelPenalty({ partnerId: partner._id, booking, now, rules });
        if (updated) {
          // Mirror the committed values onto the in-memory doc for the response below.
          partner.weeklyCancelCount = updated.weeklyCancelCount;
          partner.dailyCancelCount = updated.dailyCancelCount;
          partner.isBlocked = updated.isBlocked;
        }
        await syncPartnerOperationalState(partner._id);
      };
    }

    /* =====================
       ARRIVED + CUSTOMER FAULT → CANCEL OUTRIGHT + PENALTY
       Partner arrived but the customer refused / wasn't available. No
       reassignment — the customer caused the situation, so the booking is
       closed. Customer gets 0% refund; partner pays the arrived penalty.
    ===================== */
    if (isCustomerFaultArrivedCancel) {
      const cancelledBooking = await Booking.findOneAndUpdate(
        { _id: booking._id, status: "ARRIVED" },
        {
          $set: {
            status: "CANCELLED",
            cancelledBy: "partner",
            cancelledAt: now,
            cancelReason: reason,
            refundAmount: 0,
            refundStatus: "NONE",
          },
          $push: { partnerCancellations: { partner: partner._id, reason, cancelledAt: now } },
        },
        { new: true }
      );

      if (!cancelledBooking) {
        return res.status(409).json({
          success: false,
          message: "Booking state changed during cancellation — please refresh",
        });
      }

      // The customer sent the partner away at the door: the partner gets their
      // share of the fee we keep (all of it, nothing is refunded).
      await payPartnerCancellationShare({
        booking,
        statusAtCancel: "ARRIVED",
        refundAmount: 0,
        partnerId: partner._id,
      });

      await releaseSlotCapacityByBookingId(booking._id, { releaseReason: "partner_arrived_cancel" });
      await syncPartnerOperationalState(partner._id);
      clearSlotCache(booking.pincode, booking.scheduledDate);

      // The customer forfeits the whole payment on the partner's word: the
      // arrival location comes from the partner's own device, so it can be
      // faked. Every such close goes to ops (booking timeline + alert) so a
      // disputed one can be checked and refunded from the admin panel.
      alertOps({
        event: "customer_fault_closed",
        timelineEvent: "CUSTOMER_FAULT_CLOSED",
        bookingIds: [booking._id],
        subject: `Booking ${booking._id} closed as customer's fault — no refund`,
        lines: [
          `Partner ${partner._id} closed booking ${booking._id} at the door ("${reason}").`,
          `Paid ₹${Number(booking.totalAmount || 0)}, refunded ₹0. Arrival check: ${
            booking.arrivedDistanceMeters != null ? `${booking.arrivedDistanceMeters} m from the address` : "no distance"
          }, arrived ${booking.arrivedAt ? new Date(booking.arrivedAt).toISOString() : "unknown"}.`,
          "Review if the customer disputes it.",
        ],
        data: {
          bookingId: String(booking._id),
          partnerId: String(partner._id),
          reason,
          totalAmount: Number(booking.totalAmount || 0),
          arrivedDistanceMeters: booking.arrivedDistanceMeters ?? null,
          customerFaultReport: hasCustomerFaultReport,
        },
      }).catch(() => {});

      // Notify customer — booking closed, no refund
      if (global.io) {
        global.io.to(`user_${cancelledBooking.user}`).emit("booking_update", {
          bookingId: cancelledBooking._id.toString(),
          status: "CANCELLED",
          cancelledBy: "partner",
          refundAmount: 0,
        });
      }
      // …and by push, for a customer who isn't in the app.
      notifyCustomerOfBookingStatus(cancelledBooking.user, "CANCELLED", cancelledBooking._id, {
        refundAmount: 0,
      });

      // Admin-configured penalty (₹). If set to 0, skip the wallet debit.
      const penaltyInr = await getArrivedCancelPenalty();
      // Track the actual outcome so the partner app can show truthful feedback
      // (how much was charged now vs recorded as owed).
      let penaltyCollected = penaltyInr;
      let penaltyOutstanding = 0;
      if (penaltyInr > 0) {
        // allowShortfall: a penalty must never be silently lost. It collects what the
        // balance allows and records any uncollected remainder as a PENDING (owed)
        // ledger row, so the debt is durable and recoverable — not just a log line.
        try {
          const debitResult = await debitWallet({
            partnerId: partner._id,
            amount: penaltyInr,
            reason: "penalty",
            bookingId: booking._id,
            description: `Penalty: cancelled after arriving at customer location — Booking ${booking._id}`,
            allowShortfall: true,
          });
          penaltyCollected = debitResult.collected;
          penaltyOutstanding = debitResult.shortfall;
          if (debitResult.shortfall > 0) {
            console.warn(
              `[arrived-cancel] Partner ${partner._id} penalty ₹${penaltyInr}: ₹${debitResult.collected} collected, ₹${debitResult.shortfall} OUTSTANDING (pending debit recorded). Booking ${booking._id}.`
            );
            if (global.io) {
              global.io.to("admin_ops").emit("partner_penalty_outstanding", {
                partnerId: String(partner._id),
                bookingId: String(booking._id),
                penalty: penaltyInr,
                collected: debitResult.collected,
                outstanding: debitResult.shortfall,
                reason: "arrived_cancel_penalty",
                timestamp: new Date().toISOString(),
              });
            }
          }
        } catch (penaltyErr) {
          // Hard failure (DB error, etc.) — nothing collected; alert ops so the penalty
          // is still recoverable manually rather than lost to a console line.
          penaltyCollected = 0;
          penaltyOutstanding = penaltyInr;
          console.error(
            `[arrived-cancel] Penalty debit FAILED for partner ${partner._id}, Booking ${booking._id}: ${penaltyErr.message}`
          );
          if (global.io) {
            global.io.to("admin_ops").emit("partner_penalty_failed", {
              partnerId: String(partner._id),
              bookingId: String(booking._id),
              penalty: penaltyInr,
              error: penaltyErr.message,
              timestamp: new Date().toISOString(),
            });
          }
        }
      }

      console.warn(
        `[arrived-cancel] Partner ${partner._id} cancelled after arriving — Booking ${booking._id} closed, ₹${penaltyInr} penalty attempted.`
      );

      return res.json({
        success: true,
        message: penaltyInr > 0
          ? "Booking cancelled. A penalty has been applied to your account."
          : "Booking cancelled.",
        weeklyCancelCount: partner.weeklyCancelCount,
        penalty: penaltyInr,
        penaltyCollected,
        penaltyOutstanding,
      });
    }

    /* =====================
       ALL OTHER STATUSES → REASSIGN AS BEFORE
    ===================== */

    // Atomically release the booking before kicking off reassignment.
    // Without this, if reassignBooking later throws inside its internal
    // try/catch, the booking stays pointed at this partner forever (zombie
    // state). With it, the booking is at minimum left in SEARCHING for a
    // retry/admin recovery, even if reassignment fails.
    const releasedBooking = await Booking.findOneAndUpdate(
      {
        _id: booking._id,
        // ARRIVED is included: a partner-fault cancel at the door (vehicle
        // breakdown, health issue…) reassigns instead of closing the booking —
        // only the customer-fault ARRIVED path above ends it with no refund.
        status: { $in: ["ASSIGNED", "CONFIRMED", "PARTNER_ACCEPTED", "ON_THE_WAY", "ARRIVED"] },
      },
      {
        // autoRefundIfUnassigned: this is a partner cancellation — if reassignment
        // later exhausts, escalation should auto-cancel + refund (not park it on ops).
        // additionalPartners/teamAllocations are NOT cleared here: reassignBooking
        // owns the full team release (it clears and syncs every member).
        $set:  { status: "SEARCHING", partner: null, autoRefundIfUnassigned: true },
        $push: { partnerCancellations: { partner: partner._id, reason, cancelledAt: now } },
      },
      { new: true }
    );

    if (!releasedBooking) {
      return res.status(409).json({
        success: false,
        message: "Booking state changed during cancellation — please refresh",
      });
    }

    // Booking actually transitioned — now (and only now) commit the cancel strike,
    // so a lost race above never penalises the partner.
    await commitCancelStrike();

    // Tell the customer immediately so their BookingStatusScreen flips back
    // to "Searching for Partner" instead of staying on the cancelled assignment.
    if (global.io) {
      global.io.to(`user_${releasedBooking.user}`).emit("booking_update", {
        bookingId: releasedBooking._id.toString(),
        status: "SEARCHING",
      });
    }

    // Bust slot cache so the freed slot is visible to other customers
    // immediately (without waiting for the 30s TTL).
    clearSlotCache(booking.pincode, booking.scheduledDate);

    /* =====================
       REASSIGN BOOKING
       skipPartnerPenalty: we already incremented weeklyCancelCount above.
       Without the flag, reassignBooking would double-count this strike.
    ===================== */
    await reassignBooking(booking._id, partner._id, { skipPartnerPenalty: true });

    res.json({
      success: true,
      message:
        (partnerAfterFreeRelease
          ? freeReleaseMessage(partnerAfterFreeRelease, now, rules)
          : "Booking cancelled and reassigned") + cancelPenaltyNote(cancelPenalty),
      freeRelease: Boolean(partnerAfterFreeRelease),
      weeklyCancelCount: partner.weeklyCancelCount,
      ...(cancelPenalty && cancelPenalty.penalty > 0
        ? {
            penalty: cancelPenalty.penalty,
            penaltyCollected: cancelPenalty.collected,
            penaltyOutstanding: cancelPenalty.outstanding,
          }
        : {}),
    });
  } catch (error) {
    console.error("Cancel error:", error);
    res.status(500).json({ message: "Cancellation failed" });
  }
};

/* =======================
   USER CANCELS BOOKING
======================= */
/*
 * USER CANCELS BOOKING — refund tiers based on time-to-service.
 *   > 24 h before  → 100% refund
 *   4 – 24 h       →  75% refund
 *   1 – 4 h        →  50% refund
 *   < 1 h          →  25% refund
 *   already started / completed / cancelled → blocked
 *
 * Refunds are recorded as PENDING; back-office reconciliation pushes them to PROCESSED.
 */
// Default tiers used when no service-level policy is configured.
const DEFAULT_CANCELLATION_TIERS = [
  { minHoursBefore: 24, refundPercent: 100 },
  { minHoursBefore: 4,  refundPercent: 75  },
  { minHoursBefore: 1,  refundPercent: 50  },
  { minHoursBefore: 0,  refundPercent: 25  },
];

// Merges tiers from multiple services — takes the most lenient (highest refundPercent)
// at each minHoursBefore threshold. Returns [] if no service has tiers configured.
function mergeCancellationTiers(tiersArrays) {
  const flat = tiersArrays.flat();
  if (!flat.length) return [];
  const map = new Map();
  for (const t of flat) {
    const key = t.minHoursBefore;
    if (!map.has(key) || t.refundPercent > map.get(key)) {
      map.set(key, t.refundPercent);
    }
  }
  return [...map.entries()]
    .map(([minHoursBefore, refundPercent]) => ({ minHoursBefore, refundPercent }))
    .sort((a, b) => b.minHoursBefore - a.minHoursBefore);
}

// Resolves refund percent from tiers sorted descending by minHoursBefore.
function calculateRefund(totalAmount, hoursToService, tiers) {
  if (hoursToService < 0) return { percent: 0, amount: 0 };
  let activeTiers = (tiers && tiers.length > 0) ? tiers : DEFAULT_CANCELLATION_TIERS;
  // Guarantee a 0-hour floor. A service-configured tier set without one would otherwise
  // let a customer cancelling below the lowest threshold silently drop to 0% — an
  // accidental under-refund. Fall back to the platform default floor instead of 0%.
  if (!activeTiers.some((t) => Number(t.minHoursBefore) <= 0)) {
    const defaultFloor = DEFAULT_CANCELLATION_TIERS[DEFAULT_CANCELLATION_TIERS.length - 1];
    activeTiers = [...activeTiers, { minHoursBefore: 0, refundPercent: defaultFloor.refundPercent }];
  }
  const sorted = [...activeTiers].sort((a, b) => b.minHoursBefore - a.minHoursBefore);
  for (const tier of sorted) {
    if (hoursToService >= tier.minHoursBefore) {
      const percent = tier.refundPercent;
      return { percent, amount: Math.round(totalAmount * percent / 100) };
    }
  }
  return { percent: 0, amount: 0 };
}

/**
 * What a customer would get right now for cancelling a booking, in the order the
 * server decides it: partner arrived → nothing; our failure → everything; free
 * window → everything; otherwise the refund tier. `tierBased` marks the last
 * case, the only one where taking credits instead of cash can be offered.
 */
function resolveUserCancelRefund(booking, scheduledStart) {
  const hoursToService = (scheduledStart.getTime() - Date.now()) / (1000 * 60 * 60);

  let refund = { percent: 100, amount: 0 };
  let graceApplied = false;
  let tierBased = false;
  if (booking.payment?.status === "PAID") {
    if (booking.status === "ARRIVED") {
      // The professional has already reached the customer's location. Cancelling
      // now forfeits the fee REGARDLESS of the clock — a partner who arrives early
      // would otherwise land in a positive-hours refund tier and get money back
      // despite being at the door. The customer apps' "Cancel (No Refund)" prompt
      // promises exactly this, so enforce it by status, not by hoursToService.
      refund = { percent: 0, amount: 0 };
    } else if (["NEEDS_RESCHEDULING", "NO_PARTNER_AVAILABLE"].includes(booking.status)) {
      // Our failure, not theirs: the partner couldn't make the scheduled time,
      // or we never found one. Cancelling gets a FULL refund with no
      // late-cancellation penalty, even if the slot time has already passed
      // (hoursToService < 0).
      refund = { percent: 100, amount: Number(booking.totalAmount || 0) };
    } else if (isFreeCancelActive(booking, Date.now(), scheduledStart)) {
      // Free-cancel window (fixed at creation; closes early once the
      // professional sets off when freeCancelEndsOnPartnerDeparture).
      // Inside it the customer gets 100% back regardless of tier.
      refund = { percent: 100, amount: Number(booking.totalAmount || 0) };
      // Only a cancel the window actually saved counts against the customer's
      // free-cancel limit. Far-ahead bookings are already 100% refundable by
      // the tiers, so cancelling those inside the window costs them nothing.
      const tierOnly = calculateRefund(
        Number(booking.totalAmount || 0),
        hoursToService,
        booking.cancellationTiersSnapshot
      );
      graceApplied = tierOnly.percent < 100;
    } else {
      refund = calculateRefund(
        Number(booking.totalAmount || 0),
        hoursToService,
        booking.cancellationTiersSnapshot
      );
      tierBased = true;
    }
  }
  return { refund, graceApplied, tierBased, hoursToService };
}

// What cancelling would give right now, so the app can show the exact choice
// (cash, or credits when the admin offers a bonus) before the customer commits.
exports.getCancelQuote = async (req, res) => {
  try {
    const booking = await Booking.findById(req.params.bookingId);
    if (!booking) return res.status(404).json({ message: "Booking not found" });
    if (booking.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Unauthorized" });
    }
    if (["IN_PROGRESS", "COMPLETED", "CANCELLED"].includes(booking.status)) {
      return res.status(400).json({ message: `Cannot cancel from status ${booking.status}` });
    }

    const scheduledStart = booking.scheduledStartAt
      ? new Date(booking.scheduledStartAt)
      : buildDateTime(booking.scheduledDate, booking.scheduledTime);
    const { refund, graceApplied, tierBased } = resolveUserCancelRefund(booking, scheduledStart);
    const total = Number(booking.totalAmount || 0);
    const offer = tierBased
      ? await getCreditRefundOffer({ userId: req.user._id, totalAmount: total, tierPercent: refund.percent })
      : null;

    return res.json({
      success: true,
      paid: booking.payment?.status === "PAID",
      free: refund.percent >= 100,
      freeWindow: graceApplied,
      cash: { percent: refund.percent, amount: refund.amount },
      credits: offer
        ? { percent: offer.percent, amount: offer.amount, bonusPercent: offer.bonusPercent, expiryDays: offer.expiryDays }
        : null,
    });
  } catch (error) {
    console.error("getCancelQuote error:", error);
    return res.status(500).json({ message: "Could not work out the refund" });
  }
};

exports.cancelBookingByUser = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { reason = "" } = req.body || {};

    const booking = await Booking.findById(bookingId).populate("partner");
    if (!booking) return res.status(404).json({ message: "Booking not found" });

    if (booking.user.toString() !== req.user._id.toString()) {
      return res.status(403).json({ message: "Unauthorized cancellation" });
    }

    if (["IN_PROGRESS", "COMPLETED", "CANCELLED"].includes(booking.status)) {
      return res.status(400).json({
        message: `Cannot cancel from status ${booking.status}`,
      });
    }

    // Compute refund tier — only matters for PAID bookings; PENDING_PAYMENT returns 100%.
    const scheduledStart = booking.scheduledStartAt
      ? new Date(booking.scheduledStartAt)
      : buildDateTime(booking.scheduledDate, booking.scheduledTime);
    const resolved = resolveUserCancelRefund(booking, scheduledStart);
    let refund = resolved.refund;
    const graceApplied = resolved.graceApplied;

    // A late cancel can be taken as QuickQare credits instead of cash: the
    // refund share plus the admin's bonus. Only offered where a normal tier
    // refund applies (never for free-window, arrived, or our-fault cancels).
    let creditChoice = null;
    if (resolved.tierBased && String(req.body?.refundAs || "") === "credits") {
      creditChoice = await getCreditRefundOffer({
        userId: req.user._id,
        totalAmount: Number(booking.totalAmount || 0),
        tierPercent: refund.percent,
      });
      if (!creditChoice) {
        return res.status(400).json({ message: "Credits are not available for this cancellation. Please choose a refund." });
      }
      refund = { percent: refund.percent, amount: 0 };
    }

    // ATOMIC STATE TRANSITION: Prevents race condition where partner completes 
    // the job exactly as the user cancels it.
    const updatedBooking = await Booking.findOneAndUpdate(
      { _id: bookingId, status: booking.status }, // Optimistic lock: ensure status hasn't changed!
      {
        $set: {
          status: "CANCELLED",
          cancelledBy: "user",
          cancelledAt: new Date(),
          cancelReason: String(reason).trim().slice(0, 300),
          refundAmount: refund.amount,
          refundStatus: refund.amount > 0 ? "PENDING" : "NONE",
          cancelledInFreeWindow: graceApplied,
          ...(creditChoice
            ? {
                refundCredits: {
                  amount: creditChoice.amount,
                  baseAmount: creditChoice.baseAmount,
                  percent: creditChoice.percent,
                  issuedAt: null,
                },
              }
            : {}),
        }
      },
      { new: true }
    );

    if (!updatedBooking) {
      return res.status(409).json({
        success: false,
        message: "Booking state changed during cancellation. Please refresh."
      });
    }

    // Pay the refund back through Razorpay right away (services/autoRefund.service).
    // Any failure leaves it PENDING; the 5-minute sweep retries, and after the
    // retry limit it shows in admin Payments → Customer Refunds for a person.
    if (refund.amount > 0) {
      try {
        const { issueAutoRefund } = require("../services/autoRefund.service");
        const auto = await issueAutoRefund(booking._id);
        if (auto.status === "processed") updatedBooking.refundStatus = "PROCESSED";
      } catch (refundErr) {
        console.error(`[refund] Auto-refund failed for booking ${booking._id}:`, refundErr.message);
      }
    }

    // A late cancel costs the partner their time: share the fee we keep with
    // them (admin: Cancellations). Never fails the cancellation.
    // (Credits taken instead of cash count as the refund the customer would
    // have had, so the money we keep — and the partner's share — is unchanged.)
    await payPartnerCancellationShare({
      booking,
      statusAtCancel: booking.status,
      refundAmount: refund.amount + (creditChoice?.baseAmount || 0),
    });

    // Credits instead of cash: put them in the wallet now. A failure here is
    // retried on the customer's next wallet read (issuePendingCancellationCredits).
    if (creditChoice) {
      try {
        await issueCancellationCredits(booking._id);
      } catch (creditErr) {
        console.error(`[cancel] Credits not issued yet for booking ${booking._id}:`, creditErr.message);
      }
    }

    await releaseSlotCapacityByBookingId(booking._id, {
      releaseReason: "user_cancelled",
    });

    // Free up partner availability
    if (booking.partner) {
      await syncPartnerOperationalState(booking.partner._id);
    }
    for (const pId of booking.additionalPartners || []) {
      await syncPartnerOperationalState(pId);
    }

    // Bust slot cache so freed slot is visible to other customers immediately
    clearSlotCache(booking.pincode, booking.scheduledDate);

    // Notify partner — they need to know the booking is no longer in their queue.
    // "job_cancelled" is the event the partner app listens for (it used to be
    // "booking_cancelled", which no partner app version handled, so a partner
    // with the app open never heard about customer cancellations).
    if (global.io && booking.partner) {
      global.io.to(`partner_${booking.partner._id}`).emit("job_cancelled", {
        bookingId: booking._id.toString(),
        cancelledBy: "user",
      });
    }

    // Push the partner too — the socket above only reaches them with the app
    // open. booking.partner is populated, so its fcmToken is available here.
    if (booking.partner?.fcmToken) {
      sendJobCancelledPush(booking.partner.fcmToken, booking._id.toString());
    }

    // Notify every ADDITIONAL team member too — previously only the primary
    // partner was told, so a team-job's helpers/additional artists kept seeing
    // a job the customer had already cancelled. additionalPartners is a raw
    // ObjectId array (not populated above), so fcmTokens need a lookup.
    if (booking.additionalPartners?.length) {
      if (global.io) {
        for (const pId of booking.additionalPartners) {
          global.io.to(`partner_${pId}`).emit("job_cancelled", {
            bookingId: booking._id.toString(),
            cancelledBy: "user",
          });
        }
      }
      const additionalPartnerDocs = await Partner.find({
        _id: { $in: booking.additionalPartners },
      })
        .select("fcmToken")
        .lean();
      for (const p of additionalPartnerDocs) {
        if (p.fcmToken) sendJobCancelledPush(p.fcmToken, booking._id.toString());
      }
    }

    res.json({
      success: true,
      message: "Booking cancelled successfully",
      refund: {
        percent: refund.percent,
        amount: refund.amount,
        status: updatedBooking.refundStatus,
        ...(creditChoice ? { credits: { amount: creditChoice.amount, percent: creditChoice.percent } } : {}),
      },
      cancellationFee: Number(booking.totalAmount || 0) - refund.amount - (creditChoice?.baseAmount || 0),
    });
  } catch (error) {
    console.error("cancelBookingByUser error:", error);
    res.status(500).json({ message: "Cancellation failed" });
  }
};

/* =======================
   USER: TRACK PARTNER LIVE LOCATION
======================= */
exports.getPartnerLiveLocation = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const booking = await Booking.findById(bookingId)
      .select("user partner additionalPartners status onTheWayAt pincode location");

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found",
      });
    }

    if (String(booking.user) !== String(req.user._id)) {
      return res.status(403).json({
        success: false,
        message: "Unauthorized",
      });
    }

    const partnerLocation = await require("../services/tripLocation").currentTripPoint(booking);
    if (!partnerLocation) {
      return res.json({ success: true, hasPartner: false, trackingAvailable: false });
    }

    return res.json({
      success: true,
      hasPartner: true,
      trackingAvailable: true,
      bookingStatus: booking.status,
      partnerLocation,
      customerLocation: {
        latitude: Number(booking.location?.coordinates?.[1]) || null,
        longitude: Number(booking.location?.coordinates?.[0]) || null,
        pincode: booking.pincode || "",
      },
    });
  } catch (error) {
    console.error("getPartnerLiveLocation error:", error);
    return res.status(500).json({
      success: false,
      message: "Unable to fetch partner location",
    });
  }
};

/* =======================
   USER BOOKING HISTORY
======================= */
exports.getMyBookings = async (req, res) => {
  try {
    const page  = Math.max(1, Number(req.query.page)  || 1);
    const limit = Math.min(50, Number(req.query.limit) || 20);
    const skip  = (page - 1) * limit;

    // A booking the customer never paid for is not a booking from their
    // perspective. An abandoned/failed checkout leaves a PENDING_PAYMENT row
    // (created before Razorpay opens) until the stale cron cancels it — hide
    // both that row and its later system-cancelled form from My Bookings.
    // Paid bookings always show, including cancelled ones (they carry refund
    // info the customer needs); payment.status never leaves "PAID" once set.
    // EXCEPTION: partner_onspot guest add-ons must stay visible while unpaid —
    // they're partner-initiated requests awaiting the customer's approval &
    // payment (PENDING_APPROVAL, and PENDING_PAYMENT after a dropped checkout
    // the customer needs to retry). A declined one (CANCELLED, unpaid) is
    // correctly hidden by the second clause.
    const visibleToCustomer = {
      user: req.user._id,
      $nor: [
        { status: "PENDING_PAYMENT", origin: { $ne: "partner_onspot" } },
        { status: "CANCELLED", "payment.status": { $ne: "PAID" } },
      ],
    };

    const [bookings, total] = await Promise.all([
      Booking.find(visibleToCustomer)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .populate("partner", CUSTOMER_PARTNER_FIELDS)
        .populate("services.serviceId", "name imageUrl duration")
        .populate("primaryService", "name imageUrl duration")
        .lean(),
      Booking.countDocuments(visibleToCustomer),
    ]);

    bookings.forEach(gateBookingSelfies);
    await Promise.all(bookings.map(signBookingSelfies));
    bookings.forEach(hidePartnerPhonesAfterService);
    bookings.forEach(sanitizeBookingForCustomer);

    res.json({
      success: true,
      count: bookings.length,
      total,
      page,
      pages: Math.ceil(total / limit),
      bookings,
    });
  } catch (err) {
    res.status(500).json({ message: "Server error" });
  }
};

/* =======================
   GET ACTIVE CART (FOR HOMESCREEN)
======================= */
exports.getActiveCart = async (req, res) => {
  try {
    const activeCart = await Booking.findOne({
      user: req.user._id,
      status: "PENDING_PAYMENT",
      // Guest add-ons are partner-initiated requests with their own approval
      // flow — they must not hijack the homescreen cart.
      origin: { $ne: "partner_onspot" },
    })
      .populate("services.serviceId", "name imageUrl description price duration")
      .select("services baseAmount discountAmount totalAmount status");

    const cartItemCount = activeCart && Array.isArray(activeCart.services)
      ? activeCart.services.reduce((sum, item) => sum + (item.quantity || 1), 0)
      : 0;

    res.json({
      success: true,
      activeCart: activeCart || null,
      cartItemCount,
    });
  } catch (err) {
    console.error("Get active cart error:", err);
    res.status(500).json({ message: "Server error while fetching cart" });
  }
};

/* =====================================================
   GET ESTIMATE  –  GET /api/booking/:bookingId/estimate
   Returns the pending estimate for a booking (user only).
===================================================== */
exports.getEstimate = async (req, res) => {
  try {
    const booking = await Booking.findOne({
      _id: req.params.bookingId,
      user: req.user._id,
    }).select("estimateVersion estimateItems estimateTotal estimateStatus estimateSubmittedAt estimatePayment primaryService serviceId services.serviceId");

    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
    if (booking.estimateStatus === "none" || !booking.estimateItems?.length) {
      return res.status(404).json({ success: false, message: "No estimate available for this booking" });
    }

    // GST follows the booking's service (its own rate, else the global one).
    const estimatePricingSettings = await getPricingSettings();
    const estimatePricing = calculatePricing({
      baseAmount: booking.estimateTotal,
      pricing: {
        ...estimatePricingSettings,
        taxPercent: await getBookingTaxPercent(booking),
      },
    });
    return res.json({
      success: true,
      estimate: {
        items: booking.estimateItems,
        baseAmount: estimatePricing.baseAmount,
        platformFeeAmount: estimatePricing.platformFeeAmount,
        gstAmount: estimatePricing.gstAmount,
        totalAmount: estimatePricing.totalAmount,
        version: booking.estimateVersion || 1,
        status: booking.estimateStatus,
        submittedAt: booking.estimateSubmittedAt,
        // NONE = not yet paid (or pre-feature booking); PENDING/PAID/FAILED
        // mirror estimatePayment. Clients use this to show the pay button.
        paymentStatus: booking.estimatePayment?.status || "NONE",
      },
    });
  } catch (err) {
    console.error("getEstimate error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =====================================================
   RESPOND TO ESTIMATE  –  POST /api/booking/:bookingId/estimate/respond
   Customer approves or rejects the pending estimate.
===================================================== */
exports.respondToEstimate = async (req, res) => {
  try {
    const { approved } = req.body;
    if (typeof approved !== "boolean") {
      return res.status(400).json({ success: false, message: "approved (boolean) is required" });
    }

    const booking = await Booking.findOne({
      _id: req.params.bookingId,
      user: req.user._id,
    });

    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });
    if (req.body.version !== undefined && req.body.version !== (booking.estimateVersion || 1)) {
      return res.status(409).json({ success: false, message: "Estimate changed. Refresh the quote." });
    }
    if (booking.estimateStatus !== "pending") {
      return res.status(409).json({ success: false, message: "Estimate already responded to or not pending" });
    }

    // Atomic, guarded on estimateStatus: "pending" so two concurrent responses
    // (or a partner re-submitting the estimate at the same moment) can't
    // last-write-win over each other — only the first flips it. A targeted
    // $set also avoids the full-document save clobbering a concurrent partner
    // lifecycle write on the same in-progress booking.
    const now = new Date();
    const updated = await Booking.findOneAndUpdate(
      { _id: req.params.bookingId, user: req.user._id, estimateStatus: "pending", estimateSubmittedAt: booking.estimateSubmittedAt, status: { $nin: ["CANCELLED", "COMPLETED"] } },
      {
        $set: {
          estimateStatus: approved ? "approved" : "rejected",
          ...(approved ? { estimateApprovedAt: now } : { estimateRejectedAt: now }),
        },
      },
      { new: true }
    );

    if (!updated) {
      return res.status(409).json({ success: false, message: "Estimate already responded to or not pending" });
    }

    // Notify the partner in real time
    if (global.io) {
      for (const id of new Set([updated.partner, ...(updated.additionalPartners || [])].filter(Boolean).map(String))) {
        global.io.to("partner_" + id).emit("estimate_response", {
          bookingId: updated._id.toString(), version: updated.estimateVersion || 1, approved,
        });
      }
    }

    return res.json({
      success: true,
      message: approved
        ? "Estimate approved. Pay before the technician starts the extra work."
        : "Estimate rejected. Your technician has been notified.",
    });
  } catch (err) {
    console.error("respondToEstimate error:", err);
    res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =====================================================
   CREATE ESTIMATE PAYMENT ORDER
   POST /api/booking/:bookingId/estimate/create-order
   Collects the approved on-site estimate through Razorpay. This closes the
   gap where an approved estimate was never charged: the partner did the extra
   work, but no payment was ever collected or settled. A separate Razorpay
   order from the main booking payment; totals (base + platform fee + GST) are
   frozen on estimatePayment at order time. Mirrors the guest add-on flow.
===================================================== */
exports.createEstimateOrder = async (req, res) => {
  try {
    const booking = await Booking.findOne({
      _id: req.params.bookingId,
      user: req.user._id,
    });
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

    if (booking.estimateStatus !== "approved" || !booking.estimateItems?.length) {
      return res.status(400).json({
        success: false,
        message: "No approved estimate to pay for on this booking",
      });
    }
    if (booking.estimatePayment?.status === "PAID") {
      return res.status(400).json({ success: false, message: "Estimate already paid" });
    }
    // Pay while the technician is still on the job — after completion the
    // settlement has already been computed, so the estimate can no longer ride it.
    if (booking.status !== "IN_PROGRESS") {
      return res.status(400).json({
        success: false,
        message: "The estimate can only be paid while the service is in progress",
      });
    }

    const settings = await AdminSetting.findOne().lean();
    if (settings?.emergencyLockdown || settings?.paymentsFreezed) {
      return res.status(503).json({
        success: false,
        message: settings?.emergencyLockdown
          ? "Service temporarily unavailable. Please try again later."
          : "Payments are temporarily frozen. Please try again later.",
      });
    }
    if (!process.env.RAZORPAY_KEY_ID || !process.env.RAZORPAY_KEY_SECRET) {
      return res.status(500).json({ success: false, message: "Razorpay not configured" });
    }

    // GST follows the booking's service (its own rate, else the global one) —
    // the same rate getEstimate quoted the customer.
    const pricingSettings = await getPricingSettings();
    const pricing = calculatePricing({
      baseAmount: booking.estimateTotal,
      pricing: {
        ...pricingSettings,
        taxPercent: await getBookingTaxPercent(booking),
      },
    });
    if (!(Number(pricing.totalAmount) > 0)) {
      return res.status(400).json({ success: false, message: "Estimate amount is not payable" });
    }

    // Reuse the estimate's open order on a retry (same amount); every order is
    // recorded so a capture on any of them maps back to this estimate.
    const { getRazorpay, openOrder, toPaise } = require("../services/razorpayGateway.service");
    const opened = await openOrder({
      razorpay: getRazorpay(),
      bookingId: booking._id,
      purpose: "estimate",
      currentOrderId: booking.estimatePayment?.razorpay_order_id,
      amountPaise: toPaise(pricing.totalAmount),
      receipt: `estimate_${booking._id}`,
    });
    if (opened.paidOrder) {
      try {
        const { reconcilePaidOrder } = require("../services/paymentCapture.service");
        await reconcilePaidOrder(opened.paidOrder.id);
      } catch (reconcileErr) {
        console.error("[estimate] reconcile of paid order failed:", reconcileErr.message);
      }
      return res.status(409).json({
        success: false,
        alreadyPaid: true,
        message: "We've already received a payment for this estimate. It's being confirmed.",
      });
    }
    const order = opened.order;

    // Targeted, guarded update — a full-doc save here could clobber concurrent
    // partner lifecycle writes, and an unguarded one could reset an estimate
    // the webhook marked PAID in the meantime back to PENDING.
    const saved = await Booking.updateOne(
      { _id: booking._id, status: "IN_PROGRESS", estimateStatus: "approved", "estimatePayment.status": { $ne: "PAID" } },
      {
        $set: {
          estimatePayment: {
            razorpay_order_id: order.id,
            razorpay_payment_id: null,
            razorpay_signature: null,
            status: "PENDING",
            paidAt: null,
            baseAmount: pricing.baseAmount,
            platformFeeAmount: pricing.platformFeeAmount,
            gstAmount: pricing.gstAmount,
            totalAmount: pricing.totalAmount,
          },
        },
      }
    );
    if (!saved.matchedCount) {
      return res.status(409).json({ success: false, message: "Estimate changed. Refresh the booking." });
    }

    return res.json({
      success: true,
      order: { ...order, key_id: process.env.RAZORPAY_KEY_ID },
      estimate: {
        items: booking.estimateItems,
        baseAmount: pricing.baseAmount,
        platformFeeAmount: pricing.platformFeeAmount,
        gstAmount: pricing.gstAmount,
        totalAmount: pricing.totalAmount,
      },
    });
  } catch (err) {
    console.error("createEstimateOrder error:", err);
    return res.status(500).json({ success: false, message: "Payment order failed" });
  }
};

/* =====================================================
   VERIFY ESTIMATE PAYMENT
   POST /api/booking/:bookingId/estimate/verify
   Same signature + order-binding rules as the main verify endpoint; the
   Razorpay webhook (estimatePayment order lookup) is the server-side backstop
   if this client call is lost. Idempotent via the PAID guard.
===================================================== */
exports.verifyEstimatePayment = async (req, res) => {
  try {
    const { razorpay_payment_id, razorpay_order_id, razorpay_signature } = req.body;
    if (!razorpay_payment_id || !razorpay_order_id || !razorpay_signature) {
      return res.status(400).json({ success: false, message: "Payment verification data missing" });
    }

    const booking = await Booking.findOne({
      _id: req.params.bookingId,
      user: req.user._id,
    });
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

    if (booking.estimatePayment?.status === "PAID") {
      return res.json({ success: true, message: "Payment already verified", bookingId: booking._id });
    }

    // Order binding (any of this estimate's orders) + signature, then Razorpay
    // must confirm the money is CAPTURED before the estimate is marked paid and
    // the on-site partner is told to go ahead with the extra work. Applied by
    // the same code as the webhook (atomic PAID flip, estimate_paid emit).
    const { confirmCheckoutPayment, checkoutReply } = require("../services/paymentCapture.service");
    const result = await confirmCheckoutPayment({
      booking,
      purpose: "estimate",
      razorpay_order_id,
      razorpay_payment_id,
      razorpay_signature,
    });

    if (result.kind === "bad_signature") {
      await Booking.updateOne(
        { _id: booking._id, "estimatePayment.status": { $ne: "PAID" } },
        { $set: { "estimatePayment.status": "FAILED" } }
      );
    }

    const reply = checkoutReply(result, {
      bookingId: booking._id,
      inactiveMessage: "This estimate can no longer be paid. Your payment will be refunded in full.",
    });
    if (result.kind === "bad_order") reply.body.message = "Payment does not match this estimate";
    return res.status(reply.status).json(reply.body);
  } catch (err) {
    console.error("verifyEstimatePayment error:", err);
    return res.status(500).json({ success: false, message: "Payment verification failed" });
  }
};

exports.getBookingById = async (req, res) => {
  try {
    const booking = await Booking.findOne({
      _id: req.params.bookingId,
      user: req.user._id,
    })
      .populate("partner", CUSTOMER_PARTNER_FIELDS)
      .populate("additionalPartners", CUSTOMER_PARTNER_FIELDS)
      .lean();

    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    gateBookingSelfies(booking);
    await signBookingSelfies(booking);
    hidePartnerPhonesAfterService(booking);

    // Surface the latest unresolved "customer-fault" on-site report while the
    // partner is still at the door (ARRIVED), so the app can show a clear
    // "cancel — no refund" prompt even after a reload. Null otherwise.
    booking.partnerReportedIssue = null;
    if (booking.status === "ARRIVED" && Array.isArray(booking.partnerReports)) {
      const latest = booking.partnerReports
        .filter((r) => CUSTOMER_FAULT_ISSUE_TYPES.includes(r.issueType))
        .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())[0];
      if (latest) booking.partnerReportedIssue = latest.issueType;
    }

    // Strip internal fields AFTER deriving partnerReportedIssue above (which
    // reads partnerReports — one of the fields this removes).
    sanitizeBookingForCustomer(booking);

    return res.json({ success: true, booking });
  } catch (err) {
    console.error("getBookingById error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/* =======================
   CUSTOMER RESCHEDULES BOOKING
   Only allowed when status is NEEDS_RESCHEDULING
======================= */
exports.rescheduleBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { scheduledDate, scheduledTime } = req.body;

    if (!scheduledDate || !scheduledTime) {
      return res.status(400).json({ success: false, message: "scheduledDate and scheduledTime are required" });
    }

    const booking = await Booking.findOne({ _id: bookingId, user: req.user._id });
    if (!booking) return res.status(404).json({ success: false, message: "Booking not found" });

    if (booking.status !== "NEEDS_RESCHEDULING") {
      return res.status(400).json({ success: false, message: "This booking does not need rescheduling" });
    }

    // Validate the new slot is in the future
    let newStart;
    try {
      newStart = buildDateTime(scheduledDate, scheduledTime);
    } catch (dtErr) {
      return res.status(400).json({ success: false, message: dtErr.message });
    }
    if (newStart.getTime() < Date.now() - 5 * 60 * 1000) {
      return res.status(400).json({ success: false, message: "Please select a future time slot" });
    }
    if (!isBookableSlotStart(newStart)) {
      return res.status(400).json({ success: false, message: OFF_GRID_SLOT_MESSAGE });
    }

    const newEnd = new Date(
      newStart.getTime() + (booking.estimatedDurationMinutes || 60) * 60 * 1000
    );

    // Free the old slot's reserved capacity — the old window is dead whether
    // or not the new reservation succeeds (NEEDS_RESCHEDULING is only entered
    // after the original window already failed). Previously the old units were
    // never released AND the new slot was never reserved, so reschedules both
    // leaked capacity and could oversell the new window.
    await releaseSlotCapacityByBookingId(booking._id, {
      releaseReason: "rescheduled",
    });

    // Reserve capacity in the NEW slot — same oversell guarantee that
    // createBooking gives. 409 if the chosen window is already full.
    try {
      await reserveSlotCapacityForBooking({
        ...booking.toObject(),
        scheduledDate: new Date(scheduledDate),
        scheduledTime,
        scheduledStartAt: newStart,
        scheduledEndAt: newEnd,
      });
    } catch (reserveError) {
      const code = reserveError?.statusCode === 409 ? 409 : reserveError?.statusCode || 500;
      if (code !== 409) console.error("rescheduleBooking reserve error:", reserveError);
      return res.status(code).json({
        success: false,
        message: reserveError.message || "Selected slot is no longer available",
      });
    }

    // The booking is already paid (partners are only ever assigned after
    // payment), so convert the fresh reservation to a permanent hold now —
    // otherwise the 10-minute payment-lock cleanup cron would reap it.
    await markSlotLockPaid(booking._id);

    // Atomic, guarded transition: apply the new slot only if the booking is STILL
    // NEEDS_RESCHEDULING. This optimistic lock stops a concurrent reassign (full-doc save)
    // from clobbering the reschedule, and vice-versa. Old-slot values come from the read
    // above; the status guard guarantees nothing changed underneath us.
    const rescheduled = await Booking.findOneAndUpdate(
      { _id: bookingId, user: req.user._id, status: "NEEDS_RESCHEDULING" },
      {
        $set: {
          rescheduledFromDate: booking.scheduledDate ? new Date(booking.scheduledDate).toISOString().slice(0, 10) : null,
          rescheduledFromTime: booking.scheduledTime || null,
          scheduledDate: new Date(scheduledDate),
          scheduledTime: scheduledTime,
          scheduledStartAt: newStart,
          scheduledEndAt: newEnd,
          status: "SEARCHING",
          partner: null,
          ackReceivedAt: null,
          // The reservation above is a paid/permanent hold — clear the
          // payment-lock expiry fields reserveSlotCapacityForBooking wrote.
          lockedUntil: null,
          slotReservationExpiresAt: null,
          // The customer chose to wait for a new slot — if it can't be filled, escalate to
          // ops, do NOT auto-cancel them out (clears any flag left by an earlier partner cancel).
          autoRefundIfUnassigned: false,
        },
      },
      { new: true }
    );

    if (!rescheduled) {
      // Roll back the fresh reservation — the booking moved on concurrently
      // (e.g. the user cancelled in another tab). Idempotent, so a concurrent
      // cancel's own release racing this one is harmless.
      await releaseSlotCapacityByBookingId(booking._id, {
        releaseReason: "reschedule_race_rollback",
      });
      return res.status(409).json({ success: false, message: "Booking state changed — please refresh and try again." });
    }

    // Clear slot cache for both old and new dates
    clearSlotCache(booking.pincode, scheduledDate);
    if (booking.scheduledDate) {
      clearSlotCache(booking.pincode, booking.scheduledDate);
    }

    // Notify customer
    if (global.io) {
      global.io.to(`user_${booking.user}`).emit("booking_update", {
        bookingId: booking._id.toString(),
        status: "SEARCHING",
      });
    }

    // Trigger assignment for the new slot
    const { assignBooking } = require("../services/assignmentEngine");
    assignBooking(booking._id, { queueOnFailure: true }).catch(() => {});

    return res.json({ success: true, message: "Booking rescheduled. We are finding a partner for your new slot." });
  } catch (err) {
    console.error("rescheduleBooking error:", err);
    return res.status(500).json({ success: false, message: "Reschedule failed" });
  }
};
