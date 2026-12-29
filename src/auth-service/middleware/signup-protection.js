// middleware/signup-protection.js
//
// Bot protection for the main sign-up routes (POST /, /register and
// /registerUser, v2 and v3). SIGNUP_PROTECTION_MODE controls it:
//   - "monitor" (default): nothing is blocked. Over-limit requests, captcha
//     results and risky email domains are logged, so limits can be sized
//     from real traffic.
//   - "enforce": over-limit requests get 429 and a captchaToken that's sent
//     must verify. A missing token is rejected only if SIGNUP_CAPTCHA_REQUIRED.
//   - "off": no checks.
// Risky email domains are only ever flagged, never blocked.
// Events go to stdout as one-line JSON tagged "signup-protection" (readable
// with `kubectl logs`); they carry the email domain, never the address. They
// are also counted per day (models/SignupTally.js) for the weekly Slack summary.
const dns = require("dns");
const log4js = require("log4js");
const constants = require("@config/constants");
const rateLimiter = require("@middleware/rate-limiter");
const captchaMiddleware = require("@middleware/captcha");
const { recordSignupEvent } = require("@utils/common/signup-tally.util");

const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- signup-protection`
);

const DNS_TIMEOUT_MS = 2000;

// Well-known disposable inbox providers. Extend per environment with
// SIGNUP_RISKY_EMAIL_DOMAINS rather than editing this list for one-offs.
const DISPOSABLE_EMAIL_DOMAINS = new Set([
  "10minutemail.com",
  "burnermail.io",
  "dispostable.com",
  "emailondeck.com",
  "fakeinbox.com",
  "getnada.com",
  "guerrillamail.com",
  "maildrop.cc",
  "mailinator.com",
  "mailnesia.com",
  "mintemail.com",
  "mohmal.com",
  "sharklasers.com",
  "spamgourmet.com",
  "tempail.com",
  "temp-mail.org",
  "tempmail.com",
  "throwawaymail.com",
  "trashmail.com",
  "yopmail.com",
]);

const getMode = () => {
  const mode = String(constants.SIGNUP_PROTECTION_MODE || "").toLowerCase();
  return ["off", "monitor", "enforce"].includes(mode) ? mode : "monitor";
};

const pathOf = (req) => String(req.originalUrl || req.path || "").split("?")[0];

const report = (event, req, extra = {}) => {
  recordSignupEvent(event, extra.domain || rateLimiter.signupRouteOf(req));
  const line = JSON.stringify({
    tag: "signup-protection",
    event,
    mode: getMode(),
    path: pathOf(req),
    ...extra,
  });
  console.log(line);
  logger.info(line);
};

const emailDomainOf = (email) => {
  if (typeof email !== "string") return "";
  const at = email.lastIndexOf("@");
  return at > 0 ? email.slice(at + 1).trim().toLowerCase() : "";
};

const withTimeout = (promise, ms) =>
  Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("timeout")), ms)
    ),
  ]);

// A domain whose only SPF record is "v=spf1 -all" never sends mail: typical
// of receive-only or programmatic inboxes.
const isReceiveOnlyDomain = async (domain) => {
  const records = await withTimeout(
    dns.promises.resolveTxt(domain),
    DNS_TIMEOUT_MS
  );
  const spf = records
    .map((chunks) => chunks.join("").trim())
    .filter((r) => /^v=spf1(\s|$)/i.test(r));
  return spf.length === 1 && /^v=spf1\s+-all$/i.test(spf[0]);
};

const emailRiskReasons = async (domain) => {
  const reasons = [];
  if (
    DISPOSABLE_EMAIL_DOMAINS.has(domain) ||
    (constants.SIGNUP_RISKY_EMAIL_DOMAINS || []).includes(domain)
  ) {
    reasons.push("listed_domain");
  }
  try {
    if (await isReceiveOnlyDomain(domain)) reasons.push("receive_only_domain");
  } catch (error) {
    // No TXT records, NXDOMAIN or timeout: no signal either way.
  }
  return reasons;
};

const signupRateLimit = (req, res, next) => {
  if (getMode() === "off") return next();
  const route = rateLimiter.signupRouteOf(req);
  if (rateLimiter.isInternalIp(rateLimiter.trustedClientIp(req))) {
    recordSignupEvent("internal_address", route);
  }
  // Counted when the connection closes, so that blocked sign-ups and callers
  // that hang up early are included.
  res.once("close", () =>
    recordSignupEvent("signup_attempt", route, {
      peak: req.rateLimit && req.rateLimit.used,
    }),
  );
  return rateLimiter.signup(req, res, next);
};

// A 400 is a rejected token; anything else (timeout, network, config) is an
// error reaching hCaptcha.
const captchaEvent = (error) => {
  if (!error) return "captcha_passed";
  const status = error.statusCode || error.status;
  return status === 400 ? "captcha_failed" : "captcha_error";
};

const signupCaptcha = (req, res, next) => {
  const mode = getMode();
  if (mode === "off") return next();
  const token = req.body && req.body.captchaToken;

  if (mode === "enforce") {
    if (token || constants.SIGNUP_CAPTCHA_REQUIRED) {
      return captchaMiddleware.verify(req, res, (error) => {
        report(token ? captchaEvent(error) : "captcha_missing", req);
        return error ? next(error) : next();
      });
    }
    report("captcha_missing", req);
    return next();
  }

  // monitor: record the outcome, never block.
  if (!token) {
    report("captcha_missing", req);
    return next();
  }
  // verify() always settles (its hCaptcha call has a deadline); continue
  // exactly once whatever it reports.
  let continued = false;
  return captchaMiddleware.verify(req, res, (error) => {
    if (continued) return;
    continued = true;
    report(captchaEvent(error), req);
    next();
  });
};

// Flags only: the sign-up continues straight away and the check runs after.
const signupEmailRisk = (req, res, next) => {
  if (getMode() === "off") return next();
  const domain = emailDomainOf(req.body && req.body.email);
  next();
  if (!domain) return;
  setImmediate(async () => {
    try {
      const reasons = await emailRiskReasons(domain);
      if (reasons.length) report("risky_email_domain", req, { domain, reasons });
    } catch (error) {
      logger.warn(`email risk check failed for ${domain}: ${error.message}`);
    }
  });
};

// The full chain, in order, for a sign-up route.
const signupProtection = [signupRateLimit, signupCaptcha, signupEmailRisk];

module.exports = {
  signupProtection,
  signupRateLimit,
  signupCaptcha,
  signupEmailRisk,
  emailRiskReasons,
  emailDomainOf,
  isReceiveOnlyDomain,
  DISPOSABLE_EMAIL_DOMAINS,
};
