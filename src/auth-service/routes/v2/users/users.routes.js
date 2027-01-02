// User records and profiles. Registered last: /:user_id matches any single name.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { validate, pagination } = require("@validators/common");
const constants = require("@config/constants");
const { enhancedJWTAuth } = require("@middleware/passport");
const { accountUpdateAccess } = require("@middleware/account-update-access");
const { requirePermissions } = require("@middleware/permissionAuth");
const { requireSystemAdmin } = require("@middleware/adminAccess");
const {
  requireOwnRecords,
  requireUserRecordAccess,
} = require("@middleware/user-access");

module.exports = (router) => {
  router.get(
    "/profile/enhanced",
    enhancedJWTAuth,
    userController.getEnhancedProfile,
  );

  router.post(
    "/emailReport",
    userValidations.emailReport,
    enhancedJWTAuth,
    userController.emailReport,
  );

  // Listing every account is for system admins only (Nexus System -> Users).
  router.get(
    "/",
    userValidations.tenant,
    enhancedJWTAuth,
    requireSystemAdmin(),
    userController.list,
  );

  router.patch(
    "/consent",
    enhancedJWTAuth,
    userValidations.updateConsent,
    validate,
    userController.updateConsent,
  );

  router.put(
    "/",
    userValidations.updateUser,
    accountUpdateAccess("profile"),
    userController.update,
  );

  router.put(
    "/:user_id",
    userValidations.updateUserById,
    accountUpdateAccess("profile"),
    userController.update,
  );

  router.delete(
    "/",
    userValidations.deleteUser,
    enhancedJWTAuth,
    requirePermissions([constants.USER_DELETE]),
    userController.delete,
  );

  router.delete(
    "/:user_id",
    userValidations.deleteUserById,
    enhancedJWTAuth,
    requirePermissions([constants.USER_DELETE]),
    userController.delete,
  );

  router.get(
    "/:user_id/profile/enhanced",
    enhancedJWTAuth,
    userValidations.getEnhancedProfileForUser,
    validate,
    userController.getEnhancedProfileForUser,
  );

  router.get(
    "/:user_id",
    userValidations.getUser,
    pagination(),
    enhancedJWTAuth,
    requireUserRecordAccess("user_id"),
    userController.list,
  );

  router.post(
    "/:user_id/cohorts/assign",
    enhancedJWTAuth,
    userValidations.assignCohorts,
    validate,
    requireOwnRecords(),
    userController.assignCohorts,
  );

  router.get(
    "/:user_id/cohorts",
    enhancedJWTAuth,
    userValidations.getUser,
    pagination(),
    validate,
    requireOwnRecords(),
    userController.listCohorts,
  );

  // Onboarding checklist
  router.patch(
    "/onboarding",
    enhancedJWTAuth,
    userValidations.updateOnboarding,
    validate,
    userController.updateOnboarding,
  );
};
