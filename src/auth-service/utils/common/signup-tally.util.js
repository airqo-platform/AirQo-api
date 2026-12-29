const moment = require("moment-timezone");
const log4js = require("log4js");
const constants = require("@config/constants");
const SignupTallyModel = require("@models/SignupTally");

const logger = log4js.getLogger(`${constants.ENVIRONMENT} -- signup-tally-util`);

const TENANT = "airqo";
const DAYS = 7;
const MAX_DOMAINS = 10;
const MAX_DETAIL = 253; // The longest a domain name can be.

// Adds one to today's count for an event. Never throws, so that a sign-up can't
// fail because of it.
const recordSignupEvent = async (event, detail = "", { peak } = {}) => {
  try {
    const day = moment.utc().startOf("day");
    const key = String(detail).slice(0, MAX_DETAIL);
    await SignupTallyModel(TENANT).updateOne(
      { _id: `${day.format("YYYY-MM-DD")}|${event}|${key}` },
      {
        $setOnInsert: { day: day.toDate(), event, detail: key },
        $inc: { count: 1 },
        ...(Number.isFinite(peak) && { $max: { peak } }),
      },
      { upsert: true },
    );
  } catch (error) {
    logger.warn(`sign-up event ${event} not counted: ${error.message}`);
  }
};

// The last seven full days (UTC) as lines for the weekly Slack summary, or ""
// if there were no sign-ups.
const summariseSignups = async (tenant = TENANT) => {
  const today = moment.utc().startOf("day");
  const rows = await SignupTallyModel(tenant).aggregate([
    {
      $match: {
        day: {
          $gte: today.clone().subtract(DAYS, "days").toDate(),
          $lt: today.toDate(),
        },
      },
    },
    {
      $group: {
        _id: { event: "$event", detail: "$detail" },
        count: { $sum: "$count" },
        peak: { $max: "$peak" },
      },
    },
    { $sort: { count: -1, _id: 1 } },
  ]);

  const of = (event) => rows.filter((row) => row._id.event === event);
  const total = (event) => of(event).reduce((sum, row) => sum + row.count, 0);
  const attempts = of("signup_attempt");
  if (attempts.length === 0) return "";

  const enforced = constants.SIGNUP_PROTECTION_MODE === "enforce";
  const limit = `${constants.SIGNUP_RATE_LIMIT_MAX} per ${constants.SIGNUP_RATE_LIMIT_WINDOW_MINUTES} min`;
  const peak = Math.max(0, ...attempts.map((row) => row.peak || 0));
  const domains = of("risky_email_domain");
  const listed = domains
    .slice(0, MAX_DOMAINS)
    .map((row) => `${row._id.detail} ${row.count}x`);
  if (domains.length > MAX_DOMAINS) {
    listed.push(`and ${domains.length - MAX_DOMAINS} more`);
  }

  return [
    `Sign-ups in the last ${DAYS} days: ${total("signup_attempt")} attempt(s) ` +
      `(${attempts.map((row) => `${row._id.detail} ${row.count}`).join(", ")})`,
    `• Over the limit of ${limit}: ${total("rate_limit_exceeded")} ` +
      `(${enforced ? "blocked" : "not blocked, monitoring only"}); most from one address: ${peak}`,
    `• From an internal address, so not limited: ${total("internal_address")}`,
    `• Captcha: ${total("captcha_passed")} passed, ${total("captcha_failed")} failed, ` +
      `${total("captcha_missing")} not sent, ${total("captcha_error")} not checked`,
    ...(listed.length ? [`• Risky email domains: ${listed.join(", ")}`] : []),
  ].join("\n");
};

module.exports = { recordSignupEvent, summariseSignups };
