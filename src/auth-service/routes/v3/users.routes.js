// users.routes.js
const express = require("express");
const router = express.Router();
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const constants = require("@config/constants");
const {
  setLocalAuth,
  setGoogleAuth,
  authGoogleCallback,
  setGuestToken,
  authLocal,
  authGuest,
  authGoogle,
  enhancedJWTAuth,
} = require("@middleware/passport");
const { accountUpdateAccess } = require("@middleware/account-update-access");
const rateLimiter = require("@middleware/rate-limiter");
const captchaMiddleware = require("@middleware/captcha");
const { signupProtection } = require("@middleware/signup-protection");
const analyticsMiddleware = require("@middleware/analytics");
const { trackApiUsage } = require("@middleware/usage-tracker.middleware");

const {
  requirePermissions,
  requireAllPermissions,
  requireGroupPermissions,
  requireGroupMembership,
  debugPermissions,
} = require("@middleware/permissionAuth");

const { validate, headers, pagination } = require("@validators/common");

router.use(headers);
router.use(userValidations.pagination);

// ================================
// AUTHENTICATION ROUTES
// ================================

/**
 * @route POST /api/v2/users/login-enhanced
 * @desc Enhanced login with comprehensive role/permission data and optimized tokens
 * @access Public
 * @body {string} email - User email
 * @body {string} password - User password
 * @body {string} [preferredStrategy] - Token strategy preference
 * @body {boolean} [includeDebugInfo] - Include debug information (dev only)
 * @query {string} [tenant] - Tenant identifier
 */
router.post(
  "/login-enhanced",
  rateLimiter.login,
  userValidations.loginEnhanced,
  validate,
  userController.loginEnhanced
);

/**
 * @route POST /api/v2/users/login-legacy-compatible
 * @desc Legacy compatible login endpoint
 * @access Public
 */
router.post(
  "/login-legacy-compatible",
  rateLimiter.login,
  userValidations.loginLegacyCompatible,
  validate,
  userController.loginLegacyCompatible
);

/**
 * @route POST /api/v2/users/admin/cleanup
 * @desc Perform administrative cleanup tasks on user data.
 * @access Private - Requires SYSTEM_ADMIN permission
 * @body {string} cleanupType - The type of cleanup to perform (e.g., "fix-missing-group-roles").
 * @body {boolean} [dryRun=true] - If true, simulates the cleanup without making changes.
 */
router.post(
  "/admin/cleanup",
  enhancedJWTAuth,
  requirePermissions([constants.SYSTEM_ADMIN]),
  userValidations.userCleanup,
  userController.cleanup
);

// ================================
// TOKEN MANAGEMENT ROUTES
// ================================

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
  userController.generateOptimizedToken
);

/**
 * @route POST /api/v2/users/refresh-permissions
 * @desc Refresh user permissions and optionally regenerate token
 * @access Private
 * @body {string} [userId] - User ID (defaults to authenticated user)
 * @body {string} [strategy] - Token strategy for regeneration
 */
router.post(
  "/refresh-permissions",
  enhancedJWTAuth,
  userValidations.refreshPermissions,
  validate,
  userController.refreshPermissions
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
  userController.updateTokenStrategy
);

// ================================
// PERMISSION & CONTEXT ROUTES
// ================================

/**
 * @route GET /api/v2/users/context-permissions
 * @desc Get user permissions in specific context (group)
 * @access Private
 * @query {string} [userId] - User ID (defaults to authenticated user)
 * @query {string} [contextId] - Context ID (group ID)
 * @query {string} [contextType] - Context type ('group')
 */
router.get(
  "/context-permissions",
  enhancedJWTAuth,
  userValidations.getContextPermissions,
  (req, res, next) => {
    const target = req.query.userId || req.body?.userId;
    if (!target || target.toString() === req.user._id.toString()) return next();
    return requirePermissions([constants.USER_VIEW])(req, res, next);
  },
  validate,
  userController.getContextPermissions
);

/**
 * @route GET /api/v2/users/profile/enhanced
 * @desc Get comprehensive user profile with all permissions and roles
 * @access Private
 */
router.get(
  "/profile/enhanced",
  enhancedJWTAuth,
  userController.getEnhancedProfile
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
 * @route GET /api/v3/users/email-queue
 * @desc Admin diagnostic view of the email queue (pending/processing/failed jobs)
 * @access Private (SYSTEM_ADMIN)
 */
router.get(
  "/email-queue",
  enhancedJWTAuth,
  requirePermissions([constants.SYSTEM_ADMIN]),
  userValidations.listEmailQueue,
  validate,
  userController.listEmailQueue
);

// ================================
// GROUP-SPECIFIC ROUTES
// ================================

/**
 * @route GET /api/v2/users/groups/:grp_id/permissions
 * @desc Get user's permissions within a specific group
 * @access Private - Group members only
 */
router.get(
  "/groups/:grp_id/permissions",
  enhancedJWTAuth,
  requireGroupMembership("grp_id"),
  (req, res) => {
    req.query.contextId = req.params.grp_id;
    req.query.contextType = "group";
    userController.getContextPermissions(req, res);
  }
);

// ================================
// ADMIN & DEBUG ROUTES
// ================================

/**
 * @route GET /api/v2/users/debug/permissions/:userId
 * @desc Debug user permissions (development only)
 * @access Private - Admin only
 */
router.get(
  "/debug/permissions/:userId",
  enhancedJWTAuth,
  userValidations.debugPermissions,
  requirePermissions([constants.SYSTEM_ADMIN]),
  debugPermissions(),
  async (req, res) => {
    try {
      const RBACService = require("@services/rbac.service");
      const userId = req.params.userId;
      const tenant = req.query.tenant || "airqo";

      const rbacService = new RBACService(tenant);
      const debugInfo = await rbacService.debugUserPermissions(userId);

      res.json({
        success: true,
        message: "Debug information retrieved successfully",
        data: debugInfo,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        message: "Failed to retrieve debug information",
        error: error.message,
      });
    }
  }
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

// Get organization by slug (for branded login page)
router.get(
  "/organizations/:org_slug",
  userValidations.getOrganizationBySlug,
  userController.getOrganizationBySlug
);

// Register via branded URL
router.post(
  "/register/:org_slug",
  rateLimiter.registration,
  captchaMiddleware.verify,
  analyticsMiddleware.trackRegistration,
  userValidations.registerViaOrgSlug,
  userController.registerViaOrgSlug
);

router.get(
  "/deleteMobileUserData/:userId/:token",
  userValidations.deleteMobileUserData,
  userController.deleteMobileUserData
);

router.post(
  "/loginUser",
  rateLimiter.login,
  userValidations.login,
  setLocalAuth,
  authLocal,
  userController.login
);

router.post(
  "/login",
  rateLimiter.login,
  userValidations.login,
  setLocalAuth,
  authLocal,
  userController.login
);

router.post(
  "/login-with-details",
  rateLimiter.login,
  userValidations.login,
  setLocalAuth,
  authLocal,
  userController.loginWithDetails
);

router.get(
  "/logout",
  userValidations.tenant,
  enhancedJWTAuth,
  userController.logout
);

// Issue a guest token
router.post("/guest/token", userValidations.tenant, setGuestToken);

// Consume a provided guest token to establish session/context
router.post("/guest", userValidations.tenant, authGuest, userController.guest);

router.post(
  "/emailLogin",
  userValidations.emailLogin,
  userController.loginInViaEmail
);

router.post(
  "/emailAuth/:purpose?",
  userValidations.emailAuth,
  userController.emailAuth
);

router.post(
  "/completeEmailLogin",
  userValidations.completeEmailLogin,
  userController.completeEmailLogin
);

// Decommissioned — responds 410 Gone. Use POST /feedback/submit.
router.post("/feedback", userController.sendFeedback);

router.post(
  "/firebase/lookup",
  userValidations.firebaseLookup,
  userController.lookUpFirebaseUser
);

router.post(
  "/firebase/create",
  userValidations.firebaseCreate,
  userController.createFirebaseUser
);

router.post(
  "/firebase/login",
  userValidations.firebaseLogin,
  userController.loginWithFirebase
);

router.post(
  "/firebase/signup",
  userValidations.firebaseSignup,
  userController.signUpWithFirebase
);

router.post(
  "/syncAnalyticsAndMobile",
  userValidations.syncAnalyticsAndMobile,
  userController.syncAnalyticsAndMobile
);

router.post(
  "/emailReport",
  userValidations.emailReport,
  enhancedJWTAuth,
  userController.emailReport
);

router.post(
  "/firebase/verify",
  userValidations.firebaseVerify,
  userController.verifyFirebaseCustomToken
);

router.post("/verify", enhancedJWTAuth, trackApiUsage, userController.verify);

router.get(
  "/combined",
  userValidations.tenant,
  enhancedJWTAuth,
  userController.listUsersAndAccessRequests
);

router.get(
  "/verify/:user_id/:token",
  rateLimiter.emailVerification,
  userValidations.verifyEmail,
  userController.verifyEmail
);

router.get(
  "/auth/google/callback",
  setGoogleAuth,
  authGoogleCallback,
  userController.googleCallback
);

router.get("/auth/google", setGoogleAuth, authGoogle, userController.login);

router.get("/", userValidations.tenant, enhancedJWTAuth, userController.list);

router.post(
  "/registerUser",
  ...signupProtection,
  userValidations.registerUser,
  userController.register
);

router.post(
  "/",
  ...signupProtection,
  userValidations.createUser,
  userController.create
);

router.put(
  "/updatePasswordViaEmail",
  userValidations.updatePasswordViaEmail,
  userController.updateForgottenPassword
);

router.put(
  "/updatePassword",
  userValidations.updatePassword,
  enhancedJWTAuth,
  userController.updateKnownPassword
);

router.post(
  "/forgotPassword",
  userValidations.forgotPassword,
  userController.forgot
);

router.post(
  "/reset-password-request",
  userValidations.resetPasswordRequest,
  userController.resetPasswordRequest
);

router.post(
  "/check-email",
  rateLimiter.login,
  userValidations.checkEmail,
  userController.checkEmail
);

router.post(
  "/reset-password/:token",
  userValidations.resetPassword,
  userController.resetPassword
);

router.post(
  "/register",
  ...signupProtection,
  userValidations.createUser,
  userController.registerMobileUser
);

router.post(
  "/verify-email/:token",
  userValidations.verifyMobileEmail,
  userController.verifyMobileEmail
);

router.put(
  "/",
  userValidations.updateUser,
  accountUpdateAccess("profile"),
  userController.update
);

router.put(
  "/:user_id",
  userValidations.updateUserById,
  accountUpdateAccess("profile"),
  userController.update
);

router.delete(
  "/",
  userValidations.deleteUser,
  enhancedJWTAuth,
  requirePermissions([constants.USER_DELETE]),
  userController.delete
);

router.delete(
  "/:user_id",
  userValidations.deleteUserById,
  enhancedJWTAuth,
  requirePermissions([constants.USER_DELETE]),
  userController.delete
);

router.post(
  "/newsletter/subscribe",
  userValidations.newsletterSubscribe,
  userController.subscribeToNewsLetter
);

router.post(
  "/newsletter/resubscribe",
  userValidations.newsletterResubscribe,
  userController.reSubscribeToNewsLetter
);

router.post(
  "/newsletter/unsubscribe",
  userValidations.newsletterUnsubscribe,
  userController.unSubscribeFromNewsLetter
);

router.get(
  "/stats",
  userValidations.tenant,
  enhancedJWTAuth,
  userController.listStatistics
);

router.get(
  "/cache",
  userValidations.cache,
  enhancedJWTAuth,
  userController.listCache
);

router.get(
  "/logs",
  userValidations.tenant,
  enhancedJWTAuth,
  userController.listLogs
);

router.post(
  "/subscribe/:type",
  userValidations.subscribeToNotifications,
  userController.subscribeToNotifications
);

router.post(
  "/unsubscribe/:type",
  userValidations.unSubscribeFromNotifications,
  userController.unSubscribeFromNotifications
);

router.post(
  "/notification-status/:type",
  userValidations.notificationStatus,
  userController.checkNotificationStatus
);

router.get(
  "/:user_id",
  userValidations.getUser,
  enhancedJWTAuth,
  (req, res, next) => {
    if (req.params.user_id.toString() === req.user._id.toString())
      return next();
    return requirePermissions([constants.USER_VIEW])(req, res, next);
  },
  userController.list
);

// ================================
// ERROR HANDLING
// ================================

// Handle 404 for undefined routes
router.use("*", (req, res) => {
  res.status(404).json({
    success: false,
    message: "user route endpoint not found",
  });
});

module.exports = router;
