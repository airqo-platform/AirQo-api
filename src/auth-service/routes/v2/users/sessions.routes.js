// Login tokens, signed-in devices and signing out everywhere.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { validate } = require("@validators/common");
const { enhancedJWTAuth, refreshTokenAuth } = require("@middleware/passport");
const rateLimiter = require("@middleware/rate-limiter");
const { trackApiUsage } = require("@middleware/usage-tracker.middleware");
const { requirePermissions } = require("@middleware/permissionAuth");
const { requireOwnAccount } = require("@middleware/user-access");

module.exports = (router) => {
  router.post(
    "/token/refresh",
    rateLimiter.apiGeneral,
    refreshTokenAuth,
    userController.refreshToken,
  );

  // Sign out everywhere: revokes every login token issued to the caller so far.
  router.post(
    "/sessions/revoke",
    rateLimiter.apiGeneral,
    enhancedJWTAuth,
    userValidations.revokeOwnSessions,
    userController.revokeOwnSessions,
  );

  // Admin: revoke every login token of another user (leaked token, compromise).
  router.post(
    "/admin/users/:user_id/sessions/revoke",
    enhancedJWTAuth,
    requirePermissions(["SYSTEM_ADMIN"]),
    userValidations.revokeUserSessions,
    userController.revokeUserSessions,
  );

  router.post(
    "/generate-token",
    enhancedJWTAuth,
    userValidations.generateToken,
    requirePermissions(["TOKEN_GENERATE"]),
    validate,
    requireOwnAccount(),
    userController.generateOptimizedToken,
  );

  router.get(
    "/analyze-tokens/:userId",
    enhancedJWTAuth,
    userValidations.analyzeTokenStrategies,
    requirePermissions(["SYSTEM_ADMIN"]),
    validate,
    userController.analyzeTokenStrategies,
  );

  router.put(
    "/token-strategy",
    enhancedJWTAuth,
    userValidations.updateTokenStrategy,
    validate,
    requireOwnAccount(),
    userController.updateTokenStrategy,
  );

  router.get(
    "/known-devices",
    enhancedJWTAuth,
    userValidations.tenant,
    validate,
    userController.listKnownDevices,
  );

  router.get(
    "/admin/token-analytics",
    enhancedJWTAuth,
    requirePermissions(["SYSTEM_ADMIN"]),
    async (req, res) => {
      try {
        const { tokenConfig } = require("@config/tokenStrategyConfig");
        const UserModel = require("@models/User");
        const tenant = req.query.tenant || "airqo";
        const strategyDistribution = await UserModel(tenant).aggregate([
          {
            $group: {
              _id: "$preferredTokenStrategy",
              count: { $sum: 1 },
              users: { $push: { id: "$_id", email: "$email" } },
            },
          },
          { $sort: { count: -1 } },
        ]);
        const performanceMetrics = tokenConfig.getPerformanceMetrics();
        const recommendations = tokenConfig.getPerformanceBasedRecommendations();
        res.json({
          success: true,
          message: "Token analytics retrieved successfully",
          data: {
            strategyDistribution,
            performanceMetrics,
            recommendations,
            configSnapshot: tokenConfig.exportConfig(),
          },
        });
      } catch (error) {
        res.status(500).json({
          success: false,
          message: "Failed to retrieve token analytics",
          error: error.message,
        });
      }
    },
  );

  router.post("/verify", enhancedJWTAuth, trackApiUsage, userController.verify);
};
