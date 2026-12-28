// Populate process.env from .env.{NODE_ENV}.json before anything below reads
// it. Previously this only happened if a specific test bootstrap file
// (bin/test/ut_index.js) happened to load first — order that a correct,
// fully-recursive test glob no longer guarantees. Idempotent: only fills
// keys not already set, safe to call from multiple entry points.
require("./env-loader").loadEnvironment();

const coreConfig = require("./core");
const { EnvOnlyValidator } = require("../utils/validation-reporter");

const ENV = process.env.NODE_ENV || "development";

// ── Transformation helpers ────────────────────────────────────────────────────
const parseBool = (val, defaultVal) => {
  if (val === undefined || val === null || val.trim() === "") return defaultVal;
  const v = val.trim().toLowerCase();
  return v !== "false" && v !== "0";
};

const parseCSV = (val) =>
  val
    ? val
        .split(",")
        .map((v) => v.trim())
        .filter(Boolean)
    : [];

// ── Config builder ────────────────────────────────────────────────────────────
function envConfig(env) {
  // All raw env values come from process.env, populated by config/env-loader.js
  // which reads .env.{NODE_ENV}.json (Azure Key Vault). Keys are canonical
  // (no environment prefix) — no alias mapping needed here.

  const nexusBaseUrl = process.env.NEXUS_BASE_URL;

  const transformations = {
    // ── Boolean flags ─────────────────────────────────────────────────────────
    BYPASS_CAPTCHA: parseBool(process.env.BYPASS_CAPTCHA, false),
    BYPASS_RATE_LIMIT: parseBool(process.env.BYPASS_RATE_LIMIT, false),
    ENABLE_TOKEN_RATE_LIMITING: parseBool(
      process.env.ENABLE_TOKEN_RATE_LIMITING,
      false,
    ),
    ENABLE_DAILY_RATE_LIMITING: parseBool(
      process.env.ENABLE_DAILY_RATE_LIMITING,
      false,
    ),
    ENABLE_WEEKLY_RATE_LIMITING: parseBool(
      process.env.ENABLE_WEEKLY_RATE_LIMITING,
      false,
    ),
    ENABLE_MONTHLY_RATE_LIMITING: parseBool(
      process.env.ENABLE_MONTHLY_RATE_LIMITING,
      false,
    ),
    ENABLE_SCOPE_ENFORCEMENT: parseBool(
      process.env.ENABLE_SCOPE_ENFORCEMENT,
      false,
    ),
    ENABLE_ERROR_RATE_BREAKER: parseBool(
      process.env.ENABLE_ERROR_RATE_BREAKER,
      false,
    ),
    ERROR_RATE_THRESHOLD: (() => {
      const v = parseInt(process.env.ERROR_RATE_THRESHOLD, 10);
      return Number.isFinite(v) && v > 0 ? v : 50;
    })(),
    ANOMALY_SUSPEND_THRESHOLD: (() => {
      const v = parseInt(process.env.ANOMALY_SUSPEND_THRESHOLD, 10);
      return Number.isFinite(v) && v > 0 ? v : 10;
    })(),
    COMPROMISE_SUSPEND_THRESHOLD: (() => {
      const v = parseInt(process.env.COMPROMISE_SUSPEND_THRESHOLD, 10);
      return Number.isFinite(v) && v > 0 ? v : 50;
    })(),
    // How many days before a bypass_*_expires_at date bypass-expiry-job starts
    // sending a reminder email. Also used as the reminder email's cooldown so
    // a token only gets reminded once per expiry cycle, not once per job run.
    // At most 90: the email log that the cooldown reads is kept for 90 days.
    BYPASS_EXPIRY_REMINDER_LEAD_DAYS: (() => {
      const v = parseInt(process.env.BYPASS_EXPIRY_REMINDER_LEAD_DAYS, 10);
      return Number.isFinite(v) && v > 0 ? Math.min(v, 90) : 3;
    })(),
    // While a client's activation request is pending, repeat requests within
    // this many hours are recorded but don't email the owner or support again.
    CLIENT_ACTIVATION_REQUEST_COOLDOWN_HOURS: (() => {
      const v = parseInt(process.env.CLIENT_ACTIVATION_REQUEST_COOLDOWN_HOURS, 10);
      return Number.isFinite(v) && v > 0 ? v : 24;
    })(),
    // Sign-up bot protection on POST /, /register and /registerUser (v2+v3).
    // "monitor" (default) only logs what would be limited or flagged, so
    // limits can be sized from real traffic before "enforce" is switched on;
    // "off" disables it.
    SIGNUP_PROTECTION_MODE: (() => {
      const v = String(process.env.SIGNUP_PROTECTION_MODE || "")
        .trim()
        .toLowerCase();
      return ["off", "monitor", "enforce"].includes(v) ? v : "monitor";
    })(),
    SIGNUP_RATE_LIMIT_MAX: (() => {
      const v = parseInt(process.env.SIGNUP_RATE_LIMIT_MAX, 10);
      return Number.isFinite(v) && v > 0 ? v : 10;
    })(),
    SIGNUP_RATE_LIMIT_WINDOW_MINUTES: (() => {
      const v = parseInt(process.env.SIGNUP_RATE_LIMIT_WINDOW_MINUTES, 10);
      return Number.isFinite(v) && v > 0 ? v : 60;
    })(),
    // In enforce mode, also reject sign-ups that send no captchaToken. Leave
    // false until every sign-up frontend sends one.
    SIGNUP_CAPTCHA_REQUIRED: parseBool(
      process.env.SIGNUP_CAPTCHA_REQUIRED,
      false,
    ),
    // Extra email domains to flag (never block) at sign-up, comma-separated.
    SIGNUP_RISKY_EMAIL_DOMAINS: parseCSV(
      process.env.SIGNUP_RISKY_EMAIL_DOMAINS,
    ).map((d) => d.toLowerCase()),
    // Group activity/audit log retention in days; 0 or unset = keep forever
    // (this is a compliance-relevant trail, so it doesn't auto-expire by default)
    ACTIVITY_LOG_RETENTION_DAYS: (() => {
      const v = parseInt(process.env.ACTIVITY_LOG_RETENTION_DAYS, 10);
      return Number.isFinite(v) && v > 0 ? v : 0;
    })(),
    // ── User usage tracking (API + page usage rollups) ────────────────────────
    // Master switch for recording usage on the nginx verify hop and via the
    // page-event beacon. Reads of already-recorded usage are unaffected.
    USAGE_TRACKING_ENABLED: parseBool(process.env.USAGE_TRACKING_ENABLED, true),
    // How often the in-memory usage buffer is flushed to MongoDB.
    USAGE_FLUSH_INTERVAL_MS: (() => {
      const v = parseInt(process.env.USAGE_FLUSH_INTERVAL_MS, 10);
      return Number.isFinite(v) && v >= 1000 ? v : 15000;
    })(),
    // Upper bound on distinct (tenant, user, day) entries held in memory
    // between flushes; further new entries are shed until the next flush.
    USAGE_BUFFER_MAX_ENTRIES: (() => {
      const v = parseInt(process.env.USAGE_BUFFER_MAX_ENTRIES, 10);
      return Number.isFinite(v) && v > 0 ? v : 5000;
    })(),
    // Distinct page / endpoint keys accepted per (user, day) per flush window;
    // overflow is folded into a single "(other)" key to bound document size.
    USAGE_MAX_KEYS_PER_ENTRY: (() => {
      const v = parseInt(process.env.USAGE_MAX_KEYS_PER_ENTRY, 10);
      return Number.isFinite(v) && v > 0 ? v : 50;
    })(),
    // Hard budget of distinct page keys and of endpoint keys persisted in ONE
    // (user, day) document across all flushes; overflow is folded into
    // "(other)". Bounds document size no matter how many paths a client sends.
    USAGE_MAX_KEYS_PER_DAY: (() => {
      const v = parseInt(process.env.USAGE_MAX_KEYS_PER_DAY, 10);
      return Number.isFinite(v) && v > 0 ? v : 200;
    })(),
    // Daily usage documents expire after this many months (TTL index).
    USAGE_RETENTION_MONTHS: (() => {
      const v = parseInt(process.env.USAGE_RETENTION_MONTHS, 10);
      return Number.isFinite(v) && v > 0 ? v : 25;
    })(),
    // After this many months the per-page/endpoint breakdown on daily usage
    // documents is dropped (compacted), keeping only the daily totals.
    USAGE_DETAIL_RETENTION_MONTHS: (() => {
      const v = parseInt(process.env.USAGE_DETAIL_RETENTION_MONTHS, 10);
      return Number.isFinite(v) && v > 0 ? v : 13;
    })(),
    // Email domains treated as internal (staff/test) accounts. Empty by
    // default, in which case the "exclude internal" filter is a no-op.
    USAGE_INTERNAL_EMAIL_DOMAINS: parseCSV(
      (process.env.USAGE_INTERNAL_EMAIL_DOMAINS || "").toLowerCase(),
    ),
    USE_REDIS_SESSIONS: parseBool(process.env.USE_REDIS_SESSIONS, false),
    REDIS_USE_SENTINEL: parseBool(process.env.REDIS_USE_SENTINEL, false),
    ANALYTICS_PII_ENABLED: parseBool(process.env.ANALYTICS_PII_ENABLED, false),
    POSTHOG_ENABLED: parseBool(process.env.POSTHOG_ENABLED, false),
    POSTHOG_TRACK_API_REQUESTS: parseBool(
      process.env.POSTHOG_TRACK_API_REQUESTS,
      false,
    ),

    // ── Array values ──────────────────────────────────────────────────────────
    KAFKA_BOOTSTRAP_SERVERS: parseCSV(process.env.KAFKA_BOOTSTRAP_SERVERS),
    SELECTED_SITES: parseCSV(process.env.SELECTED_SITES),

    // ── Derived values ────────────────────────────────────────────────────────
    // AIRQO_GROUP_ID is an alias for DEFAULT_GROUP used by legacy callers.
    AIRQO_GROUP_ID: process.env.DEFAULT_GROUP,

    // Platform URLs derived from the single canonical NEXUS_BASE_URL.
    PWD_RESET: nexusBaseUrl ? `${nexusBaseUrl}/reset` : undefined,
    LOGIN_PAGE: nexusBaseUrl
      ? `${nexusBaseUrl}/user/login`
      : undefined,
    FORGOT_PAGE: nexusBaseUrl ? `${nexusBaseUrl}/forgot` : undefined,
    SIGN_IN_LINK: nexusBaseUrl ? `${nexusBaseUrl}/user/emailLogin` : undefined,
    PLATFORM_BASE_URL: nexusBaseUrl,
    // Public troubleshooting guide for blocked/rejected API token requests.
    // Linked from verify error responses and the daily security alert email.
    API_ACCESS_TROUBLESHOOTING_URL:
      process.env.API_ACCESS_TROUBLESHOOTING_URL ||
      "https://platform.airqo.net/docs/api/reference/blocked-requests/",

    // ── Per-environment defaults ──────────────────────────────────────────────
    ENVIRONMENT:
      process.env.ENVIRONMENT ||
      (env === "production"
        ? "PRODUCTION ENVIRONMENT"
        : env === "staging"
          ? "STAGING ENVIRONMENT"
          : "DEVELOPMENT ENVIRONMENT"),

    GROUPS_TOPIC: process.env.GROUPS_TOPIC || "groups-topic",

    ONBOARDING_BASE_URL:
      process.env.ONBOARDING_BASE_URL ||
      (env === "staging"
        ? "https://staging-nexus.airqo.net/onboarding"
        : "https://nexus.airqo.net/onboarding"),
  };

  // Priority (highest → lowest):
  //   1. transformations — computed/parsed values always win over raw strings
  //   2. coreConfig      — all named env reads and hardcoded constants
  const config = { ...coreConfig, ...transformations };

  const validator = new EnvOnlyValidator(env);
  if (env === "development") {
    console.log("🔍 Environment Validation Check...");
  }
  validator.validateMinimal(config);

  return config;
}

module.exports = envConfig(ENV);
