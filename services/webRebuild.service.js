/**
 * Event-driven rebuild of the prerendered public website (quickqare.in).
 *
 * The customer website is static HTML generated from public catalog/policy/config data. When an ADMIN changes
 * that data, this module asks the web repository's GitHub Actions workflow to rebuild — debounced, authenticated,
 * and never from customer, booking, payment or partner activity.
 *
 *   admin write (services / catalog / policies / public settings)
 *     → classifyAdminWrite()        decides whether the change is PUBLIC site content (pure, unit-tested)
 *     → notifyPublicContentChanged()  coalesces bursts: trailing debounce + max wait + minimum spacing
 *     → GitHub "workflow_dispatch"  (fine-grained token, Actions:write on the web repository ONLY)
 *
 * Safety properties
 *   • Off unless WEB_REBUILD_ENABLED=true AND repo + token are set. Nothing is sent otherwise.
 *   • Fire-and-forget: a failure is logged and never reaches the admin who saved the change.
 *   • Only successful (2xx/3xx) admin writes count; reads, failures and everything outside the allow-list are ignored.
 *   • The workflow itself is serialised (concurrency group) and keeps the last good release if a build fails, so a
 *     lost or repeated notification can never publish a bad site. A 6-hourly scheduled rebuild is the safety net for
 *     a notification lost in a restart.
 *   • Secrets are never logged.
 */

const logger = require("../utils/logger");

const env = (k, d) => (process.env[k] === undefined || process.env[k] === "" ? d : process.env[k]);
const num = (k, d) => {
  const n = Number(env(k, d));
  return Number.isFinite(n) && n >= 0 ? n : d;
};

function config() {
  return {
    enabled: String(env("WEB_REBUILD_ENABLED", "false")).toLowerCase() === "true",
    repo: env("WEB_REBUILD_GITHUB_REPO", ""), // "Owner/repo"
    token: env("WEB_REBUILD_GITHUB_TOKEN", ""),
    workflow: env("WEB_REBUILD_WORKFLOW", "rebuild-site.yml"),
    ref: env("WEB_REBUILD_REF", "main"),
    debounceMs: num("WEB_REBUILD_DEBOUNCE_MS", 5 * 60 * 1000), // quiet period after the LAST change
    maxWaitMs: num("WEB_REBUILD_MAX_WAIT_MS", 30 * 60 * 1000), // never wait longer than this from the FIRST change
    minIntervalMs: num("WEB_REBUILD_MIN_INTERVAL_MS", 10 * 60 * 1000), // spacing between two dispatches
    retryMs: num("WEB_REBUILD_RETRY_MS", 2 * 60 * 1000),
  };
}

// ── What counts as public site content ─────────────────────────────────────────────────────────────
// Paths are relative to /api/v1/admin. Deliberately an ALLOW-list: a new admin feature is "not public" until added here.
const PUBLIC_SETTING_KEYS = ["contactInfo", "socialLinks", "homeTheme", "defaultBannerEnabled", "homeIconAnimationEnabled", "homeIconAnimation"];
const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/**
 * @returns {string|null} a short reason when this admin write changes public website content, otherwise null.
 */
function classifyAdminWrite(method, path, body) {
  if (!WRITE_METHODS.has(String(method).toUpperCase())) return null;
  const p = String(path || "").split("?")[0].replace(/\/+$/, "") || "/";
  // Services, categories and sub-categories (service catalogue shown on the site)
  if (p === "/services" || p.startsWith("/services/")) {
    // Pricing-rule / learning / fee style sub-resources are not shown on the public site.
    if (/\/(learning|stats|bulk-recompute)(\/|$)/.test(p)) return null;
    return "services";
  }
  // Catalogue items
  if (p === "/catalog" || p.startsWith("/catalog/")) return "catalog";
  // Legal policy texts
  if (p.startsWith("/policies/")) return "policies";
  // Public parts of app settings only (contact details, social links, home theme)
  if (p === "/settings" && String(method).toUpperCase() === "PATCH" && body && typeof body === "object") {
    if (PUBLIC_SETTING_KEYS.some((k) => body[k] !== undefined)) return "app-config";
  }
  return null;
}

// ── Debounced dispatch ──────────────────────────────────────────────────────────────────────────────
const MAX_RETRIES = 8; // after this many consecutive failures the pending request is dropped (the 6-hourly schedule is the backstop)
const MAX_RETRY_DELAY_MS = 30 * 60 * 1000;
const PERMANENT_STATUSES = new Set([401, 403, 404, 422]); // bad/expired token, wrong repo/workflow: retrying cannot help
const FETCH_TIMEOUT_MS = 15 * 1000;
let state = { timer: null, firstAt: 0, reasons: new Set(), lastDispatchAt: 0, inFlight: false, lastResult: null, version: 0, failures: 0 };
let deps = { fetch: (...a) => fetch(...a), now: () => Date.now(), setTimeout: (...a) => setTimeout(...a), clearTimeout: (t) => clearTimeout(t) };

function schedule(cfg) {
  const t = deps.now();
  const wait = Math.max(
    0,
    // quiet period after the last change, but never past the max-wait from the first change…
    Math.min(cfg.debounceMs, state.firstAt + cfg.maxWaitMs - t),
    // …and never closer than minInterval to the previous dispatch.
    state.lastDispatchAt + cfg.minIntervalMs - t,
  );
  if (state.timer) deps.clearTimeout(state.timer);
  state.timer = deps.setTimeout(() => flush(cfg), wait);
  if (state.timer && typeof state.timer.unref === "function") state.timer.unref(); // never keep the process alive
}

async function dispatch(cfg, reasons) {
  const url = `https://api.github.com/repos/${cfg.repo}/actions/workflows/${encodeURIComponent(cfg.workflow)}/dispatches`;
  const res = await deps.fetch(url, {
    method: "POST",
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${cfg.token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "quickqare-backend-web-rebuild",
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ ref: cfg.ref, inputs: { reason: [...reasons].sort().join(",").slice(0, 200) } }),
    signal: typeof AbortSignal !== "undefined" && AbortSignal.timeout ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : undefined, // never hang
  });
  if (res.status !== 204) {
    const e = new Error(`GitHub answered HTTP ${res.status}`);
    e.status = res.status;
    throw e;
  }
}

async function flush(cfg) {
  state.timer = null;
  if (state.inFlight || state.reasons.size === 0) return;
  const reasons = new Set(state.reasons);
  const versionAtSend = state.version;
  state.inFlight = true;
  try {
    await dispatch(cfg, reasons);
    state.failures = 0;
    state.lastDispatchAt = deps.now();
    if (state.version !== versionAtSend) {
      // Another admin change arrived while this request was in flight: it is NOT covered by it, so keep it pending.
      state.firstAt = state.lastDispatchAt;
      schedule(cfg);
    } else {
      state.reasons = new Set();
      state.firstAt = 0;
    }
    state.lastResult = { ok: true, at: new Date(state.lastDispatchAt).toISOString(), reasons: [...reasons] };
    logger.info("[web-rebuild] rebuild requested", { reasons: [...reasons] });
  } catch (err) {
    // The 6-hourly scheduled rebuild is the backstop, so giving up is always safe.
    state.failures += 1;
    state.lastResult = { ok: false, at: new Date(deps.now()).toISOString(), error: err.message };
    if (PERMANENT_STATUSES.has(err.status) || state.failures > MAX_RETRIES) {
      logger.error("[web-rebuild] dispatch failed and will not be retried (check token/repo/workflow); the scheduled rebuild still runs", { error: err.message, attempts: state.failures });
      state.reasons = new Set();
      state.firstAt = 0;
      state.failures = 0;
    } else {
      const delay = Math.min(cfg.retryMs * 2 ** (state.failures - 1), Math.max(cfg.retryMs, MAX_RETRY_DELAY_MS));
      logger.warn("[web-rebuild] dispatch failed — will retry", { error: err.message, attempt: state.failures, retryInMs: delay });
      state.timer = deps.setTimeout(() => flush(cfg), delay);
      if (state.timer && typeof state.timer.unref === "function") state.timer.unref();
    }
  } finally {
    state.inFlight = false;
  }
}

/** Records that public content changed; the rebuild request is sent after the debounce window. Never throws. */
function notifyPublicContentChanged(reason) {
  try {
    const cfg = config();
    if (!cfg.enabled || !cfg.repo || !cfg.token) return false;
    if (!state.firstAt) state.firstAt = deps.now();
    state.version += 1;
    state.reasons.add(String(reason || "unknown").slice(0, 40));
    schedule(cfg);
    return true;
  } catch (err) {
    logger.warn("[web-rebuild] notify failed", { error: err.message });
    return false;
  }
}

/** Express middleware for the admin router: observes finished requests, never alters them. */
function publicContentWatcher(req, res, next) {
  if (WRITE_METHODS.has(req.method)) {
    res.on("finish", () => {
      try {
        if (res.statusCode >= 400) return;
        const reason = classifyAdminWrite(req.method, req.path, req.body);
        if (reason) notifyPublicContentChanged(reason);
      } catch (err) {
        // An observer must never be able to break the admin's request or crash the process.
        logger.warn("[web-rebuild] watcher failed", { error: err.message });
      }
    });
  }
  next();
}

function getWebRebuildStatus() {
  const cfg = config();
  return {
    enabled: cfg.enabled && !!cfg.repo && !!cfg.token,
    pending: [...state.reasons],
    scheduled: !!state.timer,
    lastResult: state.lastResult,
  };
}

/** Test helpers */
function __setDepsForTests(d) {
  deps = { ...deps, ...d };
}
function __resetForTests() {
  if (state.timer) deps.clearTimeout(state.timer);
  state = { timer: null, firstAt: 0, reasons: new Set(), lastDispatchAt: 0, inFlight: false, lastResult: null, version: 0, failures: 0 };
}

module.exports = { classifyAdminWrite, notifyPublicContentChanged, publicContentWatcher, getWebRebuildStatus, __setDepsForTests, __resetForTests, PUBLIC_SETTING_KEYS };
