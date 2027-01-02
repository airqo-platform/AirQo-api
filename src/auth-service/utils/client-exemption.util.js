const httpStatus = require("http-status");
const constants = require("@config/constants");
const ClientExemptionModel = require("@models/ClientExemption");
const SecurityEventTallyModel = require("@models/SecurityEventTally");
const ClientModel = require("@models/Client");
const UserModel = require("@models/User");
const ApiKeyUsageDailyModel = require("@models/ApiKeyUsageDaily");
const AccessTokenModel = require("@models/AccessToken");
const { TIER_RATE_LIMITS } = require("@config/tier-limits");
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
// What an admin can grant a client: the bypasses above, which also exist per
// token, plus settings that only exist per client.
const CLIENT_EXEMPTION_FIELDS = [...BYPASS_BOOLEAN_FIELDS, "internal_service"];

// Events counted for the weekly admin report. `unit` is what they are counted
// by: API clients unless stated otherwise.
const SECURITY_EVENTS = {
  exempt_activity: {
    label:
      "Activity that would have suspended a token, had its client not been exempt",
  },
  suspended_token_replaced: {
    label: "Suspended token replaced with a new, unsuspended one",
  },
  exemptions_ended_owner_change: {
    label: "Exemptions ended because the client changed owner",
  },
  inactive_client_request: {
    label: "Request rejected because the token's client is inactive",
  },
  missing_client_request: {
    label: "Request rejected because the token's client no longer exists",
  },
  ownerless_token_blocked: {
    label:
      "Request from a flagged IP address refused, using a token whose owner's account no longer exists",
  },
  bot_ip_blocked: {
    label: "IP address blocked for automated, bot-like requests",
    unit: "network",
  },
  // Subject: "<first number of the IPs>:<client id>"
  ip_prefix_blocked: {
    label:
      "Request refused because its IP address starts with a number on the blocked IP prefix list",
    unit: "prefix and client pair",
  },
  plan_limit_refused: {
    label: "Request refused because the client used up its plan's request limit",
  },
  internal_service_limited: {
    label:
      "Request refused because one of our own services used up its internal request limit",
  },
};

const DAY_MS = 24 * 60 * 60 * 1000;
// The last seven full UTC days, as stored in ApiKeyUsageDaily.day.
const lastSevenDays = () =>
  Array.from({ length: 7 }, (_, i) =>
    new Date(Date.now() - (i + 1) * DAY_MS).toISOString().slice(0, 10),
  );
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
  CLIENT_EXEMPTION_FIELDS.filter(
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

const ownedBy = (doc, client) =>
  String((client && client.user_id) || "") === String(doc.owner_id || "");

/**
 * Active exemptions of a client. None if it now belongs to someone other than
 * the owner they were granted for.
 */
const clientBypasses = (doc, client) =>
  doc && client && ownedBy(doc, client) ? activeBypasses(doc) : [];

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
  if (!doc || !isBypassActive(doc[field], doc[`${field}_expires_at`])) {
    return false;
  }
  const client = await ClientModel("airqo")
    .findById(clientId)
    .select("user_id")
    .lean();
  return !!client && ownedBy(doc, client);
};

/**
 * Counts a security event for the weekly admin report instead of alerting on
 * each one. Types are the keys of SECURITY_EVENTS. Never throws.
 */
const recordSecurityEvent = async (type, subject, detail = "") => {
  try {
    const now = new Date();
    await SecurityEventTallyModel("airqo").updateOne(
      { type, subject: String(subject) },
      {
        $inc: { count: 1 },
        $set: { last_at: now, last_detail: String(detail).slice(0, 300) },
        $setOnInsert: { first_at: now },
      },
      { upsert: true },
    );
  } catch (error) {
    logger.warn(`Non-critical: could not record ${type}: ${error.message}`);
  }
};

/** Name and owner of each client, by id, so that reports can be acted on. */
const describeClients = async (clientIds, tenant) => {
  const clients = await ClientModel(tenant)
    .find({ _id: { $in: clientIds } })
    .select("name user_id")
    .lean();
  const owners = await UserModel(tenant)
    .find({ _id: { $in: clients.map((c) => c.user_id).filter(Boolean) } })
    .select("email")
    .lean();
  const emails = new Map(owners.map((u) => [String(u._id), u.email]));
  return new Map(
    clients.map((c) => [
      String(c._id),
      { name: c.name, owner_email: emails.get(String(c.user_id)) || null },
    ]),
  );
};

/**
 * Recorded events for the weekly report, busiest first. Those about a client
 * that still exists carry its name, id and owner. The client is the subject, or
 * its last part: "11:<client id>".
 */
const listSecurityEvents = async (tenant = "airqo") => {
  const events = await SecurityEventTallyModel(tenant)
    .find({ count: { $gt: 0 } })
    .sort({ count: -1 })
    .lean();
  const clientIdOf = ({ subject }) =>
    (/^(?:\d+:)?([a-f\d]{24})$/i.exec(subject) || [])[1];
  const clientIds = events.map(clientIdOf).filter(Boolean);
  const clients = await describeClients(clientIds, tenant);
  return events.map((e) => {
    const { label = e.type, unit = "client" } = SECURITY_EVENTS[e.type] || {};
    const clientId = clientIdOf(e);
    const client = clients.get(clientId);
    const network = clientId && e.subject.slice(0, -clientId.length - 1);
    return {
      ...e,
      label,
      unit,
      name: client
        ? `${network ? `${network}.x.x.x, ` : ""}${client.name}`
        : e.subject,
      ...(client && { client_id: clientId, owner_email: client.owner_email }),
    };
  });
};

/**
 * Takes reported events off the tally. Those counted since the report was put
 * together stay for the next one.
 */
const clearSecurityEvents = async (events, tenant = "airqo") => {
  for (const { _id, count } of events) {
    await SecurityEventTallyModel(tenant).updateOne(
      { _id },
      { $inc: { count: -count } },
    );
    await SecurityEventTallyModel(tenant).deleteOne({
      _id,
      count: { $lte: 0 },
    });
  }
};

/**
 * Clients with at least one active exemption, with their owner. Exemptions
 * whose client has been deleted or handed over are left out.
 */
const listExemptClients = async (tenant) => {
  const dbTenant = tenant || "airqo";
  const docs = await ClientExemptionModel(dbTenant)
    .find({ $or: CLIENT_EXEMPTION_FIELDS.map((f) => ({ [f]: true })) })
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
    .filter(({ doc }) => {
      const client = clientMap.get(String(doc.client_id));
      return !!client && ownedBy(doc, client);
    })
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
 * and never reach compromise detection. For the weekly report, this reads the
 * per-key usage counters of the last seven full UTC days and returns the
 * clients that were used from unusually many IPs.
 */
const listIpSpread = async (exemptClients, tenant = "airqo") => {
  const exempt = exemptClients.filter((c) =>
    c.bypasses.some((b) => b.type === "bypass_ip_blacklist"),
  );
  if (exempt.length === 0) return [];
  const threshold = Math.min(
    constants.COMPROMISE_SUSPEND_THRESHOLD,
    USAGE_MAX_IPS_PER_DAY,
  );
  const usage = await ApiKeyUsageDailyModel(tenant)
    .find({
      tenant,
      day: { $in: lastSevenDays() },
      client_id: { $in: exempt.map((c) => c.client_id) },
    })
    .select("client_id ips calls")
    .lean();

  const totals = new Map();
  for (const row of usage) {
    const ipCount = Object.keys(row.ips || {}).filter(
      (k) => k !== "(other)",
    ).length;
    if (ipCount < threshold) continue;
    const key = String(row.client_id);
    const total = totals.get(key) || { days: 0, max_ips: 0, calls: 0 };
    total.days += 1;
    total.max_ips = Math.max(total.max_ips, ipCount);
    total.calls += row.calls || 0;
    totals.set(key, total);
  }
  return exempt
    .filter((c) => totals.has(String(c.client_id)))
    .map((c) => ({
      client_id: c.client_id,
      client_name: c.client_name,
      owner_email: c.owner_email,
      ...totals.get(String(c.client_id)),
    }));
};

/**
 * While plan limits are not enforced, nothing is refused, so this estimates
 * from the usage counters which clients would have been: those that made more
 * calls in some hour of the last seven full UTC days than their current plan
 * allows, busiest first. Our own services marked as internal are left out.
 * Owners' clients share one allowance, which this doesn't add up, so it can
 * miss some.
 */
const listOverPlan = async (exemptClients, tenant = "airqo") => {
  if (constants.ENABLE_TOKEN_RATE_LIMITING) return [];
  const internal = new Set(
    exemptClients
      .filter((c) => c.bypasses.some((b) => b.type === "internal_service"))
      .map((c) => String(c.client_id)),
  );
  const usage = await ApiKeyUsageDailyModel(tenant)
    .find({
      tenant,
      day: { $in: lastSevenDays() },
      // A day with fewer calls than the lowest hourly limit can't exceed one.
      calls: { $gt: TIER_RATE_LIMITS.Free.hourlyLimit },
    })
    .select("client_id hours")
    .lean();
  const rows = usage.filter((row) => !internal.has(String(row.client_id)));
  if (rows.length === 0) return [];

  const clientIds = [...new Set(rows.map((row) => String(row.client_id)))];
  const [tokens, clients] = await Promise.all([
    AccessTokenModel(tenant)
      .find({ client_id: { $in: clientIds } })
      .select("client_id tier")
      .lean(),
    describeClients(clientIds, tenant),
  ]);
  const tiers = new Map(tokens.map((t) => [String(t.client_id), t.tier]));

  const totals = new Map();
  for (const row of rows) {
    const id = String(row.client_id);
    const tier = TIER_RATE_LIMITS[tiers.get(id)] ? tiers.get(id) : "Free";
    const limit = TIER_RATE_LIMITS[tier].hourlyLimit;
    for (const calls of Object.values(row.hours || {})) {
      if (calls <= limit) continue;
      const { name, owner_email = null } = clients.get(id) || {};
      const total = totals.get(id) || {
        client_id: id, client_name: name || id, owner_email, tier, limit,
        hours: 0, max_calls: 0, calls_over: 0,
      };
      total.hours += 1;
      total.max_calls = Math.max(total.max_calls, calls);
      total.calls_over += calls - limit;
      totals.set(id, total);
    }
  }
  return [...totals.values()].sort((a, b) => b.calls_over - a.calls_over);
};

/**
 * Counts the unexpired tokens whose owner can't be found, because the account
 * or the client was deleted. `working` are those still accepted: their client
 * exists, is active, and the token isn't suspended. `used` are the working ones
 * with calls in the last seven full UTC days.
 */
const countOwnerlessTokens = async (tenant = "airqo") => {
  const tokens = await AccessTokenModel(tenant)
    .find({ expires: { $gt: new Date() } })
    .select("client_id request_pattern.auto_suspended")
    .lean();
  const clients = await ClientModel(tenant)
    .find({ _id: { $in: tokens.map((t) => t.client_id).filter(Boolean) } })
    .select("user_id isActive")
    .lean();
  const owners = await UserModel(tenant)
    .find({ _id: { $in: clients.map((c) => c.user_id).filter(Boolean) } })
    .select("_id")
    .lean();
  const ownerIds = new Set(owners.map((u) => String(u._id)));
  const clientMap = new Map(clients.map((c) => [String(c._id), c]));
  const clientOf = (token) => clientMap.get(String(token.client_id));

  const ownerless = tokens.filter((token) => {
    const client = clientOf(token);
    return !client || !ownerIds.has(String(client.user_id));
  });
  const working = ownerless.filter(
    (token) =>
      (clientOf(token) || {}).isActive &&
      !(token.request_pattern && token.request_pattern.auto_suspended),
  );
  const usedClients =
    working.length === 0
      ? []
      : await ApiKeyUsageDailyModel(tenant).distinct("client_id", {
          tenant,
          day: { $in: lastSevenDays() },
          client_id: { $in: working.map((t) => t.client_id) },
          calls: { $gt: 0 },
        });
  const usedIds = new Set(usedClients.map(String));
  return {
    total: ownerless.length,
    working: working.length,
    used: working.filter((t) => usedIds.has(String(t.client_id))).length,
  };
};

/**
 * Clears exemptions granted to a client's previous owner. They stop applying
 * the moment the client changes hands (see ownedBy); this tidies the record,
 * counts it for the weekly report, and keeps the notice of any that had
 * already expired for the previous owner.
 */
const endFormerOwnerExemptions = async (client, tenant = "airqo") => {
  const model = ClientExemptionModel(tenant);
  const doc = await model
    .findOne({
      client_id: client._id,
      owner_id: { $ne: client.user_id || null },
      $or: CLIENT_EXEMPTION_FIELDS.map((f) => ({ [f]: true })),
    })
    .lean();
  if (!doc) return;
  const expired = CLIENT_EXEMPTION_FIELDS.filter(
    (f) => doc[f] && !isBypassActive(true, doc[`${f}_expires_at`]),
  ).map((f) => ({
    field: f,
    expired_at: doc[`${f}_expires_at`],
    owner_id: doc.owner_id,
  }));
  // Matching updatedAt skips the write if the record changed since it was read.
  const ended = await model.findOneAndUpdate(
    { _id: doc._id, updatedAt: doc.updatedAt },
    {
      $set: Object.fromEntries(CLIENT_EXEMPTION_FIELDS.map((f) => [f, false])),
      $unset: Object.fromEntries(
        CLIENT_EXEMPTION_FIELDS.map((f) => [`${f}_expires_at`, ""]),
      ),
      $push: { pending_expiry_notices: { $each: expired } },
    },
  );
  if (ended && activeBypasses(doc).length > 0) {
    await recordSecurityEvent("exemptions_ended_owner_change", client._id);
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
      .select("name user_id")
      .lean();
    if (!client) {
      return {
        success: false,
        message: "Client not found",
        status: httpStatus.NOT_FOUND,
        errors: { message: `Client with ID ${client_id} not found` },
      };
    }

    // Clears what a previous owner was granted before binding to this one.
    await endFormerOwnerExemptions(client, "airqo");

    const $set = {
      updated_by: (user && user.email) || "unknown",
      owner_id: client.user_id || null,
    };
    const $unset = {};
    if (typeof body.reason === "string") $set.reason = body.reason.trim();
    for (const field of CLIENT_EXEMPTION_FIELDS) {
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
          field: {
            $in: CLIENT_EXEMPTION_FIELDS.filter((f) => body[f] !== undefined),
          },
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
  CLIENT_EXEMPTION_FIELDS,
  BYPASS_ADMIN_ONLY_FIELDS,
  isBypassActive,
  activeBypasses,
  isAllowlistedAdmin,
  isClientExempt,
  recordSecurityEvent,
  listSecurityEvents,
  clearSecurityEvents,
  listIpSpread,
  listOverPlan,
  countOwnerlessTokens,
  listExemptClients,
  clientBypasses,
  endFormerOwnerExemptions,
  updateClientExemption,
};
