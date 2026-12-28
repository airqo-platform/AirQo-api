const crypto = require("crypto");
const log4js = require("log4js");
const constants = require("@config/constants");
const RateLimitCounterModel = require("@models/RateLimitCounter");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- email-rate-limit-util`,
);

const MINUTE_MS = 60 * 1000;

/**
 * How many times each action is allowed per email in one window.
 * failClosed: refuse (rather than allow) when the counter can't be read.
 */
const EMAIL_RATE_LIMITS = Object.freeze({
  // Sign-ups: leaves room to correct a mistake and submit again.
  MOBILE_REGISTRATION: { limit: 3, windowMs: MINUTE_MS },
  WEB_REGISTRATION: { limit: 3, windowMs: MINUTE_MS },
  ADMIN_REGISTRATION: { limit: 3, windowMs: MINUTE_MS },
  // Confirmation emails: earlier links and codes stay valid until they expire.
  MOBILE_VERIFICATION_REMINDER: { limit: 3, windowMs: 15 * MINUTE_MS },
  WEB_VERIFICATION_REMINDER: { limit: 3, windowMs: 15 * MINUTE_MS },
  // Mobile codes are short, so attempts are capped; failed ones count too.
  MOBILE_EMAIL_VERIFY_ATTEMPT: {
    limit: 5,
    windowMs: 10 * MINUTE_MS,
    failClosed: true,
  },
});

/**
 * Counts one use of an action for an email and says whether it is allowed.
 * Shared by all pods through MongoDB.
 *
 * @returns {Promise<{ allowed: boolean, remainingMs: number }>} remainingMs is
 * the time until the next window when refused, otherwise 0.
 */
const dbRateLimiter = async (
  tenant,
  email,
  action,
  { limit, windowMs, failClosed = false },
) => {
  try {
    const now = Date.now();
    const window = Math.floor(now / windowMs);
    const windowEndsAt = (window + 1) * windowMs;
    // Hashed so the collection holds no email addresses.
    const emailHash = crypto
      .createHash("sha256")
      .update(email.toLowerCase().trim())
      .digest("hex");

    const count = () =>
      RateLimitCounterModel(tenant)
        .findOneAndUpdate(
          { _id: `${action}:${emailHash}:${window}` },
          {
            $inc: { count: 1 },
            $setOnInsert: { expiresAt: new Date(windowEndsAt) },
          },
          { upsert: true, new: true, setDefaultsOnInsert: false },
        )
        .lean();

    let counter;
    try {
      counter = await count();
    } catch (error) {
      // Two first requests can race to insert; the loser counts on retry.
      if (error.code !== 11000) throw error;
      counter = await count();
    }

    return counter.count <= limit
      ? { allowed: true, remainingMs: 0 }
      : { allowed: false, remainingMs: Math.max(0, windowEndsAt - now) };
  } catch (error) {
    logger.warn(
      `${action} limit could not be checked, ${
        failClosed ? "refusing" : "allowing"
      } the request: ${error.message}`,
    );
    return failClosed
      ? { allowed: false, remainingMs: windowMs }
      : { allowed: true, remainingMs: 0 };
  }
};

module.exports = { dbRateLimiter, EMAIL_RATE_LIMITS };
