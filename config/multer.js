const multer = require("multer");
const fs = require("fs");
const path = require("path");
const { randomUploadName } = require("../utils/imageExt");
const { verifiedImageContentType } = require("../utils/imageContentType");

// General image uploads (services, cakes, banners, customer reference photos,
// job-start selfies). Storage backend is selectable:
//
//   USE_LOCAL_UPLOADS=true      -> local disk (<backend>/uploads), dev/self-host
//   (default)                   -> Cloudflare R2 via the S3-compatible API
//
// The Cloudinary backend was removed (the `cloudinary` + `multer-storage-cloudinary`
// packages carried unpatched high-severity advisories and were only kept as a
// rollback path we've long since migrated off). A leftover UPLOAD_BACKEND=cloudinary
// now warns and falls through to R2 rather than crashing.
//
// Partner KYC/selfie onboarding uploads have their own R2 multer (config/multerR2).
const useLocal = String(process.env.USE_LOCAL_UPLOADS || "").toLowerCase() === "true";
const backend = String(process.env.UPLOAD_BACKEND || "").trim().toLowerCase();

if (backend === "cloudinary" && !useLocal) {
  console.warn(
    "[multer] UPLOAD_BACKEND=cloudinary is no longer supported — the Cloudinary " +
      "integration was removed. Falling back to Cloudflare R2. Unset UPLOAD_BACKEND " +
      "(or set USE_LOCAL_UPLOADS=true for local disk) to silence this warning."
  );
}

const ALLOWED_MIME_TYPES = ["image/jpeg", "image/png", "image/webp"];

function buildStorage() {
  if (useLocal) {
    const uploadDir = path.join(__dirname, "..", "uploads");
    if (!fs.existsSync(uploadDir)) {
      fs.mkdirSync(uploadDir, { recursive: true });
    }
    return multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, uploadDir),
      filename: (_req, file, cb) => {
        // Extension is forced from the verified MIME type, never the client
        // filename — a ".html"/".svg" upload can't be served as active content.
        cb(null, randomUploadName(file.mimetype));
      },
    });
  }

  // Default: Cloudflare R2 (same client/bucket as partner KYC uploads).
  const multerS3 = require("multer-s3");
  const r2Client = require("./r2");
  // Job-spot selfies (fieldname "selfie" on the booking start-selfie route) are
  // private photos: the private bucket when configured (utils/sensitiveFileUrl).
  const isJobSelfie = (req, file) => !req.uploadFolder && file.fieldname === "selfie";
  return multerS3({
    s3: r2Client,
    bucket: (req, file, cb) =>
      cb(
        null,
        isJobSelfie(req, file)
          ? require("../utils/sensitiveFileUrl").sensitiveUploadBucket()
          : process.env.R2_BUCKET_NAME
      ),
    // Real JPEG/PNG/WebP only, typed from the file's bytes (utils/imageContentType).
    contentType: verifiedImageContentType,
    // Keys are unique and never rewritten (a re-upload mints a new key), so
    // browsers + Cloudflare edge may cache public media forever — repeat views
    // never hit the bucket (saves R2 Class B reads). Job-spot selfies (photos
    // of a partner at a customer's door) are private: no shared caching.
    cacheControl: (req, file, cb) =>
      cb(
        null,
        isJobSelfie(req, file)
          ? "private, max-age=3600"
          : "public, max-age=31536000, immutable"
      ),
    key: (req, file, cb) => {
      // Name = timestamp + CSPRNG suffix; extension from the verified MIME
      // type, never the client filename (utils/imageExt randomUploadName).
      // Folder priority: route-resolved req.uploadFolder (see routes/uploadRoutes.js),
      // then "selfie" fieldname → job-selfies (booking start-selfie route),
      // then the catch-all media/.
      const folder =
        req.uploadFolder || (file.fieldname === "selfie" ? "job-selfies" : "media");
      const filename = `${folder}/${randomUploadName(file.mimetype)}`;
      cb(null, filename);
    },
  });
}

const fileFilter = (_req, file, cb) => {
  if (ALLOWED_MIME_TYPES.includes(file.mimetype)) {
    cb(null, true);
  } else {
    const err = new Error("Only JPG, PNG, and WebP images are allowed");
    err.statusCode = 400; // so the global handler returns 400, not 500
    cb(err, false);
  }
};

module.exports = multer({
  storage: buildStorage(),
  fileFilter,
  limits: { fileSize: 5 * 1024 * 1024 }, // 5 MB
});
