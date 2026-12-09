require("dotenv").config();
const mongoose = require("mongoose");

/*
 * Encrypts payout details that were saved in PLAINTEXT — rows written while
 * FIELD_ENCRYPTION_KEY was not set (utils/fieldCrypto used to fall back to
 * plaintext). Setting the key does not touch existing rows; they stayed
 * readable to anyone with database or backup access until rewritten.
 *
 * Fields (only non-empty values without the "enc:v1:" marker):
 *   partnerpayoutaccounts  accountNumber, ifsc, upiId
 *   withdrawals            bankDetails.accountNumber, bankDetails.ifsc, upiId
 *   partners               bankDetails.accountNumber, bankDetails.ifsc (legacy)
 *
 * Safety:
 *   - Refuses to run without FIELD_ENCRYPTION_KEY — use the SAME key the
 *     server uses, or the app can't read the rows back.
 *   - Every value is decrypted again and compared before it is written.
 *   - Each write is guarded on the field still holding the plaintext that was
 *     read, so a concurrent update is never overwritten. Safe to re-run.
 *   - Never prints the values themselves — only counts and document ids.
 *
 * Dry-run by default; pass --apply to write.
 * Usage: node scripts/encryptPayoutFields.js [MONGO_URI] [--apply]
 */

const { encryptField, decryptField, isEncrypted } = require("../utils/fieldCrypto");

const TARGETS = [
  { model: "PartnerPayoutAccount", path: "../models/PartnerPayoutAccount", fields: ["accountNumber", "ifsc", "upiId"] },
  {
    model: "Withdrawal",
    path: "../models/Withdrawal",
    fields: ["bankDetails.accountNumber", "bankDetails.ifsc", "upiId"],
  },
  { model: "Partner", path: "../models/Partner", fields: ["bankDetails.accountNumber", "bankDetails.ifsc"] },
];

const getPath = (doc, dotted) => dotted.split(".").reduce((v, k) => (v == null ? v : v[k]), doc);
const isPlaintext = (v) => typeof v === "string" && v !== "" && !isEncrypted(v);

async function encryptPlaintextPayoutFields({ apply = false, log = console.log } = {}) {
  if (!process.env.FIELD_ENCRYPTION_KEY) {
    throw new Error("FIELD_ENCRYPTION_KEY is not set — set the server's key before running this script");
  }

  const summary = {};
  for (const target of TARGETS) {
    const Model = require(target.path);
    const collection = Model.collection;
    const plaintextFilter = {
      $or: target.fields.map((f) => ({ [f]: { $type: "string", $nin: ["", null], $not: /^enc:v1:/ } })),
    };
    const rows = await collection
      .find(plaintextFilter, { projection: Object.fromEntries(target.fields.map((f) => [f, 1])) })
      .toArray();

    let fields = 0;
    let written = 0;
    for (const row of rows) {
      const set = {};
      const guard = { _id: row._id };
      for (const f of target.fields) {
        const plain = getPath(row, f);
        if (!isPlaintext(plain)) continue;
        const cipher = encryptField(plain);
        if (!isEncrypted(cipher) || decryptField(cipher) !== plain) {
          throw new Error(`Round-trip check failed for ${target.model} ${row._id} field ${f} — nothing written for it`);
        }
        set[f] = cipher;
        guard[f] = plain;
        fields += 1;
      }
      if (!Object.keys(set).length) continue;
      log(`  ${target.model} ${row._id}: ${Object.keys(set).join(", ")}`);
      if (apply) {
        const res = await collection.updateOne(guard, { $set: set });
        written += res.modifiedCount || 0;
      }
    }
    summary[target.model] = { documents: rows.length, fields, written };
    log(`${target.model}: ${rows.length} document(s), ${fields} plaintext field(s)${apply ? `, ${written} updated` : ""}`);
  }
  return summary;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const uri = process.argv.slice(2).find((arg) => !arg.startsWith("--")) || process.env.MONGO_URI;
  if (!uri) {
    console.error("MONGO_URI missing (pass it as an argument or set it in .env)");
    process.exit(1);
  }
  await mongoose.connect(uri);
  console.log(apply ? "Encrypting plaintext payout fields…" : "Dry run — plaintext payout fields found:");
  const summary = await encryptPlaintextPayoutFields({ apply });
  const total = Object.values(summary).reduce((n, s) => n + s.fields, 0);
  if (!apply && total) console.log("Dry run — re-run with --apply to encrypt them.");
  if (!total) console.log("Nothing to do — every payout field is already encrypted.");
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error(err.message || err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { encryptPlaintextPayoutFields };
