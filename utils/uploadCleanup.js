/*
 * Removing uploaded files that end up referenced by nothing.
 *
 *   discardUploadedFile(file)      a file multer just stored for THIS request
 *                                  (multer-s3: file.bucket + file.key; disk:
 *                                  file.path) — call it on every path where
 *                                  the request is refused or its write fails.
 *   deleteStoredSensitiveFile(ref) a file a record pointed at and no longer
 *                                  does (a replaced selfie): "r2private:<key>",
 *                                  a public R2 URL, or a local /uploads/ URL.
 *
 * Best effort by default. Account closure uses strict mode to retry failed cleanup.
 */
const fs = require("fs");
const path = require("path");
const { DeleteObjectCommand } = require("@aws-sdk/client-s3");

const UPLOADS_DIR = path.join(__dirname, "..", "uploads");

async function deleteObject(bucket, key) {
  const r2Client = require("../config/r2");
  await r2Client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
}

async function discardUploadedFile(file) {
  if (!file) return;
  try {
    if (file.bucket && file.key) {
      await deleteObject(file.bucket, file.key);
    } else if (file.path) {
      await fs.promises.unlink(file.path);
    }
  } catch (err) {
    console.error("[upload-cleanup] could not remove an unused upload:", err.message);
  }
}

async function deleteStoredSensitiveFile(ref, { strict = false } = {}) {
  if (!ref || typeof ref !== "string") return;
  const { PRIVATE_REF_PREFIX, privateBucketName, keyFromUrl } = require("./sensitiveFileUrl");
  try {
    if (ref.startsWith(PRIVATE_REF_PREFIX)) {
      const bucket = privateBucketName();
      if (!bucket && strict) throw new Error("Storage unavailable");
      if (bucket) await deleteObject(bucket, ref.slice(PRIVATE_REF_PREFIX.length));
      return;
    }
    const key = keyFromUrl(ref);
    if (key && process.env.R2_BUCKET_NAME) {
      await deleteObject(process.env.R2_BUCKET_NAME, key);
      return;
    }
    // Local disk backend: ".../uploads/<file name>" — only plain names inside
    // the uploads folder, never a path that climbs out of it.
    const match = /\/uploads\/([A-Za-z0-9._-]+)$/.exec(ref);
    if (match && String(process.env.USE_LOCAL_UPLOADS || "").toLowerCase() === "true") {
      await fs.promises.unlink(path.join(UPLOADS_DIR, match[1]));
    } else if (strict) throw new Error("Unknown storage reference");
  } catch (err) {
    if (err?.code !== "ENOENT") {
      if (strict) throw err;
      console.error("[upload-cleanup] could not remove a replaced file:", err.message);
    }
  }
}

module.exports = { discardUploadedFile, deleteStoredSensitiveFile };
