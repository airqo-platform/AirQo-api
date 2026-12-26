require("module-alias/register");
const cron = require("node-cron");
const log4js = require("log4js");
const slack = require("slack");
const constants = require("@config/constants");
const SlackAlertTallyModel = require("@models/SlackAlertTally");
const { acquireCronLock } = require("@utils/common/cron-lock.util");

const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- /bin/jobs/weekly-slack-summary-job`,
);

const TIMEZONE = constants.TIMEZONE || "Africa/Kampala";
const JOB_NAME = "weekly-slack-summary-job";
const JOB_SCHEDULE = "0 8 * * 1"; // 8:00 AM every Monday
const MAX_LISTED = 15;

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

// Posts one Slack message with statistics on the alerts that were repeated,
// and so held back by config/slack-alert-gate.js, since the last summary. If
// Slack doesn't accept it, the counts are kept for the next one.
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
    const alerts = await SlackAlertTallyModel(tenant)
      .find({ suppressed: { $gt: 0 } })
      .select("-recent_batches")
      .sort({ suppressed: -1 })
      .lean();
    if (alerts.length === 0) return;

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
    await postToSlack(
      `[${constants.ENVIRONMENT}] Weekly auth-service alert summary: ${alerts.length} alert(s) occurred ` +
        `${total} more time(s) without being posted here. Full details are in the logs.\n${lines.join("\n")}`,
    );

    // Subtract what was reported, so occurrences counted meanwhile are kept.
    await SlackAlertTallyModel(tenant).bulkWrite(
      alerts.map((a) => ({
        updateOne: {
          filter: { _id: a._id },
          update: { $inc: { suppressed: -a.suppressed } },
        },
      })),
    );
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
