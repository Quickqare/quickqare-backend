require("dotenv").config();
const mongoose = require("mongoose");

/*
 * Are partner selfies / job-spot selfies publicly downloadable?
 *
 * Takes a sample of stored sensitive file links and requests each one with NO
 * credentials, exactly as a stranger holding the link would. Read-only: it
 * changes nothing. Run it on the server (it needs MONGO_URI and the R2_* env).
 *
 *   EXPOSED  — the file downloads (HTTP 200/206). Anyone with the link can
 *              see it, signed URLs or not.
 *   private  — refused (401/403/404). What we want.
 *
 * Also counts how many records still point at the media bucket (legacy) vs
 * the private bucket ("r2private:" references — those have no public link at
 * all; the script additionally probes <R2_PUBLIC_URL>/<key> for a few of them
 * to make sure the key isn't ALSO on the public bucket).
 *
 * Exit code 2 when anything is exposed, so it can gate a checklist.
 * Usage: node scripts/checkSensitiveUploadExposure.js [MONGO_URI] [--sample=20]
 */

const { PRIVATE_REF_PREFIX, isPrivateRef } = require("../utils/sensitiveFileUrl");

async function probe(url) {
  try {
    const res = await fetch(url, { method: "GET", headers: { Range: "bytes=0-0" }, redirect: "manual" });
    return res.status;
  } catch (err) {
    return `error: ${err.message}`;
  }
}

const verdict = (status) => (status === 200 || status === 206 ? "EXPOSED" : "private");

async function checkSensitiveUploadExposure({ sample = 20, log = console.log } = {}) {
  const Partner = require("../models/Partner");
  const Booking = require("../models/Booking");
  const publicBase = String(process.env.R2_PUBLIC_URL || "").trim().replace(/\/+$/, "");

  const sources = [
    { label: "partner selfie", Model: Partner, field: "selfieUrl" },
    { label: "job-spot selfie", Model: Booking, field: "startSelfieUrl" },
  ];

  let exposed = 0;
  const report = {};
  for (const { label, Model, field } of sources) {
    const nonEmpty = { [field]: { $type: "string", $ne: "" } };
    const [total, privateCount] = await Promise.all([
      Model.countDocuments(nonEmpty),
      Model.countDocuments({ [field]: { $regex: `^${PRIVATE_REF_PREFIX}` } }),
    ]);
    const rows = await Model.find(nonEmpty)
      .select(field)
      .sort({ updatedAt: -1 })
      .limit(sample)
      .lean();

    const results = [];
    for (const row of rows) {
      const stored = row[field];
      let url = stored;
      if (isPrivateRef(stored)) {
        if (!publicBase) continue;
        url = `${publicBase}/${stored.slice(PRIVATE_REF_PREFIX.length)}`;
      }
      if (!/^https?:\/\//.test(url)) continue;
      const status = await probe(url);
      const v = verdict(status);
      if (v === "EXPOSED") exposed += 1;
      results.push({ id: String(row._id), private: isPrivateRef(stored), status, verdict: v });
      log(`  ${label} ${row._id} [${isPrivateRef(stored) ? "private bucket" : "media bucket"}] → ${status} ${v}`);
    }
    report[label] = { total, onPrivateBucket: privateCount, onMediaBucket: total - privateCount, probed: results };
    log(`${label}: ${total} stored, ${privateCount} on the private bucket, ${total - privateCount} on the media bucket`);
  }
  return { exposed, report };
}

async function main() {
  const sampleArg = process.argv.find((a) => a.startsWith("--sample="));
  const sample = sampleArg ? Math.max(1, Number(sampleArg.split("=")[1]) || 20) : 20;
  const uri = process.argv.slice(2).find((arg) => !arg.startsWith("--")) || process.env.MONGO_URI;
  if (!uri) {
    console.error("MONGO_URI missing (pass it as an argument or set it in .env)");
    process.exit(1);
  }
  await mongoose.connect(uri);
  const { exposed } = await checkSensitiveUploadExposure({ sample });
  await mongoose.disconnect();
  if (exposed) {
    console.error(
      `\n${exposed} sensitive file(s) are publicly downloadable. Set R2_PRIVATE_BUCKET_NAME to a bucket ` +
        "with no public access and run scripts/moveSensitiveUploadsToPrivateBucket.js."
    );
    process.exit(2);
  }
  console.log("\nNo sampled sensitive file was publicly downloadable.");
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error(err.message || err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { checkSensitiveUploadExposure };
