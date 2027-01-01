// middleware/user-access.js
//
// Who may read another user's account record (GET /users/:user_id, and the
// role details under GET /users/roles/users/:user_id), and who may list the
// users that hold a role (requireRoleMembersAccess, at the end of this file).
// Session and permission endpoints that take a userId act on the caller's own
// account only, unless they are a system admin (requireOwnAccount). Records kept
// per user (requireOwnRecords) and campaigns (requireCampaignOwner) follow the
// same rule.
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
const CampaignModel = require("@models/Campaign");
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

// The users filter also reads these selectors from the query/body, and a
// later one overrides the path id. Drop them so the path id alone picks the
// record that was authorised.
const TARGET_SELECTORS = ["id", "user", "user_id"];
const pinTargetToPath = (req) => {
  for (const source of [req.query, req.body]) {
    if (!source || typeof source !== "object") continue;
    for (const key of TARGET_SELECTORS) delete source[key];
  }
};

// The default AirQo group's ids: the configured DEFAULT_GROUP plus the group
// titled "airqo", so a missing env value can't make it look like an ordinary
// organisation.
const resolveDefaultGroupIds = async (rbacService) => {
  const ids = new Set();
  const configured = idOf(constants.DEFAULT_GROUP || constants.AIRQO_GROUP_ID);
  if (configured) ids.add(configured);
  const airqoGroup = await rbacService
    .getGroupModel()
    .findOne({ grp_title: { $regex: /^airqo$/i } })
    .select("_id")
    .lean();
  if (airqoGroup && airqoGroup._id) ids.add(idOf(airqoGroup._id));
  return ids;
};

// True when the caller may view the members of at least one of the groups.
const canViewMembersOfAny = async (rbacService, callerId, groupIds) => {
  if (groupIds.size === 0) return false;
  // Without a resolved default group id we can't tell the AirQo group apart,
  // so group-based access is skipped (fails closed).
  const defaultGroupIds = await resolveDefaultGroupIds(rbacService);
  if (defaultGroupIds.size === 0) return false;

  const { groupPermissions = {} } =
    await rbacService.getUserPermissionsByContext(callerId);

  return Object.entries(groupPermissions).some(([groupId, permissions]) => {
    if (!groupIds.has(groupId)) return false;
    const needed = defaultGroupIds.has(groupId)
      ? DEFAULT_GROUP_MEMBER_PERMISSIONS
      : MEMBER_VIEW_PERMISSIONS;
    const held = new Set(
      (permissions || []).map((p) => String(p).toUpperCase())
    );
    return needed.some((p) => held.has(p));
  });
};

const tenantOf = (req) =>
  String(req.query.tenant || constants.DEFAULT_TENANT || "airqo").toLowerCase();

const signInRequired = () =>
  new HttpError("Authentication required", httpStatus.UNAUTHORIZED, {
    message: "You must be logged in to access this resource",
  });

const accessDenied = (message) =>
  new HttpError("Access denied", httpStatus.FORBIDDEN, { message });

const checkFailed = (error) =>
  new HttpError("Internal Server Error", httpStatus.INTERNAL_SERVER_ERROR, {
    message: error.message,
  });

const requireUserRecordAccess = (paramName = "user_id") => {
  return async (req, res, next) => {
    try {
      const caller = req.user;
      if (!caller || !caller._id) {
        return next(signInRequired());
      }

      pinTargetToPath(req);
      const targetId = idOf(req.params[paramName]);
      // A malformed id is left to the route's validators (400, as today).
      if (!mongoose.Types.ObjectId.isValid(targetId)) return next();
      // The same id may be written in upper or lower case.
      if (idOf(caller._id).toLowerCase() === targetId.toLowerCase()) {
        return next();
      }

      const rbacService = RBACService.getInstance(tenantOf(req));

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

      if (await canViewMembersOfAny(rbacService, caller._id, targetGroups)) {
        return next();
      }

      logger.warn(
        `User record access denied: caller ${idOf(caller._id)} -> user ${targetId}`
      );
      return next(accessDenied("You don't have access to this user's details"));
    } catch (error) {
      logger.error(`User record access check error: ${error.message}`);
      return next(checkFailed(error));
    }
  };
};

/**
 * Who may list the users that hold the role in req.params.role_id: system
 * admins, and those who may view the members of the group the role belongs to.
 */
const requireRoleMembersAccess = () => {
  return async (req, res, next) => {
    try {
      const caller = req.user;
      if (!caller || !caller._id) return next(signInRequired());

      const roleId = idOf(req.params.role_id);
      // A malformed id is left to the route's validators (400, as today).
      if (!mongoose.Types.ObjectId.isValid(roleId)) return next();

      const rbacService = RBACService.getInstance(tenantOf(req));
      if (await rbacService.isSystemSuperAdmin(caller._id)) return next();

      const role = await rbacService
        .getRoleModel()
        .findById(roleId)
        .select("group_id")
        .lean();
      // An unknown role is left to the controller (400, as today).
      if (!role) return next();

      const groupIds = new Set([idOf(role.group_id)].filter(Boolean));
      if (await canViewMembersOfAny(rbacService, caller._id, groupIds)) {
        return next();
      }

      logger.warn(
        `Role members access denied: caller ${idOf(caller._id)} -> role ${roleId}`
      );
      return next(
        accessDenied("You don't have access to the members of this role")
      );
    } catch (error) {
      logger.error(`Role members access check error: ${error.message}`);
      return next(checkFailed(error));
    }
  };
};

/**
 * For endpoints that take an optional userId in the query or body: callers may
 * name themselves only, unless they are a system admin.
 */
const requireOwnAccount = () => {
  return async (req, res, next) => {
    try {
      const caller = req.user;
      if (!caller || !caller._id) return next(signInRequired());

      const callerId = idOf(caller._id).toLowerCase();
      const others = [req.query, req.body]
        .map((source) => source && source.userId)
        .filter((id) => id && String(id).toLowerCase() !== callerId);
      if (others.length === 0) return next();

      const rbacService = RBACService.getInstance(tenantOf(req));
      if (await rbacService.isSystemSuperAdmin(caller._id)) return next();

      logger.warn(
        `Account access denied: caller ${callerId} -> user ${others[0]} [${req.method} ${req.path}]`
      );
      return next(accessDenied("You can only do this for your own account"));
    } catch (error) {
      logger.error(`Account access check error: ${error.message}`);
      return next(checkFailed(error));
    }
  };
};

/**
 * For records kept under a user_id (path, query or body): callers may name
 * themselves only, unless they are a system admin. A list without a user_id
 * covers every user, so it is for system admins.
 */
const requireOwnRecords = () => {
  return async (req, res, next) => {
    try {
      const caller = req.user;
      if (!caller || !caller._id) return next(signInRequired());

      const ids = [req.params, req.query, req.body]
        .map((source) => source && source.user_id)
        .filter((id) => id !== undefined && id !== null);
      // A missing user_id in a change is left to the validators (400, as today).
      // An empty one next to another user_id is not: it could replace it later.
      if (!ids.some(Boolean) && req.method !== "GET") return next();

      const callerId = idOf(caller._id).toLowerCase();
      const own = ids.every((id) => String(id).toLowerCase() === callerId);
      if (ids.length > 0 && own) return next();

      const rbacService = RBACService.getInstance(tenantOf(req));
      if (await rbacService.isSystemSuperAdmin(caller._id)) return next();

      return next(accessDenied("You can only do this for your own account"));
    } catch (error) {
      logger.error(`Own records access check error: ${error.message}`);
      return next(checkFailed(error));
    }
  };
};

/**
 * Who may change the campaign in req.params.id: its creator and system admins.
 */
const requireCampaignOwner = () => {
  return async (req, res, next) => {
    try {
      const caller = req.user;
      if (!caller || !caller._id) return next(signInRequired());

      // Malformed and unknown ids are left to the route, as today.
      const campaignId = idOf(req.params.id);
      if (!mongoose.Types.ObjectId.isValid(campaignId)) return next();
      const tenant = tenantOf(req);
      const campaign = await CampaignModel(tenant)
        .findById(campaignId)
        .select("created_by")
        .lean();
      if (!campaign) return next();
      if (idOf(campaign.created_by) === idOf(caller._id)) return next();

      const rbacService = RBACService.getInstance(tenant);
      if (await rbacService.isSystemSuperAdmin(caller._id)) return next();

      return next(accessDenied("You can only change your own campaigns"));
    } catch (error) {
      logger.error(`Campaign access check error: ${error.message}`);
      return next(checkFailed(error));
    }
  };
};

module.exports = {
  requireUserRecordAccess,
  requireRoleMembersAccess,
  requireOwnAccount,
  requireOwnRecords,
  requireCampaignOwner,
};
