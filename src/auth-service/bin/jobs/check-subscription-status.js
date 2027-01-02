// @utils/subscriptionUtils.js
const { paddleClient, isPaddleConfigured } = require("@config/paddle");
const { endSubscription } = require("@utils/transaction.util");
const UserModel = require("@models/User");
const constants = require("@config/constants");
const log4js = require("log4js");
const { mailer, stringify } = require("@utils/common");
const httpStatus = require("http-status");
const cron = require("node-cron");
const { acquireCronLock } = require("@utils/common/cron-lock.util");

const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- bin/jobs/check-subscription-status -- ops-alerts`,
);

const checkSubscriptionStatuses = async () => {
  if (!isPaddleConfigured) {
    logger.warn("Paddle not configured — skipping subscription status check job");
    return;
  }

  const gotLock = await acquireCronLock("airqo", jobName);
  if (!gotLock) return;

  try {
    const batchSize = 100;
    // Handled users stop matching the query, so continue after the last one
    // instead of skipping a number of them.
    let lastId = null;

    while (true) {
      // Find users with a subscription that has not ended
      const users = await UserModel("airqo")
        .find({
          subscriptionStatus: {
            $in: ["active", "trialing", "past_due", "paused"],
          },
          currentSubscriptionId: { $nin: [null, ""] },
          isActive: true,
          ...(lastId && { _id: { $gt: lastId } }),
        })
        .sort({ _id: 1 })
        .limit(batchSize)
        .select("_id email firstName lastName currentSubscriptionId subscriptionStatus")
        .lean();

      if (users.length === 0) break;

      for (const user of users) {
        try {
          // Fetch subscription status from Paddle
          const subscriptionStatus = await paddleClient.subscriptions.get(
            user.currentSubscriptionId,
          );

          if (["canceled", "cancelled"].includes(subscriptionStatus.status)) {
            await endSubscription(
              user._id,
              user.currentSubscriptionId,
              "airqo",
            );
            continue;
          }

          // Update local user record based on Paddle subscription status
          await UserModel("airqo").findByIdAndUpdate(user._id, {
            $set: {
              subscriptionStatus: subscriptionStatus.status,
              lastSubscriptionCheck: new Date(),
            },
          });

          // Log significant status changes or actions needed
          if (
            subscriptionStatus.status === "past_due" &&
            user.subscriptionStatus !== "past_due"
          ) {
            // Send reminder email or notification
            await mailer.sendSubscriptionReminderEmail({
              email: user.email,
              firstName: user.firstName,
              lastName: user.lastName,
              subscriptionId: user.currentSubscriptionId,
            });
          }
        } catch (error) {
          logger.error(
            `Failed to check subscription for user ${
              user.email
            } --- ${stringify(error)}`,
          );
        }
      }

      lastId = users[users.length - 1]._id;
    }
  } catch (error) {
    logger.error(`Subscription status check error --- ${stringify(error)}`);
  }
};

global.cronJobs = global.cronJobs || {};
const schedule = "0 1 * * *"; // every day at 1 AM
const jobName = "subscription-status-check-job";
global.cronJobs[jobName] = cron.schedule(schedule, checkSubscriptionStatuses, {
  scheduled: true,
  timezone: "Africa/Nairobi",
});

module.exports = { checkSubscriptionStatuses };
