const constants = require("@config/constants");
const log4js = require("log4js");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- network-status-check-job -- ops-alerts`,
);
const deviceUtil = require("@utils/device.util");
const networkStatusUtil = require("@utils/network-status.util");
const NetworkStatusAlertModel = require("@models/NetworkStatusAlert");
const { getSchedule, LogThrottleManager } = require("@utils/common");
const cron = require("node-cron");
const { logObject, logText } = require("@utils/shared");

const TIMEZONE = constants.TIMEZONE || "Africa/Kampala";
const UPTIME_THRESHOLD = 35;
const CRITICAL_THRESHOLD = 50; // New threshold for critical status

// Job identification. Statistics on these checks are in the weekly Slack
// summary (weekly-slack-summary-job).
const MAIN_JOB_NAME = "network-status-check-job";
const MAIN_JOB_SCHEDULE = getSchedule("37 */2 * * *", constants.ENVIRONMENT); // At minute 37 (or offset) of every 2nd hour (staggered off :30, shared by several other every-2h jobs and the every-hour precompute-activities-job)
let currentMainJobPromise = null;
const MAIN_JOB_LOG_TYPE = "network-status-check";

const logThrottleManager = new LogThrottleManager();

// Runs a best-effort breakdown fetch, returning [] instead of throwing on failure
const fetchBreakdownSafely = async (fetchFn, request, label) => {
  try {
    const result = await fetchFn(request);
    return result && result.success ? result.data : [];
  } catch (error) {
    logger.warn(`Could not fetch ${label} breakdown: ${error.message}`);
    return [];
  }
};

// Posts a critical status to Slack once per outage; the Slack gate counts the
// checks that follow. An outage is identified by the last check that was OK, so
// it lasts until the network is back under UPTIME_THRESHOLD: hovering around
// CRITICAL_THRESHOLD doesn't start a new one.
const alertCritical = async (message) => {
  let alertKey;
  try {
    const lastOk = await NetworkStatusAlertModel("airqo")
      .findOne({ status: "OK", total_deployed_devices: { $gt: 0 } })
      .sort({ checked_at: -1 })
      .select("_id")
      .lean();
    alertKey = `network-outage:${lastOk ? lastOk._id : "none"}`;
  } catch (error) {
    // Without a key, the gate goes by the text of the message.
    logger.info(`Could not look up the last OK check: ${error.message}`);
  }
  if (alertKey) logger.addContext("alertKey", alertKey);
  logger.error(message);
  logger.removeContext("alertKey");
};

const checkNetworkStatus = async () => {
  // Restrict job to run only in production
  if (constants.ENVIRONMENT !== "PRODUCTION ENVIRONMENT") {
    return;
  }

  try {
    // Check if job should stop (for graceful shutdown)
    if (global.isShuttingDown) {
      logText(`${MAIN_JOB_NAME} stopping due to application shutdown`);
      return;
    }

    const request = {
      query: {
        tenant: "airqo",
        status: "deployed",
        isActive: true,
      },
    };

    // Note: getDeviceCountSummary uses a filter for { status: "deployed", isActive: true },
    // so total_monitors accurately represents the total number of deployed devices.
    const responseFromGetDeviceCountSummary = await deviceUtil.getDeviceCountSummary(
      request,
    );

    if (!responseFromGetDeviceCountSummary.success) {
      logger.error(
        `Unable to get device count summary: ${responseFromGetDeviceCountSummary.message}`,
      );
      return;
    }

    const deviceSummary = responseFromGetDeviceCountSummary.data;

    const {
      total_monitors,
      operational,
      transmitting,
      data_available,
      not_transmitting,
    } = deviceSummary;

    const totalDeployedDevices = total_monitors;
    const notTransmittingDevicesCount = not_transmitting;

    // Fetch per-network and per-cohort breakdowns in parallel
    // (non-blocking — failure of either doesn't affect the main alert)
    const [networkBreakdown, cohortBreakdown] = await Promise.all([
      fetchBreakdownSafely(deviceUtil.getDeviceCountSummaryByNetwork, request, "per-network"),
      fetchBreakdownSafely(deviceUtil.getDeviceCountSummaryByCohort, request, "per-cohort"),
    ]);

    if (totalDeployedDevices === 0) {
      logText("No deployed devices found");
      logger.warn("🙀🙀 No deployed devices found.");

      const alertData = {
        checked_at: new Date(),
        total_deployed_devices: 0,
        operational_count: 0,
        transmitting_count: 0,
        data_available_count: 0,
        not_transmitting_devices_count: 0,
        not_transmitting_percentage: 0,
        status: "OK",
        message: "No deployed devices found",
        threshold_exceeded: false,
        threshold_value: UPTIME_THRESHOLD,
      };

      await networkStatusUtil.createAlert({ alertData, tenant: "airqo" });
      return;
    }

    const notTransmittingPercentage =
      totalDeployedDevices > 0
        ? (notTransmittingDevicesCount / totalDeployedDevices) * 100
        : 0;

    // Check again if we should stop (long-running operations)
    if (global.isShuttingDown) {
      logText(`${MAIN_JOB_NAME} stopping due to application shutdown`);
      return;
    }

    // Determine status based on not-transmitting percentage
    let status = "OK";
    let message = "";
    let thresholdExceeded = false;

    if (notTransmittingPercentage >= CRITICAL_THRESHOLD) {
      status = "CRITICAL";
      message = `🚨🆘 CRITICAL: ${notTransmittingPercentage.toFixed(2)}% of deployed devices are not transmitting (${notTransmittingDevicesCount}/${totalDeployedDevices}) | operational: ${operational}, transmitting: ${transmitting}, data_available: ${data_available}`;
      thresholdExceeded = true;
    } else if (notTransmittingPercentage >= UPTIME_THRESHOLD) {
      status = "WARNING";
      message = `⚠️💔😥 More than ${UPTIME_THRESHOLD}% of deployed devices are not transmitting: ${notTransmittingPercentage.toFixed(2)}% (${notTransmittingDevicesCount}/${totalDeployedDevices}) | operational: ${operational}, transmitting: ${transmitting}, data_available: ${data_available}`;
      thresholdExceeded = true;
    } else {
      status = "OK";
      message = `✅ Network status OK. Operational: ${operational}, Transmitting: ${transmitting}, Data Available: ${data_available}, Not Transmitting: ${notTransmittingDevicesCount}/${totalDeployedDevices} (${notTransmittingPercentage.toFixed(2)}%)`;
    }

    logText(message);
    if (status === "CRITICAL") {
      await alertCritical(message);
    } else {
      logger.info(message);
    }

    // Create alert record in database
    const alertData = {
      checked_at: new Date(),
      total_deployed_devices: totalDeployedDevices,
      operational_count: operational,
      transmitting_count: transmitting,
      data_available_count: data_available,
      not_transmitting_devices_count: notTransmittingDevicesCount,
      not_transmitting_percentage: parseFloat(
        notTransmittingPercentage.toFixed(2),
      ),
      status,
      message,
      threshold_exceeded: notTransmittingPercentage >= UPTIME_THRESHOLD,
      threshold_value: UPTIME_THRESHOLD,
      network_breakdown: networkBreakdown,
      cohort_breakdown: cohortBreakdown,
    };

    const alertResult = await networkStatusUtil.createAlert({
      alertData,
      tenant: "airqo",
    });

    if (alertResult && alertResult.success) {
      logText("Network status alert saved successfully");
    } else {
      logText("Failed to save network status alert");
      logger.error("Failed to save network status alert", alertResult);
    }
  } catch (error) {
    logText(`🐛🐛 Error checking network status: ${error.message}`);
    logger.error(
      `🐛🐛 ${MAIN_JOB_NAME} Error checking network status: ${error.message}`,
    );
    logger.error(`🐛🐛 Stack trace: ${error.stack}`);

    // Still try to save an error alert
    try {
      const errorAlertData = {
        checked_at: new Date(),
        total_deployed_devices: 0,
        not_transmitting_devices_count: 0,
        not_transmitting_percentage: 0,
        status: "CRITICAL",
        message: `Error checking network status: ${error.message}`,
        threshold_exceeded: true,
        threshold_value: UPTIME_THRESHOLD,
      };

      await networkStatusUtil.createAlert({
        alertData: errorAlertData,
        tenant: "airqo",
      });
    } catch (alertError) {
      logger.error(`Failed to save error alert: ${alertError.message}`);
    }
  }
};

// Wrapper functions to handle promises for graceful shutdown
const mainJobWrapper = async () => {
  try {
    const shouldRun = await logThrottleManager.shouldAllowLog(
      MAIN_JOB_LOG_TYPE,
    );
    if (!shouldRun) {
      logText(`Skipping ${MAIN_JOB_NAME} execution to prevent duplicates.`);
      return;
    }
  } catch (error) {
    logger.warn(
      `Distributed lock check failed for ${MAIN_JOB_NAME}: ${error.message}. Proceeding with execution.`,
    );
  }

  currentMainJobPromise = checkNetworkStatus();
  try {
    await currentMainJobPromise;
  } catch (error) {
    logger.error(
      `🐛🐛 Error during ${MAIN_JOB_NAME} execution: ${error.message}`,
    );
  } finally {
    currentMainJobPromise = null;
  }
};

// Create and start the cron job
const startNetworkStatusJobs = () => {
  try {
    const mainJobInstance = cron.schedule(MAIN_JOB_SCHEDULE, mainJobWrapper, {
      scheduled: true,
      timezone: TIMEZONE,
    });

    // Initialize global cronJobs if it doesn't exist
    if (!global.cronJobs) {
      global.cronJobs = {};
    }

    global.cronJobs[MAIN_JOB_NAME] = {
      job: mainJobInstance,
      name: MAIN_JOB_NAME,
      schedule: MAIN_JOB_SCHEDULE,
      stop: async () => {
        logText(`🛑 Stopping ${MAIN_JOB_NAME}...`);

        try {
          // Stop the cron schedule
          mainJobInstance.stop();
          logText(`📅 ${MAIN_JOB_NAME} schedule stopped`);

          // Wait for current execution to finish if running
          if (currentMainJobPromise) {
            logText(
              `⏳ Waiting for current ${MAIN_JOB_NAME} execution to finish...`,
            );
            await currentMainJobPromise;
            logText(`✅ Current ${MAIN_JOB_NAME} execution completed`);
          }

          // Remove from global registry
          delete global.cronJobs[MAIN_JOB_NAME];
        } catch (error) {
          logger.error(`❌ Error stopping ${MAIN_JOB_NAME}: ${error.message}`);
        }
      },
    };

    logText(
      `✅ ${MAIN_JOB_NAME} registered and started (${MAIN_JOB_SCHEDULE})`,
    );
    logText("Network status job is now running.....");

    return {
      mainJob: global.cronJobs[MAIN_JOB_NAME],
    };
  } catch (error) {
    logger.error(`❌ Failed to start network status jobs: ${error.message}`);
    throw error;
  }
};

// Graceful shutdown handlers for these specific jobs
const handleShutdown = async (signal) => {
  logText(`📨 Network status jobs received ${signal} signal`);

  if (global.cronJobs && global.cronJobs[MAIN_JOB_NAME]) {
    await global.cronJobs[MAIN_JOB_NAME].stop();
  }

  logText(`👋 Network status jobs shutdown complete`);
};

// Register shutdown handlers if not already done globally
if (!global.jobShutdownHandlersRegistered) {
  process.on("SIGINT", () => handleShutdown("SIGINT"));
  process.on("SIGTERM", () => handleShutdown("SIGTERM"));
  global.jobShutdownHandlersRegistered = true;
}

// Handle uncaught exceptions in this job
process.on("uncaughtException", (error) => {
  logger.error(
    `💥 Uncaught Exception in network status jobs: ${error.message}`,
  );
  logger.error(`Stack: ${error.stack}`);
});

process.on("unhandledRejection", (reason, promise) => {
  logger.error(
    `🚫 Unhandled Rejection in network status jobs at:`,
    promise,
    "reason:",
    reason,
  );
});

try {
  startNetworkStatusJobs();
  logText(`🎉 Network status jobs initialization complete`);
} catch (error) {
  logger.error(`💥 Failed to initialize network status jobs: ${error.message}`);
  process.exit(1);
}

// Export for testing or manual control
module.exports = {
  MAIN_JOB_NAME,
  MAIN_JOB_SCHEDULE,
  startNetworkStatusJobs,
  checkNetworkStatus,
  stopJobs: async () => {
    if (global.cronJobs && global.cronJobs[MAIN_JOB_NAME]) {
      await global.cronJobs[MAIN_JOB_NAME].stop();
    }
  },
};
