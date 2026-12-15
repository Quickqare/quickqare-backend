const jwt = require("jsonwebtoken");
const User = require("../models/User");
const { readCookie, USER_TOKEN_COOKIE } = require("../utils/authCookie");
const { isTokenRevoked } = require("../utils/tokenRevocation");

/* =====================================================
   RESOLVE THE REQUEST'S CUSTOMER
   Shared by userAuth (rejects) and userAuth.optional (never rejects), so both
   apply exactly the same token rules. Returns { user } on success, otherwise
   { status, message } describing why the caller isn't a valid customer.
===================================================== */
async function resolveUser(req) {
  /* =====================
     EXTRACT TOKEN
     Mobile apps send the JWT as `Authorization: Bearer <token>`; the web app
     sends it as an httpOnly cookie. Accept either — Bearer takes precedence.
  ===================== */
  const authHeader = req.headers.authorization;
  let token = null;

  if (authHeader && authHeader.startsWith("Bearer ")) {
    token = authHeader.split(" ")[1];
  }
  if (!token) {
    token = readCookie(req.headers.cookie, USER_TOKEN_COOKIE);
  }

  if (!token) {
    return { status: 401, message: "Authorization token required" };
  }

  /* =====================
     VERIFY JWT
  ===================== */
  let decoded;
  try {
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch {
    return { status: 401, code: "SESSION_INVALID", message: "Invalid or expired token" };
  }

  /* =====================
     SUPPORT id OR userId
  ===================== */
  const userId = decoded.id || decoded.userId;

  if (!userId) {
    return { status: 401, code: "SESSION_INVALID", message: "Invalid token payload" };
  }

  /* =====================
     ROLE CHECK (SAFE)
     Current user tokens are signed { id, role: "user" }. Legacy tokens
     predate the role claim and carry only { userId } (no id) — still honored
     until they age out (90-day TTL). Everything else is rejected: a role that
     isn't "user", OR a role-less { id } token (which no current signer issues)
     — so a non-user token signed with JWT_SECRET can't slip through as a user.
  ===================== */
  if (decoded.role !== "user") {
    const isLegacyUserToken = !decoded.role && !decoded.id && decoded.userId;
    if (!isLegacyUserToken) {
      return { status: 403, message: "User access required" };
    }
  }

  /* =====================
     SIGNED OUT (LOGOUT)
     POST /api/auth/logout records the token, so a copied or leaked token
     stops working when the customer signs out instead of living out its
     90-day expiry.
  ===================== */
  if (await isTokenRevoked(token)) {
    return { status: 401, code: "SESSION_REVOKED", message: "Your session has ended. Please log in again." };
  }

  /* =====================
     FIND USER
  ===================== */
  const user = await User.findById(userId).select("-password");

  if (!user) {
    return { status: 401, code: "SESSION_INVALID", message: "User not found" };
  }

  /* =====================
     BLOCKED USER CHECK
     A valid token alone isn't enough — re-check the account status on every
     request so an admin block takes effect immediately, instead of the user
     keeping access until their (90-day) token expires.
  ===================== */
  if (user.status === "BLOCKED") {
    return {
      status: 403,
      code: "ACCOUNT_BLOCKED", message: "Your account has been blocked. Please contact support.",
    };
  }

  // A deleted (anonymised) account never comes back, even if its status is
  // later flipped to ACTIVE — its old tokens must stay dead.
  if (user.isDeleted) {
    return { status: 401, code: "ACCOUNT_DELETED", message: "This account has been deleted." };
  }

  return { user, issuedAt: decoded.iat };
}

/* =====================================================
   USER AUTH MIDDLEWARE (PRODUCTION SAFE)
===================================================== */
async function userAuth(req, res, next) {
  try {
    const result = await resolveUser(req);

    if (!result.user) {
      return res.status(result.status).json({
        success: false,
        message: result.message,
        ...(result.code && { code: result.code }),
      });
    }

    /* =====================
       ATTACH USER CONTEXT
    ===================== */
    req.user = result.user;
    req.customerIssuedAt = result.issuedAt;

    next();
  } catch (err) {
    console.error("User auth error:", err);

    return res.status(401).json({
      success: false,
      message: "Unauthorized user",
    });
  }
}

/* =====================================================
   OPTIONAL USER AUTH
   For public endpoints that show a signed-in customer a little more (e.g. their
   own personal coupons). Never rejects: a missing/invalid token or a blocked
   account simply proceeds anonymously, without req.user.
===================================================== */
userAuth.optional = async function optionalUserAuth(req, _res, next) {
  try {
    const result = await resolveUser(req);
    if (result.user) req.user = result.user;
  } catch {
    // A lookup failure just means "anonymous" on a public endpoint.
  }
  next();
};

/* =====================================================
   ANONYMOUS SESSION PROBE
   The website asks GET /api/auth/me?optional=1 on every page load to learn
   whether anyone is signed in. A visitor who sent NO credentials at all is a
   normal answer ({ user: null }), not an auth failure. Anything that carries a
   token or cookie, valid or not, falls through to userAuth unchanged.
===================================================== */
userAuth.anonymousProbe = function anonymousProbe(req, res, next) {
  if (req.query.optional !== "1" || req.headers.authorization) return next();
  let cookieToken;
  try {
    cookieToken = readCookie(req.headers.cookie, USER_TOKEN_COOKIE);
  } catch {
    return next(); // malformed cookie header: let userAuth reject it
  }
  if (cookieToken) return next();
  res.set("Cache-Control", "no-store");
  return res.json({ success: true, user: null });
};

module.exports = userAuth;
