const express = require("express");
const AdminSetting = require("../../models/AdminSetting");
const Service = require("../../../models/service.model");
const Category = require("../../../models/Category");
const Booking = require("../../../models/Booking");
const authenticateAdmin = require("../../middleware/authenticateAdmin");
const authorize = require("../../middleware/authorize");
const audit = require("../../middleware/audit");
const { PERMISSIONS } = require("../../constants/permissions");
const { addRefundFields, addRefundedGst } = require("../../utils/refundNetStages");
const { getPricingSettings } = require("../../../utils/pricing");
const { success, fail } = require("../../utils/response");

// The Fees & Taxes page: the default platform fee and GST, every service's own
// rate and partner commission in one table, and what the last 30 days collected.
// Editing one service goes through PATCH /services/:id; the GST report has the
// day-by-day detail.
const router = express.Router();
router.use(authenticateAdmin, authorize(PERMISSIONS.SETTINGS_MANAGE));

const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;
const DAY_MS = 24 * 60 * 60 * 1000;

router.get("/overview", async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * DAY_MS);
    const [defaults, services, collected] = await Promise.all([
      getPricingSettings(),
      Service.find()
        .sort({ name: 1 })
        .select("name category isActive taxPercent platformFeePercent platformFeeFlatInr commissionPercent")
        .lean(),
      Booking.aggregate([
        { $match: { "payment.status": "PAID", createdAt: { $gte: since } } },
        addRefundFields,
        addRefundedGst,
        {
          $group: {
            _id: null,
            bookings: { $sum: 1 },
            platformFees: { $sum: { $ifNull: ["$platformFeeAmount", 0] } },
            gst: { $sum: { $ifNull: ["$gstAmount", 0] } },
            refundedGst: { $sum: "$refundedGstAmount" },
          },
        },
      ]),
    ]);

    const categoryIds = [...new Set(services.map((s) => String(s.category || "")).filter(Boolean))];
    const categories = categoryIds.length ? await Category.find({ _id: { $in: categoryIds } }).select("name").lean() : [];
    const categoryName = new Map(categories.map((c) => [String(c._id), c.name]));

    const row = collected[0] || {};
    return success(
      res,
      {
        defaults,
        services: services.map((s) => ({
          id: String(s._id),
          name: s.name,
          category: categoryName.get(String(s.category)) || "",
          isActive: s.isActive !== false,
          taxPercent: s.taxPercent ?? null,
          platformFeePercent: s.platformFeePercent ?? null,
          platformFeeFlatInr: s.platformFeeFlatInr ?? null,
          commissionPercent: s.commissionPercent ?? null,
        })),
        last30Days: {
          bookings: row.bookings || 0,
          platformFees: round2(row.platformFees),
          gst: round2(row.gst),
          netGst: round2((row.gst || 0) - (row.refundedGst || 0)),
        },
      },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "FEES_OVERVIEW_FAILED", "Unable to load fees and taxes", error.message, {
      requestId: req.requestId,
    });
  }
});

router.patch("/defaults", audit("admin.fees.defaults"), async (req, res) => {
  try {
    const body = req.body || {};
    const invalid = (message) =>
      fail(res, 400, "VALIDATION_ERROR", message, null, { requestId: req.requestId });
    const set = {};
    const number = (key, min, max, label) => {
      if (body[key] === undefined) return null;
      const v = Number(body[key]);
      if (body[key] === "" || body[key] === null || !Number.isFinite(v) || v < min || v > max) {
        return `${label} must be a number from ${min} to ${max}`;
      }
      set[`pricing.${key}`] = v;
      return null;
    };
    const problem =
      number("platformFeePercent", 0, 100, "Platform fee %") ||
      number("platformFeeFlatInr", 0, 10000, "Flat platform fee") ||
      number("taxPercent", 0, 100, "GST %");
    if (problem) return invalid(problem);
    if (!Object.keys(set).length) return invalid("Nothing to change");

    // Creates the settings row on a brand-new install.
    await AdminSetting.findOneAndUpdate({}, { $set: set }, { upsert: true, setDefaultsOnInsert: true });
    return success(res, await getPricingSettings(), { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "FEES_DEFAULTS_FAILED", "Unable to save the default fees", error.message, {
      requestId: req.requestId,
    });
  }
});

module.exports = router;
