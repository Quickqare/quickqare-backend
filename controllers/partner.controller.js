require("../models/User"); // Register the model used by booking.user population.
const { visitDetailsAllowed } = require("../utils/visitPrivacy");
const mongoose = require("mongoose");
const Booking = require("../models/Booking");
const Partner = require("../models/Partner");
const { markJobsSeen } = require("../services/partnerDuty.service");
const { closureSummary, cleanClosedAccount } = require("../services/partnerClosure");
const Dispute = require("../admin/models/Dispute");
const Service = require("../models/service.model");
const CatalogItem = require("../models/CatalogItem");
const SubCategory = require("../models/SubCategory");
const { reverseGeocode } = require("../services/geocode.service");
const { syncPartnerOperationalState } = require("../services/scheduling_service");
const { partnerEarningsFor } = require("../services/partnerSettlement.service");
const { notifyCustomerOfBookingStatus } = require("../services/pushNotification.service");
const {
  completeBooking,
  startService,
  markOnTheWay: bookingMarkOnTheWay,
} = require("./booking.controller");
const { deriveH3Cell } = require("../utils/h3");
const { getSensitiveFileUrl } = require("../utils/sensitiveFileUrl");
const { jobContact } = require("../utils/receiverContact");
const {
  filterServicesByZone,
  filterServicesByHubs,
  resolveZoneForPincode,
  resolveHubsForLocation,
} = require("../services/zone.service");
const { getUseH3Flag } = require("../services/assignmentEngine");

// `earning` — what this booking pays THIS partner after commission (see
// partnerSettlement.service partnerEarningsFor). The app shows amount/price as
// the partner's "Earnings", so callers should always pass it; without it the
// payload falls back to the customer's total, which overstates the partner's pay.
function toPartnerJobPayload(booking, partnerId, { isPartnerCancelled = false, earning } = {}) {
  const firstService = Array.isArray(booking?.services) ? booking.services[0] || {} : {};
  // Trim each candidate so a blank/whitespace-only name falls through to the next
  // option instead of rendering as an empty card title in the partner app.
  const firstServiceName =
    String(firstService?.name || "").trim() ||
    String(booking?.serviceCategory || "").trim() ||
    "Service";
  const customerLongitude = Array.isArray(booking?.location?.coordinates)
    ? Number(booking.location.coordinates[0])
    : null;
  const customerLatitude = Array.isArray(booking?.location?.coordinates)
    ? Number(booking.location.coordinates[1])
    : null;

  let amount = Number(booking?.totalAmount || 0);
  let isTeamJob = false;
  let isPrimary = true;
  let myAllocation = null;

  if (partnerId) {
    // booking is a lean() plain object — use direct property access, not .get()
    const allocations = Array.isArray(booking.teamAllocations) ? booking.teamAllocations : [];
    myAllocation = allocations.find(a => a.partnerId?.toString() === partnerId.toString()) || null;
    if (allocations.length > 1) isTeamJob = true;
    if (myAllocation) {
      amount = Number((amount * (myAllocation.payoutRatio || 1)).toFixed(2));
      isPrimary = Boolean(myAllocation.isPrimary);
    }
  }
  if (Number.isFinite(Number(earning))) amount = Number(earning);

  // CONFIRMED = auto-accepted on the backend. Return PARTNER_ACCEPTED so the
  // partner app treats it identically to a manually accepted job.
  // isPartnerCancelled = this partner cancelled the booking; override status to CANCELLED.
  // A team member who has finished their own part sees COMPLETED even while
  // teammates are still working — otherwise the app keeps it as their active
  // job and offers "Mark Completed" again (which the server rejects).
  const partnerStatus = isPartnerCancelled
    ? "CANCELLED"
    : myAllocation?.status === "COMPLETED" && booking?.status !== "CANCELLED"
    ? "COMPLETED"
    : booking?.status === "CONFIRMED" ? "PARTNER_ACCEPTED" : (booking?.status || "ASSIGNED");

  const visible = visitDetailsAllowed(booking, partnerStatus);

  // "The customer" the partner sees and calls: whoever is at the address — the
  // account holder, or the person they booked for.
  const contact = jobContact(booking, booking?.user);

  const helpers = Array.isArray(booking?.helpers)
    ? booking.helpers.map((h) => ({
        partnerId: String(h?.partnerId || ""),
        name: String(h?.name || ""),
        phone: String(h?.phone || ""),
      }))
    : [];

  const services = Array.isArray(booking?.services)
    ? booking.services.map((s) => ({
        name: String(s?.name || ""),
        quantity: Number(s?.quantity || 1),
      }))
    : [];

  return {
    id: String(booking?._id || ""),
    bookingId: String(booking?._id || ""),
    estimate: !isPartnerCancelled && booking.estimateStatus && booking.estimateStatus !== "none" ? {
      version: booking.estimateVersion || 1, amount: booking.estimateTotal,
      status: booking.estimateStatus, paymentStatus: booking.estimatePayment?.status || "NONE",
      canWithdraw: String(booking.partner) === String(partnerId),
    } : null,
    serviceName: String(firstServiceName),
    serviceCategory: booking?.serviceCategory || firstService?.category || "general",
    services,
    customerName: visible ? contact.name : "Customer",
    customerPhone: visible ? contact.phone : "",
    address: visible ? String(booking?.address || "").trim() : "",
    houseDetails: visible && booking?.houseDetails ? String(booking.houseDetails).trim() : null,
    landmark: visible && booking?.landmark ? String(booking.landmark).trim() : null,
    pincode: booking?.pincode ? String(booking.pincode) : "",
    customerLatitude: visible && Number.isFinite(customerLatitude) ? customerLatitude : null,
    customerLongitude: visible && Number.isFinite(customerLongitude) ? customerLongitude : null,
    amount,
    price: amount,
    isTeamJob,
    isPrimary,
    helpers: visible ? helpers : [],
    scheduledDate: booking?.scheduledDate || null,
    scheduledTime: booking?.scheduledTime || "",
    // Exact start instant — the app orders jobs and picks the current one by it
    // (scheduledDate is local midnight serialised as UTC, so its date part can
    // read as the previous day).
    scheduledStartAt: booking?.scheduledStartAt || null,
    // At the door since (verified = GPS near the customer): the app shows when
    // the "customer not reachable" close becomes available.
    arrivedAt: booking?.arrivedAt || null,
    arrivedLocationVerified: Boolean(booking?.arrivedLocationVerified),
    status: partnerStatus,
    autoAccepted: booking?.status === "CONFIRMED",
    createdAt: booking?.createdAt || new Date(),
    updatedAt: booking?.updatedAt || new Date(),
  };
}

/**
 * =====================================================
 * PARTNER ACCEPT BOOKING
 * ASSIGNED / CONFIRMED → PARTNER_ACCEPTED
 *
 * Delegates to acceptJobCore — the same function the socket acceptJob handler
 * uses — so the two paths can never diverge again. (They used to: this HTTP
 * endpoint flipped to CONFIRMED without setting ackReceivedAt, cancelling the
 * ACK timer, counting the active job, or pushing the customer, while the
 * socket path did all four and landed on PARTNER_ACCEPTED.)
 * =====================================================
 */
exports.acceptBooking = async (req, res) => {
  try {
    const partnerId = req.partner._id;
    const { bookingId } = req.body;

    if (!bookingId) {
      return res.status(400).json({
        success: false,
        message: "bookingId is required",
      });
    }

    const { acceptJobCore } = require("../services/partnerLifecycle.service");
    const result = await acceptJobCore(bookingId, partnerId);

    if (!result.ok && result.code === "NOT_FOUND") {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }
    if (!result.ok && result.code === "NOT_ASSIGNED") {
      return res.status(403).json({ success: false, message: "Not assigned to this booking" });
    }

    // Load the payload the partner app expects. toPartnerJobPayload, never the
    // raw document: the raw booking carries serviceStartCode (the customer's
    // in-app start code) and payment internals, which must never reach a
    // partner-facing response.
    const booking = await Booking.findOne({ _id: bookingId, $or: [{ partner: partnerId }, { additionalPartners: partnerId }] })
      .populate("user", "name phone")
      .populate("services.serviceId")
      .populate("primaryService");
    if (!booking) {
      return res.status(404).json({ success: false, message: "Booking not found" });
    }

    const earning = (await partnerEarningsFor([booking], partnerId)).get(String(booking._id));

    // NOT_ACCEPTABLE / RACE_LOST: the booking already moved past the accept
    // gate (accepted on another device, started, …) — idempotent success so a
    // flaky-network retry doesn't error out in the partner's face.
    if (!result.ok) {
      return res.json({
        success: true,
        message: "Booking state already updated",
        booking: toPartnerJobPayload(booking, partnerId, { earning }),
      });
    }

    return res.json({
      success: true,
      message: result.statusChanged
        ? "Booking accepted"
        : "Noted — the job is confirmed once your team lead accepts.",
      booking: toPartnerJobPayload(booking, partnerId, { earning }),
    });
  } catch (err) {
    console.error("Accept booking error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

/**
 * =====================================================
 * PARTNER ON THE WAY
 * ASSIGNED / CONFIRMED → ON_THE_WAY
 * =====================================================
 */
exports.markOnTheWay = async (req, res) => {
  // Delegate to booking.controller.markOnTheWay (same pattern as markInProgress
  // → startService and markCompleted → completeBooking) so the two on-the-way
  // paths can't diverge. The inline version here never computed the customer
  // ETA nor emitted it — bookings started via this route silently left the
  // customer with no "arriving in N min" update. The shared handler does both,
  // keeps the same PARTNER_ACCEPTED/CONFIRMED guard, and authorizes the primary
  // partner or a team member. It reads the id from req.params, so map the
  // legacy body field across.
  if (req.body?.bookingId && !req.params.bookingId) {
    req.params.bookingId = req.body.bookingId;
  }
  return bookingMarkOnTheWay(req, res);
};

/**
 * =====================================================
 * PARTNER START JOB
 * ON_THE_WAY → IN_PROGRESS
 * =====================================================
 */
exports.markInProgress = async (req, res) => {
  // Delegate to booking.controller.startService (same pattern as markCompleted →
  // completeBooking). The old inline implementation flipped ON_THE_WAY →
  // IN_PROGRESS with NO service-start-code check and NO job-spot-selfie gate,
  // so this legacy route was a full bypass of both protections. startService
  // enforces them and also accepts the ARRIVED state.
  if (req.body.bookingId && !req.params.bookingId) {
    req.params.bookingId = req.body.bookingId;
  }
  return startService(req, res);
};

/**
 * =====================================================
 * PARTNER COMPLETE JOB
 * IN_PROGRESS → COMPLETED
 * =====================================================
 */
exports.markCompleted = async (req, res) => {
  // Safely map req.body.bookingId to req.params.bookingId so the booking.controller can digest it
  if (req.body.bookingId && !req.params.bookingId) {
    req.params.bookingId = req.body.bookingId;
  }
  return completeBooking(req, res);
};

/**
 * =====================================================
 * UPDATE PARTNER FCM TOKEN
 * =====================================================
 */
exports.updateFcmToken = async (req, res) => {
  try {
    const { fcmToken } = req.body;

    if (typeof fcmToken !== "string" || !fcmToken.trim()) {
      return res.status(400).json({
        success: false,
        message: "Valid fcmToken is required",
      });
    }

    const trimmedToken = fcmToken.trim();

    // A given FCM token belongs to exactly one device. If this token was
    // previously registered to another partner (e.g. a resold/reused phone),
    // detach it from them so pushes don't land on the wrong account.
    await Partner.updateMany(
      { fcmToken: trimmedToken, _id: { $ne: req.partner._id } },
      { $set: { fcmToken: "" } }
    );

    req.partner.fcmSessionHash = req.partnerSessionHash;
    req.partner.fcmToken = trimmedToken;
    req.partner.lastOnlineAt = new Date();
    await req.partner.save();

    return res.json({
      success: true,
      message: "FCM token updated",
    });
  } catch (err) {
    console.error("updateFcmToken error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

/**
 * =====================================================
 * UPDATE PARTNER LIVE LOCATION
 * =====================================================
 */
exports.updateLocation = async (req, res) => {
  try {
    const latitude = Number(req.body?.latitude);
    const longitude = Number(req.body?.longitude);

    if (
      !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
      Math.abs(latitude) > 90 || Math.abs(longitude) > 180
    ) {
      return res.status(400).json({
        success: false,
        message: "Valid latitude and longitude are required",
      });
    }

    // Only call Google Maps Geocoding if partner has moved more than 500m
    // from the last geocoded position AND at least 5 minutes have elapsed
    // since their last geocode. This caps cost for partners moving continuously.
    const GEOCODE_THRESHOLD_M = 500;
    const GEOCODE_MIN_INTERVAL_MS = 5 * 60 * 1000; // 5 minutes
    const lastGeocodedAt = req.partner.lastGeocodedAt
      ? new Date(req.partner.lastGeocodedAt).getTime()
      : 0;
    const geocodeCooledDown = Date.now() - lastGeocodedAt > GEOCODE_MIN_INTERVAL_MS;
    const prevCoords = req.partner.location?.coordinates;
    const hasPrev = Array.isArray(prevCoords) && prevCoords.length === 2
      && Number.isFinite(prevCoords[0]) && Number.isFinite(prevCoords[1])
      && (prevCoords[0] !== 0 || prevCoords[1] !== 0);

    let movedFarEnough = !hasPrev;
    if (hasPrev) {
      const [prevLng, prevLat] = prevCoords;
      const R = 6371000;
      const dLat = ((latitude - prevLat) * Math.PI) / 180;
      const dLng = ((longitude - prevLng) * Math.PI) / 180;
      const a =
        Math.sin(dLat / 2) ** 2 +
        Math.cos((prevLat * Math.PI) / 180) *
          Math.cos((latitude * Math.PI) / 180) *
          Math.sin(dLng / 2) ** 2;
      const distanceMeters = R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      movedFarEnough = distanceMeters > GEOCODE_THRESHOLD_M;
    }

    // Also geocode when the partner has no stored address/pincode (e.g. a past
    // geocode failure left them empty) — a stationary partner would otherwise
    // never re-trigger the >500m gate and stay blank forever.
    const missingGeocode = !req.partner.currentAddress || !req.partner.currentPincode;
    if ((movedFarEnough || missingGeocode) && geocodeCooledDown) {
      const resolved = await reverseGeocode(latitude, longitude, "partner_heartbeat");
      // Only overwrite on a successful geocode. On a Google outage/timeout we
      // keep the partner's last known pincode/address rather than wiping them to
      // empty, and we DON'T stamp lastGeocodedAt — so the next heartbeat retries
      // promptly instead of waiting out the 5-minute cooldown.
      if (resolved?.ok) {
        req.partner.currentPincode = resolved.pincode || "";
        req.partner.currentAddress = resolved.address || "";
        req.partner.lastGeocodedAt = new Date();
      }
    }

    req.partner.location = {
      type: "Point",
      coordinates: [longitude, latitude],
    };
    req.partner.h3Cell = deriveH3Cell(latitude, longitude);
    req.partner.lastLocationAt = new Date();
    req.partner.lastOnlineAt = new Date();
    await req.partner.save();

    // Matching pings are private. Only explicit trip updates reach a customer.
    if (typeof req.body.bookingId === "string" && mongoose.isObjectIdOrHexString(req.body.bookingId)) {
      await require("../services/tripLocation").publishTripPoint(
        req.body.bookingId, req.partner._id, latitude, longitude, req.body.capturedAt
      );
    }

    return res.json({
      success: true,
      message: "Partner location updated",
      location: req.partner.location,
      pincode: req.partner.currentPincode || "",
      address: req.partner.currentAddress || "",
      updatedAt: req.partner.lastLocationAt,
    });
  } catch (err) {
    console.error("updateLocation error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

/**
 * =====================================================
 * GET SERVICES AVAILABLE FOR PARTNER CURRENT LOCATION
 * =====================================================
 */
exports.getAvailableServicesForLocation = async (req, res) => {
  try {
    const latitude =
      req.query.latitude !== undefined
        ? Number(req.query.latitude)
        : Number(req.partner?.location?.coordinates?.[1]);
    const longitude =
      req.query.longitude !== undefined
        ? Number(req.query.longitude)
        : Number(req.partner?.location?.coordinates?.[0]);

    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      return res.status(400).json({
        success: false,
        message: "Valid latitude and longitude are required",
      });
    }

    const resolved = await reverseGeocode(latitude, longitude, "partner_available_svc");
    if (!resolved.ok) {
      return res.status(502).json({
        success: false,
        message: "Unable to validate location pincode",
      });
    }

    const pincode = String(resolved.pincode || "").trim();
    if (!pincode) {
      return res.status(400).json({
        success: false,
        message: "Unable to detect pincode for this location",
      });
    }

    const useH3 = await getUseH3Flag();
    let serviceArea;
    let locationHubs = null; // hub mode: every live hub covering this spot
    if (useH3) {
      // Hubs are per-category and may overlap: fetch ALL partner-enabled hubs
      // covering this cell, not findOne — the services list below is filtered
      // to exactly these hubs' categories.
      const hubsHere = await resolveHubsForLocation(latitude, longitude);
      locationHubs = hubsHere.filter((h) => h.partnerAppEnabled !== false);
      serviceArea = locationHubs[0] || null;
    } else {
      serviceArea = await resolveZoneForPincode(pincode);
    }

    if (!serviceArea || serviceArea.isActive === false || serviceArea.partnerAppEnabled === false) {
      return res.json({
        success: true,
        pincode,
        address: resolved.address || "",
        services: [],
        message: "Partner app is disabled for this location",
      });
    }

    const activeSubCategories = await SubCategory.find({ isActive: true })
      .select("_id")
      .lean();
    const activeSubCategoryIds = activeSubCategories.map((item) => item._id);

    const services = await Service.find({
      isActive: true,
      $or: [
        { subCategory: { $exists: false } },
        { subCategory: null },
        { subCategory: { $in: activeSubCategoryIds } },
      ],
    })
      .populate("category")
      .populate("subCategory")
      .sort({ createdAt: -1 })
      .lean();

    // Hub mode: a hub carries no per-service toggle map (its category IS its
    // service), so filter to the categories of the hubs actually covering this
    // spot. Zone mode keeps the zone's services map filter.
    const filteredServices = useH3
      ? filterServicesByHubs(services, locationHubs)
      : filterServicesByZone(services, serviceArea);

    return res.json({
      success: true,
      pincode,
      address: resolved.address || "",
      count: filteredServices.length,
      services: filteredServices,
    });
  } catch (err) {
    console.error("getAvailableServicesForLocation error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

/**
 * =====================================================
 * UPLOAD MY SELFIE
 * Sets the partner's reference selfie (onboarding photo) used for
 * job-spot verification and admin approval review.
 * =====================================================
 */
exports.uploadMySelfie = async (req, res) => {
  const { discardUploadedFile, deleteStoredSensitiveFile } = require("../utils/uploadCleanup");
  let keepFile = false;
  try {
    if (!req.partner?._id) {
      return res.status(401).json({ success: false, message: "Partner auth required" });
    }
    if (!req.file) {
      return res.status(400).json({ success: false, message: "Selfie image is required" });
    }

    // What to store: "r2private:<key>" on the private bucket (no public link
    // exists), else the public URL — see utils/sensitiveFileUrl.
    const { sensitiveFileRef } = require("../utils/sensitiveFileUrl");
    const selfieUrl = sensitiveFileRef(req, req.file);

    // Targeted write; the pre-image is the selfie this one replaces.
    const before = await Partner.findOneAndUpdate(
      { _id: req.partner._id, isDeleted: { $ne: true } },
      { $set: { selfieUrl, selfieVerificationStatus: "PENDING", selfieRejectionReason: "" } },
      { new: false }
    )
      .select("selfieUrl")
      .lean();
    if (!before) {
      return res.status(404).json({ success: false, message: "Partner not found" });
    }
    keepFile = true;
    if (before.selfieUrl && before.selfieUrl !== selfieUrl) {
      deleteStoredSensitiveFile(before.selfieUrl);
    }

    // Hand the client a viewable URL: a short-lived signed URL for a private
    // reference (or with R2_PRIVATE_UPLOADS on), else the stored URL.
    const viewableUrl = await getSensitiveFileUrl(selfieUrl);

    return res.json({ success: true, selfieUrl: viewableUrl, selfieVerificationStatus: "PENDING" });
  } catch (err) {
    console.error("uploadMySelfie error:", err);
    return res.status(500).json({ success: false, message: "Failed to upload selfie" });
  } finally {
    // Refused or failed after the file was stored → remove it.
    if (!keepFile) await discardUploadedFile(req.file);
  }
};

exports.getPartnerAppSettings = async (_req, res) => {
  try {
    const settings = await require("../admin/models/AdminSetting").findOne().lean();

    return res.json({
      success: true,
      partnerSubscriptionRequired: Boolean(settings?.partnerSubscriptionRequired),
      partnerVerificationRequired: Boolean(settings?.partnerVerificationRequired),
      partnerSelfieRequired: Boolean(settings?.partnerSelfieRequired),
      jobSelfieVerificationEnabled: Boolean(settings?.jobSelfieVerificationEnabled),
      arrivedCancelPenaltyInr: Number(settings?.cancellation?.arrivedCancelPenaltyInr ?? 100),
    });
  } catch (err) {
    console.error("getPartnerAppSettings error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

/**
 * =====================================================
 * GET MY UNAVAILABLE DATES
 * Whole calendar days the partner has blocked off (e.g. a baker's day off).
 * =====================================================
 */
exports.getUnavailableDates = async (req, res) => {
  try {
    const dates = Array.isArray(req.partner?.unavailableDates)
      ? req.partner.unavailableDates
      : [];
    return res.json({
      success: true,
      unavailableDates: dates.map((d) => new Date(d).toISOString().slice(0, 10)),
    });
  } catch (err) {
    console.error("getUnavailableDates error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * =====================================================
 * SET MY UNAVAILABLE DATES
 * Body: { dates: ["2026-07-10", ...] } — replaces the full list. Past dates
 * are dropped so the list doesn't grow forever with stale entries.
 * =====================================================
 */
exports.setUnavailableDates = async (req, res) => {
  try {
    const rawDates = Array.isArray(req.body?.dates) ? req.body.dates : null;
    if (!rawDates) {
      return res.status(400).json({ success: false, message: "dates must be an array" });
    }

    const todayKey = new Date().toISOString().slice(0, 10);
    const parsed = [];
    for (const raw of rawDates) {
      const key = String(raw || "").slice(0, 10);
      const date = new Date(key);
      if (Number.isNaN(date.getTime())) {
        return res.status(400).json({ success: false, message: `Invalid date: ${raw}` });
      }
      if (key < todayKey) continue; // drop past dates
      parsed.push(date);
    }

    // De-duplicate by date key.
    const uniqueByKey = new Map(parsed.map((d) => [d.toISOString().slice(0, 10), d]));
    const unavailableDates = [...uniqueByKey.values()];

    await Partner.findByIdAndUpdate(req.partner._id, { $set: { unavailableDates } });

    return res.json({
      success: true,
      unavailableDates: unavailableDates.map((d) => d.toISOString().slice(0, 10)),
    });
  } catch (err) {
    console.error("setUnavailableDates error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * =====================================================
 * GET PARTS CATALOG
 * Returns all active services with admin-set prices.
 * Partner uses this to build an itemized estimate.
 * =====================================================
 */
exports.getPartsCatalog = async (req, res) => {
  try {
    const items = await CatalogItem.find({ isActive: true })
      .select("_id name priceInr unit description")
      .sort({ sortOrder: 1, name: 1 })
      .lean();

    // Map priceInr → price so the partner app receives a consistent shape
    const services = items.map((i) => ({
      _id: i._id,
      name: i.name,
      price: i.priceInr,
      unit: i.unit || "piece",
      description: i.description,
    }));

    return res.json({ success: true, count: services.length, services });
  } catch (err) {
    console.error("getPartsCatalog error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/* Estimate quantities are billed to 2 decimal places — measured goods (metre,
   foot, kg, hour) are sold in fractions, so "2.13 metre" has to survive to the
   invoice. 2dp is the precision a partner can actually type on-site; anything
   finer is false precision. The cap is a sanity bound against a fat-fingered
   entry turning into a five-figure charge, not a business limit. */
const MIN_ESTIMATE_QUANTITY = 0.01;
const MAX_ESTIMATE_QUANTITY = 10000;

/**
 * =====================================================
 * SUBMIT ITEMIZED ESTIMATE
 * Partner sends a list of {serviceId, quantity} items.
 * Prices are fetched from DB (admin-set), frozen into
 * the booking, and the customer is notified via socket.
 * =====================================================
 */
exports.submitEstimate = async (req, res) => {
  try {
    const partnerId = req.partner._id;
    const { bookingId, items } = req.body;

    if (!bookingId || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "bookingId and a non-empty items array are required",
      });
    }

    const booking = await Booking.findOne({
      _id: bookingId,
      $or: [{ partner: partnerId }, { additionalPartners: partnerId }],
      status: { $in: ["CONFIRMED", "PARTNER_ACCEPTED", "ON_THE_WAY", "IN_PROGRESS"] },
    });

    if (!booking) {
      return res.status(404).json({
        success: false,
        message: "Booking not found or not accessible for this partner",
      });
    }

    // One immutable quote per visit while older clients cannot echo a version.
    if (booking.estimateStatus && booking.estimateStatus !== "none") {
      return res.status(409).json({ success: false, message: "An estimate already exists. Refresh this job." });
    }

    // Fetch live prices from CatalogItem (admin-set) so price changes are always respected
    const itemIds = items.map((i) => i.serviceId).filter(Boolean);
    const catalogItems = await CatalogItem.find({
      _id: { $in: itemIds },
      isActive: true,
    }).lean();
    const catalogMap = Object.fromEntries(
      catalogItems.map((c) => [c._id.toString(), c])
    );

    const estimateItems = [];
    let estimateTotal = 0;

    for (const item of items) {
      const catalogItem = catalogMap[String(item.serviceId)];
      if (!catalogItem) continue;

      // An omitted quantity keeps the historical default of 1 (matching the
      // schema default). Anything present but unusable is REJECTED rather than
      // coerced: this used to floor to an integer, which silently billed 2
      // metres for a 2.13-metre cut, and coercing garbage to 1 charges the
      // customer for a number nobody chose. On a money path, fail loudly.
      const rawQty =
        item.quantity === undefined || item.quantity === null || item.quantity === ""
          ? 1
          : Number(item.quantity);
      const qty = Math.round(rawQty * 100) / 100;
      if (!Number.isFinite(qty) || qty < MIN_ESTIMATE_QUANTITY || qty > MAX_ESTIMATE_QUANTITY) {
        return res.status(400).json({
          success: false,
          message: `Invalid quantity for "${catalogItem.name}". Enter a number between ${MIN_ESTIMATE_QUANTITY} and ${MAX_ESTIMATE_QUANTITY}.`,
        });
      }

      // Whole rupees, matching the pricing engine's round(): estimateTotal is fed to calculatePricing as baseAmount, which
      // rounds anyway. Keeping paise here would quote the partner ₹800.10 and
      // then bill the customer ₹800 — the fractional quantity is exact, the
      // money it lands on is not.
      const lineTotal = Math.round(catalogItem.priceInr * qty);
      estimateItems.push({
        serviceId: catalogItem._id,
        name: catalogItem.name,
        price: catalogItem.priceInr,
        unit: catalogItem.unit || "piece",
        quantity: qty,
        lineTotal,
      });
      estimateTotal += lineTotal;
    }

    if (estimateItems.length === 0) {
      return res.status(400).json({
        success: false,
        message: "None of the provided service IDs are active",
      });
    }

    // Already whole rupees (every lineTotal is) — the round guards float drift
    // from summing them.
    estimateTotal = Math.round(estimateTotal);

    const submitted = await Booking.findOneAndUpdate({
      _id: booking._id, status: booking.status, estimateStatus: { $in: [null, "none"] },
      estimateClosed: { $ne: true }, "teamAllocations.status": { $ne: "COMPLETED" },
      $or: [{ partner: partnerId }, { additionalPartners: partnerId }],
    }, { $set: {
      estimateItems, estimateTotal, estimateStatus: "pending", estimateSubmittedAt: new Date(),
      estimateApprovedAt: null, estimateRejectedAt: null, estimateVersion: 1,
    } }, { new: true });
    if (!submitted) return res.status(409).json({ success: false, message: "Job changed. Refresh before submitting." });

    // Notify customer in real time so they can approve/reject
    if (global.io) {
      global.io.to(`user_${booking.user}`).emit("estimate_submitted", {
        bookingId: booking._id.toString(),
        estimateItems,
        estimateTotal,
        submittedAt: submitted.estimateSubmittedAt,
        version: submitted.estimateVersion,
      });
    }
    // …and by push: the socket only reaches a customer with the app open, and
    // the technician is waiting on their answer.
    notifyCustomerOfBookingStatus(booking.user, "ESTIMATE_SUBMITTED", booking._id);

    return res.json({
      success: true,
      message: "Estimate sent to customer for approval",
      estimateItems,
      estimateTotal,
    });
  } catch (err) {
    console.error("submitEstimate error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

// A racing capture either wins here or goes to refund reconciliation.
exports.withdrawEstimate = async (req, res, next) => {
  try {
    const partner = req.partner._id;
    const { bookingId, version } = req.body;
    if (!mongoose.isObjectIdOrHexString(bookingId) || !Number.isSafeInteger(version) || version < 1) {
      return res.status(400).json({ message: "Refresh the job before removing extras." });
    }
    const job = await Booking.findOneAndUpdate({
      _id: bookingId, status: "IN_PROGRESS", partner,
      estimateStatus: { $in: ["pending", "approved"] }, "estimatePayment.status": { $ne: "PAID" },
      estimateVersion: version === 1 ? { $in: [null, 0, 1] } : version,
    }, { $set: { estimateStatus: "withdrawn" } }, { new: true });
    if (!job) return res.status(409).json({ message: "Only the lead partner can remove unpaid extras. Refresh the job." });
    global.io?.to("user_" + job.user).emit("estimate_withdrawn", { bookingId, version });
    return res.json({ success: true });
  } catch (err) { return next(err); }
};

exports.getPartnerBookings = async (req, res) => {
  try {
    const partnerId = req.partner?._id;
    if (!partnerId) {
      return res.status(401).json({
        success: false,
        message: "Partner auth required",
      });
    }

    const page  = Math.max(1, parseInt(req.query.page)  || 1);
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit) || 50));
    const skip  = (page - 1) * limit;

    const now = new Date();
    const sixtyDaysAgo = new Date(now.getTime() - 60 * 24 * 60 * 60 * 1000);

    // Booking IDs with open disputes involving this partner — shown regardless of age
    const disputedBookingIds = await Dispute.distinct("bookingId", {
      partnerId,
      status: { $in: ["OPEN", "IN_REVIEW"] },
    });

    const partnerConditions = [
      { partner: partnerId },
      { additionalPartners: partnerId },
      { "partnerCancellations.partner": partnerId },
    ];

    const query = {
      $or: [
        // Normal history: last 60 days only
        {
          $or: partnerConditions,
          status: {
            $in: [
              "ASSIGNED", "CONFIRMED", "PARTNER_ACCEPTED",
              "ON_THE_WAY", "ARRIVED", "IN_PROGRESS",
              "COMPLETED", "CANCELLED",
            ],
          },
          createdAt: { $gte: sixtyDaysAgo },
        },
        // Disputed bookings: keep regardless of age, until dispute is resolved
        ...(disputedBookingIds.length
          ? [{ _id: { $in: disputedBookingIds }, $or: partnerConditions }]
          : []),
      ],
    };

    const [bookingDocs, total] = await Promise.all([
      Booking.find(query)
        .populate("user", "name phone")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Booking.countDocuments(query),
    ]);

    const earnings = await partnerEarningsFor(bookingDocs, partnerId);

    const payloads = [];
    for (const booking of bookingDocs) {
      try {
        const isPartnerCancelled = Array.isArray(booking.partnerCancellations) &&
          booking.partnerCancellations.some(
            (c) => c.partner?.toString() === partnerId.toString()
          );
        payloads.push(toPartnerJobPayload(booking, partnerId, {
          isPartnerCancelled,
          earning: earnings.get(String(booking._id)),
        }));
      } catch (itemErr) {
        console.error("getPartnerBookings item error:", {
          bookingId: booking?._id?.toString?.() || String(booking?._id || ""),
          message: itemErr.message,
        });
      }
    }

    return res.json({
      success: true,
      count: payloads.length,
      total,
      page,
      pages: Math.ceil(total / limit),
      bookings: payloads,
    });
  } catch (err) {
    console.error("getPartnerBookings error:", err);
    return res.status(500).json({
      success: false,
      message: "Server error",
    });
  }
};

/**
 * =====================================================
 * MARK JOBS SEEN (silent — no button)
 * POST /api/partner/bookings/seen   Body: { bookingIds: [] }
 * The app calls this when jobs have been on screen while it's in the
 * foreground. Feeds the "job not seen yet" check 60 min before start and the
 * PARTNER_SEEN entry in the admin booking timeline.
 * =====================================================
 */
const MAX_SEEN_BATCH = 50;

exports.markBookingsSeen = async (req, res) => {
  try {
    const raw = Array.isArray(req.body?.bookingIds) ? req.body.bookingIds : [];
    const bookingIds = [...new Set(raw.map((id) => String(id)))]
      .filter((id) => mongoose.Types.ObjectId.isValid(id))
      .slice(0, MAX_SEEN_BATCH);

    if (!bookingIds.length) {
      return res.status(400).json({ success: false, message: "bookingIds is required" });
    }

    const marked = await markJobsSeen(req.partner._id, bookingIds);
    return res.json({ success: true, marked });
  } catch (err) {
    console.error("markBookingsSeen error:", err);
    return res.status(500).json({ success: false, message: "Server error" });
  }
};

/**
 * Delete partner account (soft delete — anonymise PII)
 * Blocked if partner has an active job in progress.
 * DELETE /api/partner/me
 */
exports.getClosureSummary = async (req, res, next) => {
  try {
    return res.json(await closureSummary(req.partner._id));
  } catch (err) { return next(err); }
};

exports.deletePartnerAccount = async (req, res, next) => {
  try {
    const partnerId = req.partner?._id;
    if (!partnerId) return res.status(401).json({ message: "Partner auth required" });
    const { currentPassword, reason } = req.body || {};
    const partner = await Partner.findById(partnerId).select("+password");
    if (!partner || partner.isDeleted || typeof currentPassword !== "string" ||
        !currentPassword || currentPassword.length > 256 ||
        !(await require("bcrypt").compare(currentPassword, partner.password))) {
      return res.status(403).json({ code: "CONFIRM_PASSWORD", message: "Confirm your current password to close this account." });
    }
    const summary = await closureSummary(partnerId);
    if (summary.activeJob || summary.unsettled) {
      return res.status(409).json({
        code: summary.activeJob ? "ACTIVE_JOB" : "UNSETTLED_FUNDS", summary,
        message: summary.activeJob ? "Finish your active jobs first." :
          "Withdraw available funds and wait for settlement. Contact support if a balance cannot be withdrawn.",
      });
    }
    const deletedAt = new Date();
    const result = await Partner.updateOne({
      _id: partnerId, isDeleted: { $ne: true }, password: partner.password, selfieUrl: partner.selfieUrl || { $in: ["", null] },
    }, {
      $set: {
        name: "Deleted Partner", phone: "deleted_" + partnerId, email: "", gender: "",
        isBlocked: true, isDeleted: true, deletedAt, isOnline: false, isAvailable: false,
        deleteReason: typeof reason === "string" ? reason.slice(0, 120) : "",
        closureCleanupPending: true, closureSelfieRef: partner.selfieUrl, selfieUrl: "",
        selfieVerificationStatus: "PENDING", selfieRejectionReason: "", fcmToken: "",
      },
      $unset: {
        password: 1, dateOfBirth: 1, bankDetails: 1, fcmSessionHash: 1, location: 1,
        currentAddress: 1, currentPincode: 1, lastLocationAt: 1, lastGeocodedAt: 1,
        h3Cell: 1, h3ServiceCells: 1, serviceAreas: 1, assignedHubId: 1,
      },
    });
    if (!result.modifiedCount) return res.status(409).json({ message: "Account changed. Refresh and try again." });
    require("../utils/tokenRevocation").disconnectPartnerSockets(partnerId);
    await cleanClosedAccount(partnerId).catch(() => console.warn("Partner cleanup pending", partnerId));
    return res.json({ success: true, receipt: String(partnerId), deletedAt });
  } catch (err) { return next(err); }
};
