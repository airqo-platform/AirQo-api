// Changing, setting and resetting a password.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { enhancedJWTAuth } = require("@middleware/passport");

module.exports = (router) => {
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
    "/reset-password/:token",
    userValidations.resetPassword,
    userController.resetPassword
  );
};
