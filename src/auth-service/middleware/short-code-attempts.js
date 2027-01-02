// Limits attempts at the short numeric codes sent by email. They are entered
// without signing in, so only an email sent with the code says whose it is.
const httpStatus = require("http-status");
const log4js = require("log4js");
const constants = require("@config/constants");
const { HttpError } = require("@utils/shared");
const { dbRateLimiter } = require("@utils/common/email-rate-limit.util");
const {
  opsAlertDeduplicator,
} = require("@utils/common/ops-alert-dedup.util");
const { isInternalIp, trustedClientIp } = require("@middleware/rate-limiter");

const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- short-code-attempts`,
);

const HOUR_MS = 60 * 60 * 1000;
// Attempts per hour. Those without an email share one count, which holds even
// if the address changes.
const PER_EMAIL = { limit: 10, windowMs: HOUR_MS, failClosed: true };
const PER_ADDRESS = { limit: 20, windowMs: HOUR_MS, failClosed: true };
const FOR_EVERYBODY = { limit: 100, windowMs: HOUR_MS, failClosed: true };

/**
 * The email sent with a code, or null. An endpoint that counts attempts by this
 * email must only accept a code that belongs to it.
 */
const emailOfCode = (req) => {
  const email = req.body && req.body.email;
  return typeof email === "string" && email.trim()
    ? email.trim().toLowerCase()
    : null;
};

/**
 * @param {string} action - what the code is for; each has its own counts
 * @param {(req: object) => any} codeOf - reads the code from the request
 * @param {{ byEmail?: boolean }} options - byEmail: the endpoint checks that the
 * code belongs to the email, if one is sent
 */
const limitShortCodeAttempts = (
  action,
  codeOf,
  { byEmail = false } = {},
) => async (req, res, next) => {
  try {
    const code = codeOf(req);
    if (code === undefined || code === null) return next();
    if (!["string", "number"].includes(typeof code)) {
      return next(
        new HttpError("bad request errors", httpStatus.BAD_REQUEST, {
          message: "the code must be a single value",
        }),
      );
    }
    // Links carry a long random token, which needs no limit.
    if (!/^\d{1,8}$/.test(String(code).trim())) return next();

    // Always the same database: a caller can send any tenant.
    const tenant = constants.DEFAULT_TENANT || "airqo";
    const address = trustedClientIp(req);
    // An internal address can stand for many people.
    const ofAddress = isInternalIp(address)
      ? { allowed: true }
      : await dbRateLimiter(
          tenant,
          String(address),
          `${action}_address`,
          PER_ADDRESS,
        );
    const email = byEmail ? emailOfCode(req) : null;
    // Attempts refused for their address do not use up those of other people.
    const ofCode =
      ofAddress.allowed &&
      (email
        ? await dbRateLimiter(tenant, email, `${action}_email`, PER_EMAIL)
        : await dbRateLimiter(tenant, "everybody", action, FOR_EVERYBODY));
    if (ofCode.allowed) return next();

    if (ofAddress.allowed && !email) {
      const isFirstToday = await opsAlertDeduplicator.shouldAlert(
        `${action}_attempts`,
        { tenant, ttlSeconds: 24 * 60 * 60 },
      );
      if (isFirstToday) {
        logger.error(
          `Unusual number of attempts (${action}): more than ${FOR_EVERYBODY.limit} without an email in an hour. New ones are refused until the next hour.`,
        );
      }
    }
    return next(
      new HttpError("Too Many Requests", httpStatus.TOO_MANY_REQUESTS, {
        message: "Too many attempts. Please try again in an hour.",
      }),
    );
  } catch (error) {
    return next(error);
  }
};

module.exports = { limitShortCodeAttempts, emailOfCode };
