const { decimalInput } = require("../../utils/decimalInput");
const express = require("express");
const mongoose = require("mongoose");
const Dispute = require("../../models/Dispute");
const BookingTimeline = require("../../models/BookingTimeline");
const { recordRefundOwed } = require("../../services/refund.service");
const authenticateAdmin = require("../../middleware/authenticateAdmin");
const authorize = require("../../middleware/authorize");
const audit = require("../../middleware/audit");
const { PERMISSIONS } = require("../../constants/permissions");
const { asSingleString, getPagination } = require("../../utils/common");
const { success, fail } = require("../../utils/response");

const router = express.Router();

router.use(authenticateAdmin, authorize(PERMISSIONS.DISPUTES_RESOLVE));

router.get("/", async (req, res) => {
  try {
    const { page, pageSize, skip, limit } = getPagination(req);
    const [rows, total] = await Promise.all([
      Dispute.find()
        .populate("bookingId")
        .populate("customerId", "name phone email")
        .populate("partnerId", "name phone")
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Dispute.countDocuments(),
    ]);

    return success(res, rows, { requestId: req.requestId, pagination: { page, pageSize, total } });
  } catch (error) {
    return fail(res, 500, "DISPUTES_LIST_FAILED", "Unable to fetch disputes", error.message, {
      requestId: req.requestId,
    });
  }
});

router.get("/:id", async (req, res) => {
  try {
    const disputeId = asSingleString(req.params.id);
    if (!disputeId || !mongoose.Types.ObjectId.isValid(disputeId)) {
      return fail(res, 400, "INVALID_ID", "Invalid dispute id", null, { requestId: req.requestId });
    }

    const row = await Dispute.findById(disputeId)
      .populate("bookingId")
      .populate("customerId", "name phone email")
      .populate("partnerId", "name phone")
      .lean();
    if (!row) {
      return fail(res, 404, "NOT_FOUND", "Dispute not found", null, { requestId: req.requestId });
    }

    return success(res, row, { requestId: req.requestId });
  } catch (error) {
    return fail(res, 500, "DISPUTE_FETCH_FAILED", "Unable to fetch dispute", error.message, {
      requestId: req.requestId,
    });
  }
});

router.post("/:id/resolve", audit("admin.disputes.resolve"), async (req, res) => {
  try {
    const disputeId = asSingleString(req.params.id);
    const resolution = String(req.body.resolution || "").toUpperCase();
    const notes = String(req.body.notes || "");
    const refundAmountInr = resolution === "REFUND" ? decimalInput(req.body.refundAmountInr) : 0;

    if (!disputeId || !mongoose.Types.ObjectId.isValid(disputeId)) {
      return fail(res, 400, "INVALID_ID", "Invalid dispute id", null, { requestId: req.requestId });
    }
    if (!["REFUND", "PENALTY", "NO_ACTION"].includes(resolution)) {
      return fail(res, 400, "VALIDATION_ERROR", "resolution must be REFUND, PENALTY or NO_ACTION", null, {
        requestId: req.requestId,
      });
    }

    if (resolution === "REFUND" && (!Number.isFinite(refundAmountInr) || refundAmountInr < 1)) {
      return fail(res, 400, "VALIDATION_ERROR", "Enter at least ₹1 with up to two decimal places", null, {
        requestId: req.requestId,
      });
    }

    // One commit covers the decision, money owed, refund record and history.
    // An interrupted write or rejected refund leaves the case open.
    const { dispute, refund } = await Dispute.db.transaction(async (session) => {
      const updated = await Dispute.findOneAndUpdate(
        { _id: disputeId, status: { $ne: "RESOLVED" } },
        {
          $set: { status: "RESOLVED", resolution, resolvedByAdminId: req.adminUser.id, resolvedAt: new Date() },
          $push: {
            events: {
              eventType: "RESOLVED",
              payload: JSON.stringify({ resolution, notes, refundAmountInr }),
              createdByAdminId: req.adminUser.id,
              createdAt: new Date(),
            },
          },
        },
        { new: true, session }
      ).lean();
      if (!updated) {
        const exists = await Dispute.exists({ _id: disputeId }).session(session);
        throw Object.assign(new Error("Resolution refused"), {
          refusal: exists
            ? { status: 409, code: "ALREADY_RESOLVED", message: "This dispute is already resolved" }
            : { status: 404, code: "NOT_FOUND", message: "Dispute not found" },
        });
      }
      let recorded = null;
      if (resolution === "REFUND") {
        const result = await recordRefundOwed({
          bookingId: updated.bookingId, amountInr: refundAmountInr,
          reason: notes.trim() || "Dispute resolution refund", adminId: req.adminUser.id, session,
        });
        if (result.error) throw Object.assign(new Error(result.error.message), { refusal: result.error });
        recorded = result.refund;
      }
      await BookingTimeline.create([{
        bookingId: updated.bookingId,
        eventType: "DISPUTE_RESOLVED",
        payload: JSON.stringify({ disputeId, resolution, refundId: recorded?._id || null }),
        createdByAdminId: req.adminUser.id,
      }], { session });
      return { dispute: updated, refund: recorded };
    });

    return success(res, { dispute, refund }, { requestId: req.requestId });
  } catch (error) {
    if (error.refusal) {
      const { status, code, message } = error.refusal;
      return fail(res, status, code, message, null, { requestId: req.requestId });
    }
    return fail(res, 500, "DISPUTE_RESOLVE_FAILED", "Unable to resolve dispute", error.message, {
      requestId: req.requestId,
    });
  }
});

module.exports = router;
