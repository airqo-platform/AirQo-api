require("module-alias/register");
const constants = require("@config/constants");
const log4js = require("log4js");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- /bin/jobs/bypass-expiry-job -- ops-alerts`,
);
const cron = require("node-cron");
const AccessTokenModel = require("@models/AccessToken");
const ClientModel = require("@models/Client");
const UserModel = require("@models/User");
const ClientExemptionModel = require("@models/ClientExemption");
const tokenUtil = require("@utils/token.util");
const clientExemptionUtil = require("@utils/client-exemption.util");
const { mailer } = require("@utils/common");
const { logText } = require("@utils/shared");
const { acquireCronLock } = require("@utils/common/cron-lock.util");

const TIMEZONE = constants.TIMEZONE || "Africa/Kampala";
const DAILY_SCHEDULE = "0 9 * * *"; // 9:00 AM every day
const WEEKLY_SCHEDULE = "0 8 * * 1"; // 8:00 AM every Monday

const BYPASS_LABELS = {
  bypass_anomaly_detection: "Behavioural anomaly detection bypass",
  bypass_compromise_detection: "High-compromise-activity auto-suspension bypass",
  bypass_ip_blacklist: "IP-blacklist request-blocking bypass",
  internal_service: "Internal service request limit",
};

const _getOwner = async (tenant, clientId) => {
  if (!clientId) return null;
  const client = await ClientModel(tenant)
    .findById(clientId)
    .select("user_id")
    .lean();
  if (!client || !client.user_id) return null;
  return UserModel(tenant)
    .findById(client.user_id)
    .select("email firstName lastName")
    .lean();
};

// Auto-clears any bypass_* flag whose bypass_*_expires_at has passed, and
// sends a one-time "bypassExpired" notice to the token owner so they aren't
// surprised if normal detection kicks back in. Each expiry can only fire this
// once — after the flag flips to false, the query below no longer matches it.
const revokeExpiredBypasses = async (tenant = "airqo") => {
  const now = new Date();
  for (const field of tokenUtil.BYPASS_BOOLEAN_FIELDS) {
    const expiresField = `${field}_expires_at`;
    const expired = await AccessTokenModel(tenant)
      .find({ [field]: true, [expiresField]: { $lte: now } })
      .select(`name token client_id ${expiresField}`)
      .lean();

    for (const doc of expired) {
      try {
        // Re-assert the original match predicate ([field]: true, expired) in the
        // update filter itself, not just the earlier find(). This makes the write
        // atomic: if another pod's concurrent run already revoked this bypass
        // between our find() and now, modifiedCount comes back 0 and we skip —
        // preventing two overlapping cron runs from both emailing the owner.
        const updateResult = await AccessTokenModel(tenant).updateOne(
          { _id: doc._id, [field]: true, [expiresField]: { $lte: now } },
          { $set: { [field]: false }, $unset: { [expiresField]: "" } },
        );
        const modified = updateResult.modifiedCount ?? updateResult.nModified ?? 0;
        if (modified !== 1) {
          continue;
        }
        logger.info(
          `Bypass expired and cleared — token=...${(doc.token || "").slice(-4)} field=${field}`,
        );

        const owner = await _getOwner(tenant, doc.client_id);
        if (owner && owner.email) {
          const result = await mailer.bypassExpired({
            email: owner.email,
            firstName: owner.firstName || "",
            lastName: owner.lastName || "",
            token: doc.token,
            tokenName: doc.name || "",
            bypassLabel: BYPASS_LABELS[field] || field,
            cooldownKey: `${(doc.token || "").slice(-4)}:${field}`,
          });
          if (result && result.success === false) {
            logger.error(
              `Failed to send bypassExpired email to ${owner.email}: ${result.message || "unknown error"}`,
            );
          }
        }
      } catch (error) {
        logger.error(
          `Failed to revoke expired bypass for token ...${(doc.token || "").slice(-4)}: ${error.message}`,
        );
      }
    }
  }
};

// Sends exactly one reminder per token+bypass per expiry cycle. The
// mailer.bypassExpiryReminder cooldown (BYPASS_EXPIRY_REMINDER_LEAD_DAYS,
// same window as the lookahead below) is what prevents the daily job run
// from re-sending the same reminder every day inside the lead window.
const sendUpcomingExpiryReminders = async (tenant = "airqo") => {
  const now = new Date();
  const leadDays = constants.BYPASS_EXPIRY_REMINDER_LEAD_DAYS;
  const windowEnd = new Date(now.getTime() + leadDays * 24 * 60 * 60 * 1000);

  for (const field of tokenUtil.BYPASS_BOOLEAN_FIELDS) {
    const expiresField = `${field}_expires_at`;
    const upcoming = await AccessTokenModel(tenant)
      .find({ [field]: true, [expiresField]: { $gt: now, $lte: windowEnd } })
      .select(`name token client_id ${expiresField}`)
      .lean();

    for (const doc of upcoming) {
      try {
        const owner = await _getOwner(tenant, doc.client_id);
        if (!owner || !owner.email) continue;
        // Include the expiry date in the cooldown key (not just token+field) so
        // a renewal to a new future date starts a fresh reminder cycle instead
        // of being silently suppressed by the cooldown from the previous cycle.
        const expiryDay = new Date(doc[expiresField]).toISOString().slice(0, 10);
        const result = await mailer.bypassExpiryReminder({
          email: owner.email,
          firstName: owner.firstName || "",
          lastName: owner.lastName || "",
          token: doc.token,
          tokenName: doc.name || "",
          bypassLabel: BYPASS_LABELS[field] || field,
          expiresAt: doc[expiresField],
          cooldownKey: `${(doc.token || "").slice(-4)}:${field}:${expiryDay}`,
        });
        if (result && result.success === false) {
          logger.error(
            `Failed to send bypassExpiryReminder email to ${owner.email}: ${result.message || "unknown error"}`,
          );
        }
      } catch (error) {
        logger.error(
          `Failed to send bypass expiry reminder for token ...${(doc.token || "").slice(-4)}: ${error.message}`,
        );
      }
    }
  }
};

// Emails the owner a client's exemption was granted for. Returns true once the
// mailer has accepted it, or when there is nobody left to tell. A cooldown also
// counts as accepted: cooldown keys name one specific expiry, so it means this
// very email was already sent.
const _emailExemptionOwner = async (tenant, doc, ownerId, field, send, extra) => {
  const [owner, client] = await Promise.all([
    UserModel(tenant)
      .findById(ownerId)
      .select("email firstName lastName")
      .lean(),
    ClientModel(tenant).findById(doc.client_id).select("name").lean(),
  ]);
  if (!client || !owner || !owner.email) return true;
  const result = await send({
    email: owner.email,
    firstName: owner.firstName || "",
    lastName: owner.lastName || "",
    clientName: client.name || String(doc.client_id),
    bypassLabel: BYPASS_LABELS[field] || field,
    ...extra,
  });
  if (result && result.success !== false) return true;
  logger.warn(
    `Failed to email the owner of client ${doc.client_id} about its exemption: ${(result && result.message) || "unknown error"}`,
  );
  return false;
};

// Client-level counterpart of the two functions above. An ended exemption is
// cleared and its notice recorded as pending in the same write; the notice
// stays pending until the mailer accepts it, so later runs retry it.
const maintainClientExemptions = async (tenant = "airqo") => {
  const model = ClientExemptionModel(tenant);
  let failures = 0;
  const now = new Date();
  const windowEnd = new Date(
    now.getTime() +
      constants.BYPASS_EXPIRY_REMINDER_LEAD_DAYS * 24 * 60 * 60 * 1000,
  );
  const attempt = async (doc, action) => {
    try {
      if ((await action()) === false) failures += 1;
    } catch (error) {
      failures += 1;
      logger.warn(
        `Failed to maintain the exemption of client ${doc.client_id}: ${error.message}`,
      );
    }
  };

  // Tidy the exemptions of clients that changed owner, if that failed then.
  const granted = await model
    .find({ $or: clientExemptionUtil.CLIENT_EXEMPTION_FIELDS.map((f) => ({ [f]: true })) })
    .select("client_id")
    .lean();
  const clients = await ClientModel(tenant)
    .find({ _id: { $in: granted.map((doc) => doc.client_id) } })
    .select("user_id")
    .lean();
  for (const client of clients) {
    await attempt({ client_id: client._id }, () =>
      clientExemptionUtil.endFormerOwnerExemptions(client, tenant),
    );
  }

  for (const field of clientExemptionUtil.CLIENT_EXEMPTION_FIELDS) {
    const expiresField = `${field}_expires_at`;
    const due = await model
      .find({ [field]: true, [expiresField]: { $lte: windowEnd } })
      .lean();
    for (const doc of due) {
      const expiresAt = new Date(doc[expiresField]);
      if (expiresAt <= now) {
        await attempt(doc, () =>
          model.updateOne(
            { _id: doc._id, [field]: true, [expiresField]: expiresAt },
            {
              $set: { [field]: false },
              $unset: { [expiresField]: "" },
              $push: {
                pending_expiry_notices: {
                  field,
                  expired_at: expiresAt,
                  owner_id: doc.owner_id,
                },
              },
            },
          ),
        );
      } else {
        const day = expiresAt.toISOString().slice(0, 10);
        await attempt(doc, () =>
          _emailExemptionOwner(
            tenant, doc, doc.owner_id, field, mailer.bypassExpiryReminder,
            { expiresAt, cooldownKey: `client:${doc.client_id}:${field}:${day}` },
          ),
        );
      }
    }
  }

  const waiting = await model
    .find({ "pending_expiry_notices.0": { $exists: true } })
    .lean();
  for (const doc of waiting) {
    for (const notice of doc.pending_expiry_notices) {
      const { field, expired_at, owner_id } = notice;
      await attempt(doc, async () => {
        const accepted = await _emailExemptionOwner(
          tenant, doc, owner_id, field, mailer.bypassExpired,
          {
            cooldownKey: `client:${doc.client_id}:${field}:${new Date(expired_at).toISOString()}`,
          },
        );
        if (accepted) {
          await model.updateOne(
            { _id: doc._id },
            { $pull: { pending_expiry_notices: { field, expired_at } } },
          );
        }
        return accepted;
      });
    }
  }
  // One total per run: errors are forwarded to Slack.
  if (failures > 0) {
    logger.error(
      `${failures} client exemption email(s) failed; expiry notices are retried tomorrow. Details are in the app log.`,
    );
  }
};

// Weekly, internal-only digest of every token and client with an active bypass
// right now, plus statistics on the security events counted since the last one
// (sent here instead of one alert per event). Deliberately low cadence (weekly, not daily) and skipped entirely when
// there is nothing to report, so admins are not nagged with empty summaries.
const sendWeeklyBypassDigest = async (tenant = "airqo") => {
  const bypasses = (await tokenUtil.listActiveBypasses(tenant)) || [];
  // null = unavailable: the token part still goes out and says so.
  const exemptClients = await clientExemptionUtil
    .listExemptClients(tenant)
    .catch((error) => {
      logger.error(`Could not list exempt clients: ${error.message}`);
      return null;
    });
  const unavailable = (what) => (error) => {
    logger.error(`Could not load ${what} for the weekly digest: ${error.message}`);
    return null;
  };
  const events = await clientExemptionUtil
    .listSecurityEvents(tenant)
    .catch(unavailable("security events"));
  const ipSpread = await clientExemptionUtil
    .listIpSpread(exemptClients || [], tenant)
    .catch(unavailable("IP usage"));
  // Informative only: like internal services, it isn't sent on its own. Without
  // the exempt clients, our internal services would wrongly be listed.
  const overPlan = exemptClients && await clientExemptionUtil
    .listOverPlan(exemptClients, tenant)
    .catch(unavailable("usage above plan limits"));
  // Informative only too: nothing happens to these tokens because of it.
  const ownerlessTokens = await clientExemptionUtil
    .countOwnerlessTokens(tenant)
    .catch(unavailable("tokens without an owner"));
  // Marking our own services as internal is a standing setting, not a security
  // bypass to review, so on its own it doesn't call for a report.
  const isBypass = (b) => b.type !== "internal_service";
  if (
    bypasses.length === 0 &&
    exemptClients && !exemptClients.some((c) => c.bypasses.some(isBypass)) &&
    events && events.length === 0
  ) {
    logText("No active security bypasses this week — skipping the weekly report.");
    return;
  }
  const recipients = constants.SUPER_ADMIN_EMAIL_ALLOWLIST || [];
  if (recipients.length === 0) {
    logger.warn(
      "SUPER_ADMIN_EMAIL_ALLOWLIST is empty — skipping weekly bypass digest.",
    );
    return;
  }
  const result = await mailer.bypassReportDigest({
    recipients,
    bypasses,
    exemptClients,
    events,
    ipSpread,
    overPlan,
    ownerlessTokens,
  });
  if (!result || result.success === false) {
    // The events stay recorded, so the next report includes them.
    logger.error(
      `Failed to send weekly bypass digest: ${(result && result.message) || "unknown error"}`,
    );
    return;
  }
  await clientExemptionUtil.clearSecurityEvents(events || [], tenant);
};

const runDailyBypassMaintenance = async (tenant = "airqo") => {
  try {
    if (constants.ENVIRONMENT !== "PRODUCTION ENVIRONMENT") return;
    const gotLock = await acquireCronLock(tenant, "bypass-expiry-job-daily");
    if (!gotLock) return;
  } catch (error) {
    logger.error(`bypass-expiry-job daily run failed: ${error.message}`);
    return;
  }
  // Independent steps: one failing must not skip the others.
  for (const step of [
    revokeExpiredBypasses,
    sendUpcomingExpiryReminders,
    maintainClientExemptions,
  ]) {
    try {
      await step(tenant);
    } catch (error) {
      logger.error(`bypass-expiry-job daily run failed: ${error.message}`);
    }
  }
};

const runWeeklyBypassDigest = async (tenant = "airqo") => {
  try {
    if (constants.ENVIRONMENT !== "PRODUCTION ENVIRONMENT") return;
    const gotLock = await acquireCronLock(tenant, "bypass-expiry-job-weekly");
    if (!gotLock) return;
    await sendWeeklyBypassDigest(tenant);
  } catch (error) {
    logger.error(`bypass-expiry-job weekly digest failed: ${error.message}`);
  }
};

const dailyJob = cron.schedule(
  DAILY_SCHEDULE,
  () => runDailyBypassMaintenance("airqo"),
  { scheduled: true, timezone: TIMEZONE },
);

const weeklyJob = cron.schedule(
  WEEKLY_SCHEDULE,
  () => runWeeklyBypassDigest("airqo"),
  { scheduled: true, timezone: TIMEZONE },
);

if (constants.ENVIRONMENT === "PRODUCTION ENVIRONMENT") {
  dailyJob.start();
  weeklyJob.start();
}

module.exports = {
  revokeExpiredBypasses,
  sendUpcomingExpiryReminders,
  maintainClientExemptions,
  sendWeeklyBypassDigest,
  runDailyBypassMaintenance,
  runWeeklyBypassDigest,
};
