const express = require("express");
const router = express.Router();
const createTokenController = require("@controllers/token.controller");
const { enhancedJWTAuth } = require("@middleware/passport");
const {
  validateTenant,
  validateAirqoTenantOnly,
  validateTokenParam,
  validateTokenCreate,
  validateTokenUpdate,
  validateSingleIp,
  validateMultipleIps,
  validateIpRange,
  validateMultipleIpRanges,
  validateIpRangeIdParam,
  validateIpParam,
  validateBotLikeIPStats,
  validateIpPrefix,
  validateMultipleIpPrefixes,
  createBlockedDomain,
  listBlockedDomains,
  removeBlockedDomain,
  validateIdParam,
  createBlockedASN,
  listBlockedASNs,
  deleteBlockedASN,
  listFlaggedTokens,
  resolveFlaggedToken,
  searchTokens,
} = require("@validators/token.validators");

const { validate, headers, pagination } = require("@validators/common");

const { tokenVerifyIpRateLimiter, tokenVerifyRateLimiter } = require("@middleware/rate-limit.middleware");

const domainBlockingMiddleware = require("@middleware/domain-blocking.middleware");
const honeypotHandler = require("@middleware/honeypot.middleware");
const { requireSystemAdmin } = require("@middleware/adminAccess");

// The tenant is accepted in any letter case; the access check and the handler
// must read the same one that sign-in used.
const normalizeTenant = (req, res, next) => {
  if (typeof req.query.tenant === "string") {
    req.query.tenant = req.query.tenant.toLowerCase();
  }
  next();
};
const requireAirQoSuperAdmin = [normalizeTenant, requireSystemAdmin()];
// Apply common middleware
router.use(headers); // Keep headers global

/******************** tokens ***********************************/
// List all tokens
router.get("/", validateTenant, enhancedJWTAuth, createTokenController.list);

// List expired tokens
router.get(
  "/expired",
  validateTenant,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  pagination(), // Apply pagination here
  createTokenController.listExpired,
);

// List expiring tokens
router.get(
  "/expiring",
  validateTenant,
  pagination(), // Apply pagination here
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listExpiring,
);

// List tokens with unknown IPs
router.get(
  "/unknown-ip",
  validateTenant,
  pagination(), // Apply pagination here
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listUnknownIPs,
);

// Create new token
router.post(
  "/",
  validateTenant,
  validateTokenCreate,
  enhancedJWTAuth,
  createTokenController.create,
);

// Regenerate token
router.put(
  "/:token/regenerate",
  validateTenant,
  validateTokenParam,
  validateTokenUpdate,
  enhancedJWTAuth,
  createTokenController.regenerate,
);

// Update token (legacy path — kept for backwards compatibility)
// enhancedJWTAuth runs before validateTokenUpdate so req.user is available
// for the bypass_anomaly_detection admin-only custom validator.
router.put(
  "/:token/update",
  validateTenant,
  validateTokenParam,
  enhancedJWTAuth,
  validateTokenUpdate,
  createTokenController.update,
);

// Update token (REST-idiomatic alias — same controller, cleaner path)
router.patch(
  "/:token",
  validateTenant,
  validateTokenParam,
  enhancedJWTAuth,
  validateTokenUpdate,
  createTokenController.update,
);

// Delete token
router.delete(
  "/:token",
  validateTenant,
  validateTokenParam,
  enhancedJWTAuth,
  createTokenController.delete,
);

router.get(
  "/:token/verify",
  validateTenant,
  // domainBlockingMiddleware, // Temporarily disabled for performance monitoring
  validateTokenParam,
  tokenVerifyIpRateLimiter,
  tokenVerifyRateLimiter,
  createTokenController.verify,
);

/******************** blacklisted IP addresses *********************/
// Blacklist single IP
router.post(
  "/blacklist-ip",
  validateTenant,
  validateSingleIp,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.blackListIp,
);

// Blacklist multiple IPs
router.post(
  "/blacklist-ips",
  validateAirqoTenantOnly,
  validateMultipleIps,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.blackListIps,
);

router.delete(
  "/blacklist-ip/:ip",
  validateTenant,
  validateIpParam,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.removeBlacklistedIp,
);

router.get(
  "/blacklist-ip",
  validateTenant,
  pagination(), // Apply pagination here
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listBlacklistedIp,
);

/******************** blacklisted IP address RANGES *********************/
router.post(
  "/blacklist-ip-range",
  validateTenant,
  validateIpRange,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.blackListIpRange,
);
router.post(
  "/blacklist-ip-range/bulk",
  validateTenant,
  validateMultipleIpRanges,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.bulkInsertBlacklistIpRanges,
);
router.delete(
  "/blacklist-ip-range/:id",
  validateTenant,
  validateIpRangeIdParam,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.removeBlacklistedIpRange,
);
router.get(
  "/blacklist-ip-range",
  validateTenant,
  pagination(), // Apply pagination here
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listBlacklistedIpRange,
);

/******************** whitelisted IP addresses ************************/
router.post(
  "/whitelist-ip",
  validateTenant,
  validateSingleIp,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.whiteListIp,
);

router.post(
  "/bulk-whitelist-ip",
  validateTenant,
  validateMultipleIps,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.bulkWhiteListIps,
);

router.delete(
  "/whitelist-ip/:ip",
  validateTenant,
  validateIpParam,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.removeWhitelistedIp,
);
router.get(
  "/whitelist-ip",
  validateTenant,
  pagination(),
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listWhitelistedIp,
);

router.get(
  "/bot-like-ip-stats",
  validateTenant,
  pagination(),
  validateBotLikeIPStats,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.getBotLikeIPStats,
);

router.get(
  "/whitelist/stats",
  validateTenant,
  pagination(),
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.getWhitelistedIPStats,
);

/********************  ip prefixes ***************************************/
router.post(
  "/ip-prefix",
  validateTenant,
  validateIpPrefix,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.ipPrefix,
);

router.post(
  "/ip-prefix/bulk",
  validateTenant,
  validateMultipleIpPrefixes,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.bulkInsertIpPrefix,
);

router.delete(
  "/ip-prefix/:id",
  validateTenant,
  validateIdParam,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.removeIpPrefix,
);

router.get(
  "/ip-prefix",
  validateTenant,
  pagination(), // Apply pagination here
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listIpPrefix,
);

/********************  blacklisted ip prefixes ****************************/
router.post(
  "/blacklist-ip-prefix",
  validateTenant,
  validateIpPrefix,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.blackListIpPrefix,
);
router.post(
  "/blacklist-ip-prefix/bulk",
  validateTenant,
  validateMultipleIpPrefixes,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.bulkInsertBlacklistIpPrefix,
);
router.delete(
  "/blacklist-ip-prefix/:id",
  validateTenant,
  validateIdParam,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.removeBlacklistedIpPrefix,
);
router.get(
  "/blacklist-ip-prefix",
  validateTenant,
  pagination(), // Apply pagination here
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listBlacklistedIpPrefix,
);

/******************** blocked domains ***********************************/
router.post(
  "/blocked-domains",
  validateTenant,
  createBlockedDomain,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.createBlockedDomain,
);
router.get(
  "/blocked-domains",
  validateTenant,
  pagination(),
  listBlockedDomains,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listBlockedDomains,
);
router.delete(
  "/blocked-domains/:domain",
  validateTenant,
  removeBlockedDomain,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.removeBlockedDomain,
);

/******************** Blocked ASN management *******************************/
router.post(
  "/blocked-asns",
  validateAirqoTenantOnly,
  createBlockedASN,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.createBlockedASN,
);

router.get(
  "/blocked-asns",
  validateAirqoTenantOnly,
  listBlockedASNs,
  pagination(),
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listBlockedASNs,
);

router.delete(
  "/blocked-asns/:id",
  validateAirqoTenantOnly,
  deleteBlockedASN,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.deleteBlockedASN,
);

/******************** Flagged token management *****************************/
router.get(
  "/flagged-tokens",
  validateAirqoTenantOnly,
  listFlaggedTokens,
  pagination(),
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listFlaggedTokens,
);

router.put(
  "/flagged-tokens/:id/resolve",
  validateAirqoTenantOnly,
  resolveFlaggedToken,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.resolveFlaggedToken,
);

/******************** Security-bypass reporting *****************************
 * Admin-only report of tokens that currently have an active security-bypass
 * flag (bypass_anomaly_detection / bypass_compromise_detection /
 * bypass_ip_blacklist). Same data backs the weekly digest email sent by
 * bin/jobs/bypass-expiry-job.js.
 *************************************************************************/
router.get(
  "/bypasses",
  validateAirqoTenantOnly,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  createTokenController.listBypassedTokens,
);

/******************** Admin token search *********************************
 * Admin-only lookup of tokens by partial name (case-insensitive), exact
 * name, token suffix, owner email or client id. Separate from GET / (which
 * stays disabled without a full token) so existing behaviour is unchanged.
 * Must stay above the catch-all GET /:token route below.
 *************************************************************************/
// Pins the canonical "airqo" tenant after validateAirqoTenantOnly so the JWT
// check, the system-admin RBAC check and the database read all use the same
// tenant, even when the caller omits it and DEFAULT_TENANT is not "airqo".
const pinAirqoTenant = (req, res, next) => {
  req.query.tenant = "airqo";
  next();
};

router.get(
  "/search",
  validateAirqoTenantOnly,
  pinAirqoTenant,
  enhancedJWTAuth,
  requireAirQoSuperAdmin,
  searchTokens,
  pagination(50, 100),
  createTokenController.searchTokens,
);

/******************** Cross-service honeypot flag endpoint **************
 * Called by downstream services (e.g. device-registry) to report a
 * honeypot hit for a token they cannot suspend themselves (token DB lives
 * only in auth-service).  Protected by JWT — not reachable from outside.
 *************************************************************************/
router.post(
  "/honeypot-flag",
  validateAirqoTenantOnly,
  enhancedJWTAuth,
  createTokenController.honeypotFlag,
);

/*************************** Honeypot routes *****************************
 * These paths look plausible but are NOT documented anywhere.
 * Any request reaching them is flagged and the token auto-suspended.
 *************************************************************************/
router.get("/export-all", honeypotHandler);
router.get("/dump", honeypotHandler);
router.get("/admin/export", honeypotHandler);
router.post("/bulk-export", honeypotHandler);
router.get("/internal/all-tokens", honeypotHandler);

/*************************** Get TOKEN's information ********************* */
router.get(
  "/:token",
  validateTenant,
  validateTokenParam,
  // No pagination for single item retrieval
  enhancedJWTAuth,
  createTokenController.list,
);

module.exports = router;
