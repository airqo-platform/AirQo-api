// Signing in and out: password, email code and guest.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const {
  setLocalAuth,
  setGuestToken,
  authLocal,
  authGuest,
  enhancedJWTAuth,
} = require("@middleware/passport");
const rateLimiter = require("@middleware/rate-limiter");
const { validate } = require("@validators/common");

module.exports = (router) => {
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

  // Get organization by slug (for branded login page)
  router.get(
    "/organizations/:org_slug",
    userValidations.getOrganizationBySlug,
    userController.getOrganizationBySlug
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

  router.post(
    "/check-email",
    rateLimiter.login,
    userValidations.checkEmail,
    userController.checkEmail
  );
};
