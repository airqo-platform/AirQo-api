//src/auth-service/middleware/rate-limiter.js
// middleware/rate-limiter.js - Modern Redis v4 Compatible with rate-limit-redis
const rateLimit = require("express-rate-limit");
const { RedisStore } = require("rate-limit-redis"); // Named import
const redis = require("@config/redis");
const constants = require("@config/constants");
const { recordSignupEvent } = require("@utils/common/signup-tally.util");
const log4js = require("log4js");
const logger = log4js.getLogger(`${constants.ENVIRONMENT} -- rate-limiter`);

// Cache for limiters to avoid recreating them constantly
const rangeCheck = require("ip-range-check");

const limiterCache = new Map();

// RATE_LIMIT_WHITELIST is a comma-separated env string of IPs and CIDR
// ranges. Match whole entries (exact IP or inside a range); a plain string
// .includes() would let any IP that is a substring of an entry through and
// never match a range.
const whitelistEntries = () => {
  const raw = constants.RATE_LIMIT_WHITELIST;
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === "string"
      ? raw.split(",")
      : [];
  return list.map((entry) => String(entry).trim()).filter(Boolean);
};

// Addresses inside the cluster or a private network. One of them can stand for
// many people, when the gateway passes on its own address.
const INTERNAL_RANGES = [
  "10.0.0.0/8",
  "172.16.0.0/12",
  "192.168.0.0/16",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "::1/128",
  "fc00::/7",
];

const isInternalIp = (ip) => {
  try {
    return rangeCheck(String(ip || "").replace(/^::ffff:/, ""), INTERNAL_RANGES);
  } catch (error) {
    return false;
  }
};

const isWhitelistedIp = (ip) => {
  if (!ip) return false;
  const candidates = [...new Set([String(ip), String(ip).replace(/^::ffff:/, "")])];
  return whitelistEntries().some((entry) =>
    candidates.some((candidate) => {
      if (candidate === entry) return true;
      if (!entry.includes("/")) return false;
      try {
        return rangeCheck(candidate, entry);
      } catch (error) {
        return false;
      }
    }),
  );
};

// The matched route, not the URL: a caller can write that in endless ways.
const signupRouteOf = (req) => (req.route && req.route.path) || "unknown";

// The client IP as set by HAProxy (never x-forwarded-for, which clients can
// inject), falling back to req.ip.
const trustedClientIp = (req) =>
  req.headers["x-client-ip"] || req.headers["x-client-original-ip"] || req.ip;

// Enhanced Redis availability check
// `redis` here is the wrapper exported by @config/redis, not the raw client —
// it has no isOpen/isReady of its own (those previously always evaluated
// undefined, so this check always returned false and the Redis-backed path
// below was silently dead). redisUtils.isAvailable() is the wrapper's own
// correct isOpen/isReady check.
const isRedisAvailable = () => {
  try {
    return !!(redis && redis.redisUtils && redis.redisUtils.isAvailable());
  } catch (error) {
    logger.warn(`Redis availability check failed: ${error.message}`);
    return false;
  }
};

// Test Redis connectivity with timeout. Delegates to the wrapper's own
// redisUtils.ping(), which already races a timeout and returns a boolean —
// there's no bare redis.ping() on the wrapper to call directly.
const testRedisConnectivity = async (timeoutMs = 3000) => {
  if (!isRedisAvailable()) {
    return false;
  }

  try {
    return await redis.redisUtils.ping(timeoutMs);
  } catch (error) {
    logger.warn(`Redis connectivity test failed: ${error.message}`);
    return false;
  }
};

// Create Redis store with modern rate-limit-redis
const createRedisStore = (options) => {
  try {
    const store = new RedisStore({
      // Function to send commands to Redis. `redis.sendCommand` doesn't
      // exist on the wrapper — the raw node-redis client (which has it) is
      // exported separately as `redis.redis`.
      sendCommand: (...args) => redis.redis.sendCommand(args),

      // Key prefix for this store
      prefix: options.prefix || "rl:",

      // Whether to reset the expiry for a key whenever its hit count changes
      resetExpiryOnChange: true,
    });
    // The constructor starts script loads that nothing may await. If Redis fails
    // then, the unhandled rejection would trigger the server's shutdown handler.
    // Later increments still see the failure and retry the load themselves.
    store.incrementScriptSha.catch(() => {});
    store.getScriptSha.catch(() => {});
    return store;
  } catch (error) {
    logger.error(`Failed to create RedisStore: ${error.message}`);
    throw error;
  }
};

// Create rate limiter configuration
const createLimiterConfig = (options, useRedis = false) => {
  const config = {
    windowMs: options.windowMs,
    max: options.max,
    message: {
      error: options.message,
      code: "RATE_LIMIT_EXCEEDED",
      retryAfter: Math.ceil(options.windowMs / 1000),
    },
    standardHeaders: true,
    legacyHeaders: false,
    skipFailedRequests: false,
    skipSuccessfulRequests: false,
    // If the store throws at request time (Redis blip, this file's own
    // sendCommand wiring, etc.), allow the request through rather than
    // propagating to Express's error handler — express-rate-limit's async
    // wrapper routes store errors to next(error) regardless of the try/catch
    // in createDynamicLimiter below, so this is the only place that can
    // actually make a live store error fail open instead of erroring the
    // request.
    passOnStoreError: true,
    // Suppress both trust-proxy and IPv6-fallback validations — keyGenerator reads
    // HAProxy-set headers (x-client-ip / x-client-original-ip) that clients cannot
    // spoof, so req.ip trustworthiness and IPv6 normalisation are not concerns here.
    validate: { trustProxy: false, keyGeneratorIpFallback: false },

    // Key by the HAProxy-set header. x-forwarded-for is intentionally avoided
    // because clients can inject arbitrary values into it. A limiter can pass
    // its own keyGenerator; the default (IP + User-Agent) is unchanged.
    keyGenerator:
      typeof options.keyGenerator === "function"
        ? options.keyGenerator
        : (req) => {
            const ip = trustedClientIp(req);
            const userAgent = req.headers["user-agent"] || "unknown";
            return `${ip}:${userAgent.slice(0, 50)}`;
          },

    // Custom handler for when limit is exceeded
    handler: (req, res, next) => {
      // Monitor-only limiters log what they would have blocked and let the
      // request through (used to size a limit from real traffic first).
      if (typeof options.monitorOnly === "function" && options.monitorOnly()) {
        logger.info(
          `[${options.prefix}] monitor: limit of ${options.max} per ${Math.round(
            options.windowMs / 60000,
          )} min exceeded`,
          { path: req.path, method: req.method },
        );
        if (typeof options.onMonitor === "function") options.onMonitor(req);
        return next();
      }

      if (typeof options.onBlocked === "function") options.onBlocked(req);

      const retryAfter = Math.ceil(options.windowMs / 1000);

      logger.warn(`Rate limit exceeded for ${req.ip} on ${options.prefix}`, {
        ip: req.ip,
        userAgent: req.headers["user-agent"],
        path: req.path,
        method: req.method,
      });

      res.status(429).json({
        error: options.message,
        code: "RATE_LIMIT_EXCEEDED",
        retryAfter: retryAfter,
        limit: options.max,
        windowMs: options.windowMs,
      });
    },

    // Skip function for certain conditions
    skip: (req) => {
      // Skip rate limiting for health checks
      if (req.path === "/health" || req.path === "/ping") {
        return true;
      }

      // Skip for whitelisted IPs (if configured). Use the same trusted header
      // extraction as keyGenerator so whitelist checks can't be bypassed via XFF.
      const clientIp =
        req.headers["x-client-ip"] ||
        req.headers["x-client-original-ip"] ||
        req.ip;
      if (isWhitelistedIp(clientIp)) {
        return true;
      }

      if (options.skipInternalIps && isInternalIp(clientIp)) {
        return true;
      }

      return false;
    },
  };

  // Add Redis store if available
  if (useRedis) {
    try {
      config.store = createRedisStore({
        prefix: `rl:${options.prefix}:`,
        keyGenerator: config.keyGenerator,
      });

      logger.debug(`Redis store configured for ${options.prefix}`);
    } catch (error) {
      logger.warn(
        `Failed to configure Redis store for ${options.prefix}: ${error.message}`
      );
      // Will fall back to memory store
    }
  }

  return config;
};

// Create a dynamic limiter that checks Redis at runtime
const createDynamicLimiter = (options) => {
  const cacheKey = `${options.prefix}_${options.windowMs}_${options.max}`;

  return async (req, res, next) => {
    try {
      // Test Redis connectivity at runtime
      const redisConnected = await testRedisConnectivity(2000);
      const useRedis = redisConnected && isRedisAvailable();

      const limiterKey = useRedis ? `redis_${cacheKey}` : `memory_${cacheKey}`;

      // Create or get cached limiter. Cap the cache at 100 entries — each
      // unique limiter config produces at most 3 keys (redis/memory/fallback),
      // so this supports ~33 distinct rate-limit configs before evicting the
      // oldest. Prevents unbounded growth when Redis availability flips often.
      const evictIfNeeded = () => {
        if (limiterCache.size >= 100) {
          const oldestKey = limiterCache.keys().next().value;
          limiterCache.delete(oldestKey);
        }
      };

      if (!limiterCache.has(limiterKey)) {
        evictIfNeeded();
        const config = createLimiterConfig(options, useRedis);
        const limiter = rateLimit(config);

        limiterCache.set(limiterKey, limiter);

        if (useRedis) {
          logger.debug(
            `Created Redis-backed rate limiter for ${options.prefix}`
          );
        } else {
          logger.warn(
            `⚠️ Redis not available. Created memory-backed rate limiter for ${options.prefix}`
          );
        }
      }

      const limiter = limiterCache.get(limiterKey);
      return limiter(req, res, next);
    } catch (error) {
      // Critical error handling - always fallback to memory store
      logger.error(
        `Rate limiter critical error for ${options.prefix}: ${error.message}`
      );

      const fallbackKey = `fallback_${cacheKey}`;

      if (!limiterCache.has(fallbackKey)) {
        evictIfNeeded();
        const fallbackConfig = createLimiterConfig(options, false);
        const fallbackLimiter = rateLimit(fallbackConfig);

        limiterCache.set(fallbackKey, fallbackLimiter);
        logger.info(`Created fallback memory limiter for ${options.prefix}`);
      }

      return limiterCache.get(fallbackKey)(req, res, next);
    }
  };
};

// Environment-based bypassing
const shouldBypassRateLimiting = () => {
  return (
    constants.ENVIRONMENT !== "PRODUCTION ENVIRONMENT" &&
    constants.BYPASS_RATE_LIMIT === true
  );
};

// Conditional rate limiter wrapper
const conditionalRateLimiter = (limiter) => {
  return (req, res, next) => {
    if (shouldBypassRateLimiting()) {
      logger.info(
        `Rate limiting bypassed for ${req.path} in ${constants.ENVIRONMENT} environment`
      );
      return next();
    }
    return limiter(req, res, next);
  };
};

// Define rate limiters with enhanced configurations
const brandedLoginLimiter = createDynamicLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 5, // 5 requests per window
  prefix: "branded_login",
  message:
    "Too many login attempts from this IP. Please try again in 15 minutes.",
});

const registrationLimiter = createDynamicLimiter({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 3, // 3 registrations per hour
  prefix: "registration",
  message:
    "Too many registration attempts from this IP. Please try again in 1 hour.",
});

// Sign-up limiter for the main registration routes. Sized by env and
// monitor-only unless SIGNUP_PROTECTION_MODE is "enforce" (see
// middleware/signup-protection.js).
const signupLimiter = createDynamicLimiter({
  windowMs: constants.SIGNUP_RATE_LIMIT_WINDOW_MINUTES * 60 * 1000,
  max: constants.SIGNUP_RATE_LIMIT_MAX,
  prefix: "signup",
  message: "Too many sign-up attempts. Please try again later.",
  monitorOnly: () => constants.SIGNUP_PROTECTION_MODE !== "enforce",
  // Count by client IP only: a bot can rotate its User-Agent freely.
  keyGenerator: (req) => `signup:${trustedClientIp(req)}`,
  // Limiting a shared internal address would block unrelated people.
  skipInternalIps: true,
  onBlocked: (req) =>
    recordSignupEvent("rate_limit_exceeded", signupRouteOf(req)),
  // stdout, so `kubectl logs` shows it (the app log goes to a file).
  onMonitor: (req) => {
    recordSignupEvent("rate_limit_exceeded", signupRouteOf(req));
    console.log(
      JSON.stringify({
        tag: "signup-protection",
        event: "rate_limit_exceeded",
        mode: "monitor",
        path: String(req.originalUrl || req.path || "").split("?")[0],
      }),
    );
  },
});

const loginLimiter = createDynamicLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 10, // 10 requests per window
  prefix: "login_attempts",
  message:
    "Too many login attempts from this IP. Please try again in 15 minutes.",
});

// Additional specialized limiters
const passwordResetLimiter = createDynamicLimiter({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 5, // 5 password reset requests per hour
  prefix: "password_reset",
  message: "Too many password reset requests. Please try again in 1 hour.",
});

const apiLimiter = createDynamicLimiter({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 100, // 100 API requests per window
  prefix: "api_general",
  message: "API rate limit exceeded. Please slow down your requests.",
});

const emailVerificationLimiter = createDynamicLimiter({
  windowMs: 60 * 60 * 1000, // 1 hour
  max: 10, // 10 verification attempts per hour (allows for legitimate re-clicks)
  prefix: "email_verification",
  message: "Too many verification attempts. Please try again in 1 hour.",
});

// Enhanced monitoring and debugging utilities
const getRateLimiterStats = async () => {
  const redisAvailable = isRedisAvailable();
  let redisConnectivity = false;

  if (redisAvailable) {
    redisConnectivity = await testRedisConnectivity();
  }

  return {
    redis: {
      available: redisAvailable,
      connected: redisConnectivity,
      client: {
        isOpen: redis?.redis?.isOpen || false,
        isReady: redis?.redis?.isReady || false,
      },
    },
    cache: {
      size: limiterCache.size,
      keys: Array.from(limiterCache.keys()),
      types: {
        redis: Array.from(limiterCache.keys()).filter((k) =>
          k.startsWith("redis_")
        ).length,
        memory: Array.from(limiterCache.keys()).filter((k) =>
          k.startsWith("memory_")
        ).length,
        fallback: Array.from(limiterCache.keys()).filter((k) =>
          k.startsWith("fallback_")
        ).length,
      },
    },
    environment: {
      current: constants.ENVIRONMENT,
      bypassEnabled: shouldBypassRateLimiting(),
    },
  };
};

const clearLimiterCache = () => {
  const stats = {
    previousSize: limiterCache.size,
    clearedKeys: Array.from(limiterCache.keys()),
  };

  limiterCache.clear();

  logger.info(`Rate limiter cache cleared`, stats);

  return {
    success: true,
    message: `Cleared ${stats.previousSize} cached limiters`,
    details: stats,
  };
};

// Health check for rate limiter system
const healthCheck = async () => {
  try {
    const stats = await getRateLimiterStats();

    return {
      status: "healthy",
      redis: stats.redis.connected ? "connected" : "disconnected",
      fallbackReady: true,
      cacheSize: stats.cache.size,
      timestamp: new Date().toISOString(),
    };
  } catch (error) {
    logger.error(`Rate limiter health check failed: ${error.message}`);

    return {
      status: "degraded",
      redis: "error",
      fallbackReady: true,
      error: error.message,
      timestamp: new Date().toISOString(),
    };
  }
};

// Graceful shutdown handler
const gracefulShutdown = async () => {
  logger.info("Shutting down rate limiter...");

  try {
    // Clear cache
    clearLimiterCache();

    // Close Redis connections if needed
    if (redis && redis.redis && redis.redis.isOpen) {
      logger.info(
        "Rate limiter cache cleared, Redis connection managed externally"
      );
    }

    return { success: true };
  } catch (error) {
    logger.error(`Error during rate limiter shutdown: ${error.message}`);
    return { success: false, error: error.message };
  }
};

// Export all limiters and utilities
module.exports = {
  // Main rate limiters
  login: conditionalRateLimiter(loginLimiter),
  brandedLogin: conditionalRateLimiter(brandedLoginLimiter),
  registration: conditionalRateLimiter(registrationLimiter),
  signup: conditionalRateLimiter(signupLimiter),
  isWhitelistedIp,
  isInternalIp,
  trustedClientIp,
  signupRouteOf,
  passwordReset: conditionalRateLimiter(passwordResetLimiter),
  apiGeneral: conditionalRateLimiter(apiLimiter),
  emailVerification: conditionalRateLimiter(emailVerificationLimiter),

  // Utility functions
  getRateLimiterStats,
  clearLimiterCache,
  healthCheck,
  gracefulShutdown,
  isRedisAvailable,
  testRedisConnectivity,

  // Advanced utilities
  createDynamicLimiter,
  conditionalRateLimiter,

  // For testing purposes
  __internal: {
    limiterCache,
    createLimiterConfig,
    createRedisStore,
  },
};
