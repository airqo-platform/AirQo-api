// Signing in and out: password, email code and guest.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { validate } = require("@validators/common");
const {
  setLocalAuth,
  setGuestToken,
  authLocal,
  authGuest,
  enhancedJWTAuth,
} = require("@middleware/passport");
const rateLimiter = require("@middleware/rate-limiter");

module.exports = (router) => {
  router.post(
    "/login-enhanced",
    userValidations.loginEnhanced,
    validate,
    userController.loginEnhanced,
  );

  router.post(
    "/login-legacy-compatible",
    userValidations.loginLegacyCompatible,
    validate,
    userController.loginLegacyCompatible,
  );

  router.get(
    "/organizations/:org_slug",
    userValidations.getOrganizationBySlug,
    userController.getOrganizationBySlug,
  );

  router.post(
    "/loginUser",
    userValidations.login,
    setLocalAuth,
    authLocal,
    userController.login,
  );

  router.post(
    "/login",
    userValidations.login,
    setLocalAuth,
    authLocal,
    userController.login,
  );

  router.post(
    "/login-with-details",
    userValidations.login,
    setLocalAuth,
    authLocal,
    userController.loginWithDetails,
  );

  router.get(
    "/logout",
    userValidations.tenant,
    enhancedJWTAuth,
    userController.logout,
  );

  router.post(
    "/guest",
    userValidations.tenant,
    setGuestToken,
    authGuest,
    userController.guest,
  );

  router.post(
    "/emailLogin",
    userValidations.emailLogin,
    userController.loginInViaEmail,
  );

  router.post(
    "/emailAuth/:purpose?",
    userValidations.emailAuth,
    userController.emailAuth,
  );

  router.post(
    "/completeEmailLogin",
    userValidations.completeEmailLogin,
    userController.completeEmailLogin,
  );

  router.post(
    "/check-email",
    rateLimiter.login,
    userValidations.checkEmail,
    userController.checkEmail,
  );
};
