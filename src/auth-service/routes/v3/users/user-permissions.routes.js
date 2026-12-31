// What a user is allowed to do.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const constants = require("@config/constants");
const { enhancedJWTAuth } = require("@middleware/passport");
const {
  requirePermissions,
  requireGroupMembership,
  debugPermissions,
} = require("@middleware/permissionAuth");
const { requireOwnAccount } = require("@middleware/user-access");
const { validate } = require("@validators/common");

module.exports = (router) => {
  /**
   * @route POST /api/v2/users/refresh-permissions
   * @desc Refresh user permissions and optionally regenerate token
   * @access Private
   * @body {string} [userId] - User ID (defaults to authenticated user)
   * @body {string} [strategy] - Token strategy for regeneration
   */
  router.post(
    "/refresh-permissions",
    enhancedJWTAuth,
    userValidations.refreshPermissions,
    validate,
    requireOwnAccount(),
    userController.refreshPermissions
  );

  /**
   * @route GET /api/v2/users/context-permissions
   * @desc Get user permissions in specific context (group)
   * @access Private
   * @query {string} [userId] - User ID (defaults to authenticated user)
   * @query {string} [contextId] - Context ID (group ID)
   * @query {string} [contextType] - Context type ('group')
   */
  router.get(
    "/context-permissions",
    enhancedJWTAuth,
    userValidations.getContextPermissions,
    (req, res, next) => {
      const target = req.query.userId || req.body?.userId;
      if (!target || target.toString() === req.user._id.toString()) return next();
      return requirePermissions([constants.USER_VIEW])(req, res, next);
    },
    validate,
    userController.getContextPermissions
  );

  /**
   * @route GET /api/v2/users/groups/:grp_id/permissions
   * @desc Get user's permissions within a specific group
   * @access Private - Group members only
   */
  router.get(
    "/groups/:grp_id/permissions",
    enhancedJWTAuth,
    requireGroupMembership("grp_id"),
    (req, res) => {
      req.query.contextId = req.params.grp_id;
      req.query.contextType = "group";
      userController.getContextPermissions(req, res);
    }
  );

  /**
   * @route GET /api/v2/users/debug/permissions/:userId
   * @desc Debug user permissions (development only)
   * @access Private - Admin only
   */
  router.get(
    "/debug/permissions/:userId",
    enhancedJWTAuth,
    userValidations.debugPermissions,
    requirePermissions([constants.SYSTEM_ADMIN]),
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
    }
  );
};
