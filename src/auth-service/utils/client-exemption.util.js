const httpStatus = require("http-status");
const constants = require("@config/constants");
const ClientExemptionModel = require("@models/ClientExemption");
const ClientModel = require("@models/Client");
const UserModel = require("@models/User");
const ApiKeyUsageDailyModel = require("@models/ApiKeyUsageDaily");
const { HttpError } = require("@utils/shared");
const log4js = require("log4js");
const logger = log4js.getLogger(
  `${constants.ENVIRONMENT} -- client-exemption-util`,
);
// Exact category name: log4js routes it to Slack at INFO and above, so the
// environment has to go in the message instead of the logger name.
const securityAuditLogger = log4js.getLogger("token-security-audit");

// The admin-only security-bypass booleans, each with a matching optional
// `<field>_expires_at`. Shared by token-level and client-level exemptions.
const BYPASS_BOOLEAN_FIELDS = [
  "bypass_anomaly_detection",
  "bypass_compromise_detection",
  "bypass_ip_blacklist",
];
const BYPASS_ADMIN_ONLY_FIELDS = BYPASS_BOOLEAN_FIELDS.reduce(
  (acc, f) => acc.concat([f, `${f}_expires_at`]),
  [],
);

const ALERT_COOLDOWN_MS = 7 * 24 * 60 * 60 * 1000;
// The API-key usage recorder keeps at most this many IPs per client per day.
const USAGE_MAX_IPS_PER_DAY = 50;

// A bypass flag is only "active" if it is true AND (no expiry is set OR the
// expiry is still in the future). This is checked live at every enforcement
// site rather than relying solely on the daily cleanup job, so there is never
// a window where an expired bypass is still honoured.
const isBypassActive = (flag, expiresAt) => {
  if (!flag) return false;
  if (!expiresAt) return true;
  return new Date(expiresAt).getTime() > Date.now();
};

const activeBypasses = (doc) =>
  BYPASS_BOOLEAN_FIELDS.filter(
    (f) => doc && isBypassActive(doc[f], doc[`${f}_expires_at`]),
  ).map((f) => ({ type: f, expires_at: doc[`${f}_expires_at`] || null }));

const isAllowlistedAdmin = (user) => {
  const email = ((user && user.email) || "").toLowerCase();
  return (
    !!email &&
    (constants.SUPER_ADMIN_EMAIL_ALLOWLIST || []).some(
      (e) => e.toLowerCase() === email,
    )
  );
};

/**
 * True when the client holds an active exemption of the given type. Only
 * called once a request is about to be blocked or a token suspended, so
 * ordinary token checks cost no extra read. Database errors propagate.
 */
const isClientExempt = async (clientId, field) => {
  if (!clientId) return false;
  const doc = await ClientExemptionModel("airqo")
    .findOne({ client_id: clientId, [field]: true })
    .lean();
  return !!doc && isBypassActive(doc[field], doc[`${field}_expires_at`]);
};

/**
 * Tells admins (Slack) about activity that would have suspended a token had
 * its client not been exempt. At most one alert per client per week, claimed
 * atomically so concurrent requests and pods cannot repeat it. Never throws.
 */
const alertExemptActivity = async (clientId, detail) => {
  try {
    const now = new Date();
    const claimed = await ClientExemptionModel("airqo").findOneAndUpdate(
      {
        client_id: clientId,
        $or: [
          { last_alert_at: null },
          { last_alert_at: { $lte: new Date(now.getTime() - ALERT_COOLDOWN_MS) } },
        ],
      },
      { $set: { last_alert_at: now } },
    );
    if (!claimed) return false;
    securityAuditLogger.warn(
      `[${constants.ENVIRONMENT}] ⚠️ Unusual activity on an exempt API client — not suspended. ` +
        `clientId=${clientId} ${detail}. If this is unexpected, revoke the exemption ` +
        `or suspend the token. Next alert for this client in 7 days at the earliest.`,
    );
    return true;
  } catch (error) {
    logger.error(`Non-critical: exempt-activity alert failed: ${error.message}`);
    return false;
  }
};

/**
 * Clients with at least one active exemption, with their owner. Exemptions
 * whose client has been deleted are left out.
 */
const listExemptClients = async (tenant) => {
  const dbTenant = tenant || "airqo";
  const docs = await ClientExemptionModel(dbTenant)
    .find({ $or: BYPASS_BOOLEAN_FIELDS.map((f) => ({ [f]: true })) })
    .lean();
  const active = docs
    .map((doc) => ({ doc, bypasses: activeBypasses(doc) }))
    .filter((entry) => entry.bypasses.length > 0);
  if (active.length === 0) return [];

  const clients = await ClientModel(dbTenant)
    .find({ _id: { $in: active.map((e) => e.doc.client_id) } })
    .select("name user_id")
    .lean();
  const clientMap = new Map(clients.map((c) => [String(c._id), c]));
  const users = await UserModel(dbTenant)
    .find({ _id: { $in: clients.map((c) => c.user_id).filter(Boolean) } })
    .select("email firstName lastName")
    .lean();
  const userMap = new Map(users.map((u) => [String(u._id), u]));

  return active
    .filter(({ doc }) => clientMap.has(String(doc.client_id)))
    .map(({ doc, bypasses }) => {
      const client = clientMap.get(String(doc.client_id));
      const owner = userMap.get(String(client.user_id));
      return {
        client_id: doc.client_id,
        client_name: client.name || "",
        owner_email: (owner && owner.email) || null,
        owner_name: owner
          ? `${owner.firstName || ""} ${owner.lastName || ""}`.trim()
          : null,
        reason: doc.reason || null,
        updated_by: doc.updated_by || null,
        updatedAt: doc.updatedAt || null,
        bypasses,
      };
    });
};

/**
 * With the IP-blacklist exemption, requests from flagged IPs are let through
 * and never reach compromise detection, so this daily check covers those
 * clients using the per-key usage counters. It looks back over the last three
 * full UTC days, so a missed run is caught up; the alert cooldown prevents
 * repeats.
 */
const alertOnIpSpread = async (tenant = "airqo") => {
  const exempt = (await listExemptClients(tenant)).filter((c) =>
    c.bypasses.some((b) => b.type === "bypass_ip_blacklist"),
  );
  if (exempt.length === 0) return;
  const days = [1, 2, 3].map((n) =>
    new Date(Date.now() - n * 24 * 60 * 60 * 1000).toISOString().slice(0, 10),
  );
  const threshold = Math.min(
    constants.COMPROMISE_SUSPEND_THRESHOLD,
    USAGE_MAX_IPS_PER_DAY,
  );
  const usage = await ApiKeyUsageDailyModel(tenant)
    .find({
      tenant,
      day: { $in: days },
      client_id: { $in: exempt.map((c) => c.client_id) },
    })
    .select("client_id day ips calls")
    .sort({ day: -1 })
    .lean();
  for (const row of usage) {
    const ipCount = Object.keys(row.ips || {}).filter(
      (k) => k !== "(other)",
    ).length;
    if (ipCount < threshold) continue;
    const client = exempt.find(
      (c) => String(c.client_id) === String(row.client_id),
    );
    await alertExemptActivity(
      row.client_id,
      `client="${client.client_name}" used from at least ${ipCount} IPs on ${row.day} (${row.calls} calls)`,
    );
  }
};

/**
 * Ends all of a client's exemptions because it is changing owner: they were
 * granted to the previous one. Throws on failure, so the caller can stop.
 */
const revokeOnOwnerChange = async (clientId, tenant) => {
  const doc = await ClientExemptionModel(tenant).findOneAndUpdate(
    {
      client_id: clientId,
      $or: BYPASS_BOOLEAN_FIELDS.map((f) => ({ [f]: true })),
    },
    {
      $set: Object.fromEntries(BYPASS_BOOLEAN_FIELDS.map((f) => [f, false])),
      $unset: Object.fromEntries(
        BYPASS_BOOLEAN_FIELDS.map((f) => [`${f}_expires_at`, ""]),
      ),
    },
  );
  if (doc) {
    securityAuditLogger.warn(
      `[${constants.ENVIRONMENT}] ⚠️ Client exemptions revoked because the client is changing owner — ` +
        `clientId=${clientId}. Grant them again if the new owner still needs them.`,
    );
  }
};

/**
 * Grants, changes or revokes a client's exemptions (admin-only route). Only
 * the flags present in the body change. Granting a flag without an expiry
 * means no end date; revoking one clears its expiry.
 */
const updateClientExemption = async (request, next) => {
  try {
    const { body, params, user } = request;
    const { client_id } = params;
    const client = await ClientModel("airqo")
      .findById(client_id)
      .select("name")
      .lean();
    if (!client) {
      return {
        success: false,
        message: "Client not found",
        status: httpStatus.NOT_FOUND,
        errors: { message: `Client with ID ${client_id} not found` },
      };
    }

    const $set = { updated_by: (user && user.email) || "unknown" };
    const $unset = {};
    if (typeof body.reason === "string") $set.reason = body.reason.trim();
    for (const field of BYPASS_BOOLEAN_FIELDS) {
      const expiryField = `${field}_expires_at`;
      if (body[field] !== undefined) $set[field] = body[field];
      if (body[expiryField] && body[field] !== false) {
        $set[expiryField] = new Date(body[expiryField]);
      } else if (body[field] !== undefined || body[expiryField] === null) {
        $unset[expiryField] = "";
      }
    }
    const update = {
      $set,
      // An admin decision replaces any expiry notice still waiting to go out.
      $pull: {
        pending_expiry_notices: {
          $in: BYPASS_BOOLEAN_FIELDS.filter((f) => body[f] !== undefined),
        },
      },
    };
    if (Object.keys($unset).length > 0) update.$unset = $unset;

    const saved = await ClientExemptionModel("airqo")
      .findOneAndUpdate({ client_id: client._id }, update, {
        new: true,
        upsert: true,
        runValidators: true,
        setDefaultsOnInsert: true,
      })
      .lean();

    const bypasses = activeBypasses(saved);
    securityAuditLogger.info(
      `[${constants.ENVIRONMENT}] Client exemptions updated — caller=${saved.updated_by} ` +
        `clientId=${client._id} client="${client.name}" ` +
        `active=[${bypasses.map((b) => b.type).join(", ")}] reason="${saved.reason || ""}"`,
    );
    return {
      success: true,
      message:
        bypasses.length > 0
          ? "Client exemptions updated; they apply to all of this client's tokens"
          : "This client has no active exemptions",
      status: httpStatus.OK,
      data: {
        client_id: client._id,
        client_name: client.name || "",
        reason: saved.reason || null,
        updated_by: saved.updated_by,
        updatedAt: saved.updatedAt,
        bypasses,
      },
    };
  } catch (error) {
    logger.error(`🐛🐛 Internal Server Error ${error.message}`);
    next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};

module.exports = {
  BYPASS_BOOLEAN_FIELDS,
  BYPASS_ADMIN_ONLY_FIELDS,
  isBypassActive,
  activeBypasses,
  isAllowlistedAdmin,
  isClientExempt,
  alertExemptActivity,
  alertOnIpSpread,
  listExemptClients,
  revokeOnOwnerChange,
  updateClientExemption,
};
