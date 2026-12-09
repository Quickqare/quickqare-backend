/* =====================================================
   PRIVATE STORAGE + SIGNED URLs FOR SENSITIVE UPLOADS
   (partner selfies, job-spot selfies, KYC)
   =====================================================
   Public media (service images, banners) is served from the public media
   bucket by design — the customer app shows it without auth. Sensitive
   uploads must NOT be world-readable just because someone holds their URL.

   Two ways a sensitive file can be stored:

   1. PRIVATE BUCKET (recommended, R2_PRIVATE_BUCKET_NAME set)
      New selfie/KYC uploads go to a separate bucket with NO public access
      (no r2.dev URL, no custom domain). The database stores a reference,
      "r2private:<key>", not a URL — there is no public link to leak. Every
      response hands out a short-lived signed GET URL instead, regardless of
      R2_PRIVATE_UPLOADS. Existing files can be moved there with
      scripts/moveSensitiveUploadsToPrivateBucket.js.

   2. MEDIA BUCKET (legacy / R2_PRIVATE_BUCKET_NAME unset)
      The file sits on the media bucket and the database stores its public URL
      ("<R2_PUBLIC_URL>/selfies/…"). With R2_PRIVATE_UPLOADS=true responses
      carry a signed URL, but if that bucket is publicly readable the original
      URL still works for anyone who has it — signing alone protects nothing.
      scripts/checkSensitiveUploadExposure.js tests this against the live
      bucket.

   FAIL CLOSED: if a signed URL can't be produced, the caller gets "" (no
   image), never the stored public URL.
========================================================= */

const { GetObjectCommand } = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");
const r2Client = require("../config/r2");

const SIGNED_URL_TTL_SECONDS = Number(process.env.R2_SIGNED_URL_TTL_SECONDS || 900); // 15 min
const PRIVATE_REF_PREFIX = "r2private:";

const isPrivateMode = () =>
  String(process.env.R2_PRIVATE_UPLOADS || "").toLowerCase() === "true";

const privateBucketName = () => String(process.env.R2_PRIVATE_BUCKET_NAME || "").trim();

// Where a NEW sensitive upload is written (multer bucket option).
const sensitiveUploadBucket = () => privateBucketName() || process.env.R2_BUCKET_NAME;

const isPrivateRef = (value) => typeof value === "string" && value.startsWith(PRIVATE_REF_PREFIX);

function publicBase() {
  return String(process.env.R2_PUBLIC_URL || "").trim().replace(/\/+$/, "");
}

// Reverse-map a stored public URL ("<R2_PUBLIC_URL>/selfies/123.jpg") to its
// bucket object key ("selfies/123.jpg"). Returns null if the URL isn't an R2
// public URL we recognise (e.g. a legacy Cloudinary URL) — caller then leaves
// it untouched.
function keyFromUrl(url) {
  const base = publicBase();
  if (!base || typeof url !== "string") return null;
  if (!url.startsWith(base + "/")) return null;
  return url.slice(base.length + 1);
}

/**
 * The value to STORE for a just-uploaded sensitive file: a private reference
 * when it landed on the private bucket, else its public URL (legacy path).
 */
function sensitiveFileRef(req, file) {
  const bucket = privateBucketName();
  if (bucket && file?.bucket === bucket && file?.key) {
    return `${PRIVATE_REF_PREFIX}${file.key}`;
  }
  const { fileToPublicUrl } = require("./fileUrl");
  return fileToPublicUrl(req, file);
}

async function sign(bucket, key) {
  try {
    return await getSignedUrl(r2Client, new GetObjectCommand({ Bucket: bucket, Key: key }), {
      expiresIn: SIGNED_URL_TTL_SECONDS,
    });
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error("[sensitive-url] presign failed — returning no URL:", err.message);
    return "";
  }
}

/**
 * Given a stored file reference/URL, return a URL safe to hand to an
 * authenticated client.
 *   - "r2private:<key>"  → always a short-lived signed URL on the private
 *                          bucket ("" if that bucket isn't configured)
 *   - public URL, private mode OFF → unchanged (legacy behaviour)
 *   - public URL, private mode ON  → a short-lived signed URL on the media
 *                          bucket; a URL that isn't ours is left unchanged
 */
async function getSensitiveFileUrl(url) {
  if (!url) return url;

  if (isPrivateRef(url)) {
    const bucket = privateBucketName();
    if (!bucket) {
      // eslint-disable-next-line no-console
      console.error("[sensitive-url] private reference but R2_PRIVATE_BUCKET_NAME is not set");
      return "";
    }
    return sign(bucket, url.slice(PRIVATE_REF_PREFIX.length));
  }

  if (!isPrivateMode()) return url;

  const key = keyFromUrl(url);
  if (!key) return url;
  return sign(process.env.R2_BUCKET_NAME, key);
}

/**
 * A partner record (mongoose doc or plain object) as a plain object with its
 * selfie link signed — for responses that hand a partner their own profile.
 */
async function partnerWithSignedSelfie(partner) {
  if (!partner) return partner;
  const plain = typeof partner.toObject === "function" ? partner.toObject() : { ...partner };
  if (plain.selfieUrl) plain.selfieUrl = await getSensitiveFileUrl(plain.selfieUrl);
  return plain;
}

/**
 * Sign the job-spot selfie (photo of the partner at the customer's door) on a
 * list of plain booking objects, in place — for admin responses that return
 * raw bookings. Without it those screens hand out the stored reference and
 * show a broken image.
 */
async function signStartSelfies(bookings) {
  if (!Array.isArray(bookings)) return bookings;
  await Promise.all(
    bookings.map(async (booking) => {
      if (booking?.startSelfieUrl) {
        booking.startSelfieUrl = await getSensitiveFileUrl(booking.startSelfieUrl);
      }
    })
  );
  return bookings;
}

module.exports = {
  PRIVATE_REF_PREFIX,
  getSensitiveFileUrl,
  partnerWithSignedSelfie,
  signStartSelfies,
  sensitiveFileRef,
  sensitiveUploadBucket,
  privateBucketName,
  isPrivateRef,
  keyFromUrl,
};
