// Optional JWT auth on the socket.io handshake — clients that send a valid
// token get socket.verifiedPartnerId / socket.verifiedUserId attached.
// Clients without a token still connect (backward compat), but joinUserRoom /
// joinPartnerRoom in index.js silently ignore unverified sockets.
//
// Mobile clients pass the JWT in the handshake auth payload; the web app can't
// read its httpOnly cookie, so fall back to the cookie sent on the handshake
// (socket.io client must set withCredentials: true for the browser to send it).
const jwt = require("jsonwebtoken");
const { readCookie, USER_TOKEN_COOKIE } = require("../utils/authCookie");
const { isTokenRevoked } = require("../utils/tokenRevocation");

function handshakeAuth(socket, next) {
  let token = socket.handshake.auth?.token;
  if (!token) {
    try {
      token = readCookie(socket.handshake.headers?.cookie, USER_TOKEN_COOKIE);
    } catch {
      // Malformed cookie (bad %-encoding) — treat as no token rather than
      // throwing out of the middleware.
      token = null;
    }
  }
  if (!token || typeof token !== "string") return next();
  // Kept for the room-join checks below (a token revoked at logout must not
  // keep receiving live events on an already-open socket).
  socket.authToken = token;
  try {
    // Partner and user tokens are BOTH signed with JWT_SECRET (see partnerAuth /
    // userAuth and their controllers). No separate PARTNER_JWT_SECRET is used
    // anywhere on the HTTP side; an earlier fallback to one here implied a
    // secret separation that never existed, so it's removed to avoid the false
    // impression that setting PARTNER_JWT_SECRET changes anything. Role dispatch
    // below distinguishes partner vs user tokens.
    let payload;
    try { payload = jwt.verify(token, process.env.JWT_SECRET); } catch (_) { return next(); }
    // The handshake only checks expiry once; the connection itself is closed
    // when the token expires (index.js timer + revalidateConnectedSockets).
    socket.authTokenExp = Number(payload?.exp) || 0;
    // Partner tokens are signed { id, role: "partner" } — check role+id first,
    // then fall back to a legacy partnerId field if ever used.
    // User tokens are signed { id, role: "user" } (userOtp.controller) — the
    // userId/sub fallbacks are kept only for any legacy tokens still in the wild.
    if (payload?.role === "partner" && (payload?.id || payload?.partnerId)) {
      socket.verifiedPartnerId = String(payload?.id || payload?.partnerId);
      // Checked against the account (blocked / password changed since) when
      // the partner joins their room — see partnerSocketAllowed.
      socket.partnerTokenIssuedAt = Number(payload?.iat) || 0;
    } else if (payload?.role === "user" && payload?.id) {
      socket.verifiedUserId = String(payload.id);
    } else if (payload?.userId || payload?.sub) {
      socket.verifiedUserId = String(payload?.userId || payload?.sub);
    }
  } catch (_) { /* non-fatal — allow unauthenticated */ }
  next();
}

// The handshake only proves the token's signature. Before a socket may act as a
// partner (join their room → receive job details with customer contacts, accept
// or reject jobs) the account itself must still be allowed: present, not
// blocked or deleted, and not signed out by a password change since the token
// was issued — the same rules partnerAuth applies to HTTP requests.
function tokenExpired(socket, nowMs = Date.now()) {
  return Number(socket.authTokenExp) > 0 && Number(socket.authTokenExp) * 1000 <= nowMs;
}

// The account rules partnerAuth applies over HTTP, on an already-loaded row.
function partnerAccountAllows(partner, tokenIssuedAt) {
  if (!partner || partner.isBlocked || partner.isDeleted) return false;
  if (
    partner.passwordChangedAt &&
    Number(tokenIssuedAt) * 1000 < new Date(partner.passwordChangedAt).getTime()
  ) {
    return false;
  }
  return true;
}

function userAccountAllows(user) {
  return Boolean(user) && user.status !== "BLOCKED" && !user.isDeleted;
}

async function partnerSocketAllowed(socket) {
  if (tokenExpired(socket)) return false;
  const Partner = require("../models/Partner");
  const partner = await Partner.findById(socket.verifiedPartnerId)
    .select("isBlocked isDeleted passwordChangedAt")
    .lean();
  if (!partnerAccountAllows(partner, socket.partnerTokenIssuedAt)) return false;
  if (await isTokenRevoked(socket.authToken)) return false;
  return true;
}

// Tell the client why, then close the connection. disconnect(true) ends the
// underlying connection; socket.io clients do not auto-reconnect after a
// server-side disconnect, so the app has to sign in again.
function endSocketSession(socket, reason) {
  try {
    socket.emit("session_ended", { reason });
  } catch (_) { /* best-effort */ }
  socket.disconnect(true);
}

// Before a job-changing event (accept / reject / acknowledge) acts on the
// partner id cached at room-join: the account must STILL be allowed and the
// token still live. A partner blocked, signed out by a password change, or
// whose token expired since joining is disconnected instead.
async function recheckPartnerSocket(socket) {
  let allowed = false;
  try {
    allowed = await partnerSocketAllowed(socket);
  } catch (_) {
    // Fail closed for job actions — the HTTP endpoints remain available.
    socket.emit("error", { message: "Please try again" });
    return false;
  }
  if (!allowed) {
    endSocketSession(socket, tokenExpired(socket) ? "token_expired" : "account_not_allowed");
    return false;
  }
  return true;
}

// Same idea for customers: the handshake proved the signature only. Before the
// socket joins user_<id> (live booking updates, partner location) the account
// must still exist and not be blocked/deleted, and the token must not have been
// signed out — the rules userAuth applies to HTTP requests.
async function userSocketAllowed(socket) {
  if (tokenExpired(socket)) return false;
  const User = require("../models/User");
  const user = await User.findById(socket.verifiedUserId).select("status isDeleted").lean();
  if (!userAccountAllows(user)) return false;
  if (await isTokenRevoked(socket.authToken)) return false;
  return true;
}

/*
 * Periodic sweep over every open authenticated socket (index.js runs it every
 * few minutes). Room membership is granted once, at join; this re-applies the
 * same account rules afterwards so a socket can't outlive its authorization —
 * whatever changed it (admin block or delete, password change, logout on
 * another device, token expiry, a script editing the database). Batched: one
 * query per collection per sweep.
 */
async function revalidateConnectedSockets(io, nowMs = Date.now()) {
  if (!io) return { checked: 0, closed: 0 };
  const mongoose = require("mongoose");
  const sockets = [...io.of("/").sockets.values()].filter(
    (s) => s.verifiedPartnerId || s.verifiedUserId
  );
  if (!sockets.length) return { checked: 0, closed: 0 };

  const validIds = (ids) => [...new Set(ids.filter((id) => mongoose.isValidObjectId(id)))];
  const partnerIds = validIds(sockets.map((s) => s.verifiedPartnerId).filter(Boolean));
  const userIds = validIds(sockets.map((s) => s.verifiedUserId).filter(Boolean));

  const Partner = require("../models/Partner");
  const User = require("../models/User");
  const RevokedToken = require("../models/RevokedToken");
  const { hashToken } = require("../utils/tokenRevocation");

  const tokenHashes = [...new Set(sockets.map((s) => s.authToken).filter(Boolean).map(hashToken))];
  const [partners, users, revoked] = await Promise.all([
    partnerIds.length
      ? Partner.find({ _id: { $in: partnerIds } }).select("isBlocked isDeleted passwordChangedAt").lean()
      : [],
    userIds.length ? User.find({ _id: { $in: userIds } }).select("status isDeleted").lean() : [],
    tokenHashes.length
      ? RevokedToken.find({ tokenHash: { $in: tokenHashes } }).select("tokenHash").lean()
      : [],
  ]);
  const partnerById = new Map(partners.map((p) => [String(p._id), p]));
  const userById = new Map(users.map((u) => [String(u._id), u]));
  const revokedSet = new Set(revoked.map((r) => r.tokenHash));

  let closed = 0;
  for (const socket of sockets) {
    let reason = null;
    if (tokenExpired(socket, nowMs)) reason = "token_expired";
    else if (socket.authToken && revokedSet.has(hashToken(socket.authToken))) reason = "signed_out";
    else if (
      socket.verifiedPartnerId &&
      !partnerAccountAllows(partnerById.get(socket.verifiedPartnerId), socket.partnerTokenIssuedAt)
    ) {
      reason = "account_not_allowed";
    } else if (socket.verifiedUserId && !userAccountAllows(userById.get(socket.verifiedUserId))) {
      reason = "account_not_allowed";
    }
    if (reason) {
      endSocketSession(socket, reason);
      closed += 1;
    }
  }
  return { checked: sockets.length, closed };
}

module.exports = {
  handshakeAuth,
  partnerSocketAllowed,
  userSocketAllowed,
  recheckPartnerSocket,
  revalidateConnectedSockets,
  endSocketSession,
  tokenExpired,
};
