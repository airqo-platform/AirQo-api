// Creating an account and confirming its email address.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const rateLimiter = require("@middleware/rate-limiter");
const captchaMiddleware = require("@middleware/captcha");
const { signupProtection } = require("@middleware/signup-protection");
const analyticsMiddleware = require("@middleware/analytics");

module.exports = (router) => {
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
    "/verify/:user_id/:token",
    rateLimiter.emailVerification,
    userValidations.verifyEmail,
    userController.verifyEmail
  );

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
};
