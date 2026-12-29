// User records and profiles. Registered last: /:user_id matches any single name.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const constants = require("@config/constants");
const { enhancedJWTAuth } = require("@middleware/passport");
const { accountUpdateAccess } = require("@middleware/account-update-access");
const { requirePermissions } = require("@middleware/permissionAuth");

module.exports = (router) => {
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

  router.post(
    "/emailReport",
    userValidations.emailReport,
    enhancedJWTAuth,
    userController.emailReport
  );

  router.get("/", userValidations.tenant, enhancedJWTAuth, userController.list);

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
};
