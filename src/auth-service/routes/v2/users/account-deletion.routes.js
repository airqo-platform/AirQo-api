// Deleting your own account, confirmed by email.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { validate } = require("@validators/common");
const { enhancedJWTAuth } = require("@middleware/passport");
const {
  limitShortCodeAttempts,
} = require("@middleware/short-code-attempts");

module.exports = (router) => {
  router.get(
    "/deleteMobileUserData/:userId/:token",
    userValidations.deleteMobileUserData,
    userController.deleteMobileUserData,
  );

  router.post(
    "/delete/initiate",
    enhancedJWTAuth,
    userValidations.initiateAccountDeletion,
    validate,
    userController.initiateAccountDeletion,
  );

  router.post(
    "/delete/confirm/:token",
    userValidations.confirmAccountDeletion,
    validate,
    userController.confirmAccountDeletion,
  );

  router.post(
    "/delete/mobile/initiate",
    enhancedJWTAuth,
    userValidations.initiateAccountDeletion,
    validate,
    userController.initiateMobileAccountDeletion,
  );

  router.post(
    "/delete/mobile/confirm",
    limitShortCodeAttempts(
      "account_deletion_code",
      (req) => req.body && req.body.token,
      { byEmail: true },
    ),
    userValidations.confirmMobileAccountDeletion,
    validate,
    userController.confirmMobileAccountDeletion,
  );
};
