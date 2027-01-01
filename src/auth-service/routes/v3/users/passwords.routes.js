// Changing, setting and resetting a password.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { enhancedJWTAuth } = require("@middleware/passport");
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
    "/reset-password/:token",
    limitShortCodeAttempts("password_reset_code", (req) => req.params.token, {
      byEmail: true,
    }),
    userValidations.resetPassword,
    userController.resetPassword
  );
};
