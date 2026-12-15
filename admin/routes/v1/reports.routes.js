const express = require("express");
const Booking = require("../../../models/Booking");
const authenticateAdmin = require("../../middleware/authenticateAdmin");
const authorize = require("../../middleware/authorize");
const { PERMISSIONS } = require("../../constants/permissions");
const { asSingleString } = require("../../utils/common");
const { success, fail } = require("../../utils/response");

const router = express.Router();

const { TIMEZONE, boundary } = require("../../utils/reportRange");
const { addRefundFields, addRefundedGst } = require("../../utils/refundNetStages");
const round2 = (value) => Math.round(Number(value || 0) * 100) / 100;

router.use(authenticateAdmin);
router.use(authorize(PERMISSIONS.AUDIT_READ));

router.get("/gst", async (req, res) => {
  try {
    const startRaw = asSingleString(req.query.start);
    const endRaw = asSingleString(req.query.end);

    const startDate = boundary(startRaw, false, true);
    const endDate = boundary(endRaw, true, true);

    if (!startDate || !endDate) {
      return fail(res, 400, "VALIDATION_ERROR", "start and end (YYYY-MM-DD) are required", null, {
        requestId: req.requestId,
      });
    }

    if (startDate > endDate) {
      return fail(res, 400, "VALIDATION_ERROR", "start must be before end", null, {
        requestId: req.requestId,
      });
    }

    const match = {
      "payment.status": "PAID",
      createdAt: { $gte: startDate, $lte: endDate },
    };

    const sums = {
      bookingCount: { $sum: 1 },
      baseAmount: { $sum: "$baseAmount" },
      gstAmount: { $sum: "$gstAmount" },
      totalAmount: { $sum: "$totalAmount" },
      refundedAmount: { $sum: "$refundedAmount" },
      refundedGstAmount: { $sum: "$refundedGstAmount" },
    };

    // Derive both displays from the same read. Independent queries could
    // include a different refund or booking in the summary than in the CSV.
    const dailyRows = await Booking.aggregate([
      { $match: match },
      addRefundFields,
      addRefundedGst,
      { $group: {
        _id: { $dateToString: { format: "%Y-%m-%d", date: "$createdAt", timezone: TIMEZONE } },
        ...sums,
      } },
      { $sort: { _id: 1 } },
    ]);

    // gstAmount / totalAmount stay as collected; the net figures take refunds off.
    const shape = (row) => {
      const gstAmount = round2(row.gstAmount);
      const totalAmount = round2(row.totalAmount);
      const refundedAmount = round2(row.refundedAmount);
      const refundedGstAmount = round2(row.refundedGstAmount);
      return {
        bookingCount: row.bookingCount || 0,
        baseAmount: round2(row.baseAmount),
        gstAmount,
        totalAmount,
        refundedAmount,
        refundedGstAmount,
        netGstAmount: round2(gstAmount - refundedGstAmount),
        netTotalAmount: round2(totalAmount - refundedAmount),
      };
    };

    const rows = dailyRows.map((row) => ({ date: row._id, ...shape(row) }));
    const totals = {};
    for (const key of Object.keys(sums)) {
      totals[key] = rows.reduce((sum, row) => sum + Math.round(row[key] * 100), 0) / 100;
    }

    return success(
      res,
      {
        startDate: startRaw,
        endDate: endRaw,
        timezone: TIMEZONE,
        summary: shape(totals),
        rows,
      },
      { requestId: req.requestId }
    );
  } catch (error) {
    return fail(res, 500, "GST_REPORT_FAILED", "Unable to generate GST report", error.message, {
      requestId: req.requestId,
    });
  }
});

module.exports = router;
