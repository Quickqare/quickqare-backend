/**
 * The partner's share of a late-cancellation fee.
 *
 * When a customer cancels and part of their payment is not refunded, that kept
 * amount is partly the price of a partner's wasted time. An admin sets what
 * share goes to the partner (AdminSetting.cancellation.partnerFeeSharePercent,
 * 0 = off) and from which point it applies (partnerFeeShareFrom: assigned, on
 * the way, or arrived). It is paid into the partner's wallet, in the same
 * 48-hour pending bucket as job earnings.
 *
 * The share is a percentage of the money kept, i.e. what the customer paid in
 * money minus what is refunded (credits spent are not part of it).
 * Never throws into the caller: a failure here must not undo the cancellation.
 */
const AdminSetting = require("../admin/models/AdminSetting");
const Booking = require("../models/Booking");

// How far along the job a status is. A cancel pays the partner once the job has
// reached at least the admin's chosen point.
const PROGRESS = {
  ASSIGNED: 1,
  CONFIRMED: 1,
  PARTNER_ACCEPTED: 1,
  ON_THE_WAY: 2,
  ARRIVED: 3,
};
const FROM = { ASSIGNED: 1, ON_THE_WAY: 2, ARRIVED: 3 };

const roundAmount = (value) => Math.round((Number(value) + Number.EPSILON) * 100) / 100;

async function getCompensationRules() {
  const settings = await AdminSetting.findOne().select("cancellation").lean();
  const percent = Math.min(Math.max(Number(settings?.cancellation?.partnerFeeSharePercent) || 0, 0), 100);
  const from = FROM[settings?.cancellation?.partnerFeeShareFrom] ? settings.cancellation.partnerFeeShareFrom : "ON_THE_WAY";
  return { percent, from };
}

/**
 * @param booking        the booking as it was just before it was cancelled
 * @param statusAtCancel its status at that moment
 * @param refundAmount   rupees being refunded to the customer
 * @param partnerId      the partner whose time was lost (default: booking.partner)
 * @returns {{ amount, partnerId, percent } | null}  what was paid, or null
 */
async function payPartnerCancellationShare({ booking, statusAtCancel, refundAmount = 0, partnerId = null }) {
  try {
    const partner = partnerId || booking?.partner?._id || booking?.partner;
    if (!partner || booking?.payment?.status !== "PAID") return null;

    const { percent, from } = await getCompensationRules();
    if (!(percent > 0)) return null;
    if ((PROGRESS[statusAtCancel] || 0) < FROM[from]) return null;

    const kept = Math.max(roundAmount(Number(booking.totalAmount || 0) - Number(refundAmount || 0)), 0);
    const amount = Math.round((kept * percent) / 100);
    if (!(amount > 0)) return null;

    const { creditWallet } = require("../controllers/partnerWallet.controller");
    await creditWallet({
      partnerId: partner,
      amount,
      reason: "cancellation_compensation",
      bookingId: booking._id,
      description: `Cancellation compensation for booking ${booking.bookingNumber || booking._id}`,
      bucket: "pending",
    });
    await Booking.updateOne(
      { _id: booking._id },
      { $set: { cancellationPartnerShare: { partnerId: partner, amount, percent, paidAt: new Date() } } }
    );

    try {
      const { notifyPartner } = require("./pushNotification.service");
      notifyPartner(partner, {
        type: "CANCELLATION_COMPENSATION",
        title: "Cancellation compensation",
        body: `₹${amount} was added to your wallet: the customer cancelled after you were already on the job.`,
        data: { bookingId: String(booking._id) },
      });
    } catch {
      // The money is already in; a missed notification is not worth failing for.
    }
    return { amount, partnerId: String(partner), percent };
  } catch (err) {
    console.error(`[cancel] Partner share failed for booking ${booking?._id}:`, err.message);
    return null;
  }
}

module.exports = { payPartnerCancellationShare, getCompensationRules };
