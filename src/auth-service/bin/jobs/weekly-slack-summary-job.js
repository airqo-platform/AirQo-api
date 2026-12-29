require("module-alias/register");
const cron = require("node-cron");
const log4js = require("log4js");
const slack = require("slack");
const constants = require("@config/constants");
const SlackAlertTallyModel = require("@models/SlackAlertTally");
const { acquireCronLock } = require("@utils/common/cron-lock.util");
const { summariseSignups } = require("@utils/common/signup-tally.util");
const {
  summariseAccountUpdates,
} = require("@utils/common/account-update-tally.util");

const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- /bin/jobs/weekly-slack-summary-job`,
);

const TIMEZONE = constants.TIMEZONE || "Africa/Kampala";
const JOB_NAME = "weekly-slack-summary-job";
const JOB_SCHEDULE = "0 8 * * 1"; // 8:00 AM every Monday
const MAX_LISTED = 15;
// Longer than config/slack-alert-gate.js retries a batch (BATCH_RETRY_MS).
const BATCH_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

// Posted directly rather than through a logger, which can't tell whether Slack
// accepted the message.
const postToSlack = (text) =>
  new Promise((resolve, reject) => {
    slack.chat.postMessage(
      {
        token: constants.SLACK_TOKEN,
        channel: constants.SLACK_CHANNEL,
        username: constants.SLACK_USERNAME,
        text,
      },
      (error) => (error ? reject(error) : resolve()),
    );
  });

// Subtracts what was reported, so occurrences counted meanwhile are kept, and
// drops the batch IDs of pods long gone, unless replaced since they were read.
const subtractReported = ({ _id, suppressed, batches }) => [
  {
    updateOne: {
      filter: { _id, suppressed: { $gte: suppressed } },
      update: { $inc: { suppressed: -suppressed } },
    },
  },
  ...Object.entries(batches || {})
    .filter(([, batch]) => Date.now() - batch.at > BATCH_KEPT_MS)
    .map(([gateId, { id }]) => ({
      updateOne: {
        filter: { _id, [`batches.${gateId}.id`]: id },
        update: { $unset: { [`batches.${gateId}`]: 1 } },
      },
    })),
];

// Moves records from the first version over to the current expiry rule: its
// index expired unreported counts, and it left the count out when it was zero.
const upgradeTallies = async (model) => {
  try {
    await model.collection.dropIndex("last_at_1");
  } catch (error) {
    if (![26, 27].includes(error.code)) {
      // Anything but "no such collection" or "no such index".
      logger.warn(`${JOB_NAME}: old index not dropped: ${error.message}`);
    }
  }
  await model.updateMany(
    { suppressed: { $exists: false } },
    { $set: { suppressed: 0 } },
  );
};

const describeAlerts = (alerts) => {
  const total = alerts.reduce((sum, a) => sum + a.suppressed, 0);
  const lines = alerts
    .slice(0, MAX_LISTED)
    .map(
      (a) =>
        `• ${a.suppressed}x [${a.level}] ${(a.sample || "").slice(0, 160)} (last: ${a.last_at.toISOString()})`,
    );
  if (alerts.length > MAX_LISTED) {
    lines.push(`• and ${alerts.length - MAX_LISTED} more alert(s)`);
  }
  return (
    `Weekly auth-service alert summary: ${alerts.length} alert(s) occurred ` +
    `${total} more time(s) without being posted here. Full details are in the logs.\n${lines.join("\n")}`
  );
};

// The rest of the summary is sent even if one part can't be made.
const partOrNothing = async (name, summarise, tenant) => {
  try {
    return await summarise(tenant);
  } catch (error) {
    logger.warn(`${JOB_NAME}: no ${name} summary: ${error.message}`);
    return "";
  }
};

// Posts one Slack message with statistics on sign-ups, on account updates sent
// without a token or for someone else, and on the alerts that
// were repeated, and so held back by config/slack-alert-gate.js, since the last
// summary. If Slack doesn't accept it, the alert counts are kept for the next
// one. Nothing is posted when there is nothing to report.
const sendWeeklySlackSummary = async (tenant = "airqo") => {
  try {
    if (
      !constants.SLACK_TOKEN ||
      !constants.SLACK_CHANNEL ||
      !constants.SLACK_USERNAME
    ) {
      return;
    }
    if (!(await acquireCronLock(tenant, JOB_NAME))) return;
    const model = SlackAlertTallyModel(tenant);
    await upgradeTallies(model);
    const alerts = await model
      .find({ suppressed: { $gt: 0 } })
      .sort({ suppressed: -1 })
      .lean();
    const signups = await partOrNothing("sign-up", summariseSignups, tenant);
    const accountUpdates = await partOrNothing(
      "account update",
      summariseAccountUpdates,
      tenant,
    );
    const sections = [
      ...(alerts.length ? [describeAlerts(alerts)] : []),
      ...(signups ? [signups] : []),
      ...(accountUpdates ? [accountUpdates] : []),
    ];
    if (sections.length === 0) return;
    await postToSlack(`[${constants.ENVIRONMENT}] ${sections.join("\n\n")}`);
    if (alerts.length === 0) return;

    await model.bulkWrite(alerts.flatMap(subtractReported));
  } catch (error) {
    logger.error(`${JOB_NAME} failed: ${error.message}`);
  }
};

global.cronJobs = global.cronJobs || {};
global.cronJobs[JOB_NAME] = cron.schedule(
  JOB_SCHEDULE,
  () => sendWeeklySlackSummary("airqo"),
  { scheduled: true, timezone: TIMEZONE },
);

module.exports = { sendWeeklySlackSummary };
