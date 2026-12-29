const net = require("net");
const { body, param, query, oneOf } = require("express-validator");
const constants = require("@config/constants");
const mongoose = require("mongoose");
const ObjectId = mongoose.Types.ObjectId;
const { validate } = require("@validators/common");
const { HttpError } = require("@utils/shared");
const httpStatus = require("http-status");

// ─── helpers ──────────────────────────────────────────────────────────────────

function _isValidIP(ip) {
  return net.isIP(ip) !== 0;
}

function _isValidIPRange(range) {
  const parts = (range || "").split("-");
  if (parts.length !== 2) return false;
  return _isValidIP(parts[0].trim()) && _isValidIP(parts[1].trim());
}

function _isValidIPPrefix(prefix) {
  return /^\/(12[0-8]|1[01]\d|[1-9]?\d)$/.test(prefix || "");
}

function _isValidMongoId(id) {
  return /^[a-f0-9]{24}$/i.test(id || "");
}

function _isValidISO8601(str) {
  if (!str) return false;
  const d = new Date(str);
  return !isNaN(d.getTime());
}

function _isDateInFuture(dateStr) {
  return new Date(dateStr) > new Date();
}

// new Date() turns a day that doesn't exist, such as 30 February, into one that does.
function _isImpossibleDate(dateStr) {
  const match = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/.exec(dateStr);
  if (!match) return false;
  const [year, month, day] = match.slice(1).map(Number);
  return new Date(Date.UTC(year, month - 1, day)).getUTCDate() !== day;
}

// Impossible dates in the past have always been accepted, so they still are.
function _isValidExpiry(expires) {
  if (!_isValidISO8601(expires)) return false;
  return !(_isImpossibleDate(expires) && _isDateInFuture(expires));
}

function _mwError(next, msg) {
  return next(new HttpError("Validation Error", httpStatus.BAD_REQUEST, { msg }));
}

// ─── dual-purpose validators ──────────────────────────────────────────────────
// When called as (data)         → pure-function mode: return undefined or { msg }
// When called as (req, res, next) → middleware mode: call next() or next(HttpError)

const validateTenant = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const tenant = isMW
    ? (reqOrData.query || {}).tenant
    : (reqOrData || {}).tenant;

  if (tenant) {
    if (typeof tenant !== "string") {
      const msg = "the tenant value is not among the expected ones";
      return isMW ? _mwError(next, msg) : { msg };
    }
    const t = tenant.toLowerCase().trim();
    const valid = (constants.TENANTS || []).map((v) => v.toLowerCase());
    if (!valid.includes(t)) {
      const msg = "the tenant value is not among the expected ones";
      return isMW ? _mwError(next, msg) : { msg };
    }
  }
  if (isMW) return next();
};

const validateAirqoTenantOnly = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const tenant = isMW
    ? (reqOrData.query || {}).tenant
    : (reqOrData || {}).tenant;

  if (tenant) {
    if (typeof tenant !== "string") {
      const msg = "the tenant value is not among the expected ones";
      return isMW ? _mwError(next, msg) : { msg };
    }
    const t = tenant.toLowerCase().trim();
    if (t !== "airqo") {
      const msg = "the tenant value is not among the expected ones";
      return isMW ? _mwError(next, msg) : { msg };
    }
  }
  if (isMW) return next();
};

const validateTokenParam = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const token = isMW
    ? (reqOrData.params || {}).token
    : (reqOrData || {}).token;

  if (token === undefined || token === null) {
    const msg = "the token parameter is missing in the request";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (token === "") {
    const msg = "token must not be empty";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (isMW) return next();
};

// ── validateTokenCreate ───────────────────────────────────────────────────────
// Pure mode: takes array of { fieldName: value } objects
// MW mode:   validates req.body

function _validateTokenCreateItems(items) {
  if (!items || items.length === 0) {
    return { msg: "the name is missing in your request" };
  }
  for (const item of items) {
    if ("client_id" in item) {
      const id = item.client_id;
      if (!id || !_isValidMongoId(id)) {
        return { msg: "this client_id cannot be empty" };
      }
    }
    if ("expires" in item) {
      const exp = item.expires;
      // How far ahead it may be depends on who asks: see createAccessToken.
      if (!_isValidExpiry(exp)) {
        return { msg: "expires must be a valid datetime." };
      }
    }
  }
}

const validateTokenCreate = (itemsOrReq, res, next) => {
  if (Array.isArray(itemsOrReq)) {
    return _validateTokenCreateItems(itemsOrReq);
  }
  // middleware mode
  const body = (itemsOrReq || {}).body || {};
  if (!body.name) {
    return _mwError(next, "the name is missing in your request");
  }
  const items = Object.keys(body).map((k) => ({ [k]: body[k] }));
  const err = _validateTokenCreateItems(items.length ? items : []);
  if (err) return _mwError(next, err.msg);
  next();
};

// ── validateTokenUpdate ───────────────────────────────────────────────────────

function _validateTokenUpdateItems(items) {
  if (!items || items.length === 0) return undefined;
  for (const item of items) {
    if ("expires" in item) {
      const exp = item.expires;
      // Checked but never saved: updateAccessToken ignores it, so a token read
      // from the API can be sent back as it is.
      if (!_isValidExpiry(exp)) {
        return { msg: "expires must be a valid datetime." };
      }
    }
    if ("bypass_anomaly_detection" in item) {
      if (typeof item.bypass_anomaly_detection !== "boolean") {
        return { msg: "bypass_anomaly_detection must be a boolean" };
      }
    }
    if ("bypass_compromise_detection" in item) {
      if (typeof item.bypass_compromise_detection !== "boolean") {
        return { msg: "bypass_compromise_detection must be a boolean" };
      }
    }
    if ("bypass_ip_blacklist" in item) {
      if (typeof item.bypass_ip_blacklist !== "boolean") {
        return { msg: "bypass_ip_blacklist must be a boolean" };
      }
    }
    for (const field of BYPASS_EXPIRY_FIELDS) {
      if (field in item) {
        const v = item[field];
        // null explicitly clears the expiry (bypass becomes open-ended again).
        if (v !== null) {
          if (!_isValidISO8601(v)) {
            return { msg: `${field} must be a valid datetime, or null to clear it` };
          }
          if (!_isDateInFuture(v)) {
            return { msg: `${field} must be in the future` };
          }
        }
      }
    }
  }
}

// The three admin-only bypass booleans plus their matching expiry fields.
// Grouped so validateTokenUpdate can apply one identical admin-only guard to
// all six instead of repeating the same check per field.
const BYPASS_ADMIN_ONLY_FIELDS = [
  "bypass_anomaly_detection",
  "bypass_anomaly_detection_expires_at",
  "bypass_compromise_detection",
  "bypass_compromise_detection_expires_at",
  "bypass_ip_blacklist",
  "bypass_ip_blacklist_expires_at",
];
const BYPASS_EXPIRY_FIELDS = BYPASS_ADMIN_ONLY_FIELDS.filter((f) =>
  f.endsWith("_expires_at")
);

const validateTokenUpdate = (itemsOrReq, res, next) => {
  if (Array.isArray(itemsOrReq)) {
    return _validateTokenUpdateItems(itemsOrReq);
  }
  // middleware mode — check body fields + admin guard for the bypass_* fields
  const req = itemsOrReq || {};
  const b = req.body || {};
  const items = Object.keys(b).map((k) => ({ [k]: b[k] }));
  const err = _validateTokenUpdateItems(items);
  if (err) return _mwError(next, err.msg);

  const touchedBypassField = BYPASS_ADMIN_ONLY_FIELDS.find((f) => f in b);
  if (touchedBypassField) {
    const email = (req.user && req.user.email || "").toLowerCase();
    const isAdmin =
      !!req.user &&
      (constants.SUPER_ADMIN_EMAIL_ALLOWLIST || []).some(
        (e) => e.toLowerCase() === email
      );
    if (!isAdmin) {
      return _mwError(
        next,
        `${touchedBypassField} can only be set by administrators`
      );
    }
  }
  next();
};

// ── single IP ─────────────────────────────────────────────────────────────────

const validateSingleIp = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const ip = isMW ? (reqOrData.body || {}).ip : (reqOrData || {}).ip;

  if (ip === undefined || ip === null) {
    const msg = "the ip is missing in your request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (ip === "") {
    const msg = "the ip should not be empty if provided";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!_isValidIP(ip)) {
    const msg = "Invalid IP address";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (isMW) return next();
};

// ── multiple IPs ──────────────────────────────────────────────────────────────

const validateMultipleIps = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const ips = isMW ? (reqOrData.body || {}).ips : (reqOrData || {}).ips;

  if (ips === undefined || ips === null) {
    const msg = "the ips are missing in your request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!Array.isArray(ips)) {
    const msg = "the ips should be an array";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (ips.length === 0) {
    const msg = "the ips should not be empty in the request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  for (const ip of ips) {
    if (ip === "" || ip === null || ip === undefined) {
      const msg = "Provided ips should NOT be empty";
      return isMW ? _mwError(next, msg) : { msg };
    }
    if (!_isValidIP(ip)) {
      const msg = "IP address provided must be a valid IP address";
      return isMW ? _mwError(next, msg) : { msg };
    }
  }
  if (isMW) return next();
};

// ── pagination ────────────────────────────────────────────────────────────────

const validatePagination = (req, res, next) => {
  if (!req.query) req.query = {};
  const rawLimit = req.query.limit;
  const rawSkip = req.query.skip;

  let limit = rawLimit !== undefined ? parseInt(rawLimit, 10) : 100;
  let skip = rawSkip !== undefined ? parseInt(rawSkip, 10) : 0;

  if (isNaN(limit)) limit = 100;
  if (limit < 1) limit = 1;
  if (limit > 1000) limit = 1000;

  if (isNaN(skip) || skip < 0) skip = 0;

  req.query.limit = limit;
  req.query.skip = skip;
  next();
};

// ── IP param ──────────────────────────────────────────────────────────────────

const validateIpParam = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const ip = isMW ? (reqOrData.params || {}).ip : (reqOrData || {}).ip;

  if (ip === undefined || ip === null) {
    const msg = "the ip parameter is missing in the request";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (ip === "") {
    const msg = "the ip must not be empty";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!_isValidIP(ip)) {
    const msg = "Invalid IP address";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (isMW) return next();
};

// ── IP range ──────────────────────────────────────────────────────────────────

const validateIpRange = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const range = isMW ? (reqOrData.body || {}).range : (reqOrData || {}).range;

  if (range === undefined || range === null) {
    const msg = "the range is missing in your request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (range === "") {
    const msg = "the range should not be empty if provided";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!_isValidIPRange(range)) {
    const msg = "Invalid IP address";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (isMW) return next();
};

// ── multiple IP ranges ────────────────────────────────────────────────────────

const validateMultipleIpRanges = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const ranges = isMW
    ? (reqOrData.body || {}).ranges
    : (reqOrData || {}).ranges;

  if (ranges === undefined || ranges === null) {
    const msg = "the ranges are missing in your request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!Array.isArray(ranges)) {
    const msg = "the ranges should be an array";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (ranges.length === 0) {
    const msg = "the ranges should not be empty in the request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  for (const range of ranges) {
    if (range === "" || range === null || range === undefined) {
      const msg = "Provided range should NOT be empty";
      return isMW ? _mwError(next, msg) : { msg };
    }
    if (!_isValidIPRange(range)) {
      const msg = "IP address provided must be a valid IP address";
      return isMW ? _mwError(next, msg) : { msg };
    }
  }
  if (isMW) return next();
};

// ── IP range ID param ─────────────────────────────────────────────────────────

const validateIpRangeIdParam = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const id = isMW ? (reqOrData.params || {}).id : (reqOrData || {}).id;

  if (id === undefined || id === null) {
    const msg = "the id param is missing in the request";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (id === "") {
    const msg = "the id cannot be empty when provided";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!_isValidMongoId(id)) {
    const msg = "the id must be an object ID";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (isMW) return next();
};

// ── IP prefix ─────────────────────────────────────────────────────────────────

const validateIpPrefix = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const prefix = isMW
    ? (reqOrData.body || {}).prefix
    : (reqOrData || {}).prefix;

  if (prefix === undefined || prefix === null) {
    const msg = "the prefix is missing in your request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (prefix === "") {
    const msg = "the prefix should not be empty if provided";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!_isValidIPPrefix(prefix)) {
    const msg = "Invalid IP address";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (isMW) return next();
};

// ── multiple IP prefixes ──────────────────────────────────────────────────────

const validateMultipleIpPrefixes = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const prefixes = isMW
    ? (reqOrData.body || {}).prefixes
    : (reqOrData || {}).prefixes;

  if (prefixes === undefined || prefixes === null) {
    const msg = "the prefixes are missing in your request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!Array.isArray(prefixes)) {
    const msg = "the prefixes should be an array";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (prefixes.length === 0) {
    const msg = "the prefixes should not be empty in the request body";
    return isMW ? _mwError(next, msg) : { msg };
  }
  for (const prefix of prefixes) {
    if (prefix === "" || prefix === null || prefix === undefined) {
      const msg = "Provided prefix should NOT be empty";
      return isMW ? _mwError(next, msg) : { msg };
    }
    if (!_isValidIPPrefix(prefix)) {
      const msg = "IP address provided must be a valid IP address";
      return isMW ? _mwError(next, msg) : { msg };
    }
  }
  if (isMW) return next();
};

// ── generic ID param ──────────────────────────────────────────────────────────

const validateIdParam = (reqOrData, res, next) => {
  const isMW = typeof next === "function";
  const id = isMW ? (reqOrData.params || {}).id : (reqOrData || {}).id;

  if (id === undefined || id === null) {
    const msg = "the id param is missing in the request";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (id === "") {
    const msg = "the id cannot be empty when provided";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (!_isValidMongoId(id)) {
    const msg = "the id must be an object ID";
    return isMW ? _mwError(next, msg) : { msg };
  }
  if (isMW) return next();
};

// ─── express-validator-based validators (not unit-tested directly) ─────────────

const validateBotLikeIPStats = [
  query("endpoint_filter")
    .optional()
    .isString()
    .withMessage("endpoint_filter must be a string")
    .trim(),
  validate,
];

const createBlockedDomain = [
  body("domain")
    .exists()
    .withMessage("domain is required")
    .bail()
    .isString()
    .withMessage("domain must be a string")
    .bail()
    .notEmpty()
    .withMessage("domain cannot be empty")
    .bail()
    .isFQDN()
    .withMessage("domain must be a valid domain name (e.g., example.com)")
    .trim()
    .toLowerCase(),
  body("reason")
    .optional()
    .isString()
    .withMessage("reason must be a string")
    .trim(),
  validate,
];

const listBlockedDomains = [validate];

const removeBlockedDomain = [
  param("domain")
    .exists()
    .withMessage("domain is required in params")
    .bail()
    .isString()
    .withMessage("domain must be a string")
    .bail()
    .notEmpty()
    .withMessage("domain cannot be empty")
    .bail()
    .isFQDN()
    .withMessage("domain must be a valid domain name (e.g., example.com)")
    .trim()
    .toLowerCase(),
  validate,
];

const createBlockedASN = [
  body("provider")
    .exists()
    .withMessage("provider is required")
    .bail()
    .isString()
    .withMessage("provider must be a string")
    .bail()
    .notEmpty()
    .withMessage("provider cannot be empty")
    .trim(),
  body("asn")
    .optional()
    .isString()
    .withMessage("asn must be a string")
    .trim(),
  body("cidr_ranges")
    .optional()
    .isArray()
    .withMessage("cidr_ranges must be an array"),
  body("cidr_ranges.*")
    .isString()
    .withMessage("each CIDR range must be a string")
    .bail()
    .matches(
      /^((25[0-5]|2[0-4]\d|1\d{2}|[1-9]\d|\d)\.){3}(25[0-5]|2[0-4]\d|1\d{2}|[1-9]\d|\d)\/(3[0-2]|[12]\d|\d)$/
    )
    .withMessage(
      "each CIDR range must be valid IPv4 CIDR notation (e.g. 192.0.2.0/24)"
    ),
  body("reason")
    .optional()
    .isString()
    .withMessage("reason must be a string")
    .trim(),
  body("active")
    .optional()
    .isBoolean()
    .withMessage("active must be a boolean"),
  validate,
];

const listBlockedASNs = [validate];

const deleteBlockedASN = [
  param("id")
    .exists()
    .withMessage("the id param is missing in the request")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("id cannot be empty")
    .bail()
    .isMongoId()
    .withMessage("id must be a valid MongoDB ObjectId")
    .bail()
    .customSanitizer((value) => ObjectId(value)),
  validate,
];

const listFlaggedTokens = [
  query("resolved")
    .optional()
    .isBoolean()
    .withMessage("resolved must be a boolean"),
  validate,
];

const resolveFlaggedToken = [
  param("id")
    .exists()
    .withMessage("the id param is missing in the request")
    .bail()
    .trim()
    .notEmpty()
    .withMessage("id cannot be empty")
    .bail()
    .isMongoId()
    .withMessage("id must be a valid MongoDB ObjectId")
    .bail()
    .customSanitizer((value) => ObjectId(value)),
  body("note")
    .optional()
    .isString()
    .withMessage("note must be a string")
    .trim(),
  validate,
];

const SEARCH_TOKEN_FILTERS = [
  "search",
  "name",
  "token_suffix",
  "owner_email",
  "client_id",
];

const searchTokens = [
  query("search")
    .optional()
    .isString()
    .withMessage("search must be a string")
    .bail()
    .trim()
    .isLength({ min: 2, max: 100 })
    .withMessage("search must be between 2 and 100 characters"),
  query("name")
    .optional()
    .isString()
    .withMessage("name must be a string")
    .bail()
    .trim()
    .isLength({ min: 1, max: 100 })
    .withMessage("name must be between 1 and 100 characters"),
  query("token_suffix")
    .optional()
    .isString()
    .withMessage("token_suffix must be a string")
    .bail()
    .trim()
    .matches(/^[A-Za-z0-9]{4,16}$/)
    .withMessage("token_suffix must be 4 to 16 letters or digits"),
  query("owner_email")
    .optional()
    .isString()
    .withMessage("owner_email must be a string")
    .bail()
    .trim()
    .isEmail()
    .withMessage("owner_email must be a valid email address"),
  query("client_id")
    .optional()
    .isString()
    .withMessage("client_id must be a string")
    .bail()
    .trim()
    .isMongoId()
    .withMessage("client_id must be a valid MongoDB ObjectId"),
  query("search").custom((_, { req }) => {
    const hasFilter = SEARCH_TOKEN_FILTERS.some((f) => {
      const v = (req.query || {})[f];
      return typeof v === "string" && v.trim() !== "";
    });
    if (!hasFilter) {
      throw new Error(
        `provide at least one of: ${SEARCH_TOKEN_FILTERS.join(", ")}`
      );
    }
    return true;
  }),
  validate,
];

module.exports = {
  searchTokens,
  validateTenant,
  validateAirqoTenantOnly,
  validateTokenParam,
  validateTokenCreate,
  validateTokenUpdate,
  validateSingleIp,
  validateMultipleIps,
  validatePagination,
  validateIpRange,
  validateMultipleIpRanges,
  validateIpRangeIdParam,
  validateIpParam,
  validateIpPrefix,
  validateMultipleIpPrefixes,
  validateIdParam,
  validateBotLikeIPStats,
  createBlockedDomain,
  listBlockedDomains,
  removeBlockedDomain,
  createBlockedASN,
  listBlockedASNs,
  deleteBlockedASN,
  listFlaggedTokens,
  resolveFlaggedToken,
};
