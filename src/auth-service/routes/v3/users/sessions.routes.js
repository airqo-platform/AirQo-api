// Login tokens, signed-in devices and signing out everywhere.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const constants = require("@config/constants");
const { enhancedJWTAuth } = require("@middleware/passport");
const { trackApiUsage } = require("@middleware/usage-tracker.middleware");
const { requirePermissions } = require("@middleware/permissionAuth");
const { requireOwnAccount } = require("@middleware/user-access");
const { validate } = require("@validators/common");

module.exports = (router) => {
  /**
   * @route POST /api/v2/users/generate-token
   * @desc Generate optimized token for existing session
   * @access Private
   * @body {string} userId - User ID
   * @body {string} [strategy] - Token strategy
   * @body {object} [options] - Token options
   */
  router.post(
    "/generate-token",
    enhancedJWTAuth,
    userValidations.generateToken,
    requirePermissions([constants.TOKEN_GENERATE]),
    validate,
    requireOwnAccount(),
    userController.generateOptimizedToken
  );

  /**
   * @route GET /api/v2/users/analyze-tokens/:userId
   * @desc Analyze token sizes across different strategies
   * @access Private - Admin only
   * @params {string} userId - User ID to analyze
   */
  router.get(
    "/analyze-tokens/:userId",
    enhancedJWTAuth,
    userValidations.analyzeTokenStrategies,
    requirePermissions([constants.SYSTEM_ADMIN]),
    validate,
    userController.analyzeTokenStrategies
  );

  /**
   * @route PUT /api/v2/users/token-strategy
   * @desc Update user's preferred token strategy
   * @access Private
   * @body {string} [userId] - User ID (defaults to authenticated user)
   * @body {string} strategy - New token strategy
   */
  router.put(
    "/token-strategy",
    enhancedJWTAuth,
    userValidations.updateTokenStrategy,
    validate,
    requireOwnAccount(),
    userController.updateTokenStrategy
  );

  /**
   * @route GET /api/v3/users/known-devices
   * @desc Get the authenticated user's known sign-in devices
   * @access Private
   */
  router.get(
    "/known-devices",
    enhancedJWTAuth,
    userValidations.tenant,
    validate,
    userController.listKnownDevices
  );

  /**
   * @route GET /api/v2/users/admin/token-analytics
   * @desc Get token strategy analytics across all users
   * @access Private - Admin only
   */
  router.get(
    "/admin/token-analytics",
    enhancedJWTAuth,
    requirePermissions([constants.SYSTEM_ADMIN]),
    async (req, res) => {
      try {
        const { tokenConfig } = require("@config/tokenStrategyConfig");
        const UserModel = require("@models/User");
        const tenant = req.query.tenant || "airqo";

        // Get strategy distribution
        const strategyDistribution = await UserModel(tenant).aggregate([
          {
            $group: {
              _id: "$preferredTokenStrategy",
              count: { $sum: 1 },
              users: { $push: { id: "$_id", email: "$email" } },
            },
          },
          {
            $sort: { count: -1 },
          },
        ]);

        // Get performance metrics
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
    }
  );

  router.post("/verify", enhancedJWTAuth, trackApiUsage, userController.verify);
};
