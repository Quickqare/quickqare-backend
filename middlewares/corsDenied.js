// A request from a website that isn't on the CORS allow-list is refused, not a
// server error: answer 403 instead of letting it fall through as a 500.
const CODE = "ORIGIN_NOT_ALLOWED";

const corsDeniedError = () => Object.assign(new Error("Origin not allowed"), { code: CODE });

const handleCorsDenied = (err, req, res, next) => {
  if (err?.code !== CODE) return next(err);
  return res.status(403).json({ success: false, code: CODE, message: "Origin not allowed" });
};

module.exports = { corsDeniedError, handleCorsDenied };
