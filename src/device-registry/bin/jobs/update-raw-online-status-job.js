const constants = require("@config/constants");
const log4js = require("log4js");
const createDeviceUtil = require("@utils/device.util");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- /bin/jobs/update-raw-online-status-job`,
);
const DeviceModel = require("@models/Device");
const DeviceUptimeModel = require("@models/DeviceUptime");
const SiteModel = require("@models/Site");
const createFeedUtil = require("@utils/feed.util");
const { getNetworkAdapter } = require("@utils/network.util");
const isEmpty = require("is-empty");
const { logObject, logText } = require("@utils/shared");
const cron = require("node-cron");
const moment = require("moment-timezone");
const {
  getUptimeAccuracyUpdateObject,
  LogThrottleManager,
} = require("@utils/common");

// Constants
const TIMEZONE = moment.tz.guess();
const RAW_INACTIVE_THRESHOLD = 2 * 60 * 60 * 1000; // 2 hours in milliseconds
const MAX_CLOCK_SKEW_MS = 5 * 60 * 1000; // 5 minutes grace period for future feed timestamps
const BATCH_SIZE = 50; // Reduced for better yielding
const MAX_EXECUTION_TIME = 10 * 60 * 1000; // 10 minutes max execution
const YIELD_INTERVAL = 5; // Yield every 5 operations
// How long to skip re-polling a channel after it 404s (deleted upstream)
// before trying again — bounds both wasted requests and repeat alerts to
// once a day per device while still auto-healing if the channel returns.
const CHANNEL_NOT_FOUND_RECHECK_MS = 24 * 60 * 60 * 1000;

const JOB_NAME = "update-raw-online-status-job";
const JOB_SCHEDULE = "35 * * * *"; // At minute 35 of every hour

// Every replica schedules this job; the first to claim the run executes it and
// the others skip. The claim is time-based rather than released at the end, so
// a replica whose clock lags cannot rerun a job that already finished. It is
// well below the hourly schedule, so it never blocks the next run.
const RUN_CLAIM_TYPE = "UPDATE_RAW_ONLINE_STATUS_JOB";
const RUN_CLAIM_COOLDOWN_MINUTES = 30;

// Statuses for which the primary `isOnline` field should be updated by this job
const STATUSES_FOR_PRIMARY_UPDATE = constants.VALID_DEVICE_STATUSES.filter(
  (status) => status !== "deployed",
);

// Non-blocking job processor class
class NonBlockingJobProcessor {
  constructor(jobName) {
    this.jobName = jobName;
    this.startTime = null;
    this.isRunning = false;
    this.shouldStop = false;
    this.operationCount = 0;
  }

  start() {
    if (global.jobMetrics) {
      global.jobMetrics.startJob(this.jobName);
    }
    this.startTime = Date.now();
    this.isRunning = true;
    this.shouldStop = false;
    this.operationCount = 0;
  }

  end() {
    if (global.jobMetrics) {
      global.jobMetrics.endJob(this.jobName);
    }
    this.isRunning = false;
    this.shouldStop = false;
  }

  shouldStopExecution() {
    if (global.isShuttingDown) {
      logText(`${this.jobName} stopping due to application shutdown`);
      return true;
    }

    if (this.startTime && Date.now() - this.startTime > MAX_EXECUTION_TIME) {
      logger.warn(
        `${this.jobName} stopping due to timeout (${MAX_EXECUTION_TIME}ms)`,
      );
      return true;
    }

    return this.shouldStop;
  }

  async yieldControl() {
    return new Promise((resolve) => {
      setImmediate(resolve);
    });
  }

  async processWithYielding(operation) {
    this.operationCount++;

    if (this.operationCount % YIELD_INTERVAL === 0) {
      await this.yieldControl();

      if (this.shouldStopExecution()) {
        throw new Error(`${this.jobName} stopped execution`);
      }
    }

    return await operation();
  }

  async processBatch(items, processingFunction) {
    const results = [];
    const errors = [];

    for (let i = 0; i < items.length; i++) {
      try {
        if (this.shouldStopExecution()) {
          logText(
            `${this.jobName} batch processing stopped at item ${i}/${items.length}`,
          );
          break;
        }

        const result = await this.processWithYielding(async () => {
          return await processingFunction(items[i], i);
        });

        results.push(result);
      } catch (error) {
        if (error.message.includes("stopped execution")) {
          break;
        }
        logger.error(
          `${this.jobName} error processing item ${i}: ${error.message}`,
        );
        errors.push({ index: i, error: error.message });
      }
    }

    return { results, errors, processed: results.length };
  }

  getStats() {
    return {
      jobName: this.jobName,
      isRunning: this.isRunning,
      operationCount: this.operationCount,
      executionTime: this.startTime ? Date.now() - this.startTime : 0,
      shouldStop: this.shouldStop,
    };
  }
}

const isDeviceRawActive = (lastFeedTime) => {
  if (!lastFeedTime) {
    return false;
  }
  const timeDiff = new Date().getTime() - new Date(lastFeedTime).getTime();
  // A negative diff beyond clock-skew tolerance means lastFeedTime is
  // future-dated (bad device clock, possibly already persisted from before
  // isValidFeedTimestamp existed) — treat it as not active rather than
  // letting the negative diff satisfy "< threshold" forever.
  if (timeDiff < -MAX_CLOCK_SKEW_MS) {
    return false;
  }
  return timeDiff < RAW_INACTIVE_THRESHOLD;
};

// Classifies a raw feed timestamp for the diagnostic-only dateValidStatus
// field. Returns null when there's nothing to evaluate (caller should leave
// dateValidStatus untouched in that case, rather than overwriting it with a
// stale verdict).
const classifyFeedTimestamp = (timestamp) => {
  if (!timestamp) {
    return null;
  }
  const parsed = new Date(timestamp).getTime();
  if (isNaN(parsed)) {
    return "invalid_format";
  }
  return parsed - Date.now() > MAX_CLOCK_SKEW_MS ? "future_timestamp" : "valid";
};

// Rejects unparseable timestamps and ones further in the future than clock
// skew can explain, so a bad feed/device timestamp never gets persisted as
// lastRawData/lastActive (surfaces downstream as transmissionStatus "Invalid Date").
const isValidFeedTimestamp = (timestamp) => {
  return classifyFeedTimestamp(timestamp) === "valid";
};

const isValidPM25 = (value) => {
  const num = parseFloat(value);
  // Valid if it's a number between 0 and 1000 (practical upper limit)
  return !isNaN(num) && num >= 0 && num <= 1000;
};

// Helper function to determine if a device is considered mobile
const isDeviceActuallyMobile = (device) => {
  // Helper: a device is mobile only if explicitly marked so
  const type = (device?.deployment_type || "").toString().toLowerCase();
  return device?.mobility === true || type === "mobile";
};

const mockNext = (error) => {
  logger.error(`Error passed to mock 'next' function in job: ${error.message}`);
};

const processDeviceBatch = async (devices, processor, uptimeSampleSink) => {
  const CONCURRENCY_LIMIT = 5; // Reduced from 8 to prevent overwhelming ThingSpeak

  // 1. Get device numbers for airqo devices only — ThingSpeak channels only
  // exist for network="airqo". Other networks (airgradient, iqair, etc.) store
  // their manufacturer location/serial ID in device_number but have no ThingSpeak
  // channel, so including them here produces wasted DB look-ups. Decommissioned
  // devices are permanently retired — polling their (possibly deleted) channel
  // serves no purpose.
  const deviceNumbers = devices
    .filter(
      (d) =>
        d.network === "airqo" &&
        d.device_number &&
        d.status !== "decommissioned",
    )
    .map((d) => d.device_number);

  // 2. Fetch all necessary device details in a single query with timeout
  let deviceDetailsMap = new Map();
  if (deviceNumbers.length > 0) {
    try {
      const QUERY_TIMEOUT = 10000; // 10 seconds
      const deviceDetails = await Promise.race([
        DeviceModel("airqo")
          .find({ device_number: { $in: deviceNumbers } })
          .select("device_number readKey")
          .lean(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Device details query timeout")),
            QUERY_TIMEOUT,
          ),
        ),
      ]);

      deviceDetails.forEach((detail) => {
        deviceDetailsMap.set(detail.device_number, detail);
      });
    } catch (error) {
      logger.error(`Error fetching device details for batch: ${error.message}`);
      return 0;
    }
  }

  // 3. Process devices in smaller, concurrent chunks with yielding
  for (let i = 0; i < devices.length; i += CONCURRENCY_LIMIT) {
    if (processor.shouldStopExecution()) {
      logText(`${JOB_NAME} stopping during batch processing`);
      break;
    }

    const chunk = devices.slice(i, i + CONCURRENCY_LIMIT);

    // Pre-fetch site data for the entire chunk to avoid N+1 queries
    const siteIdsInChunk = chunk
      .filter((d) => d.site_id && d.isPrimaryInLocation)
      .map((d) => d.site_id);

    let siteDataMap = new Map();
    if (siteIdsInChunk.length > 0) {
      const sites = await SiteModel("airqo")
        .find({ _id: { $in: siteIdsInChunk } })
        .select("rawOnlineStatus onlineStatusAccuracy")
        .lean();
      sites.forEach((site) => {
        siteDataMap.set(site._id.toString(), site);
      });
    }

    const pm25Updates = [];
    const siteUpdates = [];

    // Process chunk with yielding support
    const batchResult = await processor.processBatch(
      chunk,
      async (device, index) => {
        const result = await processIndividualDevice(
          device,
          deviceDetailsMap,
          siteDataMap,
        );
        if (result) {
          if (result.deviceUpdate) {
            if (result.pm25Update) pm25Updates.push(result.pm25Update);
            if (result.siteUpdates) siteUpdates.push(...result.siteUpdates);
            return result.deviceUpdate;
          }
        }
        return null;
      },
    );

    // Perform bulk write for STATUS updates (no conditional PM2.5 filter)
    const bulkOps = batchResult.results.filter(Boolean);

    // Record each device's just-computed raw online/offline status, keyed by
    // network, into the caller-owned sink (flushed periodically across the
    // whole job run — see updateRawOnlineStatus). This is the ONE place in
    // the codebase that checks every device's live status regardless of
    // network — via ThingSpeak for "airqo" devices, via the network
    // adapter's online_check_via_feed for external manufacturers
    // (AirGradient, IQAir, etc.), and via stale-data fallback otherwise — so
    // it is what makes online-status data (and therefore the leaderboard/
    // verified-partner status) exist for non-AirQo networks at all, not just
    // "airqo". Read back from the already-built bulkOps rather than
    // threading a new field through every return branch above, so the
    // online/offline determination logic itself is untouched — this only
    // observes its output.
    if (constants.ENABLE_ONLINE_STATUS_UPTIME_SAMPLING && uptimeSampleSink) {
      const deviceById = new Map(chunk.map((d) => [String(d._id), d]));
      bulkOps.forEach((op) => {
        const device = deviceById.get(String(op.updateOne.filter._id));
        const rawOnlineStatus = op.updateOne.update?.$set?.rawOnlineStatus;
        if (!device || !device.name || rawOnlineStatus === undefined) {
          return;
        }
        uptimeSampleSink.push({
          created_at: new Date(),
          device_name: device.name,
          network: device.network,
          channel_id: device.device_number || undefined,
          uptime: rawOnlineStatus ? 100 : 0,
          downtime: rawOnlineStatus ? 0 : 100,
          status: rawOnlineStatus ? "online" : "offline",
        });
      });
    }

    if (bulkOps.length > 0) {
      try {
        const BULK_TIMEOUT = 15000; // 15 seconds
        const statusResult = await Promise.race([
          DeviceModel("airqo").bulkWrite(bulkOps, { ordered: false }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("Bulk write timeout")),
              BULK_TIMEOUT,
            ),
          ),
        ]);

        // Log if some updates didn't match
        if (statusResult.matchedCount !== bulkOps.length) {
          logger.warn(
            `Status update: matched ${statusResult.matchedCount}/${bulkOps.length}, ` +
              `modified ${statusResult.modifiedCount}`,
          );
        }
      } catch (error) {
        logger.error(`Bulk write error in batch: ${error.message}`);
        // Continue processing instead of failing completely
      }
    }

    // NEW: Perform bulk write for PM2.5 updates (with conditional filter)
    if (pm25Updates.length > 0) {
      try {
        const BULK_TIMEOUT = 15000;
        const pm25Result = await Promise.race([
          DeviceModel("airqo").bulkWrite(pm25Updates, { ordered: false }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("PM2.5 bulk write timeout")),
              BULK_TIMEOUT,
            ),
          ),
        ]);

        logger.debug(
          `PM2.5 update: matched ${pm25Result.matchedCount}/${pm25Updates.length}, ` +
            `modified ${pm25Result.modifiedCount}`,
        );
      } catch (error) {
        logger.error(`PM2.5 bulk write error: ${error.message}`);
      }
    }

    // Perform site updates for the chunk
    try {
      if (siteUpdates.length > 0) {
        const BULK_TIMEOUT = 15000;
        await Promise.race([
          SiteModel("airqo").bulkWrite(siteUpdates, { ordered: false }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("Site bulk write timeout")),
              BULK_TIMEOUT,
            ),
          ),
        ]);
      }
    } catch (error) {
      logger.error(`Site bulk write error: ${error.message}`);
    }

    // Yield between chunks
    await processor.yieldControl();
  }
};

// Flushes accumulated uptime samples in one insertMany. Non-fatal and
// best-effort by design: a slow/failed insert here never blocks or fails the
// actual device status update above — it only means those samples are
// missing from the uptime leaderboard/verification data. Logged at `warn`,
// not `error`, precisely because it's a known-non-critical write; the
// underlying database health should be judged on the primary status-update
// writes (DeviceModel/SiteModel bulkWrite), not on this one.
const flushUptimeSamples = async (samples) => {
  if (!samples || samples.length === 0) return;
  try {
    const BULK_TIMEOUT = 15000;
    await Promise.race([
      DeviceUptimeModel("airqo").insertMany(samples, { ordered: false }),
      new Promise((_, reject) =>
        setTimeout(
          () => reject(new Error("Uptime sample insert timeout")),
          BULK_TIMEOUT,
        ),
      ),
    ]);
  } catch (error) {
    logger.warn(
      `Uptime sample insert error (${samples.length} sample(s) dropped): ${error.message}`,
    );
  }
};

// Builds the rawOnlineStatus bulk-write op for a site driven by a primary device.
// Returns a single updateOne op object, or null only when the device itself is
// ineligible (missing site_id or isPrimaryInLocation is false).
// When siteDataMap lacks the site entry, buildSiteStatusUpdate still emits a
// site write op for rawOnlineStatus/lastRawData but skips accuracy tracking
// (onlineStatusAccuracy counters) since the current site state is unavailable.
const buildSiteStatusUpdate = (
  device,
  siteDataMap,
  isRawOnline,
  lastFeedTime,
  dateValidStatus = null,
) => {
  if (!device.site_id || !device.isPrimaryInLocation) return null;

  const currentSite = siteDataMap
    ? siteDataMap.get(device.site_id.toString())
    : null;

  if (!currentSite) {
    logger.warn(
      `Site ${device.site_id} not found in prefetch for device ${device.name}; ` +
        `updating rawOnlineStatus without accuracy tracking`,
    );
  }

  const siteUpdateFields = { rawOnlineStatus: isRawOnline };
  if (lastFeedTime) {
    siteUpdateFields.lastRawData = new Date(lastFeedTime);
  }
  // Diagnostic-only, mirrors the device's dateValidStatus — never influences
  // rawOnlineStatus above.
  if (dateValidStatus) {
    siteUpdateFields.dateValidStatus = dateValidStatus;
  }

  let siteSetUpdate = {};
  let siteIncUpdate = null;
  if (currentSite) {
    const accuracyResult = getUptimeAccuracyUpdateObject({
      isCurrentlyOnline: currentSite.rawOnlineStatus,
      isNowOnline: isRawOnline,
      currentStats: currentSite.onlineStatusAccuracy,
      reason: isRawOnline ? "online_raw_site" : "offline_raw_site",
    });
    siteSetUpdate = accuracyResult.setUpdate;
    siteIncUpdate = accuracyResult.incUpdate;
  }

  return {
    updateOne: {
      filter: { _id: device.site_id },
      update: {
        $set: { ...siteUpdateFields, ...siteSetUpdate },
        ...(siteIncUpdate && { $inc: siteIncUpdate }),
      },
    },
  };
};

// Extracted individual device processing function - FIXED VERSION
const processIndividualDevice = async (
  device,
  deviceDetailsMap,
  siteDataMap,
) => {
  // Decommissioned devices are permanently retired — never poll their channel.
  // Checked here (not just filtered out of deviceNumbers upstream) because
  // deviceDetailsMap is keyed by device_number, not device _id: if a
  // decommissioned device shares a device_number with an active one,
  // deviceDetailsMap would still resolve a readKey for it via the active
  // device's entry, letting it slip through to the ThingSpeak path.
  if (device.status === "decommissioned") {
    return null;
  }

  // ============================================================================
  // PRE-CHECK: Evaluate existing lastRawData to detect stale data
  // This ensures we mark devices offline even if ThingSpeak fetch fails
  // ============================================================================
  const hasExistingRawData =
    device.lastRawData && !isNaN(new Date(device.lastRawData).getTime());
  let shouldMarkOfflineFromStaleData = false;

  if (hasExistingRawData) {
    const existingDataAge =
      new Date().getTime() - new Date(device.lastRawData).getTime();
    // A future-dated lastRawData (bad device clock) must NOT be treated as
    // fresh — a negative age would otherwise stay "not stale" indefinitely.
    const isFutureDated = existingDataAge < -MAX_CLOCK_SKEW_MS;
    shouldMarkOfflineFromStaleData =
      isFutureDated || existingDataAge >= RAW_INACTIVE_THRESHOLD;

    // If data is stale, log it for visibility
    if (shouldMarkOfflineFromStaleData) {
      logger.debug(
        isFutureDated
          ? `Device ${device.name} has future-dated lastRawData (${device.lastRawData}); treating as stale`
          : `Device ${device.name} has stale lastRawData (${Math.round(
              existingDataAge / (60 * 60 * 1000),
            )}h old)`,
      );
    }
  }

  // Resolve the network adapter once, before any routing decision.
  // DB record takes precedence over static config so operator-customised
  // adapter config is honoured at runtime.
  const externalAdapter =
    device.api_code && device.network && device.network !== "airqo"
      ? await getNetworkAdapter(device.network).catch(() => null)
      : null;

  // Route to the external-API path when:
  //   • the device has no device_number (never had a ThingSpeak channel), OR
  //   • the adapter declares online_check_via_feed (e.g. AirGradient) —
  //     these devices may have device_number set to their manufacturer
  //     location ID, which is NOT a ThingSpeak channel.
  if (!device.device_number || externalAdapter?.online_check_via_feed) {
    // ── External device path ────────────────────────────────────────────────

    if (externalAdapter?.online_check_via_feed) {
      try {
        const externalResult = await Promise.race([
          createFeedUtil.fetchExternalDeviceData({
            device,
            adapter: externalAdapter,
          }),
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("External API timeout")),
              20000,
            ),
          ),
        ]);

        let isRawOnline = false;
        let lastFeedTime = null;
        let dateValidStatus = null;
        let feedOperator = null;
        let feedPollutants = [];

        if (externalResult.success && !isEmpty(externalResult.data)) {
          const data = externalResult.data;
          feedOperator = createFeedUtil.extractFeedOperator(
            data,
            externalAdapter,
          );
          feedPollutants = createFeedUtil.extractFeedPollutants(
            data,
            externalAdapter,
          );
          // Attempt to find a timestamp in common field names.
          // Falls back to treating any successful, non-empty response as online.
          const tsValue =
            data.timestamp ||
            data.time ||
            data.created_at ||
            data.recordedAt ||
            data.ts ||
            null;

          dateValidStatus = classifyFeedTimestamp(tsValue);

          if (tsValue && isValidFeedTimestamp(tsValue)) {
            lastFeedTime = tsValue;
            isRawOnline = isDeviceRawActive(tsValue);
          } else if (tsValue) {
            logger.warn(
              `🙀🙀 Ignoring invalid/future feed timestamp (${tsValue}) for device ${device.name ||
                device._id}`,
            );
            // Don't blindly mark offline on a bad timestamp — fall back to
            // whether the device's existing lastRawData is still fresh.
            isRawOnline = isDeviceRawActive(device.lastRawData);
          } else {
            // No timestamp field present at all — nothing was actually
            // evaluated, so dateValidStatus is left untouched (stays whatever
            // it already was) rather than being claimed "valid" with no
            // evidence. successful non-empty response still means online.
            isRawOnline = true;
            lastFeedTime = new Date().toISOString();
          }
        }

        const updateFields = { rawOnlineStatus: isRawOnline };
        if (lastFeedTime) {
          updateFields.lastRawData = new Date(lastFeedTime);
        }
        // dateValidStatus is diagnostic-only — never influences rawOnlineStatus/
        // isOnline above. Only written when we actually evaluated a timestamp.
        if (dateValidStatus) {
          updateFields.dateValidStatus = dateValidStatus;
        }
        // Only set when the vendor names one; never cleared by a response
        // that leaves it out.
        if (feedOperator) {
          updateFields.feed_operator = feedOperator;
        }
        // Same rule: only replaced by a response that reports pollutants.
        if (feedPollutants.length > 0) {
          updateFields.feed_pollutants = feedPollutants;
        }
        // Derived from the device's own feed URL, so always current.
        const feedPublic = createFeedUtil.isPublicFeed(
          device,
          externalAdapter,
        );
        if (feedPublic !== null) {
          updateFields.feed_public_data = feedPublic;
        }
        if (
          STATUSES_FOR_PRIMARY_UPDATE.includes(device.status) ||
          isDeviceActuallyMobile(device)
        ) {
          updateFields.isOnline = isRawOnline;
          if (lastFeedTime) {
            updateFields.lastActive = new Date(lastFeedTime);
          }
        }

        const { setUpdate, incUpdate } = getUptimeAccuracyUpdateObject({
          isCurrentlyOnline: device.rawOnlineStatus,
          isNowOnline: isRawOnline,
          currentStats: device.onlineStatusAccuracy,
          reason: isRawOnline
            ? "online_external_api"
            : "offline_external_api",
        });

        const finalSetUpdate = { ...updateFields, ...setUpdate };
        const updateDoc = { $set: finalSetUpdate };
        if (incUpdate) {
          updateDoc.$inc = incUpdate;
        }

        const siteUpdates = [];
        const siteStatusOp = buildSiteStatusUpdate(
          device,
          siteDataMap,
          isRawOnline,
          lastFeedTime,
          dateValidStatus,
        );
        if (siteStatusOp) siteUpdates.push(siteStatusOp);

        return {
          deviceUpdate: {
            updateOne: {
              filter: { _id: device._id },
              update: updateDoc,
            },
          },
          siteUpdates,
        };
      } catch (externalError) {
        logger.error(
          `External API check failed for device ${device.name} (network: ${device.network}): ${externalError.message}`,
        );
        return createFailureUpdate(
          device,
          "external_api_error",
          shouldMarkOfflineFromStaleData,
          hasExistingRawData,
          siteDataMap,
        );
      }
    }

    // ── Fallback: no api_code or no adapter → stale-data logic (unchanged) ──
    const isCurrentlyRawOnline = device.rawOnlineStatus;
    const isNowRawOnline = hasExistingRawData
      ? !shouldMarkOfflineFromStaleData
      : false;

    const { setUpdate, incUpdate } = getUptimeAccuracyUpdateObject({
      isCurrentlyOnline: isCurrentlyRawOnline,
      isNowOnline: isNowRawOnline,
      currentStats: device.onlineStatusAccuracy,
      reason: shouldMarkOfflineFromStaleData
        ? "stale_lastRawData"
        : "no_device_number",
    });

    const updateFields = {
      rawOnlineStatus: isNowRawOnline,
    };

    if (
      STATUSES_FOR_PRIMARY_UPDATE.includes(device.status) ||
      isDeviceActuallyMobile(device)
    ) {
      updateFields.isOnline = isNowRawOnline;
    }

    const finalSetUpdate = { ...updateFields, ...setUpdate };
    const updateDoc = { $set: finalSetUpdate };
    if (incUpdate) {
      updateDoc.$inc = incUpdate;
    }

    return {
      deviceUpdate: {
        updateOne: {
          filter: { _id: device._id },
          update: updateDoc,
        },
      },
    };
  }

  // Warn only when a non-airqo device has an external api_code but its adapter
  // does not enable online_check_via_feed — that combination is actionable
  // (the adapter config needs updating). Placeholder networks without api_code
  // reach this path by design and produce no meaningful warning.
  if (device.network && device.network !== "airqo" && device.api_code) {
    logger.warn(
      `update-raw-online-status-job: device ${device.name} (network: ${device.network}) ` +
        `has api_code but reached the ThingSpeak path. ` +
        `Set online_check_via_feed: true in the network adapter config.`,
    );
  }

  // Get the API key from the pre-fetched details
  const detail = deviceDetailsMap.get(device.device_number);
  if (!detail || !detail.readKey) {
    // No readKey, check if existing data is stale
    const isCurrentlyRawOnline = device.rawOnlineStatus;
    const isNowRawOnline = hasExistingRawData
      ? !shouldMarkOfflineFromStaleData
      : false;

    const { setUpdate, incUpdate } = getUptimeAccuracyUpdateObject({
      isCurrentlyOnline: isCurrentlyRawOnline,
      isNowOnline: isNowRawOnline,
      currentStats: device.onlineStatusAccuracy,
      reason: shouldMarkOfflineFromStaleData
        ? "stale_lastRawData"
        : "no_readkey",
    });

    const updateFields = {
      rawOnlineStatus: isNowRawOnline,
    };

    if (
      STATUSES_FOR_PRIMARY_UPDATE.includes(device.status) ||
      isDeviceActuallyMobile(device)
    ) {
      updateFields.isOnline = isNowRawOnline;
    }

    const finalSetUpdate = { ...updateFields, ...setUpdate };
    const updateDoc = { $set: finalSetUpdate };
    if (incUpdate) {
      updateDoc.$inc = incUpdate;
    }

    const siteUpdates = [];
    const siteStatusOp = buildSiteStatusUpdate(
      device,
      siteDataMap,
      isNowRawOnline,
      null,
    );
    if (siteStatusOp) siteUpdates.push(siteStatusOp);

    return {
      deviceUpdate: {
        updateOne: {
          filter: { _id: device._id },
          update: updateDoc,
        },
      },
      siteUpdates,
    };
  }

  // Skip devices that are in the exclusion list before decryption
  if (constants.DEVICE_NAMES_TO_EXCLUDE_FROM_JOB.includes(device.name)) {
    return null;
  }

  // Skip devices whose channel recently 404'd (deleted upstream) — no point
  // re-hitting a channel we already know is gone. Falls through to the
  // stale-data logic below (same treatment as "no readKey") once the flag
  // goes stale, so a restored channel is picked back up automatically.
  if (
    device.channelStatus === "not_found" &&
    device.channelStatusCheckedAt &&
    Date.now() - new Date(device.channelStatusCheckedAt).getTime() <
      CHANNEL_NOT_FOUND_RECHECK_MS
  ) {
    const isCurrentlyRawOnline = device.rawOnlineStatus;
    const isNowRawOnline = hasExistingRawData
      ? !shouldMarkOfflineFromStaleData
      : false;

    const { setUpdate, incUpdate } = getUptimeAccuracyUpdateObject({
      isCurrentlyOnline: isCurrentlyRawOnline,
      isNowOnline: isNowRawOnline,
      currentStats: device.onlineStatusAccuracy,
      reason: "channel_not_found_cooldown",
    });

    const updateFields = { rawOnlineStatus: isNowRawOnline };
    if (
      STATUSES_FOR_PRIMARY_UPDATE.includes(device.status) ||
      isDeviceActuallyMobile(device)
    ) {
      updateFields.isOnline = isNowRawOnline;
    }

    const finalSetUpdate = { ...updateFields, ...setUpdate };
    const updateDoc = { $set: finalSetUpdate };
    if (incUpdate) {
      updateDoc.$inc = incUpdate;
    }

    const siteUpdates = [];
    const siteStatusOp = buildSiteStatusUpdate(
      device,
      siteDataMap,
      isNowRawOnline,
      null,
    );
    if (siteStatusOp) siteUpdates.push(siteStatusOp);

    return {
      deviceUpdate: {
        updateOne: {
          filter: { _id: device._id },
          update: updateDoc,
        },
      },
      siteUpdates,
    };
  }

  let apiKey;
  try {
    const decryptResponse = await createDeviceUtil.decryptKey(
      detail.readKey,
      mockNext,
    );
    if (!decryptResponse.success) {
      return createFailureUpdate(
        device,
        "decryption_failed",
        shouldMarkOfflineFromStaleData,
        hasExistingRawData,
        siteDataMap,
      );
    }
    apiKey = decryptResponse.data;
  } catch (error) {
    logger.error(
      `Error decrypting key for device ${device.name}: ${error.message}`,
    );
    return createFailureUpdate(
      device,
      "decryption_error",
      shouldMarkOfflineFromStaleData,
      hasExistingRawData,
      siteDataMap,
    );
  }

  // Fetch data from ThingSpeak with timeout
  try {
    const request = {
      channel: device.device_number,
      api_key: apiKey,
    };

    // Add timeout to prevent hanging
    const thingspeakData = await Promise.race([
      createFeedUtil.fetchThingspeakData(request),
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("ThingSpeak fetch timeout")), 30000),
      ),
    ]);

    let isRawOnline = false;
    let lastFeedTime = null;
    let latestRawPm25 = null;
    // A successful fetch (no 404 thrown) proves the channel exists again —
    // clear any earlier "not_found" flag so the cooldown skip above stops
    // applying.
    let updateFields =
      device.channelStatus === "not_found"
        ? { channelStatus: null, channelStatusCheckedAt: null }
        : {};
    const dateValidStatus =
      thingspeakData && thingspeakData.feeds && thingspeakData.feeds[0]
        ? classifyFeedTimestamp(thingspeakData.feeds[0].created_at)
        : null;

    if (
      thingspeakData &&
      thingspeakData.feeds &&
      thingspeakData.feeds[0] &&
      isValidFeedTimestamp(thingspeakData.feeds[0].created_at)
    ) {
      const lastFeed = thingspeakData.feeds[0];
      lastFeedTime = lastFeed.created_at;
      isRawOnline = isDeviceRawActive(lastFeedTime);

      // Use the centralized mapping utility to get the pm2_5 value
      const transformedMeasurement = createFeedUtil.transformMeasurement(
        lastFeed,
      );
      const pm25Value = transformedMeasurement.pm2_5;

      if (isValidPM25(pm25Value)) {
        latestRawPm25 = {
          value: parseFloat(pm25Value),
          time: new Date(lastFeedTime),
        };
      }
    } else {
      if (
        thingspeakData &&
        thingspeakData.feeds &&
        thingspeakData.feeds[0] &&
        thingspeakData.feeds[0].created_at &&
        !isValidFeedTimestamp(thingspeakData.feeds[0].created_at)
      ) {
        logger.warn(
          `🙀🙀 Ignoring invalid/future ThingSpeak timestamp (${thingspeakData
            .feeds[0].created_at}) for device ${device.name ||
            device._id}, channel ${device.device_number}`,
        );
        // Don't blindly mark offline on a bad timestamp — fall back to
        // whether the device's existing lastRawData is still fresh. The
        // shouldMarkOfflineFromStaleData check below can still override this
        // to false if that fallback data is itself stale.
        isRawOnline = isDeviceRawActive(device.lastRawData);
      }
      // ============================================================================
      // CRITICAL FIX: No new data from ThingSpeak
      // Use existing lastRawData to determine status
      // ============================================================================
      if (shouldMarkOfflineFromStaleData) {
        isRawOnline = false;
        logger.debug(
          `No ThingSpeak data for ${device.name}, marking offline based on stale lastRawData`,
        );
      }
    }

    // Update raw status for ALL devices
    updateFields.rawOnlineStatus = isRawOnline;
    if (lastFeedTime) {
      // Continue updating lastRawData for backward compatibility
      updateFields.lastRawData = new Date(lastFeedTime);
    }
    // Diagnostic-only — never influences rawOnlineStatus/isOnline above.
    if (dateValidStatus) {
      updateFields.dateValidStatus = dateValidStatus;
    }

    // ALSO update primary online status for UNDEPLOYED or MOBILE devices
    if (
      STATUSES_FOR_PRIMARY_UPDATE.includes(device.status) ||
      isDeviceActuallyMobile(device)
    ) {
      updateFields.isOnline = isRawOnline;
      if (lastFeedTime) {
        updateFields.lastActive = new Date(lastFeedTime);
      }
    }

    // Calculate accuracy update for ALL devices
    const isCurrentlyRawOnline = device.rawOnlineStatus;
    const isNowRawOnline = isRawOnline;
    const { setUpdate, incUpdate } = getUptimeAccuracyUpdateObject({
      isCurrentlyOnline: isCurrentlyRawOnline,
      isNowOnline: isNowRawOnline,
      currentStats: device.onlineStatusAccuracy,
      reason: isRawOnline
        ? "online_raw"
        : shouldMarkOfflineFromStaleData
        ? "stale_lastRawData"
        : "offline_raw",
    });

    const finalSetUpdate = { ...updateFields, ...setUpdate };
    const updateDoc = { $set: finalSetUpdate };
    if (incUpdate) {
      updateDoc.$inc = incUpdate;
    }

    // ============================================================================
    // CRITICAL FIX: Separate status update from PM2.5 update
    // Status update has NO conditional filter, so it always executes
    // PM2.5 update has conditional filter to prevent overwriting newer data
    // ============================================================================

    // Phase 1: Status update (always executes)
    const statusUpdate = {
      updateOne: {
        filter: { _id: device._id }, // No PM2.5 condition!
        update: updateDoc,
      },
    };

    // Phase 2: Conditional PM2.5 update (only if we have newer data)
    let pm25Update = null;
    if (latestRawPm25) {
      pm25Update = {
        updateOne: {
          filter: {
            _id: device._id,
            $or: [
              { "latest_pm2_5.raw.time": { $lt: latestRawPm25.time } },
              { "latest_pm2_5.raw.time": { $exists: false } },
            ],
          },
          update: {
            $set: {
              "latest_pm2_5.raw": latestRawPm25,
            },
          },
        },
      };
    }

    // Build site rawOnlineStatus update (shared with external-API path)
    const siteUpdates = [];
    const siteStatusOp = buildSiteStatusUpdate(
      device,
      siteDataMap,
      isRawOnline,
      lastFeedTime,
      dateValidStatus,
    );
    if (siteStatusOp) {
      siteUpdates.push(siteStatusOp);
      // Conditional PM2.5 update for the site (ThingSpeak path only)
      if (latestRawPm25) {
        siteUpdates.push({
          updateOne: {
            filter: {
              _id: device.site_id,
              $or: [
                { "latest_pm2_5.raw.time": { $lt: latestRawPm25.time } },
                { "latest_pm2_5.raw.time": { $exists: false } },
              ],
            },
            update: {
              $set: { "latest_pm2_5.raw": latestRawPm25 },
            },
          },
        });
      }
    }

    return {
      deviceUpdate: statusUpdate,
      pm25Update: pm25Update,
      siteUpdates: siteUpdates,
    };
  } catch (error) {
    // A 404 here means ThingSpeak has no such channel — almost always a
    // deleted channel, a known/diagnosed condition rather than a transient
    // fault. Route it through the dedup logger (demoted, deduplicated) and
    // flag the device so subsequent runs skip re-polling it for a while,
    // instead of re-alerting at error level every hour indefinitely.
    const isChannelNotFound = error.response && error.response.status === 404;
    if (isChannelNotFound) {
      (global.dedupLogger || logger).warn(
        `Channel not found (404) for device ${device.name} (channel ${device.device_number}); ` +
          `flagging channelStatus=not_found and suppressing re-polls for 24h.`,
      );
    } else {
      logger.error(
        `Error processing raw status for device ${device.name}: ${error.message}`,
      );
    }
    return createFailureUpdate(
      device,
      isChannelNotFound ? "channel_not_found" : "fetch_error",
      shouldMarkOfflineFromStaleData,
      hasExistingRawData,
      siteDataMap,
      isChannelNotFound,
    );
  }
};

// Helper function to create failure updates - UPDATED VERSION
const createFailureUpdate = (
  device,
  reason,
  shouldMarkOfflineFromStaleData = false,
  hasExistingRawData = false,
  siteDataMap = null,
  markChannelNotFound = false,
) => {
  const isCurrentlyRawOnline = device.rawOnlineStatus;
  // Use stale data check to determine if should be offline
  const isNowRawOnline = hasExistingRawData
    ? !shouldMarkOfflineFromStaleData
    : false;

  const { setUpdate, incUpdate } = getUptimeAccuracyUpdateObject({
    isCurrentlyOnline: isCurrentlyRawOnline,
    isNowOnline: isNowRawOnline,
    currentStats: device.onlineStatusAccuracy,
    reason: shouldMarkOfflineFromStaleData ? "stale_lastRawData" : reason,
  });

  const updateFields = {
    rawOnlineStatus: isNowRawOnline,
  };

  if (markChannelNotFound) {
    updateFields.channelStatus = "not_found";
    updateFields.channelStatusCheckedAt = new Date();
  }

  if (
    STATUSES_FOR_PRIMARY_UPDATE.includes(device.status) ||
    isDeviceActuallyMobile(device)
  ) {
    updateFields.isOnline = isNowRawOnline;
  }

  const finalSetUpdate = { ...updateFields, ...setUpdate };
  const updateDoc = { $set: finalSetUpdate };
  if (incUpdate) {
    updateDoc.$inc = incUpdate;
  }

  const siteUpdates = [];
  if (siteDataMap) {
    // No lastFeedTime on failure — propagate only the online/offline decision
    const siteStatusOp = buildSiteStatusUpdate(
      device,
      siteDataMap,
      isNowRawOnline,
      null,
    );
    if (siteStatusOp) siteUpdates.push(siteStatusOp);
  }

  return {
    deviceUpdate: {
      updateOne: {
        filter: { _id: device._id },
        update: updateDoc,
      },
    },
    siteUpdates,
  };
};

const updateRawOnlineStatus = async () => {
  const processor = new NonBlockingJobProcessor(JOB_NAME);

  try {
    processor.start();
    const startTime = Date.now();
    logText(`Starting raw online status check for ALL devices...`);
    let totalDevices = 0;

    try {
      const COUNT_TIMEOUT = 5000; // 5 seconds
      totalDevices = await Promise.race([
        DeviceModel("airqo").estimatedDocumentCount(),
        new Promise((_, reject) =>
          setTimeout(
            () => reject(new Error("Device count timed out")),
            COUNT_TIMEOUT,
          ),
        ),
      ]);
    } catch (error) {
      logger.warn(`Could not retrieve total device count: ${error.message}`);
      logText("Could not retrieve total device count, proceeding without it.");
    }

    const countLog = totalDevices > 0 ? `~${totalDevices}` : "all";
    logText(`Found ${countLog} devices to process in batches of ${BATCH_SIZE}`);

    // Use cursor with smaller memory footprint. noCursorTimeout is required
    // because processing a single batch (ThingSpeak/external-API fetches at
    // concurrency 5, each up to 30s) can exceed MongoDB's default idle-cursor
    // timeout between getMore calls, which otherwise kills the cursor mid-run
    // ("cursor id ... not found"). Safe here since the cursor is always
    // closed in the finally block below regardless of how the loop exits.
    const cursor = DeviceModel("airqo")
      .find({})
      .select(
        "_id name device_number status isOnline rawOnlineStatus lastRawData onlineStatusAccuracy mobility deployment_type grid_id site_id isPrimaryInLocation network api_code access_code authRequired channelStatus channelStatusCheckedAt",
      )
      .lean()
      .batchSize(BATCH_SIZE) // Add batch size for cursor
      .setOptions({ noCursorTimeout: true })
      .cursor();

    let batch = [];
    let totalProcessed = 0;
    let errorCount = 0;
    const MAX_ERRORS = 50; // Stop if too many errors

    // Uptime samples accumulate here across every batch in this run and are
    // flushed periodically (not per-batch) — for a fleet of a few thousand
    // devices that cuts DB round trips for this write from ~1 per 50 devices
    // down to ~1 per 1000, which matters a lot more now that this job checks
    // every device every hour instead of a narrow subset every 2h.
    const pendingUptimeSamples = [];
    const UPTIME_SAMPLE_FLUSH_THRESHOLD = 1000;
    const maybeFlushUptimeSamples = async () => {
      if (pendingUptimeSamples.length < UPTIME_SAMPLE_FLUSH_THRESHOLD) return;
      const toFlush = pendingUptimeSamples.splice(0);
      await flushUptimeSamples(toFlush);
    };

    try {
      for await (const device of cursor) {
        if (processor.shouldStopExecution()) {
          logText(`${JOB_NAME} stopping during processing`);
          break;
        }

        batch.push(device);

        if (batch.length >= BATCH_SIZE) {
          try {
            await processDeviceBatch(batch, processor, pendingUptimeSamples);
            totalProcessed += batch.length;

            logText(
              `Batch processed. Total: ${totalProcessed}/${totalDevices}`,
            );

            // Reset error count on successful batch
            errorCount = 0;
          } catch (batchError) {
            errorCount++;
            logger.error(
              `Batch processing error (${errorCount}/${MAX_ERRORS}): ${batchError.message}`,
            );

            // Stop if too many consecutive errors
            if (errorCount >= MAX_ERRORS) {
              logger.error(`Too many batch errors, stopping job`);
              break;
            }
          }

          batch = [];
          await maybeFlushUptimeSamples();

          // Yield between batches to prevent blocking
          await processor.yieldControl();

          // Add small delay to prevent overwhelming external APIs
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
    } finally {
      await cursor.close();

      // Handle the final (possibly partial) batch and flush any pending
      // uptime samples here, inside the finally, so both still run even if
      // cursor iteration above threw — otherwise an error mid-stream would
      // discard up to UPTIME_SAMPLE_FLUSH_THRESHOLD-1 collected samples
      // when it propagates. Same effective position/order as before on the
      // success path; this only adds coverage for the error path. Own
      // try/catch so a failure here can't mask an original error that's
      // already propagating out of the try block above.
      try {
        if (batch.length > 0 && !processor.shouldStopExecution()) {
          try {
            await processDeviceBatch(batch, processor, pendingUptimeSamples);
            totalProcessed += batch.length;
            logText(`Final batch processed. Total: ${totalProcessed}`);
          } catch (finalBatchError) {
            logger.error(
              `Final batch processing error: ${finalBatchError.message}`,
            );
          }
        }

        await flushUptimeSamples(pendingUptimeSamples.splice(0));
      } catch (cleanupError) {
        logger.error(
          `Error finalizing batch/uptime-sample flush: ${cleanupError.message}`,
        );
      }
    }

    // Cleanup pass: find sites that have rawOnlineStatus: true but no active
    // device currently assigned. These are sites recalled before the recall
    // flow was fixed to clear rawOnlineStatus at recall time.
    if (!processor.shouldStopExecution()) {
      try {
        const activeSiteIds = await DeviceModel("airqo").distinct("site_id", {
          isActive: true,
          site_id: { $ne: null },
        });

        const staleResult = await SiteModel("airqo").updateMany(
          {
            rawOnlineStatus: true,
            _id: { $nin: activeSiteIds },
          },
          {
            $set: { rawOnlineStatus: false, isOnline: false },
          }
        );

        if (staleResult.modifiedCount > 0) {
          logger.info(
            `Stale-site cleanup: cleared rawOnlineStatus on ${staleResult.modifiedCount} site(s) with no active device.`
          );
        }
      } catch (cleanupError) {
        logger.error(
          `Stale-site cleanup failed: ${cleanupError.message}`,
          { stack: cleanupError.stack }
        );
      }
    }

    const duration = (Date.now() - startTime) / 1000;
    logText(
      `Raw online status check complete in ${duration}s. Processed ${totalProcessed} devices.`,
    );
  } catch (error) {
    if (error.message.includes("stopped execution")) {
      logText(`${JOB_NAME} stopped gracefully during execution`);
    } else {
      logger.error(`Error in raw online status job: ${error.message}`);
      logger.error(`Stack trace: ${error.stack}`);
    }
  } finally {
    processor.end();

    // Force garbage collection if available
    if (global.gc) {
      global.gc();
    }
  }
};

// Runs the job only on the replica that claims this run. If the claim cannot be
// checked (e.g. MongoDB error) the job still runs: duplicate runs are safe,
// missed ones leave statuses stale.
const runOnOneReplica = async () => {
  if (global.isShuttingDown) {
    return;
  }
  let claimed = true;
  try {
    claimed = await new LogThrottleManager(
      RUN_CLAIM_COOLDOWN_MINUTES,
    ).shouldAllowLog(RUN_CLAIM_TYPE);
  } catch (error) {
    logger.warn(
      `${JOB_NAME} could not check its run claim, running anyway: ${error.message}`,
    );
  }
  if (!claimed) {
    logText(`Skipping ${JOB_NAME}: already run by another replica.`);
    return;
  }
  await updateRawOnlineStatus();
};

const startJob = () => {
  // Idempotency check: prevent re-registering the job
  if (global.cronJobs && global.cronJobs[JOB_NAME]) {
    return;
  }

  try {
    let isJobRunning = false;
    let currentJobPromise = null;

    const cronJobInstance = cron.schedule(
      JOB_SCHEDULE,
      async () => {
        if (isJobRunning) {
          logger.warn(
            `${JOB_NAME} is already running, skipping this execution.`,
          );
          return;
        }

        isJobRunning = true;
        currentJobPromise = runOnOneReplica();

        try {
          await currentJobPromise;
        } catch (err) {
          logger.error(
            `🐛🐛 Error executing ${JOB_NAME}: ${err.stack || err.message}`,
          );
        } finally {
          isJobRunning = false;
          currentJobPromise = null;
        }
      },
      {
        scheduled: true,
        timezone: TIMEZONE,
      },
    );

    if (!global.cronJobs) {
      global.cronJobs = {};
    }

    global.cronJobs[JOB_NAME] = {
      job: cronJobInstance,
      stop: async () => {
        logText(`🛑 Stopping ${JOB_NAME}...`);
        cronJobInstance.stop();
        logText(`📅 ${JOB_NAME} schedule stopped.`);

        try {
          if (currentJobPromise) {
            logText(
              `⏳ Waiting for current ${JOB_NAME} execution to finish...`,
            );
            await currentJobPromise;
            logText(`✅ Current ${JOB_NAME} execution completed.`);
          }
        } catch (error) {
          logger.error(
            `🐛🐛 Error while awaiting in-flight ${JOB_NAME} during stop: ${error.message}`,
          );
        } finally {
          delete global.cronJobs[JOB_NAME];
          logText(`🧹 ${JOB_NAME} removed from job registry.`);
        }
      },
    };
  } catch (error) {
    logger.error(`💥 Failed to initialize ${JOB_NAME}: ${error.message}`);
  }
};

// Defer the job start to the next tick of the event loop
// This prevents it from blocking the main application startup
process.nextTick(startJob);

module.exports = {
  updateRawOnlineStatus,
  runOnOneReplica,
  NonBlockingJobProcessor,
  STATUSES_FOR_PRIMARY_UPDATE,
};
