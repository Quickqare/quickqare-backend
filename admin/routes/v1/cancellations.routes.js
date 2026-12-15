const express = require("express");
const AdminSetting = require("../../models/AdminSetting");
const Booking = require("../../../models/Booking");
const authenticateAdmin = require("../../middleware/authenticateAdmin");
const authorize = require("../../middleware/authorize");
const audit = require("../../middleware/audit");
const { PERMISSIONS } = require("../../constants/permissions");
const { success, fail } = require("../../utils/response");
const { DEFAULT_CUSTOMER_CANCEL_REASONS } = require("../../../utils/cancelReasons");

// The Cancellations page: the rules around cancelling (free-cancel limit, the
// partner's share of a late-cancel fee, the penalty when a partner walks away,
// the reasons a customer picks from) and what the last 30 days looked like.
// The refund percentages themselves are per service (Services → Cancellation).
const router = express.Router();
router.use(authenticateAdmin, authorize(PERMISSIONS.SETTINGS_MANAGE));

const DAY_MS = 24 * 60 * 60 * 1000;
const SHARE_FROM = ["ASSIGNED", "ON_THE_WAY", "ARRIVED"];
const round2 = (v) => Math.round(Number(v || 0) * 100) / 100;

async function rulesView() {
  const settings = await AdminSetting.findOne().select("cancellation").lean();
  const c = settings?.cancellation || {};
  return {
    freeCancelLimit: Number(c.freeCancelLimit ?? 3),
    freeCancelLimitDays: Number(c.freeCancelLimitDays ?? 30),
    freeCancelEndsOnAssign: c.freeCancelEndsOnAssign === true,
    creditRefundBonusPercent: Number(c.creditRefundBonusPercent ?? 0),
    partnerDailyCancelLimit: Number(c.partnerDailyCancelLimit ?? 1),
    partnerWeeklyCancelLimit: Number(c.partnerWeeklyCancelLimit ?? 5),
    partnerSuspensionDays: Number(c.partnerSuspensionDays ?? 7),
    partnerFreeReleaseMinHours: Number(c.partnerFreeReleaseMinHours ?? 12),
    partnerFreeReleasesPerWeek: Number(c.partnerFreeReleasesPerWeek ?? 2),
    partnerCancelPenaltyInr: Number(c.partnerCancelPenaltyInr ?? 0),
    partnerLateCancelPenaltyInr: Number(c.partnerLateCancelPenaltyInr ?? 0),
    partnerLateCancelWithinHours: Number(c.partnerLateCancelWithinHours ?? 4),
    arrivedCancelPenaltyInr: Number(c.arrivedCancelPenaltyInr ?? 100),
    partnerFeeSharePercent: Number(c.partnerFeeSharePercent ?? 0),
    partnerFeeShareFrom: SHARE_FROM.includes(c.partnerFeeShareFrom) ? c.partnerFeeShareFrom : "ON_THE_WAY",
    customerReasons:
      Array.isArray(c.customerReasons) && c.customerReasons.length ? c.customerReasons : [...DEFAULT_CUSTOMER_CANCEL_REASONS],
  };
}

router.get("/overview", async (req, res) => {
  try {
    const since = new Date(Date.now() - 30 * DAY_MS);
    const cancelled = { status: "CANCELLED", cancelledAt: { $gte: since } };
    const [rules, byWho, byReason, money] = await Promise.all([
      rulesView(),
      Booking.aggregate([{ $match: cancelled }, { $group: { _id: { $ifNull: ["$cancelledBy", "unknown"] }, count: { $sum: 1 } } }]),
      Booking.aggregate([
        { $match: { ...cancelled, cancelledBy: "user" } },
        {
          $group: {
            _id: { $cond: [{ $gt: [{ $strLenCP: { $ifNull: ["$cancelReason", ""] } }, 0] }, "$cancelReason", "No reason given"] },
            count: { $sum: 1 },
          },
        },
        { $sort: { count: -1 } },
        { $limit: 12 },
      ]),
      Booking.aggregate([
        { $match: { ...cancelled, "payment.status": "PAID" } },
        {
          $group: {
            _id: null,
            paidCancellations: { $sum: 1 },
            paid: { $sum: { $ifNull: ["$totalAmount", 0] } },
            refunded: { $sum: { $ifNull: ["$refundAmount", 0] } },
            partnerShare: { $sum: { $ifNull: ["$cancellationPartnerShare.amount", 0] } },
            partnerShareCount: { $sum: { $cond: [{ $gt: [{ $ifNull: ["$cancellationPartnerShare.amount", 0] }, 0] }, 1, 0] } },
          },
        },
      ]),
    ]);

    const m = money[0] || {};
    const who = Object.fromEntries(byWho.map((r) => [r._id, r.count]));
    return success(
      res,
      {
        rules,
        last30Days: {
          total: byWho.reduce((n, r) => n + r.count, 0),
          byCustomer: who.user || 0,
          byPartner: who.partner || 0,
          byAdmin: who.admin || 0,
          bySystem: who.system || 0,
          paidCancellations: m.paidCancellations || 0,
          refunded: round2(m.refunded),
          kept: round2(Math.max((m.paid || 0) - (m.refunded || 0), 0)),
          partnerShare: round2(m.partnerShare),
          partnerShareCount: m.partnerShareCount || 0,
          reasons: byReason.map((r) => ({ reason: r._id, count: r.count })),
        },
      },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "CANCELLATIONS_OVERVIEW_FAILED", "Unable to load cancellations", error.message, {
      requestId: req.requestId,
    });
  }
});

router.patch("/rules", audit("admin.cancellations.rules"), async (req, res) => {
  try {
    const body = req.body || {};
    const invalid = (message) => fail(res, 400, "VALIDATION_ERROR", message, null, { requestId: req.requestId });
    const set = {};

    const whole = (key, min, max, label) => {
      if (body[key] === undefined) return null;
      const v = Number(body[key]);
      if (body[key] === "" || body[key] === null || !Number.isInteger(v) || v < min || v > max) {
        return `${label} must be a whole number from ${min} to ${max}`;
      }
      set[`cancellation.${key}`] = v;
      return null;
    };
    const problem =
      whole("freeCancelLimit", 0, 100, "Free cancellations allowed") ||
      whole("freeCancelLimitDays", 1, 365, "Free-cancellation period (days)") ||
      whole("arrivedCancelPenaltyInr", 0, 10000, "Partner penalty") ||
      whole("partnerFeeSharePercent", 0, 100, "Partner's share") ||
      whole("creditRefundBonusPercent", 0, 100, "Credits bonus") ||
      whole("partnerDailyCancelLimit", 1, 20, "Cancels per day") ||
      whole("partnerWeeklyCancelLimit", 1, 50, "Cancels per week") ||
      whole("partnerSuspensionDays", 1, 90, "Pause length (days)") ||
      whole("partnerFreeReleaseMinHours", 0, 168, "Free release hours") ||
      whole("partnerFreeReleasesPerWeek", 0, 20, "Free releases per week") ||
      whole("partnerCancelPenaltyInr", 0, 10000, "Cancellation penalty") ||
      whole("partnerLateCancelPenaltyInr", 0, 10000, "Late cancellation penalty") ||
      whole("partnerLateCancelWithinHours", 1, 168, "Late cancellation hours");
    if (problem) return invalid(problem);

    if (body.freeCancelEndsOnAssign !== undefined) {
      if (typeof body.freeCancelEndsOnAssign !== "boolean") return invalid("Free-cancel end rule must be on or off");
      set["cancellation.freeCancelEndsOnAssign"] = body.freeCancelEndsOnAssign;
    }

    if (body.partnerFeeShareFrom !== undefined) {
      if (!SHARE_FROM.includes(body.partnerFeeShareFrom)) return invalid("Choose when the partner's share starts");
      set["cancellation.partnerFeeShareFrom"] = body.partnerFeeShareFrom;
    }

    if (body.customerReasons !== undefined) {
      if (!Array.isArray(body.customerReasons)) return invalid("Reasons must be a list");
      const seen = new Set();
      const reasons = [];
      for (const raw of body.customerReasons) {
        const text = String(raw || "").trim().replace(/\s+/g, " ");
        if (!text) continue;
        if (text.length > 60) return invalid("Each reason can be up to 60 characters");
        if (seen.has(text.toLowerCase())) continue;
        seen.add(text.toLowerCase());
        reasons.push(text);
      }
      if (reasons.length < 2 || reasons.length > 12) return invalid("Keep between 2 and 12 reasons");
      set["cancellation.customerReasons"] = reasons;
    }

    if (!Object.keys(set).length) return invalid("Nothing to change");

    // Creates the settings row on a brand-new install.
    await AdminSetting.findOneAndUpdate({}, { $set: set }, { upsert: true, setDefaultsOnInsert: true });
    return success(res, await rulesView(), { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "CANCELLATIONS_RULES_FAILED", "Unable to save the cancellation rules", error.message, {
      requestId: req.requestId,
    });
  }
});

module.exports = router;
