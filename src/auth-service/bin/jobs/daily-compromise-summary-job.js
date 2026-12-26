require("module-alias/register");
const constants = require("@config/constants");
const log4js = require("log4js");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- /bin/jobs/daily-compromise-summary-job -- ops-alerts`,
);
const cron = require("node-cron");
const CompromisedTokenLogModel = require("@models/CompromisedTokenLog");
const UserModel = require("@models/User"); // Import UserModel
const EmailLogModel = require("@models/EmailLog");
const { mailer } = require("@utils/common");
const moment = require("moment-timezone");
const { logObject, logText } = require("@utils/shared");
const { acquireCronLock } = require("@utils/common/cron-lock.util");

const TIMEZONE = constants.TIMEZONE || "Africa/Kampala";
const JOB_NAME = "daily-compromise-summary-job";
// Runs daily so that a first compromise is reported promptly; the mailer then
// allows each owner one summary a week, and what happens in between waits here.
const JOB_SCHEDULE = "0 8 * * *"; // At 8:00 AM every day
const LOOKBACK_DAYS = 10; // Longer than the mailer's 7-day cooldown

// IDs of the events in each owner's last summary. The mailer's log keeps them,
// so they are known to be sent even if marking them processed failed.
const listAlreadySentIds = async (emails, tenant) => {
  const logs = await EmailLogModel(tenant)
    .find({
      email: { $in: emails.map((email) => email.toLowerCase().trim()) },
      emailType: "sendCompromiseSummary",
    })
    .select("metadata.compromiseDetails._id")
    .lean();
  return new Set(
    logs.flatMap((log) =>
      ((log.metadata && log.metadata.compromiseDetails) || []).map((event) =>
        String(event._id),
      ),
    ),
  );
};

const generateAndSendSummaries = async (tenant = "airqo") => {
  try {
    if (constants.ENVIRONMENT !== "PRODUCTION ENVIRONMENT") {
      return;
    }

    const gotLock = await acquireCronLock(tenant, JOB_NAME);
    if (!gotLock) return;

    const since = moment().subtract(LOOKBACK_DAYS, "days").toDate();

    const compromises = await CompromisedTokenLogModel(tenant).aggregate([
      { $match: { timestamp: { $gte: since }, processed: false } },
      {
        $group: {
          _id: "$email",
          compromises: {
            $push: {
              _id: "$_id", // Include the _id of the individual log entry
              ip: "$ip",
              tokenSuffix: "$tokenSuffix",
              timestamp: "$timestamp",
            },
          },
          count: { $sum: 1 },
        },
      },
    ]);

    if (compromises.length === 0) {
      logText(`No new token compromises to report for ${tenant}.`);
      return;
    }

    const compromisedEmails = compromises.map((summary) => summary._id);
    const users = await UserModel(tenant)
      .find({ email: { $in: compromisedEmails } })
      .select("email firstName lastName")
      .lean();
    const userMap = new Map(users.map((user) => [user.email, user]));

    logText(
      `Found ${compromises.length} users with token compromises to notify.`,
    );

    const alreadySentIds = await listAlreadySentIds(compromisedEmails, tenant);
    const successfullyProcessedLogIds = [];
    let failures = 0;

    for (const summary of compromises) {
      const email = summary._id;
      const compromiseDetails = [];
      for (const event of summary.compromises) {
        if (alreadySentIds.has(String(event._id))) {
          successfullyProcessedLogIds.push(event._id);
        } else {
          compromiseDetails.push(event);
        }
      }
      const count = compromiseDetails.length;
      if (count === 0) continue;
      const user = userMap.get(email) || {}; // Get user details, default to empty object if not found

      try {
        const mailerResult = await mailer.sendCompromiseSummary({
          email,
          compromiseDetails,
          count,
          firstName: user.firstName, // Pass firstName
          lastName: user.lastName, // Pass lastName
          tenant: tenant, // Pass tenant inside params
        });

        const { blockedByCooldown, blocked } =
          (mailerResult && mailerResult.data) || {};
        if (blockedByCooldown || blocked) {
          logText(`${email} already had a summary this week; kept for the next.`);
        } else if (mailerResult && mailerResult.success) {
          logText(`Compromise summary email sent to ${email}.`);
          // Collect the _id of each individual log entry that was part of this successful summary
          compromiseDetails.forEach((log) =>
            successfullyProcessedLogIds.push(log._id),
          );
        } else {
          failures += 1;
          logger.warn(
            `Failed to send compromise summary to ${email}: ${
              (mailerResult && mailerResult.message) || "Unknown mailer error"
            }`,
          );
        }
      } catch (error) {
        failures += 1;
        logger.warn(
          `Failed to send compromise summary to ${email} (exception caught): ${error.message}`,
        );
      }
    }

    // One total per run: errors are forwarded to Slack.
    if (failures > 0) {
      logger.error(
        `${failures} compromise summary email(s) failed; they are retried tomorrow. Details are in the app log.`,
      );
    }

    // Mark processed logs
    if (successfullyProcessedLogIds.length > 0) {
      await CompromisedTokenLogModel(tenant).updateMany(
        { _id: { $in: successfullyProcessedLogIds } },
        { $set: { processed: true } },
      );
      logText(
        `Marked ${successfullyProcessedLogIds.length} compromise logs as processed.`,
      );
    } else {
      logText("No compromise logs were successfully processed and marked.");
    }

    logText("Finished processing daily compromise summaries.");
  } catch (error) {
    logger.error(
      `An error occurred during the daily compromise summary job: ${error.message}`,
    );
  }
};

const job = cron.schedule(
  JOB_SCHEDULE,
  async () => {
    try {
      await generateAndSendSummaries("airqo");
    } catch (error) {
      logger.error(
        `Error running daily compromise summary job: ${error.message}`,
      );
    }
  },
  {
    scheduled: true,
    timezone: TIMEZONE,
  },
);

if (constants.ENVIRONMENT === "PRODUCTION ENVIRONMENT") {
  job.start();
}

module.exports = {
  generateAndSendSummaries,
};
