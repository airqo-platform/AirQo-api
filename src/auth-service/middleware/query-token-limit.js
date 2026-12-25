const {
  queryTokenRateLimiter,
} = require("@middleware/rate-limit.middleware");
const { specificRouteUris, matchesRoute } = require("@middleware/passport");

// The gateway's check for requests that carry a query token.
const TOKEN_VERIFY_PATH = /^\/api\/v2\/users\/tokens\/[^/]+\/verify\/?$/;

/**
 * True when the request itself is GET /api/v2/users/tokens/:token/verify.
 *
 * Decided from the path being served, never from x-original-uri: that route
 * runs tokenVerifyIpRateLimiter and tokenVerifyRateLimiter, so anything exempted
 * here is still limited there. A "token=" in the forwarded URI proves nothing.
 */
const isTokenVerifyRequest = (req) => {
  const path = (req.originalUrl || req.url || "").split("?")[0];
  return req.method === "GET" && TOKEN_VERIFY_PATH.test(path);
};

/**
 * Limits query-token-only endpoints to 10 req/min per IP for requests that do
 * not carry a token. Uses the same URI set and matching logic as the
 * JWT-blocking check in passport.js so the two are always in sync.
 *
 * Token requests are exempt because many callers share one IP at the gateway
 * (cluster node IPs, the Nexus server), and nginx turns a 429 from this check
 * into a 500 for the end user.
 */
const queryTokenLimit = (req, res, next) => {
  if (isTokenVerifyRequest(req)) return next();

  const forwardedUri = req.headers["x-original-uri"] || null;
  const localUri = req.originalUrl || req.url;
  if (
    (forwardedUri && matchesRoute(forwardedUri, specificRouteUris)) ||
    matchesRoute(localUri, specificRouteUris)
  ) {
    return queryTokenRateLimiter(req, res, next);
  }
  return next();
};

module.exports = { queryTokenLimit, isTokenVerifyRequest };
