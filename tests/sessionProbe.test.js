/**
 * GET /api/auth/me?optional=1 — the website's "is anyone signed in?" check.
 * A visitor with no credentials gets 200 { user: null } instead of a 401 that
 * the browser logs as a console error on every page. Nothing else may loosen.
 */
const express = require("express");
const jwt = require("jsonwebtoken");
const User = require("../models/User");
const routes = require("../routes/userOtp.routes");
const { USER_TOKEN_COOKIE } = require("../utils/authCookie");

let server;
let base;
let originalSecret;

beforeAll((done) => {
  originalSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = "session-probe-test-secret";
  const app = express();
  app.use("/api/auth", routes);
  server = app.listen(0, "127.0.0.1", () => {
    base = `http://127.0.0.1:${server.address().port}/api/auth/me`;
    done();
  });
});

afterAll((done) => {
  if (originalSecret === undefined) delete process.env.JWT_SECRET;
  else process.env.JWT_SECRET = originalSecret;
  server.close(done);
});

const get = async (query, headers = {}) => {
  const res = await fetch(base + query, { headers });
  return { status: res.status, headers: res.headers, body: await res.json() };
};
const cookie = (token) => ({ cookie: `${USER_TOKEN_COOKIE}=${token}` });
const tokenFor = (user, opts = {}) =>
  jwt.sign({ id: String(user._id), role: "user" }, process.env.JWT_SECRET, opts);

describe("no credentials", () => {
  test("with optional=1: 200, no user, not cacheable", async () => {
    const res = await get("?optional=1");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, user: null });
    expect(res.headers.get("cache-control")).toBe("no-store");
  });

  test("unrelated cookies do not count as credentials", async () => {
    const res = await get("?optional=1", { cookie: "_ga=GA1.1.123; theme=dark" });
    expect(res.status).toBe(200);
    expect(res.body.user).toBeNull();
  });

  test("without the flag it is still a 401 (mobile apps, older website builds)", async () => {
    expect((await get("")).status).toBe(401);
  });

  test.each(["?optional=0", "?optional=true", "?optional=1&optional=1"])("%s is still a 401", async (q) => {
    expect((await get(q)).status).toBe(401);
  });
});

describe("credentials present: the flag changes nothing", () => {
  test("garbage cookie → 401", async () => {
    expect((await get("?optional=1", cookie("not-a-jwt"))).status).toBe(401);
  });

  test("garbage Bearer token → 401", async () => {
    expect((await get("?optional=1", { authorization: "Bearer nope" })).status).toBe(401);
  });

  test("a non-Bearer Authorization header → 401", async () => {
    expect((await get("?optional=1", { authorization: "Basic abc" })).status).toBe(401);
  });

  test("expired session → 401", async () => {
    const user = await User.create({ name: "Expired", phone: "9876512301" });
    const token = jwt.sign(
      { id: String(user._id), role: "user", exp: Math.floor(Date.now() / 1000) - 60 },
      process.env.JWT_SECRET
    );
    expect((await get("?optional=1", cookie(token))).status).toBe(401);
  });

  test("blocked account → 403", async () => {
    const user = await User.create({ name: "Blocked", phone: "9876512302", status: "BLOCKED" });
    const res = await get("?optional=1", cookie(tokenFor(user)));
    expect(res.status).toBe(403);
    expect(res.body.code).toBe("ACCOUNT_BLOCKED");
  });

  test("valid session → the signed-in user", async () => {
    const user = await User.create({ name: "Signed In", phone: "9876512303" });
    const res = await get("?optional=1", cookie(tokenFor(user)));
    expect(res.status).toBe(200);
    expect(res.body.user.name).toBe("Signed In");
  });
});
