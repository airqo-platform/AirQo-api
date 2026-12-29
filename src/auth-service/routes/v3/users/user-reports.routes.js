// Figures, logs and upkeep, mostly for system administrators.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const constants = require("@config/constants");
const { enhancedJWTAuth } = require("@middleware/passport");
const { requirePermissions } = require("@middleware/permissionAuth");
const { validate } = require("@validators/common");

module.exports = (router) => {
  /**
   * @route POST /api/v2/users/admin/cleanup
   * @desc Perform administrative cleanup tasks on user data.
   * @access Private - Requires SYSTEM_ADMIN permission
   * @body {string} cleanupType - The type of cleanup to perform (e.g., "fix-missing-group-roles").
   * @body {boolean} [dryRun=true] - If true, simulates the cleanup without making changes.
   */
  router.post(
    "/admin/cleanup",
    enhancedJWTAuth,
    requirePermissions([constants.SYSTEM_ADMIN]),
    userValidations.userCleanup,
    userController.cleanup
  );

  /**
   * @route GET /api/v3/users/email-queue
   * @desc Admin diagnostic view of the email queue (pending/processing/failed jobs)
   * @access Private (SYSTEM_ADMIN)
   */
  router.get(
    "/email-queue",
    enhancedJWTAuth,
    requirePermissions([constants.SYSTEM_ADMIN]),
    userValidations.listEmailQueue,
    validate,
    userController.listEmailQueue
  );

  router.get(
    "/combined",
    userValidations.tenant,
    enhancedJWTAuth,
    userController.listUsersAndAccessRequests
  );

  router.get(
    "/stats",
    userValidations.tenant,
    enhancedJWTAuth,
    userController.listStatistics
  );

  router.get(
    "/cache",
    userValidations.cache,
    enhancedJWTAuth,
    userController.listCache
  );

  router.get(
    "/logs",
    userValidations.tenant,
    enhancedJWTAuth,
    userController.listLogs
  );
};
