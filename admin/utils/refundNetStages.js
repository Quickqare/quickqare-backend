// Aggregation stages that take refunds off paid bookings. Shared by the GST
// report and the Fees & Taxes page so both always net refunds the same way.

// A refund on record (owed or already paid back) is money the booking no
// longer keeps, so the tax inside it is not collected either. The tax share
// of a refund is its share of the total the customer paid, and a refund is
// never counted past that total (an on-site estimate paid on top of the
// booking is not part of these figures).
const addRefundFields = {
  $addFields: {
    refundedAmount: {
      $min: [
        {
          $cond: [
            { $in: [{ $ifNull: ["$refundStatus", "NONE"] }, ["PENDING", "PROCESSED"]] },
            { $ifNull: ["$refundAmount", 0] },
            0,
          ],
        },
        { $ifNull: ["$totalAmount", 0] },
      ],
    },
  },
};
const addRefundedGst = {
  $addFields: {
    refundedGstAmount: {
      $cond: [
        { $gt: [{ $ifNull: ["$totalAmount", 0] }, 0] },
        {
          $multiply: [
            { $ifNull: ["$gstAmount", 0] },
            { $divide: ["$refundedAmount", "$totalAmount"] },
          ],
        },
        0,
      ],
    },
  },
};

module.exports = { addRefundFields, addRefundedGst };
