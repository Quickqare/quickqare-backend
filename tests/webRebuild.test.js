/**
 * Event-driven rebuild of the prerendered website: what counts as public content, debouncing, authentication,
 * failure handling, and — equally important — what must NOT trigger a rebuild (bookings, payments, partners…).
 */
const express = require("express");
const http = require("http");

const svc = require("../services/webRebuild.service");

const ENV_KEYS = ["WEB_REBUILD_ENABLED", "WEB_REBUILD_GITHUB_REPO", "WEB_REBUILD_GITHUB_TOKEN", "WEB_REBUILD_WORKFLOW", "WEB_REBUILD_REF", "WEB_REBUILD_DEBOUNCE_MS", "WEB_REBUILD_MAX_WAIT_MS", "WEB_REBUILD_MIN_INTERVAL_MS", "WEB_REBUILD_RETRY_MS"];
const saved = {};
beforeAll(() => ENV_KEYS.forEach((k) => (saved[k] = process.env[k])));
afterAll(() => ENV_KEYS.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]))));

function enable(over = {}) {
  Object.assign(process.env, {
    WEB_REBUILD_ENABLED: "true",
    WEB_REBUILD_GITHUB_REPO: "Quickqare/quickqare-web",
    WEB_REBUILD_GITHUB_TOKEN: "github_pat_TESTSECRET",
    WEB_REBUILD_DEBOUNCE_MS: "300000",
    WEB_REBUILD_MAX_WAIT_MS: "1800000",
    WEB_REBUILD_MIN_INTERVAL_MS: "600000",
    WEB_REBUILD_RETRY_MS: "120000",
    ...over,
  });
}

let fetchMock;
beforeEach(() => {
  jest.useFakeTimers();
  svc.__resetForTests();
  fetchMock = jest.fn().mockResolvedValue({ status: 204 });
  svc.__setDepsForTests({ fetch: fetchMock });
  enable();
});
afterEach(() => {
  svc.__resetForTests();
  jest.useRealTimers();
});

/** Real HTTP against a throwaway express app (no supertest in this project). */
async function hit(app, method, path, body) {
  const server = http.createServer(app);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const res = await fetch(`http://127.0.0.1:${server.address().port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    await res.text();
    return res;
  } finally {
    server.close();
  }
}
const request = (a) => ({
  post: (p) => ({ send: (b) => hit(a, "POST", p, b) }),
  patch: (p) => ({ send: (b) => hit(a, "PATCH", p, b) }),
  get: (p) => hit(a, "GET", p),
});

const flushPromises = async () => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

describe("classifyAdminWrite — only public site content counts", () => {
  test.each([
    ["POST", "/services", {}, "services"],
    ["PATCH", "/services/65f1c0aabbccddeeff001122", {}, "services"],
    ["PATCH", "/services/65f1c0aabbccddeeff001122/status", {}, "services"],
    ["POST", "/services/categories", {}, "services"],
    ["PATCH", "/services/categories/abc", {}, "services"],
    ["POST", "/services/subcategories", {}, "services"],
    ["DELETE", "/catalog/abc", {}, "catalog"],
    ["POST", "/policies/terms", { content: "x" }, "policies"],
    ["PATCH", "/settings", { contactInfo: { email: "a@b.in" } }, "app-config"],
    ["PATCH", "/settings", { socialLinks: {} }, "app-config"],
    ["PATCH", "/settings", { homeTheme: {} }, "app-config"],
    ["PATCH", "/settings", { defaultBannerEnabled: false }, "app-config"],
  ])("%s %s → rebuild (%s)", (m, p, b, reason) => {
    expect(svc.classifyAdminWrite(m, p, b)).toBe(reason);
  });

  test.each([
    ["GET", "/services", {}],
    ["GET", "/policies/terms", {}],
    ["POST", "/bookings/abc/assign", {}],
    ["PATCH", "/bookings/abc", {}],
    ["POST", "/payments/refund", {}],
    ["PATCH", "/partners/abc/approve", {}],
    ["PATCH", "/partners/abc/availability", {}],
    ["POST", "/customers/abc/credits", {}],
    ["POST", "/coupons", {}],
    ["PATCH", "/zones/abc", {}],
    ["POST", "/banners", {}],
    ["POST", "/offers", {}],
    ["PATCH", "/emergency", { bookingsDisabled: true }],
    ["PATCH", "/settings", { partnerSelfieRequired: true }],
    ["PATCH", "/settings", { pricing: { taxPercent: 18 } }],
    ["PATCH", "/settings", {}],
    ["POST", "/learning/recompute", {}],
    ["POST", "/test-reset", {}],
    ["POST", "/auth/login", {}],
  ])("%s %s → NO rebuild", (m, p, b) => {
    expect(svc.classifyAdminWrite(m, p, b)).toBeNull();
  });
});

describe("debouncing and dispatch", () => {
  test("a burst of changes becomes ONE dispatch after the quiet period", async () => {
    for (let i = 0; i < 10; i++) {
      svc.notifyPublicContentChanged("services");
      jest.advanceTimersByTime(30_000); // a change every 30 s
    }
    expect(fetchMock).not.toHaveBeenCalled(); // still inside the window (last change was 30 s ago)
    jest.advanceTimersByTime(239_000); // 269 s after the last change: still quiet-waiting
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    jest.advanceTimersByTime(32_000); // …now >300 s after the last change
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  test("max wait: a continuous stream of edits still produces a rebuild within 30 minutes", async () => {
    for (let i = 0; i < 40; i++) {
      svc.notifyPublicContentChanged("services");
      jest.advanceTimersByTime(60_000); // never quiet for 5 minutes
      await flushPromises();
    }
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(1);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(2);
  });

  test("minimum interval between dispatches", async () => {
    svc.notifyPublicContentChanged("services");
    jest.advanceTimersByTime(300_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(60_000);
    svc.notifyPublicContentChanged("policies");
    jest.advanceTimersByTime(300_001); // debounce over, but < 10 min since the last dispatch
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(300_000);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("the request is authenticated, targets only the configured workflow, and carries only a short reason", async () => {
    svc.notifyPublicContentChanged("policies");
    svc.notifyPublicContentChanged("services");
    jest.advanceTimersByTime(300_001);
    await flushPromises();
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://api.github.com/repos/Quickqare/quickqare-web/actions/workflows/rebuild-site.yml/dispatches");
    expect(init.method).toBe("POST");
    expect(init.headers.Authorization).toBe("Bearer github_pat_TESTSECRET");
    expect(JSON.parse(init.body)).toEqual({ ref: "main", inputs: { reason: "policies,services" } });
  });

  test("a failed dispatch is retried and keeps the pending reasons; it never throws to the caller", async () => {
    fetchMock.mockResolvedValueOnce({ status: 500 }).mockResolvedValue({ status: 204 });
    expect(() => svc.notifyPublicContentChanged("services")).not.toThrow();
    jest.advanceTimersByTime(300_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(svc.getWebRebuildStatus().lastResult.ok).toBe(false);
    expect(svc.getWebRebuildStatus().pending).toEqual(["services"]);
    jest.advanceTimersByTime(120_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(svc.getWebRebuildStatus().pending).toEqual([]);
  });

  test("a network error is swallowed and retried", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValue({ status: 204 });
    svc.notifyPublicContentChanged("services");
    jest.advanceTimersByTime(300_001);
    await flushPromises();
    jest.advanceTimersByTime(120_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  test("a change that arrives while a dispatch is in flight is not lost", async () => {
    let finish;
    fetchMock.mockImplementationOnce(() => new Promise((r) => (finish = r)));
    svc.notifyPublicContentChanged("services");
    jest.advanceTimersByTime(300_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    svc.notifyPublicContentChanged("services"); // same reason string, new change, request still in flight
    finish({ status: 204 });
    await flushPromises();
    expect(svc.getWebRebuildStatus().pending).toEqual(["services"]); // still pending, not wiped
    jest.advanceTimersByTime(600_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(svc.getWebRebuildStatus().pending).toEqual([]);
  });

  test("retries back off (2, 4, 8 min …) instead of hammering GitHub every 2 minutes", async () => {
    fetchMock.mockResolvedValue({ status: 502 });
    svc.notifyPublicContentChanged("services");
    jest.advanceTimersByTime(300_001);
    await flushPromises(); // attempt 1 fails
    jest.advanceTimersByTime(120_001);
    await flushPromises(); // attempt 2 fails (after 2 min)
    expect(fetchMock).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(120_001);
    await flushPromises(); // only 2 more minutes: the next retry must NOT have fired yet (needs 4)
    expect(fetchMock).toHaveBeenCalledTimes(2);
    jest.advanceTimersByTime(120_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  test("gives up after the retry cap, and at once for a bad token / wrong repo", async () => {
    fetchMock.mockResolvedValue({ status: 401 });
    svc.notifyPublicContentChanged("services");
    jest.advanceTimersByTime(300_001);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(svc.getWebRebuildStatus().pending).toEqual([]); // dropped, no retry storm
    jest.advanceTimersByTime(3_600_000);
    await flushPromises();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    // transient errors: capped
    svc.__resetForTests();
    fetchMock.mockReset().mockResolvedValue({ status: 503 });
    svc.notifyPublicContentChanged("services");
    for (let i = 0; i < 30; i++) {
      jest.advanceTimersByTime(3_600_000);
      await flushPromises();
    }
    expect(fetchMock.mock.calls.length).toBe(9); // 1 + 8 retries, then it stops
    expect(svc.getWebRebuildStatus().pending).toEqual([]);
  });

  test("the request carries a timeout signal so a hung connection cannot block later rebuilds", async () => {
    svc.notifyPublicContentChanged("services");
    jest.advanceTimersByTime(300_001);
    await flushPromises();
    expect(fetchMock.mock.calls[0][1].signal).toBeDefined();
  });

  test.each([
    ["disabled", { WEB_REBUILD_ENABLED: "false" }],
    ["no repo", { WEB_REBUILD_GITHUB_REPO: "" }],
    ["no token", { WEB_REBUILD_GITHUB_TOKEN: "" }],
  ])("sends nothing when %s", async (_n, over) => {
    enable(over);
    expect(svc.notifyPublicContentChanged("services")).toBe(false);
    jest.advanceTimersByTime(3_600_000);
    await flushPromises();
    expect(fetchMock).not.toHaveBeenCalled();
    expect(svc.getWebRebuildStatus().enabled).toBe(false);
  });

  test("the token never appears in the status output", () => {
    svc.notifyPublicContentChanged("services");
    expect(JSON.stringify(svc.getWebRebuildStatus())).not.toMatch(/TESTSECRET|github_pat/);
  });
});

describe("publicContentWatcher (admin router middleware)", () => {
  function app() {
    const a = express();
    a.use(express.json());
    a.use(svc.publicContentWatcher);
    a.post("/services", (req, res) => res.status(201).json({ ok: true }));
    a.post("/services/fail", (req, res) => res.status(400).json({ ok: false }));
    a.get("/services", (req, res) => res.json([]));
    a.patch("/bookings/:id", (req, res) => res.json({ ok: true }));
    a.post("/payments/refund", (req, res) => res.json({ ok: true }));
    a.patch("/partners/:id/availability", (req, res) => res.json({ ok: true }));
    a.patch("/settings", (req, res) => res.json({ ok: true }));
    a.post("/policies/:type", (req, res) => res.json({ ok: true }));
    return a;
  }
  jest.useRealTimers;

  test("a successful public change is observed; the response is untouched", async () => {
    jest.useRealTimers();
    svc.__resetForTests();
    enable();
    const r = await request(app()).post("/services").send({ name: "x" });
    expect(r.status).toBe(201);
    await new Promise((res) => setImmediate(res));
    expect(svc.getWebRebuildStatus().pending).toEqual(["services"]);
  });

  test.each([
    ["a failed write", (a) => request(a).post("/services/fail").send({})],
    ["a read", (a) => request(a).get("/services")],
    ["a booking update", (a) => request(a).patch("/bookings/1").send({ status: "x" })],
    ["a refund", (a) => request(a).post("/payments/refund").send({})],
    ["partner availability", (a) => request(a).patch("/partners/1/availability").send({})],
    ["a non-public setting", (a) => request(a).patch("/settings").send({ partnerSelfieRequired: true })],
  ])("%s does not request a rebuild", async (_n, call) => {
    jest.useRealTimers();
    svc.__resetForTests();
    enable();
    await call(app());
    await new Promise((res) => setImmediate(res));
    expect(svc.getWebRebuildStatus().pending).toEqual([]);
  });

  test("a policy edit and a public setting do", async () => {
    jest.useRealTimers();
    svc.__resetForTests();
    enable();
    await request(app()).post("/policies/terms").send({ content: "x" });
    await request(app()).patch("/settings").send({ contactInfo: { email: "a@b.in" } });
    await new Promise((res) => setImmediate(res));
    expect(svc.getWebRebuildStatus().pending.sort()).toEqual(["app-config", "policies"]);
  });
});
