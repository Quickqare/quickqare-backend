process.env.JWT_SECRET = "local-confirmation-fixture";
process.env.FIELD_ENCRYPTION_KEY = "local-test";
jest.mock("../services/msg91Otp.service", () => ({
  sendOtp: jest.fn(async () => ({ success: true })),
  verifyOtp: jest.fn(async (_, code) => ({ success: code === "345678" })),
  isReviewPhone: jest.fn(() => false),
}));
const mongoose = require("mongoose");
const otp = require("../services/msg91Otp.service");
const { start, confirm } = require("../middlewares/payoutConfirmation");
const Account = require("../models/PartnerPayoutAccount");
const partner = { _id: new mongoose.Types.ObjectId(), phone: "9000000001" };
const input = { method: "UPI", upiId: "test@bank", accountHolderName: "Test Partner", revision: 0 };
const run = async (handler, body, partnerSessionHash = "session") => {
  const res = { status(n) { this.n = n; return this; }, json(data) { this.data = data; } };
  await handler({ body: { ...body }, partner, partnerSessionHash }, res, () => { res.ok = true; });
  return res;
};
async function issue() {
  const res = await run(start, { action: "account", ...input });
  expect(otp.sendOtp).toHaveBeenCalledWith(partner.phone);
  expect(res.data.summary).not.toContain(input.upiId);
  return { ...input, nonce: res.data.nonce, code: "345678" };
}
test("one account confirmation, one session, one use", async () => {
  const payload = await issue();
  const check = confirm("account");
  expect((await run(check, input)).n).toBe(403);
  expect((await run(check, payload, "other")).n).toBe(409);
  expect((await run(check, { ...payload, upiId: "other@bank" })).n).toBe(409);
  expect((await run(confirm("withdraw"), payload)).n).toBe(409);
  const results = await Promise.all([run(check, payload), run(check, payload)]);
  expect(results.filter(r => r.ok)).toHaveLength(1);
});
test("expired codes and review accounts cannot confirm", async () => {
  const payload = await issue();
  await mongoose.model("PartnerPayoutChallenge").updateOne({}, { expiresAt: new Date(0) });
  expect((await run(confirm("account"), payload)).n).toBe(409);
  otp.isReviewPhone.mockReturnValueOnce(true);
  expect((await run(start, { ...input, action: "account" })).n).toBe(403);
});
test("withdrawal is tied to amount and destination revision", async () => {
  await Account.collection.insertOne({ partnerId: partner._id, status: "VERIFIED", method: "UPI", upiId: "test@bank", revision: 3 });
  const body = { action: "withdraw", amount: 450, revision: 3 };
  const res = await run(start, body);
  const proof = { ...body, nonce: res.data.nonce, code: "345678" };
  const check = confirm("withdraw");
  expect((await run(check, { ...proof, amount: 455 })).n).toBe(409);
  expect((await run(check, { ...proof, revision: 4 })).n).toBe(409);
  expect((await run(check, proof)).ok).toBe(true);
});
test("inbox survives without a push token", async () => {
  const { notifyPartner } = require("../services/pushNotification.service");
  await notifyPartner(partner._id, { type: "WITHDRAWAL_REQUESTED", title: "Withdrawal requested", body: "Test" });
  expect(await require("../models/PartnerSecurityAlert").countDocuments({ partnerId: partner._id })).toBe(1);
});

test("resend cooldown and attempt limits apply even if verification fails", async () => {
  const payload = await issue();
  expect((await run(start, { action: "account", ...input })).n).toBe(429);
  for (let i = 0; i < 5; i++) {
    expect((await run(confirm("account"), { ...payload, code: "999999" })).ok).toBeUndefined();
  }
  expect((await run(confirm("account"), payload)).n).toBe(409);
});
