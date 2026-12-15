const Partner = require("../models/Partner");
const Booking = require("../models/Booking");
const PartnerWallet = require("../models/PartnerWallet");
const Withdrawal = require("../models/Withdrawal");
const WalletTransaction = require("../models/WalletTransaction");
const PartnerPayoutAccount = require("../models/PartnerPayoutAccount");
const TechnicianHelper = require("../models/TechnicianHelper");
const { deleteStoredSensitiveFile } = require("../utils/uploadCleanup");

async function closureSummary(partnerId) {
  const assigned = { $or: [{ partner: partnerId }, { additionalPartners: partnerId }] };
  const [wallet, withdrawal, pendingEntry, unsettledJob, activeJob] = await Promise.all([
    PartnerWallet.findOne({ partnerId }).lean(),
    Withdrawal.exists({ partnerId, $or: [{ status: { $in: ["HOLDING", "PENDING"] } }, { bookkeepingDone: false }] }),
    WalletTransaction.exists({ partnerId, status: "pending" }),
    Booking.exists({ ...assigned, status: "COMPLETED", payoutStatus: { $in: ["failed", "pending"] } }),
    Booking.exists({ ...assigned, status: { $in: ["ASSIGNED", "CONFIRMED", "PARTNER_ACCEPTED", "ON_THE_WAY", "ARRIVED", "IN_PROGRESS"] } }),
  ]);
  const available = Math.max(wallet?.balance ?? 0, wallet?.withdrawableBalance ?? 0);
  const pending = wallet?.pendingBalance ?? 0;
  const unsettled = !wallet || available !== 0 || pending !== 0 || !!(withdrawal || pendingEntry || unsettledJob);
  return { available, pending, openWithdrawal: !!withdrawal, activeJob: !!activeJob, unsettled };
}

// The deletion write preserves a private retry reference until cleanup succeeds.
async function cleanClosedAccount(partnerId) {
  const row = await Partner.findOne({ _id: partnerId, isDeleted: true, closureCleanupPending: true })
    .select("+closureSelfieRef").lean();
  if (!row) return;
  await PartnerPayoutAccount.deleteOne({ partnerId });
  await TechnicianHelper.updateMany({ $or: [{ technician: partnerId }, { helper: partnerId }] },
    { $set: { status: "REMOVED", invitePhone: "" } });
  await deleteStoredSensitiveFile(row.closureSelfieRef, { strict: true });
  await Partner.updateOne({ _id: partnerId }, { $unset: { closureSelfieRef: 1, closureCleanupPending: 1 } });
}

async function retryClosedAccounts() {
  const rows = Partner.find({ isDeleted: true, closureCleanupPending: true }).select("_id").lean().cursor();
  for await (const row of rows) {
    await cleanClosedAccount(row._id).catch(() => console.warn("Partner cleanup pending", row._id));
  }
}
module.exports = { closureSummary, cleanClosedAccount, retryClosedAccounts };
