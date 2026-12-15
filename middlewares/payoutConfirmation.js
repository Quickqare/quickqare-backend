const mongoose = require("mongoose");
const crypto = require("crypto");
const otp = require("../services/msg91Otp.service");
const Account = require("../models/PartnerPayoutAccount");
const { parseSubmission, toPartnerView } = require("../controllers/partnerPayoutAccount.controller");

const Challenge = mongoose.model("PartnerPayoutChallenge", new mongoose.Schema({
  _id: mongoose.Schema.Types.ObjectId,
  nonce: String, digest: String, attempts: Number, ready: Boolean,
  issuedAt: Date, expiresAt: { type: Date, expires: 0 },
}));

const fail = (res, status, message) => res.status(status).json({ success: false, message });
const changed = res => fail(res, 409, "Confirmation expired or details changed. Refresh and request a new code.");

// Store only a keyed digest. Include exactly the fields accepted by each operation.
function digest(req, action, nonce) {
  const b = req.body;
  const fields = action === "withdraw" ? [b.amount] :
    [b.method, b.accountHolderName, b.accountNumber, b.ifsc, b.bankName, b.upiId];
  return crypto.createHmac("sha256", process.env.JWT_SECRET)
    .update(JSON.stringify([req.partner._id, req.partner.phone, req.partnerSessionHash, action, nonce, b.revision, fields]))
    .digest("hex");
}

exports.start = async (req, res) => {
  const { action, amount, revision } = req.body;
  const partner = req.partner;
  try {
    if (!partner.phone || otp.isReviewPhone(partner.phone)) return fail(res, 403, "A registered mobile number is required.");
    const account = await Account.findOne({ partnerId: partner._id }).lean();
    if (revision !== (account?.revision ?? 0)) return changed(res);
    let summary;
    if (action === "withdraw") {
      if (!Number.isFinite(amount) || amount < 200 || amount > 10000 || Number(amount.toFixed(2)) !== amount ||
          account?.status !== "VERIFIED" || account.withdrawalsBlockedUntil > new Date()) {
        return fail(res, 400, "Check your amount and verified payout account.");
      }
      const view = toPartnerView(account);
      summary = "Withdraw INR " + amount.toFixed(2) + " to " + (view.upiIdMasked || view.accountNumberMasked);
    } else if (action === "account") {
      const { error, fields } = parseSubmission(req.body);
      if (error) return fail(res, 400, error);
      const view = toPartnerView(fields);
      summary = "Save " + view.method + " " + (view.upiIdMasked || view.accountNumberMasked) + " for " + fields.accountHolderName;
    } else return fail(res, 400, "Unknown action.");

    const nonce = crypto.randomBytes(24).toString("hex");
    const now = Date.now();
    await Challenge.findOneAndUpdate({
      _id: partner._id, issuedAt: { $lte: new Date(now - 60000) },
    }, { $set: { issuedAt: new Date(now), expiresAt: new Date(now + 300000), ready: false,
      nonce, attempts: 0, digest: digest(req, action, nonce) } }, { upsert: true });
    const sent = await otp.sendOtp(partner.phone);
    if (!sent.success || sent.data?.review) throw new Error("Unavailable");
    const ready = await Challenge.updateOne({ _id: partner._id, nonce }, { $set: { ready: true } });
    if (!ready.matchedCount) return changed(res);
    return res.json({ nonce, summary, lastDigits: partner.phone.slice(-4) });
  } catch (err) {
    if (err.code === 11000) return fail(res, 429, "Wait one minute before requesting another code.");
    return fail(res, 503, "Could not send confirmation. Try again later.");
  }
};

exports.confirm = action => async (req, res, next) => {
  const { nonce, code, revision } = req.body;
  if (typeof nonce !== "string" || nonce.length !== 48 || typeof code !== "string" ||
      !/^[0-9]{4,9}$/.test(code) || !Number.isSafeInteger(revision) || otp.isReviewPhone(req.partner.phone)) {
    return fail(res, 403, "Confirm this action with a new code in the latest Partner app.");
  }
  try {
    const match = { _id: req.partner._id, nonce, ready: true, digest: digest(req, action, nonce) };
    const row = await Challenge.findOneAndUpdate({ ...match, attempts: { $lt: 5 }, expiresAt: { $gt: new Date() } },
      { $inc: { attempts: 1 } });
    if (!row) return changed(res);
    const verified = await otp.verifyOtp(req.partner.phone, code);
    if (!verified.success || verified.data?.review) return changed(res);
    const used = await Challenge.findOneAndDelete({ ...match, expiresAt: { $gt: new Date() } });
    if (!used) return changed(res);
    req.confirmedRevision = revision;
    delete req.body.code;
    return next();
  } catch {
    return fail(res, 403, "Code not confirmed. Check the code or request a new one.");
  }
};
