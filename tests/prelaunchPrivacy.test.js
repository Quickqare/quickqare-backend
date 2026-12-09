/**
 * Pre-launch privacy fixes (audit 2026-12):
 *   - Bank details are never written in plaintext in production: with no
 *     FIELD_ENCRYPTION_KEY the payout-account save and withdrawal refuse (503)
 *     instead of storing account numbers / UPI ids in the clear.
 *   - scripts/encryptPayoutFields.js encrypts rows saved before the key.
 *   - Partner / job-spot selfies on the PRIVATE bucket are stored as
 *     "r2private:<key>" and only ever handed out as signed URLs; a signing
 *     failure gives no URL rather than the public one.
 *   - scripts/moveSensitiveUploadsToPrivateBucket.js moves existing files.
 */
Object.assign(process.env, {
  R2_ACCOUNT_ID: "testaccount",
  R2_ACCESS_KEY_ID: "test-access-key",
  R2_SECRET_ACCESS_KEY: "test-secret-key",
  R2_BUCKET_NAME: "media-bucket",
  R2_PUBLIC_URL: "https://media.quickqare.test",
});

jest.mock("../services/pushNotification.service", () => ({
  notifyPartner: jest.fn(),
}));

const mongoose = require("mongoose");
const Partner = require("../models/Partner");
const Booking = require("../models/Booking");
const PartnerWallet = require("../models/PartnerWallet");
const PartnerPayoutAccount = require("../models/PartnerPayoutAccount");
const Withdrawal = require("../models/Withdrawal");
const { encryptField, decryptField, isEncrypted } = require("../utils/fieldCrypto");
const { savePayoutAccount } = require("../controllers/partnerPayoutAccount.controller");
const { requestWithdrawal } = require("../controllers/partnerWallet.controller");
const { encryptPlaintextPayoutFields } = require("../scripts/encryptPayoutFields");
const {
  getSensitiveFileUrl,
  sensitiveFileRef,
  sensitiveUploadBucket,
} = require("../utils/sensitiveFileUrl");
const { moveSensitiveUploads } = require("../scripts/moveSensitiveUploadsToPrivateBucket");

function mockRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
  };
}

// Run fn with env overrides, restoring them afterwards.
async function withEnv(overrides, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(overrides)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return await fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const PROD_NO_KEY = { NODE_ENV: "production", FIELD_ENCRYPTION_KEY: undefined };

let phoneSeq = 9000000100;
async function makePartner() {
  phoneSeq += 1;
  return Partner.create({ name: "P", phone: String(phoneSeq), password: "secret123" });
}

/* =====================================================
   Field encryption fails closed in production
===================================================== */
describe("bank details are never stored in plaintext in production", () => {
  test("encryptField throws instead of returning plaintext", async () => {
    await withEnv(PROD_NO_KEY, () => {
      expect(() => encryptField("123456789012")).toThrow(/FIELD_ENCRYPTION_KEY/);
      // Already-encrypted and empty values still pass straight through.
      expect(encryptField("")).toBe("");
      expect(encryptField("enc:v1:a:b:c")).toBe("enc:v1:a:b:c");
    });
    // Outside production the dev/CI fallback is unchanged.
    await withEnv({ NODE_ENV: "test", FIELD_ENCRYPTION_KEY: undefined }, () => {
      expect(encryptField("123456789012")).toBe("123456789012");
    });
  });

  test("saving a payout account answers 503 and writes nothing", async () => {
    const partner = await makePartner();
    const res = mockRes();
    await withEnv(PROD_NO_KEY, () =>
      savePayoutAccount(
        {
          partner: { _id: partner._id },
          body: { method: "BANK", accountHolderName: "Ravi Kumar", accountNumber: "123456789012", ifsc: "HDFC0001234" },
        },
        res
      )
    );
    expect(res.statusCode).toBe(503);
    expect(await PartnerPayoutAccount.countDocuments({ partnerId: partner._id })).toBe(0);
  });

  test("a withdrawal from a plaintext payout row answers 503 BEFORE any money is held", async () => {
    const partner = await makePartner();
    await PartnerWallet.updateOne(
      { partnerId: partner._id },
      { $set: { withdrawableBalance: 1000, balance: 1000 } },
      { upsert: true }
    );
    await PartnerPayoutAccount.collection.insertOne({
      partnerId: partner._id,
      method: "UPI",
      accountHolderName: "Ravi",
      upiId: "ravi@okhdfc", // written while no key was set
      status: "VERIFIED",
      revision: 1,
    });
    const res = mockRes();
    await withEnv(PROD_NO_KEY, () =>
      requestWithdrawal({ partner: { _id: partner._id }, body: { amount: 500 } }, res)
    );
    expect(res.statusCode).toBe(503);
    expect((await PartnerWallet.findOne({ partnerId: partner._id }).lean()).withdrawableBalance).toBe(1000);
    expect(await Withdrawal.countDocuments({ partnerId: partner._id })).toBe(0);
  });
});

describe("scripts/encryptPayoutFields.js", () => {
  test("refuses to run without the key", async () => {
    await withEnv({ FIELD_ENCRYPTION_KEY: undefined }, async () => {
      await expect(encryptPlaintextPayoutFields({ log: () => {} })).rejects.toThrow(/FIELD_ENCRYPTION_KEY/);
    });
  });

  test("dry run changes nothing; --apply encrypts every plaintext field and leaves encrypted ones alone", async () => {
    await withEnv({ FIELD_ENCRYPTION_KEY: "test-field-key" }, async () => {
      const p1 = new mongoose.Types.ObjectId();
      const p2 = new mongoose.Types.ObjectId();
      const alreadyCipher = encryptField("999988887777");
      await PartnerPayoutAccount.collection.insertMany([
        { partnerId: p1, method: "BANK", accountNumber: "123456789012", ifsc: "HDFC0001234", upiId: "", status: "VERIFIED" },
        { partnerId: p2, method: "BANK", accountNumber: alreadyCipher, ifsc: encryptField("SBIN0000001"), upiId: "", status: "VERIFIED" },
      ]);
      await Withdrawal.collection.insertOne({
        partnerId: p1,
        amount: 500,
        status: "PENDING",
        payoutMethod: "UPI",
        upiId: "ravi@okhdfc",
        bankDetails: { accountHolderName: "Ravi" },
      });

      const dry = await encryptPlaintextPayoutFields({ log: () => {} });
      expect(dry.PartnerPayoutAccount.fields).toBe(2);
      expect(dry.Withdrawal.fields).toBe(1);
      expect((await PartnerPayoutAccount.collection.findOne({ partnerId: p1 })).accountNumber).toBe("123456789012");

      const applied = await encryptPlaintextPayoutFields({ apply: true, log: () => {} });
      expect(applied.PartnerPayoutAccount.written).toBe(1);
      expect(applied.Withdrawal.written).toBe(1);

      const acct = await PartnerPayoutAccount.collection.findOne({ partnerId: p1 });
      expect(isEncrypted(acct.accountNumber) && isEncrypted(acct.ifsc)).toBe(true);
      expect(decryptField(acct.accountNumber)).toBe("123456789012");
      expect(decryptField(acct.ifsc)).toBe("HDFC0001234");
      expect((await PartnerPayoutAccount.collection.findOne({ partnerId: p2 })).accountNumber).toBe(alreadyCipher);
      const w = await Withdrawal.collection.findOne({ partnerId: p1 });
      expect(decryptField(w.upiId)).toBe("ravi@okhdfc");

      const again = await encryptPlaintextPayoutFields({ apply: true, log: () => {} });
      expect(Object.values(again).every((s) => s.fields === 0)).toBe(true);
    });
  });
});

/* =====================================================
   Private bucket for selfies
===================================================== */
describe("sensitive uploads on the private bucket", () => {
  test("new selfies go to the private bucket and are stored as a reference, not a URL", async () => {
    await withEnv({ R2_PRIVATE_BUCKET_NAME: "private-bucket" }, () => {
      expect(sensitiveUploadBucket()).toBe("private-bucket");
      const ref = sensitiveFileRef({}, {
        bucket: "private-bucket",
        key: "selfies/1_abc.jpg",
        location: "https://x.r2.cloudflarestorage.com/private-bucket/selfies/1_abc.jpg",
      });
      expect(ref).toBe("r2private:selfies/1_abc.jpg");
    });
    // Not configured → media bucket + public URL, exactly as before.
    expect(sensitiveUploadBucket()).toBe("media-bucket");
    expect(
      sensitiveFileRef({}, { bucket: "media-bucket", key: "selfies/1_abc.jpg", location: "https://x/selfies/1_abc.jpg" })
    ).toBe("https://media.quickqare.test/selfies/1_abc.jpg");
  });

  test("a private reference is always signed against the private bucket — even with R2_PRIVATE_UPLOADS off", async () => {
    await withEnv({ R2_PRIVATE_BUCKET_NAME: "private-bucket", R2_PRIVATE_UPLOADS: "false" }, async () => {
      const url = await getSensitiveFileUrl("r2private:selfies/1_abc.jpg");
      expect(url).toMatch(/X-Amz-Signature=/);
      expect(url).toContain("private-bucket");
      expect(url).toContain("selfies/1_abc.jpg");
      expect(url.startsWith("https://media.quickqare.test")).toBe(false);
    });
  });

  test("a private reference with no private bucket configured yields no URL (never a public one)", async () => {
    await withEnv({ R2_PRIVATE_BUCKET_NAME: undefined }, async () => {
      expect(await getSensitiveFileUrl("r2private:selfies/1_abc.jpg")).toBe("");
    });
  });

  test("signing failure in private mode yields no URL instead of the stored public URL", async () => {
    // A copy of the module whose presigner always fails.
    let fresh;
    jest.isolateModules(() => {
      jest.doMock("@aws-sdk/s3-request-presigner", () => ({
        getSignedUrl: jest.fn().mockRejectedValue(new Error("bad credentials")),
      }));
      fresh = require("../utils/sensitiveFileUrl");
    });
    jest.dontMock("@aws-sdk/s3-request-presigner");
    await withEnv({ R2_PRIVATE_UPLOADS: "true" }, async () => {
      expect(await fresh.getSensitiveFileUrl("https://media.quickqare.test/selfies/1_abc.jpg")).toBe("");
    });
  });

  test("move script: copies to the private bucket, rewrites the record, deletes the public copy only when asked", async () => {
    const sent = [];
    const r2 = { send: jest.fn(async (cmd) => { sent.push(cmd.constructor.name); return {}; }) };
    const partner = await Partner.create({
      name: "P",
      phone: "9876511111",
      password: "secret123",
      selfieUrl: "https://media.quickqare.test/selfies/1_abc.jpg",
    });
    const legacy = await Partner.create({
      name: "Q",
      phone: "9876522222",
      password: "secret123",
      selfieUrl: "https://res.cloudinary.com/x/old.jpg",
    });

    await withEnv({ R2_PRIVATE_BUCKET_NAME: "private-bucket" }, async () => {
      const dry = await moveSensitiveUploads({ r2, log: () => {} });
      expect(dry["partner selfie"]).toEqual(expect.objectContaining({ found: 2, moved: 1, skipped: 1 }));
      expect(r2.send).not.toHaveBeenCalled();

      await moveSensitiveUploads({ apply: true, r2, log: () => {} });
      expect(sent).toEqual(["CopyObjectCommand", "HeadObjectCommand"]);
      expect((await Partner.findById(partner._id).lean()).selfieUrl).toBe("r2private:selfies/1_abc.jpg");
      expect((await Partner.findById(legacy._id).lean()).selfieUrl).toBe("https://res.cloudinary.com/x/old.jpg");

      // A later run with --delete-public removes the public original of an
      // already-moved file (after checking the private copy exists).
      sent.length = 0;
      const del = await moveSensitiveUploads({ apply: true, deletePublic: true, r2, log: () => {} });
      expect(sent).toEqual(["HeadObjectCommand", "DeleteObjectCommand"]);
      expect(del["partner selfie"].deleted).toBe(1);
    });
  });

  test("move script refuses when the private bucket is the media bucket", async () => {
    await withEnv({ R2_PRIVATE_BUCKET_NAME: "media-bucket" }, async () => {
      await expect(moveSensitiveUploads({ r2: { send: jest.fn() }, log: () => {} })).rejects.toThrow(/different bucket/);
    });
  });

  test("job-spot selfies follow the same rule (Booking.startSelfieUrl)", async () => {
    const r2 = { send: jest.fn(async () => ({})) };
    const booking = await Booking.create({
      user: new mongoose.Types.ObjectId(),
      baseAmount: 500,
      totalAmount: 500,
      scheduledDate: new Date(),
      scheduledTime: "10:00 AM",
      location: { type: "Point", coordinates: [77.59, 12.97] },
      pincode: "560001",
      status: "COMPLETED",
      startSelfieUrl: "https://media.quickqare.test/job-selfies/2_def.jpg",
    });
    await withEnv({ R2_PRIVATE_BUCKET_NAME: "private-bucket" }, async () => {
      await moveSensitiveUploads({ apply: true, r2, log: () => {} });
    });
    expect((await Booking.findById(booking._id).lean()).startSelfieUrl).toBe("r2private:job-selfies/2_def.jpg");
  });
});
