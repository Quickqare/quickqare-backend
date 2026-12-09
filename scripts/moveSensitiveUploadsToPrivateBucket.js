require("dotenv").config();
const mongoose = require("mongoose");

/*
 * Moves existing partner selfies and job-spot selfies from the media bucket
 * (publicly served at R2_PUBLIC_URL) to the private bucket
 * (R2_PRIVATE_BUCKET_NAME), and rewrites each database record from the public
 * URL to a private reference ("r2private:<key>"). From then on the app only
 * ever hands out short-lived signed URLs for them (utils/sensitiveFileUrl).
 *
 * Per file:
 *   1. copy the object to the private bucket under the same key;
 *   2. confirm it is there (HeadObject);
 *   3. rewrite the record — guarded on it still holding the old URL;
 *   4. with --delete-public only: delete the original from the media bucket
 *      (until then the old public URL keeps working).
 * Records not under R2_PUBLIC_URL (e.g. legacy Cloudinary links) are skipped.
 *
 * Dry-run by default; --apply to copy + rewrite; add --delete-public to also
 * remove the public originals (run it after checking the app shows the photos).
 * Safe to re-run.
 *
 * Usage: node scripts/moveSensitiveUploadsToPrivateBucket.js [MONGO_URI] [--apply] [--delete-public]
 */

const {
  CopyObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  HeadObjectCommand,
  DeleteObjectCommand,
} = require("@aws-sdk/client-s3");
const { PRIVATE_REF_PREFIX, keyFromUrl, privateBucketName } = require("../utils/sensitiveFileUrl");

async function copyToPrivate(r2, fromBucket, toBucket, key) {
  try {
    await r2.send(
      new CopyObjectCommand({
        Bucket: toBucket,
        Key: key,
        CopySource: `${fromBucket}/${key.split("/").map(encodeURIComponent).join("/")}`,
      })
    );
  } catch (copyErr) {
    // Fall back to download + upload (files are at most 5 MB).
    const obj = await r2.send(new GetObjectCommand({ Bucket: fromBucket, Key: key }));
    const body = Buffer.from(await obj.Body.transformToByteArray());
    await r2.send(
      new PutObjectCommand({
        Bucket: toBucket,
        Key: key,
        Body: body,
        ContentType: obj.ContentType,
        CacheControl: "private, max-age=3600",
      })
    );
  }
  await r2.send(new HeadObjectCommand({ Bucket: toBucket, Key: key }));
}

async function moveSensitiveUploads({ apply = false, deletePublic = false, log = console.log, r2 } = {}) {
  const toBucket = privateBucketName();
  const fromBucket = process.env.R2_BUCKET_NAME;
  if (!toBucket) throw new Error("R2_PRIVATE_BUCKET_NAME is not set");
  if (!fromBucket) throw new Error("R2_BUCKET_NAME is not set");
  if (toBucket === fromBucket) throw new Error("R2_PRIVATE_BUCKET_NAME must be a different bucket from R2_BUCKET_NAME");
  const client = r2 || require("../config/r2");

  const Partner = require("../models/Partner");
  const Booking = require("../models/Booking");
  const sources = [
    { label: "partner selfie", Model: Partner, field: "selfieUrl" },
    { label: "job-spot selfie", Model: Booking, field: "startSelfieUrl" },
  ];

  const summary = {};
  for (const { label, Model, field } of sources) {
    const rows = await Model.collection
      .find({ [field]: { $type: "string", $regex: "^https?://" } }, { projection: { [field]: 1 } })
      .toArray();
    let moved = 0;
    let skipped = 0;
    let failed = 0;
    let deleted = 0;

    // Moved by an earlier --apply run: with --delete-public, remove the public
    // original now — only after confirming the private copy exists.
    if (apply && deletePublic) {
      const already = await Model.collection
        .find({ [field]: { $regex: `^${PRIVATE_REF_PREFIX}` } }, { projection: { [field]: 1 } })
        .toArray();
      for (const row of already) {
        const key = row[field].slice(PRIVATE_REF_PREFIX.length);
        try {
          await client.send(new HeadObjectCommand({ Bucket: toBucket, Key: key }));
          await client.send(new DeleteObjectCommand({ Bucket: fromBucket, Key: key }));
          deleted += 1;
        } catch (err) {
          failed += 1;
          log(`  ${label} ${row._id}: public copy NOT deleted — ${err.message}`);
        }
      }
    }

    for (const row of rows) {
      const url = row[field];
      const key = keyFromUrl(url);
      if (!key) {
        skipped += 1;
        continue;
      }
      if (!apply) {
        log(`  ${label} ${row._id}: ${key} → private bucket`);
        moved += 1;
        continue;
      }
      try {
        await copyToPrivate(client, fromBucket, toBucket, key);
        const res = await Model.collection.updateOne(
          { _id: row._id, [field]: url },
          { $set: { [field]: `${PRIVATE_REF_PREFIX}${key}` } }
        );
        if (res.modifiedCount && deletePublic) {
          await client.send(new DeleteObjectCommand({ Bucket: fromBucket, Key: key }));
          deleted += 1;
        }
        moved += res.modifiedCount ? 1 : 0;
        log(`  ${label} ${row._id}: moved${deletePublic ? ", public copy deleted" : ""}`);
      } catch (err) {
        failed += 1;
        log(`  ${label} ${row._id}: FAILED — ${err.message} (record left unchanged)`);
      }
    }
    summary[label] = { found: rows.length, moved, skipped, failed, deleted };
    log(
      `${label}: ${rows.length} on the media bucket, ${moved} ${apply ? "moved" : "to move"}, ` +
        `${skipped} not ours, ${failed} failed${deletePublic ? `, ${deleted} public copies deleted` : ""}`
    );
  }
  return summary;
}

async function main() {
  const apply = process.argv.includes("--apply");
  const deletePublic = process.argv.includes("--delete-public");
  const uri = process.argv.slice(2).find((arg) => !arg.startsWith("--")) || process.env.MONGO_URI;
  if (!uri) {
    console.error("MONGO_URI missing (pass it as an argument or set it in .env)");
    process.exit(1);
  }
  if (deletePublic && !apply) {
    console.error("--delete-public needs --apply");
    process.exit(1);
  }
  await mongoose.connect(uri);
  await moveSensitiveUploads({ apply, deletePublic });
  if (!apply) console.log("Dry run — re-run with --apply to move them.");
  await mongoose.disconnect();
}

if (require.main === module) {
  main().catch(async (err) => {
    console.error(err.message || err);
    await mongoose.disconnect().catch(() => {});
    process.exit(1);
  });
}

module.exports = { moveSensitiveUploads };
