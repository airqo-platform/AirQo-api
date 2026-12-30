// Figures, logs and upkeep, mostly for system administrators.
const userController = require("@controllers/user.controller");
const userValidations = require("@validators/users.validators");
const { validate, pagination } = require("@validators/common");
const constants = require("@config/constants");
const { enhancedJWTAuth } = require("@middleware/passport");
const { requirePermissions } = require("@middleware/permissionAuth");

module.exports = (router) => {
  router.post(
    "/admin/cleanup",
    enhancedJWTAuth,
    requirePermissions(["SYSTEM_ADMIN"]),
    userValidations.userCleanup,
    userController.cleanup,
  );

  router.get(
    "/email-queue",
    enhancedJWTAuth,
    requirePermissions([constants.SYSTEM_ADMIN]),
    userValidations.listEmailQueue,
    validate,
    userController.listEmailQueue,
  );

  router.get(
    "/dashboard/analytics",
    enhancedJWTAuth,
    requirePermissions(["SYSTEM_ADMIN"]),
    userController.getDashboardAnalyticsFromCache,
  );

  router.get(
    "/dashboard/analytics/live",
    enhancedJWTAuth,
    requirePermissions(["SYSTEM_ADMIN"]),
    userController.getDashboardAnalyticsDirect,
  );

  router.get(
    "/combined",
    userValidations.tenant,
    enhancedJWTAuth,
    pagination(),
    userController.listUsersAndAccessRequests,
  );

  router.get(
    "/stats",
    userValidations.tenant,
    enhancedJWTAuth,
    pagination(),
    requirePermissions([constants.SYSTEM_ADMIN]),
    userController.listStatistics,
  );

  router.get(
    "/stats/breakdown",
    userValidations.statsBreakdown,
    validate,
    enhancedJWTAuth,
    requirePermissions([constants.SYSTEM_ADMIN]),
    userController.getStatsBreakdown,
  );

  router.get(
    "/stats/export",
    userValidations.statsExport,
    validate,
    enhancedJWTAuth,
    requirePermissions([constants.SYSTEM_ADMIN]),
    userController.exportStatsSegment,
  );

  router.get(
    "/cache",
    userValidations.cache,
    enhancedJWTAuth,
    pagination(),
    requirePermissions([constants.SYSTEM_ADMIN]),
    userController.listCache,
  );

  router.get(
    "/logs",
    userValidations.tenant,
    enhancedJWTAuth,
    pagination(),
    requirePermissions([constants.SYSTEM_ADMIN]),
    userController.listLogs,
  );
};
