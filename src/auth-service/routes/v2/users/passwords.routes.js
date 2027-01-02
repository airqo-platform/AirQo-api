// Changing, setting and resetting a password.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { enhancedJWTAuth } = require("@middleware/passport");
const rateLimiter = require("@middleware/rate-limiter");
const {
  limitShortCodeAttempts,
} = require("@middleware/short-code-attempts");

module.exports = (router) => {
  router.put(
    "/updatePasswordViaEmail",
    limitShortCodeAttempts(
      "password_reset_code",
      (req) => req.body && req.body.resetPasswordToken,
    ),
    userValidations.updatePasswordViaEmail,
    userController.updateForgottenPassword,
  );

  router.put(
    "/updatePassword",
    userValidations.updatePassword,
    enhancedJWTAuth,
    userController.updateKnownPassword,
  );

  router.post(
    "/forgotPassword",
    rateLimiter.passwordReset,
    userValidations.forgotPassword,
    userController.forgot,
  );

  router.post(
    "/reset-password-request",
    userValidations.resetPasswordRequest,
    userController.resetPasswordRequest,
  );

  router.post(
    "/setPassword",
    enhancedJWTAuth,
    userValidations.setPassword,
    userController.setPassword,
  );

  router.post(
    "/reset-password/:token",
    limitShortCodeAttempts("password_reset_code", (req) => req.params.token, {
      byEmail: true,
    }),
    userValidations.resetPassword,
    userController.resetPassword,
  );

  router.put("/setPassword", (req, res) =>
    res.status(405).json({ success: false, message: "Method not allowed. Use POST /setPassword." })
  );
};
