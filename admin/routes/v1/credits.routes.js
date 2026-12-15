const express = require("express");
const AdminSetting = require("../../models/AdminSetting");
const UserWallet = require("../../../models/UserWallet");
const UserWalletTransaction = require("../../../models/UserWalletTransaction");
const authenticateAdmin = require("../../middleware/authenticateAdmin");
const authorize = require("../../middleware/authorize");
const audit = require("../../middleware/audit");
const { PERMISSIONS } = require("../../constants/permissions");
const { success, fail } = require("../../utils/response");
const { getWalletSettings } = require("../../../services/userWallet.service");

// The Customer Credits page: rules, totals and recent activity across all
// customers. Giving credits to one customer / everyone lives in
// customers.routes.js. SuperAdmin only, like every other way to hand out credit.
const router = express.Router();
router.use(authenticateAdmin, authorize(PERMISSIONS.WALLET_ADJUST));

const EXPIRY_CHOICES = [30, 90, 180, 365]; // 1, 3, 6, 12 months
const DAY_MS = 24 * 60 * 60 * 1000;

async function rulesView() {
  const [rules, settings] = await Promise.all([
    getWalletSettings(),
    AdminSetting.findOne().select("wallet.signupBonusAmount").lean(),
  ]);
  return { ...rules, signupBonusAmount: Number(settings?.wallet?.signupBonusAmount) || 0 };
}

router.get("/overview", async (req, res) => {
  try {
    const soon = new Date(Date.now() + 30 * DAY_MS);
    const [rules, outstanding, creditsBy, debitsBy, expiring, activity] = await Promise.all([
      rulesView(),
      UserWallet.aggregate([
        { $group: { _id: null, total: { $sum: "$balance" }, holders: { $sum: { $cond: [{ $gt: ["$balance", 0] }, 1, 0] } } } },
      ]),
      UserWalletTransaction.aggregate([
        { $match: { type: "credit", status: "success" } },
        { $group: { _id: "$reason", total: { $sum: "$amount" }, count: { $sum: 1 } } },
      ]),
      UserWalletTransaction.aggregate([
        { $match: { type: "debit", status: "success" } },
        { $group: { _id: "$reason", total: { $sum: "$amount" }, count: { $sum: 1 } } },
      ]),
      UserWalletTransaction.aggregate([
        { $match: { type: "credit", remaining: { $gt: 0 }, expiresAt: { $ne: null, $gt: new Date(), $lte: soon } } },
        { $group: { _id: null, total: { $sum: "$remaining" } } },
      ]),
      UserWalletTransaction.find({ status: "success" })
        .sort({ createdAt: -1, _id: -1 })
        .limit(50)
        .populate("userId", "name phone")
        .select("userId amount type reason description createdAt")
        .lean(),
    ]);
    const toMap = (rows) => Object.fromEntries(rows.map((r) => [r._id, { total: r.total, count: r.count }]));

    return success(
      res,
      {
        rules,
        expiryChoices: EXPIRY_CHOICES,
        totals: {
          outstanding: outstanding[0]?.total || 0,
          customersWithCredits: outstanding[0]?.holders || 0,
          expiringIn30Days: expiring[0]?.total || 0,
          credited: toMap(creditsBy),
          debited: toMap(debitsBy),
        },
        activity: activity.map((t) => ({
          _id: t._id,
          amount: t.amount,
          type: t.type,
          reason: t.reason,
          description: t.description,
          createdAt: t.createdAt,
          customer: t.userId ? { id: String(t.userId._id), name: t.userId.name, phone: t.userId.phone } : null,
        })),
      },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "CREDITS_OVERVIEW_FAILED", "Unable to load credits", error.message, {
      requestId: req.requestId,
    });
  }
});

router.patch("/rules", audit("admin.credits.rules"), async (req, res) => {
  try {
    const body = req.body || {};
    const invalid = (message) =>
      fail(res, 400, "VALIDATION_ERROR", message, null, { requestId: req.requestId });
    const set = {};

    if (body.enabled !== undefined) set["wallet.enabled"] = Boolean(body.enabled);

    if (body.maxPercentPerBooking !== undefined) {
      const v = Number(body.maxPercentPerBooking);
      if (body.maxPercentPerBooking === "" || !Number.isFinite(v) || v < 0 || v > 90) {
        return invalid("Share of a booking must be from 0 to 90%");
      }
      set["wallet.maxPercentPerBooking"] = Math.round(v);
    }
    if (body.expiryDays !== undefined) {
      if (!EXPIRY_CHOICES.includes(Number(body.expiryDays))) return invalid("Choose 1, 3, 6 or 12 months");
      set["wallet.expiryDays"] = Number(body.expiryDays);
    }
    if (body.signupBonusAmount !== undefined) {
      const v = Number(body.signupBonusAmount);
      if (body.signupBonusAmount === "" || !Number.isInteger(v) || v < 0 || v > 500) {
        return invalid("Sign-up bonus must be a whole amount from ₹0 to ₹500");
      }
      set["wallet.signupBonusAmount"] = v;
    }
    if (!Object.keys(set).length) return invalid("Nothing to change");

    // Creates the settings row on a brand-new install.
    await AdminSetting.findOneAndUpdate({}, { $set: set }, { upsert: true, setDefaultsOnInsert: true });
    return success(res, await rulesView(), { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "CREDITS_RULES_FAILED", "Unable to save the credit rules", error.message, {
      requestId: req.requestId,
    });
  }
});

module.exports = router;
