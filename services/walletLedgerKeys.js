const PartnerWallet = require("../models/PartnerWallet");

/*
 * Exactly-once balance changes on a partner wallet, without transactions.
 *
 * Each change carries a key (see models/PartnerWallet appliedLedgerKeys). The
 * wallet update that applies it also records the key, and only matches while
 * the key — and any key listed in `conflictsWith` — is absent. So:
 *   - racing requests apply a change once;
 *   - a process cut off after the balance write but before its second
 *     document write (ledger row, withdrawal record) can simply run the step
 *     again: the balance write is a no-op the second time;
 *   - a "void" key can permanently block a change that hasn't happened yet.
 */

const LEDGER_MEMORY = 500;

const keysSlice = (key) => ({
  $slice: [{ $concatArrays: [{ $ifNull: ["$appliedLedgerKeys", []] }, [{ $literal: key }]] }, -LEDGER_MEMORY],
});

/**
 * @param {object} opts
 * @param {object} [opts.guard]          extra filter (e.g. { withdrawableBalance: { $gte: 500 } })
 * @param {object} [opts.set]            aggregation $set expressions for the balance fields
 * @param {string[]} [opts.conflictsWith] keys whose presence forbids this change
 * @returns {Promise<"applied"|"already"|"conflict"|"refused"|"no_wallet">}
 *   refused = the guard didn't hold (e.g. not enough balance)
 */
async function applyWalletChangeOnce(partnerId, key, { guard = {}, set = {}, conflictsWith = [] } = {}) {
  const res = await PartnerWallet.updateOne(
    { partnerId, appliedLedgerKeys: { $nin: [key, ...conflictsWith] }, ...guard },
    [
      { $set: { ...set, lastUpdated: new Date(), appliedLedgerKeys: keysSlice(key) } },
      // balance mirrors the withdrawable bucket.
      { $set: { balance: { $round: [{ $ifNull: ["$withdrawableBalance", 0] }, 2] } } },
    ]
  );
  if (res.matchedCount) return "applied";

  const wallet = await PartnerWallet.findOne({ partnerId }).select("+appliedLedgerKeys").lean();
  if (!wallet) return "no_wallet";
  const keys = wallet.appliedLedgerKeys || [];
  if (keys.includes(key)) return "already";
  if (conflictsWith.some((k) => keys.includes(k))) return "conflict";
  return "refused";
}

// Aggregation expression: round(field + delta, 2).
const plus = (field, delta) => ({ $round: [{ $add: [{ $ifNull: [`$${field}`, 0] }, delta] }, 2] });

module.exports = { LEDGER_MEMORY, applyWalletChangeOnce, plus };
