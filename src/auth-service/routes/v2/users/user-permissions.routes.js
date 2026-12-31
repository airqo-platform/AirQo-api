// What a user is allowed to do.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { validate } = require("@validators/common");
const { enhancedJWTAuth } = require("@middleware/passport");
const {
  requirePermissions,
  requireGroupMembership,
  debugPermissions,
} = require("@middleware/permissionAuth");
const { requireOwnAccount } = require("@middleware/user-access");

module.exports = (router) => {
  router.post(
    "/refresh-permissions",
    enhancedJWTAuth,
    userValidations.refreshPermissions,
    validate,
    requireOwnAccount(),
    userController.refreshPermissions,
  );

  router.get(
    "/context-permissions",
    enhancedJWTAuth,
    userValidations.getContextPermissions,
    validate,
    requireOwnAccount(),
    userController.getContextPermissions,
  );

  router.get(
    "/groups/:grp_id/permissions",
    enhancedJWTAuth,
    requireGroupMembership("grp_id"),
    (req, res) => {
      req.query.contextId = req.params.grp_id;
      req.query.contextType = "group";
      userController.getContextPermissions(req, res);
    },
  );

  router.get(
    "/debug/permissions/:userId",
    enhancedJWTAuth,
    userValidations.debugPermissions,
    requirePermissions(["SYSTEM_ADMIN"]),
    debugPermissions(),
    async (req, res) => {
      try {
        const RBACService = require("@services/rbac.service");
        const userId = req.params.userId;
        const tenant = req.query.tenant || "airqo";
        const rbacService = RBACService.getInstance(tenant);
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
    },
  );
};
