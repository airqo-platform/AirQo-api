// middleware/account-update-access.js
//
// Who may change a user's profile or preferences. A caller that sends a user's
// token may change that user's own record only, unless they are a system admin.
// A token is not required yet, because some apps don't send one: those updates
// are counted per app for the weekly Slack summary, never logged one by one.
const httpStatus = require("http-status");
const constants = require("@config/constants");
const { HttpError } = require("@utils/shared");
const { optionalJWTAuth } = require("@middleware/passport");
const RBACService = require("@services/rbac.service");
const {
  recordAccountUpdate,
} = require("@utils/common/account-update-tally.util");

const merged = (req) => ({ ...req.body, ...req.query, ...req.params });

// The ids an update acts on, read the same way as the filters in
// utils/common/generate-filter.util.js. Preferences also store the body's
// user_id, so a different one there would hand the record to another user.
const TARGETS = {
  profile: (req) => {
    const { id, user_id, user } = merged(req);
    return [user || user_id || id];
  },
  preferences: (req) => [merged(req).user_id, (req.body || {}).user_id],
};

const KNOWN_SITES = /^((staging-)?(nexus|platform|analytics|vertex|beacon|ai|airqalibrate|docs)\.|www\.)?airqo\.net$/;
const KNOWN_CLIENTS = /^(axios|node|undici|python-requests|okhttp|dart|curl|postmanruntime)\b/i;

// A short, fixed set of names, so that callers can't add endless rows.
const appOf = (req) => {
  const agent = String(req.headers["user-agent"] || "");
  if (/^AirQo-Mobile/i.test(agent)) return "mobile app";
  const origin = String(req.headers.origin || "").toLowerCase();
  const [, host] = origin.match(/^https?:\/\/([a-z0-9.-]+)(?::\d+)?$/) || [];
  if (host === "localhost") return "localhost";
  if (KNOWN_SITES.test(host)) return host;
  if (origin) return "another website";
  const [, client] = agent.match(KNOWN_CLIENTS) || [];
  return client ? `server or script (${client.toLowerCase()})` : "unknown";
};

const countWhenSaved = (req, res, kind) => {
  const app = appOf(req);
  res.once("finish", () => {
    if (res.statusCode < 400) recordAccountUpdate("no_token", `${app}, ${kind}`);
  });
};

const checkCaller = (kind) => async (req, res, next) => {
  try {
    const caller = req.user && req.user._id && String(req.user._id);
    if (!caller) {
      countWhenSaved(req, res, kind);
      return next();
    }
    // An id's letters may be in either case.
    const others = TARGETS[kind](req).filter(
      (id) => id && String(id).toLowerCase() !== caller,
    );
    if (others.length === 0) return next();

    const tenant = String(
      req.query.tenant || constants.DEFAULT_TENANT || "airqo",
    ).toLowerCase();
    if (await RBACService.getInstance(tenant).isSystemSuperAdmin(caller)) {
      return next();
    }
    recordAccountUpdate("other_account", `${appOf(req)}, ${kind}`);
    return next(
      new HttpError("Access denied", httpStatus.FORBIDDEN, {
        message: "You can only update your own account",
      }),
    );
  } catch (error) {
    return next(
      new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
        message: error.message,
      }),
    );
  }
};

// Goes after the route's validators, which trim the ids.
const accountUpdateAccess = (kind) => [optionalJWTAuth, checkCaller(kind)];

module.exports = { accountUpdateAccess, checkCaller, appOf };
