const { asSingleString, newRequestId } = require("../utils/common");
const { PERMISSIONS } = require("../constants/permissions");

// Never needed by the admin panel, and both let their reader act as someone
// else: a push token addresses a person's phone, and the start code is what a
// customer tells the partner at the door to start the job.
const NEVER_SENT = new Set(["fcmToken", "serviceStartCode"]);

// Every admin JSON response goes through here, so a route that returns a whole
// document (or populates one) doesn't have to remember these fields.
function safeBody(req, res, body) {
  let out = body;
  if (res.statusCode >= 500 && out && out.error && out.error.details) {
    console.error(`[admin] ${req.method} ${req.originalUrl} ${out.error.code} (${req.requestId}):`, out.error.details);
    out = { ...out, error: { ...out.error, details: null } };
  }
  // Partner bank details are for the roles that pay partners.
  const mayPay = req.adminUser?.permissions?.includes(PERMISSIONS.PAYMENTS_PAYOUT);
  return JSON.parse(
    JSON.stringify(out, (key, value) =>
      NEVER_SENT.has(key) || (key === "bankDetails" && !mayPay) ? undefined : value
    )
  );
}

module.exports = function requestContext(req, res, next) {
  const requestId = asSingleString(req.headers["x-request-id"]);
  req.requestId = requestId || newRequestId();

  const json = res.json.bind(res);
  res.json = (body) => json(body === undefined ? body : safeBody(req, res, body));
  next();
};
