const express = require("express");
const router = express.Router();

const partnerAuth = require("../middlewares/partnerAuth");
const partnerController = require("../controllers/partner.controller");
const walletController = require("../controllers/partnerWallet.controller");
const payoutAccountController = require("../controllers/partnerPayoutAccount.controller");
const guestAddonController = require("../controllers/guestAddon.controller");
const upload = require("../config/multer");
const r2Upload = require("../config/multerR2");
const { startCodeLimiter, partnerGeoLimiter } = require("../middlewares/rateLimiter");

/* =====================================================
   PARTNER JOB LIFECYCLE ROUTES (PRODUCTION READY)
   Base: /api/partner
===================================================== */

/**
 * ======================================
 * UPDATE FCM TOKEN
 * PATCH /api/partner/update-fcm
 * ======================================
 */
router.patch(
  "/update-fcm",
  partnerAuth,
  partnerController.updateFcmToken
);

/**
 * ======================================
 * UPDATE PARTNER GPS LOCATION
 * PATCH /api/partner/location
 * Body: { latitude, longitude }
 * ======================================
 */
router.patch(
  "/location",
  partnerAuth,
  partnerController.updateLocation
);

/**
 * ======================================
 * GET SERVICES AVAILABLE AT PARTNER LOCATION
 * GET /api/partner/available-services?latitude=&longitude=
 * ======================================
 */
router.get(
  "/available-services",
  partnerAuth,
  partnerGeoLimiter,
  partnerController.getAvailableServicesForLocation
);

router.get(
  "/bookings",
  partnerAuth,
  partnerController.getPartnerBookings
);

// Silent "seen" signal from the app (no button) — see markBookingsSeen.
router.post(
  "/bookings/seen",
  partnerAuth,
  partnerController.markBookingsSeen
);

/**
 * ======================================
 * UNAVAILABLE DATES (baker days off)
 * GET/PATCH /api/partner/unavailable-dates
 * ======================================
 */
router.get(
  "/unavailable-dates",
  partnerAuth,
  partnerController.getUnavailableDates
);
router.patch(
  "/unavailable-dates",
  partnerAuth,
  partnerController.setUnavailableDates
);

// Public: the signup screen reads feature flags before any account exists.
// Returns only boolean flags — nothing sensitive.
router.get(
  "/app-settings",
  partnerController.getPartnerAppSettings
);

/**
 * ======================================
 * UPLOAD MY SELFIE (signup / profile)
 * POST /api/partner/me/selfie
 * multipart field: "selfie"
 * ======================================
 */
router.post(
  "/me/selfie",
  partnerAuth,
  r2Upload.single("selfie"),
  partnerController.uploadMySelfie
);

/**
 * ======================================
 * GET PARTS CATALOG
 * GET /api/partner/parts-catalog
 * Returns all active services with admin-set prices
 * for the partner to build an itemized estimate.
 * ======================================
 */
router.get(
  "/parts-catalog",
  partnerAuth,
  partnerController.getPartsCatalog
);

/**
 * ======================================
 * SUBMIT ITEMIZED ESTIMATE
 * POST /api/partner/booking/estimate
 * Body: { bookingId, items: [{serviceId, quantity}] }
 * Prices are resolved from DB (admin-set).
 * ======================================
 */
router.post(
  "/booking/estimate",
  partnerAuth,
  partnerController.submitEstimate
);

/**
 * ======================================
 * ACCEPT BOOKING
 * ASSIGNED → PARTNER_ACCEPTED
 * ======================================
 * POST /api/partner/booking/accept
 */
router.post(
  "/booking/accept",
  partnerAuth,
  partnerController.acceptBooking
);

/**
 * ======================================
 * MARK ON THE WAY
 * PARTNER_ACCEPTED → ON_THE_WAY
 * ======================================
 * POST /api/partner/booking/on-the-way
 */
router.post(
  "/booking/on-the-way",
  partnerAuth,
  partnerController.markOnTheWay
);

/**
 * ======================================
 * START SERVICE
 * ON_THE_WAY → IN_PROGRESS
 * ======================================
 * POST /api/partner/booking/start
 */
router.post(
  "/booking/start",
  partnerAuth,
  startCodeLimiter,
  partnerController.markInProgress
);

/**
 * ======================================
 * COMPLETE SERVICE
 * IN_PROGRESS → COMPLETED
 * ======================================
 * POST /api/partner/booking/complete
 */
router.post(
  "/booking/complete",
  partnerAuth,
  partnerController.markCompleted
);

/**
 * ======================================
 * ADD GUEST MEHENDI ON THE SPOT
 * Creates a separate, pre-assigned booking pending customer approval.
 * ======================================
 * POST /api/partner/booking/add-guest-mehendi
 * Body: { parentBookingId, quantity }
 */
router.post(
  "/booking/add-guest-mehendi",
  partnerAuth,
  guestAddonController.createGuestAddon
);

/* =====================================================
   WALLET ROUTES
===================================================== */
router.get("/wallet", partnerAuth, walletController.getWallet);
router.get("/wallet/history", partnerAuth, walletController.getWalletHistory);
const confirmation = require("../middlewares/payoutConfirmation");
const payoutSendLimit = require("express-rate-limit")({
  windowMs: 3600000, max: 5, keyGenerator: req => "payout:" + req.partner._id,
  message: { message: "Too many confirmation requests. Try again later." },
});
router.post("/payout-confirmation", partnerAuth, payoutSendLimit, confirmation.start);
router.post("/wallet/withdraw", partnerAuth, confirmation.confirm("withdraw"), walletController.requestWithdrawal);
router.get("/security-alerts", partnerAuth, async (req, res, next) => {
  try {
    const alerts = await require("../models/PartnerSecurityAlert").find({ partnerId: req.partner._id })
      .sort({ createdAt: -1 }).limit(30).select("title body createdAt").lean();
    res.json({ alerts });
  } catch (err) { next(err); }
});

// Where withdrawals are paid: one bank account or UPI ID, admin-verified.
router.get("/payout-account", partnerAuth, payoutAccountController.getPayoutAccount);
router.put("/payout-account", partnerAuth, confirmation.confirm("account"), payoutAccountController.savePayoutAccount);

/**
 * Delete partner account (soft delete)
 * DELETE /api/partner/me
 */
router.post("/estimate/withdraw", partnerAuth, partnerController.withdrawEstimate);
router.get("/me/closure", partnerAuth, partnerController.getClosureSummary);
const closureLimiter = require("express-rate-limit")({
  windowMs: 15 * 60 * 1000, max: 5, keyGenerator: req => "close:" + req.partner._id,
  message: { message: "Too many confirmation attempts. Try again in 15 minutes." },
});
router.delete("/me", partnerAuth, closureLimiter, partnerController.deletePartnerAccount);

module.exports = router;
