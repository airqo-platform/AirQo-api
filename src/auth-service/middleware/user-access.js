// middleware/user-access.js
//
// Who may read another user's account record (GET /users/:user_id).
// Allowed: the user themselves, system admins, and members of a group the
// target belongs to who hold MEMBER_VIEW there (what Nexus requires for its
// org member pages). Every regular account sits in the default AirQo group
// with a default role that includes MEMBER_VIEW, so that group needs a
// member-management permission instead.
const httpStatus = require("http-status");
const { HttpError } = require("@utils/shared");
const log4js = require("log4js");
const constants = require("@config/constants");
const RBACService = require("@services/rbac.service");
const mongoose = require("mongoose");

const logger = log4js.getLogger(`${constants.ENVIRONMENT} -- user-access`);

const MEMBER_VIEW_PERMISSIONS = ["MEMBER_VIEW"];
const DEFAULT_GROUP_MEMBER_PERMISSIONS = [
  "USER_MANAGEMENT",
  "MEMBER_EDIT",
  "MEMBER_REMOVE",
];

const idOf = (value) => {
  if (value === null || value === undefined) return "";
  if (typeof value === "object" && value._id && value._id !== value) {
    return idOf(value._id);
  }
  return String(value);
};

const requireUserRecordAccess = (paramName = "user_id") => {
  return async (req, res, next) => {
    try {
      const caller = req.user;
      if (!caller || !caller._id) {
        return next(
          new HttpError("Authentication required", httpStatus.UNAUTHORIZED, {
            message: "You must be logged in to access this resource",
          })
        );
      }

      const targetId = idOf(req.params[paramName]);
      // A malformed id is left to the route's validators (400, as today).
      if (!mongoose.Types.ObjectId.isValid(targetId)) return next();
      if (idOf(caller._id) === targetId) return next();

      const tenant = String(
        req.query.tenant || constants.DEFAULT_TENANT || "airqo"
      ).toLowerCase();
      const rbacService = RBACService.getInstance(tenant);

      if (await rbacService.isSystemSuperAdmin(caller._id)) return next();

      const target = await rbacService
        .getUserModel()
        .findById(targetId)
        .select("group_roles.group")
        .lean();
      const targetGroups = new Set(
        ((target && target.group_roles) || [])
          .map((gr) => idOf(gr && gr.group))
          .filter(Boolean)
      );

      if (targetGroups.size > 0) {
        const { groupPermissions = {} } =
          await rbacService.getUserPermissionsByContext(caller._id);
        const defaultGroupId = idOf(
          constants.DEFAULT_GROUP || constants.AIRQO_GROUP_ID
        );

        const allowed = Object.entries(groupPermissions).some(
          ([groupId, permissions]) => {
            if (!targetGroups.has(groupId)) return false;
            const needed =
              groupId === defaultGroupId
                ? DEFAULT_GROUP_MEMBER_PERMISSIONS
                : MEMBER_VIEW_PERMISSIONS;
            const held = new Set(
              (permissions || []).map((p) => String(p).toUpperCase())
            );
            return needed.some((p) => held.has(p));
          }
        );
        if (allowed) return next();
      }

      logger.warn(
        `User record access denied: caller ${idOf(caller._id)} -> user ${targetId}`
      );
      return next(
        new HttpError("Access denied", httpStatus.FORBIDDEN, {
          message: "You don't have access to this user's details",
        })
      );
    } catch (error) {
      logger.error(`User record access check error: ${error.message}`);
      return next(
        new HttpError(
          "Internal Server Error",
          httpStatus.INTERNAL_SERVER_ERROR,
          { message: error.message }
        )
      );
    }
  };
};

module.exports = { requireUserRecordAccess };
