const constants = require("@config/constants");
const log4js = require("log4js");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- /bin/jobs/weekly-slack-summary-job`,
);
const cron = require("node-cron");
const moment = require("moment-timezone");
const slack = require("slack");
const LogThrottleModel = require("@models/LogThrottle");
const NetworkStatusAlertModel = require("@models/NetworkStatusAlert");
const RateLimitEventModel = require("@models/RateLimitEvent");
const SlackAlertTallyModel = require("@models/SlackAlertTally");
const { logText } = require("@utils/shared");

const TIMEZONE = "Africa/Nairobi";
const JOB_NAME = "weekly-slack-summary-job";
const JOB_SCHEDULE = "24 8 * * 1"; // 8:24 AM EAT every Monday
const MAX_ALERTS = 15;
const MAX_CLIENTS = 10;
// Longer than config/slack-alert-gate.js retries a batch (BATCH_RETRY_MS).
const BATCH_KEPT_MS = 7 * 24 * 60 * 60 * 1000;

let currentJobPromise = null;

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

// Each section returns its text, or null when there is nothing to report.

const networkStatusSection = async ({ start, end }) => {
  const filter = { checked_at: { $gte: start, $lt: end } };
  const model = NetworkStatusAlertModel("airqo");
  const overall = await model.getStatistics({ filter });
  if (!overall || !overall.success) throw new Error("no statistics returned");
  const [stats] = overall.data || [];
  if (!stats) return null;

  const percent = (value) => `${(value || 0).toFixed(2)}%`;
  const perNetwork = await model.getStatisticsByNetwork({ filter });
  const networks = ((perNetwork && perNetwork.data) || []).map(
    (n) =>
      `   • ${(n._id || "unknown").toUpperCase()}: avg not transmitting ${percent(n.avg_not_transmitting_percentage)} ` +
      `(max ${percent(n.max_not_transmitting_percentage)}) of ~${Math.round(n.avg_total_monitors || 0)} devices`,
  );
  return [
    "📊 Network status",
    `   Checks: ${stats.totalAlerts} | Warning: ${stats.warningCount} | Critical: ${stats.criticalCount}`,
    `   Avg operational: ${Math.round(stats.avg_operational_count || 0)} | Avg transmitting: ${Math.round(stats.avg_transmitting_count || 0)} | Avg data available: ${Math.round(stats.avg_data_available_count || 0)}`,
    `   Not transmitting: avg ${percent(stats.avg_not_transmitting_percentage)}, max ${percent(stats.max_not_transmitting_percentage)}, min ${percent(stats.min_not_transmitting_percentage)}`,
    ...networks,
  ].join("\n");
};

const rateLimitSection = async ({ start, end }) => {
  const clients = await RateLimitEventModel("airqo").getSummary({ start, end });
  if (!clients || clients.length === 0) return null;
  const sum = (field) => clients.reduce((total, c) => total + c[field], 0);
  return [
    "🚦 Rate limits",
    `   Clients limited: ${clients.length} | Triggers: ${sum("triggeredCount")} | Requests blocked: ${sum("blockedCount")}`,
    ...clients
      .slice(0, MAX_CLIENTS)
      .map(
        (c) =>
          `   • client=${c._id}: triggered ${c.triggeredCount}, blocked ${c.blockedCount}, peak qpm ${c.maxQpm || "n/a"}`,
      ),
  ].join("\n");
};

const repeatedAlertsSection = (alerts) => {
  if (alerts.length === 0) return null;
  const total = alerts.reduce((sum, a) => sum + a.suppressed, 0);
  const more = alerts.length - MAX_ALERTS;
  return [
    `🔁 Repeated alerts: ${alerts.length} alert(s) occurred ${total} more time(s) without being posted here. Full details are in the logs.`,
    ...alerts
      .slice(0, MAX_ALERTS)
      .map(
        (a) =>
          `   • ${a.suppressed}x [${a.level}] ${(a.sample || "").slice(0, 160)} (last: ${a.last_at.toISOString()})`,
      ),
    ...(more > 0 ? [`   • and ${more} more alert(s)`] : []),
  ].join("\n");
};

// Lets one pod send the summary of a given week. Throws, so that nothing is
// sent, if the database can't confirm the claim: two pods reporting the same
// counts would also subtract them twice. (LogThrottleManager lets the job run.)
const claimWeek = async (tenant, week) => {
  const environment = constants.ENVIRONMENT;
  try {
    await LogThrottleModel(tenant).create({
      lock_key: `${environment}:${JOB_NAME}:${week}`,
      logType: JOB_NAME,
      environment,
      last_run_at: new Date(),
    });
    return true;
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
};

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

/**
 * Posts one Slack message a week: network status and rate-limit statistics for
 * the last seven full days (production only), and the alerts that
 * config/slack-alert-gate.js held back as repeats (wherever that posts alerts).
 * Nothing is posted when there is nothing to report. If Slack doesn't accept
 * the message, the alert counts are kept for the next.
 */
const sendWeeklySlackSummary = async (tenant = "airqo") => {
  if (
    !constants.SLACK_TOKEN ||
    !constants.SLACK_CHANNEL ||
    !constants.SLACK_USERNAME
  ) {
    return;
  }
  const endDay = moment.tz(TIMEZONE).startOf("day");
  const startDay = endDay.clone().subtract(7, "days");
  const range = { start: startDay.toDate(), end: endDay.toDate() };
  if (!(await claimWeek(tenant, endDay.format("YYYY-MM-DD")))) return;

  // One section failing must not lose the others.
  const section = async (name, build) => {
    try {
      return await build();
    } catch (error) {
      logger.error(`${JOB_NAME}: could not load ${name}: ${error.message}`);
      return `⚠️ ${name} could not be loaded; see the logs.`;
    }
  };
  let alerts = [];
  const isProduction = constants.ENVIRONMENT === "PRODUCTION ENVIRONMENT";
  const sections = [
    isProduction &&
      (await section("Network status", () => networkStatusSection(range))),
    isProduction &&
      (await section("Rate limits", () => rateLimitSection(range))),
    await section("Repeated alerts", async () => {
      alerts = await SlackAlertTallyModel(tenant)
        .find({ suppressed: { $gt: 0 } })
        .sort({ suppressed: -1 })
        .lean();
      return repeatedAlertsSection(alerts);
    }),
  ].filter(Boolean);
  if (sections.length === 0) return;

  const lastDay = endDay.clone().subtract(1, "day");
  await postToSlack(
    `[${constants.ENVIRONMENT}] Weekly device-registry summary ` +
      `(${startDay.format("YYYY-MM-DD")} to ${lastDay.format("YYYY-MM-DD")})\n\n${sections.join("\n\n")}`,
  );

  if (alerts.length > 0) {
    await SlackAlertTallyModel(tenant).bulkWrite(alerts.flatMap(subtractReported));
  }
};

const jobWrapper = async () => {
  // Left to another pod. A summary already started is finished instead: its
  // week is claimed, and shutdown waits for it (see `stop`).
  if (global.isShuttingDown) return;
  try {
    currentJobPromise = sendWeeklySlackSummary();
    await currentJobPromise;
  } catch (error) {
    logger.error(`${JOB_NAME} failed: ${error.message}`);
  } finally {
    currentJobPromise = null;
  }
};

const cronJobInstance = cron.schedule(JOB_SCHEDULE, jobWrapper, {
  scheduled: true,
  timezone: TIMEZONE,
});

global.cronJobs = global.cronJobs || {};
global.cronJobs[JOB_NAME] = {
  job: cronJobInstance,
  name: JOB_NAME,
  schedule: JOB_SCHEDULE,
  stop: async () => {
    cronJobInstance.stop();
    if (currentJobPromise) await currentJobPromise.catch(() => {});
    delete global.cronJobs[JOB_NAME];
  },
};
logText(`✅ ${JOB_NAME} registered and started (${JOB_SCHEDULE} ${TIMEZONE})`);

module.exports = { JOB_NAME, JOB_SCHEDULE, sendWeeklySlackSummary };
