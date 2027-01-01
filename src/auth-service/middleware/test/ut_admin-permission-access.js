require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire").noCallThru();
const constants = require("@config/constants");

const USER_ID = "60d21b4667d0d8992e610c90";
const GROUP_ID = "60d21b4667d0d8992e610c92";
const REQUEST_ID = "60d21b4667d0d8992e610c94";

describe("admin and permission access checks", () => {
  let rbac, getInstance, findGroup, findRequest, logger, res;
  let admin, permission, accessRequest, isVerifiedGroupMember;
  let requireGroupManagerAccess;

  const lean = (stub) => (...args) => ({ lean: () => stub(...args) });

  const request = (parts = {}) => ({
    user: { _id: USER_ID, email: "user@example.com" },
    params: {},
    query: {},
    body: {},
    ...parts,
  });

  // Runs the middleware; returns the error given to next(), if any.
  const run = async (middleware, req) => {
    const next = sinon.spy();
    await middleware(req, res, next);
    expect(next.calledOnce, "next() called exactly once").to.equal(true);
    return next.firstCall.args[0];
  };
  const status = async (middleware, req) => {
    const error = await run(middleware, req);
    return error ? error.statusCode : "allowed";
  };

  beforeEach(() => {
    rbac = {
      isSystemSuperAdmin: sinon.stub().resolves(false),
      isSuperAdminInContext: sinon.stub().resolves(false),
      isGroupMember: sinon.stub().resolves(true),
      isGroupManager: sinon.stub().resolves(false),
      hasPermission: sinon.stub().resolves(false),
      hasRole: sinon.stub().resolves(false),
      getUserPermissions: sinon.stub().resolves(["GROUP_VIEW"]),
      getUserRolesInContext: sinon.stub().resolves(["ORG_MEMBER"]),
      getUserPermissionsInContext: sinon.stub().resolves(["MEMBER_VIEW"]),
      getUserPermissionsByContext: sinon.stub().resolves({
        systemPermissions: ["SYSTEM_VIEW"],
        groupPermissions: { [GROUP_ID]: ["GROUP_VIEW"] },
      }),
      debugUserPermissions: sinon
        .stub()
        .resolves({ allPermissions: ["GROUP_VIEW"], groupMemberships: [] }),
    };
    getInstance = sinon.stub().returns(rbac);
    findGroup = sinon.stub().resolves({ _id: GROUP_ID, grp_title: "Org" });
    findRequest = sinon.stub();
    isVerifiedGroupMember = sinon.stub().resolves(false);
    requireGroupManagerAccess = sinon
      .stub()
      .returns((_req, _res, next) => next());
    logger = {
      info: sinon.stub(),
      warn: sinon.stub(),
      error: sinon.stub(),
    };
    res = { set: sinon.stub() };

    const shared = {
      "@services/rbac.service": { getInstance },
      log4js: { getLogger: () => logger },
    };
    admin = proxyquire("@middleware/adminAccess", {
      ...shared,
      "@models/Role": sinon.stub(),
      "@models/Permission": sinon.stub(),
      "@models/Group": () => ({ findOne: lean(findGroup) }),
    });
    permission = proxyquire("@middleware/permissionAuth", {
      ...shared,
      "@middleware/groupAuth": { isVerifiedGroupMember },
    });
    accessRequest = proxyquire("@middleware/accessRequestAuth", {
      "@services/rbac.service": { getInstance },
      "@models/AccessRequest": () => ({ findById: lean(findRequest) }),
      "@middleware/groupAuth": { requireGroupManagerAccess },
      "@middleware/adminAccess": admin,
    });
  });

  afterEach(() => sinon.restore());

  describe("every check", () => {
    const checks = () => ({
      requireSystemAdmin: admin.requireSystemAdmin(),
      requireGroupAdmin: admin.requireGroupAdmin(),
      requireGroupAccess: admin.requireGroupAccess(),
      requirePermissions: permission.requirePermissions(["A"]),
      requireGroupPermissions: permission.requireGroupPermissions(["A"]),
      requireGroupMembership: permission.requireGroupMembership(),
      requireAccessRequestManagerAccess:
        accessRequest.requireAccessRequestManagerAccess(),
      scopeAccessRequestListToCaller:
        accessRequest.scopeAccessRequestListToCaller(),
    });
    const params = { grp_id: GROUP_ID, request_id: REQUEST_ID };

    it("returns 401 without a signed-in user", async () => {
      for (const [name, check] of Object.entries(checks())) {
        const req = request({ user: undefined, params });
        expect(await status(check, req), name).to.equal(401);
      }
      const manager = permission.requireGroupManager();
      const req = request({ user: undefined, params });
      expect(await status(manager, req)).to.equal(403);
    });

    it("refuses access when the check itself fails", async () => {
      const down = new Error("database down");
      Object.values(rbac).forEach((stub) => stub.rejects(down));
      findRequest.rejects(down);
      const all = {
        ...checks(),
        requireGroupManager: permission.requireGroupManager(),
      };

      for (const [name, check] of Object.entries(all)) {
        expect(await status(check, request({ params })), name).to.equal(500);
      }
    });

    it("returns 400 when a group check gets no group", async () => {
      const { requireGroupAdmin, requireGroupAccess, ...others } = checks();
      const groupChecks = [
        requireGroupAdmin,
        requireGroupAccess,
        others.requireGroupPermissions,
        others.requireGroupMembership,
      ];
      for (const check of groupChecks) {
        expect(await status(check, request())).to.equal(400);
      }
    });
  });

  describe("requireSystemAdmin", () => {
    it("allows system super admins only", async () => {
      expect(await status(admin.requireSystemAdmin(), request())).to.equal(403);

      rbac.isSystemSuperAdmin.withArgs(USER_ID).resolves(true);
      expect(await status(admin.requireSystemAdmin(), request())).to.equal(
        "allowed",
      );
    });
  });

  describe("group admin checks", () => {
    const inGroup = () => request({ params: { grp_id: GROUP_ID } });

    it("lets a system super admin in and gives them the group", async () => {
      rbac.isSystemSuperAdmin.resolves(true);
      const req = inGroup();

      expect(await status(admin.requireGroupAdmin(), req)).to.equal("allowed");
      expect(req.userGroupContext.group._id).to.equal(GROUP_ID);
      expect(rbac.isGroupMember.called).to.equal(false);
    });

    it("leaves unknown groups to the endpoint for a system super admin", async () => {
      rbac.isSystemSuperAdmin.resolves(true);
      findGroup.resolves(null);

      expect(await status(admin.requireGroupAdmin(), inGroup())).to.equal(
        "allowed",
      );
    });

    it("returns 404 for a group that does not exist", async () => {
      findGroup.resolves(null);

      expect(await status(admin.requireGroupAdmin(), inGroup())).to.equal(404);
    });

    it("refuses someone outside the group, whatever their roles", async () => {
      rbac.isGroupMember.resolves(false);
      rbac.isSuperAdminInContext.resolves(true);
      rbac.hasRole.resolves(true);
      rbac.hasPermission.resolves(true);

      expect(await status(admin.requireGroupAdmin(), inGroup())).to.equal(403);
      expect(await status(admin.requireGroupAccess(), inGroup())).to.equal(403);
    });

    it("requireGroupAdmin needs the super admin of that group", async () => {
      rbac.hasRole.resolves(true);
      rbac.hasPermission.resolves(true);
      const error = await run(admin.requireGroupAdmin(), inGroup());
      expect(error.statusCode).to.equal(403);
      expect(logger.warn.calledOnce).to.equal(true);

      rbac.isSuperAdminInContext
        .withArgs(USER_ID, GROUP_ID, "group")
        .resolves(true);
      const req = inGroup();
      expect(await status(admin.requireGroupAdmin(), req)).to.equal("allowed");
      expect(req.adminContext).to.include({
        contextId: GROUP_ID,
        isSuperAdmin: true,
      });
      expect(req.userGroupContext.group._id).to.equal(GROUP_ID);
    });

    [
      ["requireGroupAccess", ["GROUP_VIEW"]],
      ["requireGroupUserManagement", ["USER_MANAGEMENT", "ORG_USER_ASSIGN"]],
      ["requireGroupSettings", ["GROUP_SETTINGS", "GROUP_MANAGEMENT"]],
    ].forEach(([name, permissions]) => {
      it(`${name} accepts an allowed role or all its permissions`, async () => {
        expect(await status(admin[name](), inGroup())).to.equal(403);

        rbac.hasRole.resolves(true);
        expect(await status(admin[name](), inGroup())).to.equal("allowed");

        rbac.hasRole.resolves(false);
        rbac.hasPermission
          .withArgs(USER_ID, permissions, true, GROUP_ID, "group")
          .resolves(true);
        expect(await status(admin[name](), inGroup())).to.equal("allowed");
      });
    });

    it("looks a group up by id or by either slug", async () => {
      await run(admin.requireGroupAccess(), inGroup());
      expect(findGroup.lastCall.args[0]).to.deep.equal({ _id: GROUP_ID });

      const bySlug = request({ params: { groupSlug: "my-org" } });
      await run(admin.requireGroupAccess(), bySlug);
      expect(findGroup.lastCall.args[0]).to.deep.equal({
        $or: [{ grp_slug: "my-org" }, { organization_slug: "my-org" }],
      });
    });
  });

  describe("requirePermissions", () => {
    it("checks permissions written in any form", async () => {
      rbac.hasPermission
        .withArgs(USER_ID, ["USER_VIEW", "GROUP_VIEW"], false)
        .resolves(true);
      const check = permission.requirePermissions(["user:view", "GROUP_VIEW"]);

      expect(await status(check, request())).to.equal("allowed");
    });

    it("says what is missing when it refuses", async () => {
      const check = permission.requirePermissions("USER_VIEW");

      const error = await run(check, request());

      expect(error.statusCode).to.equal(403);
      expect(error.message).to.include("[USER_VIEW]");
      expect(logger.error.called).to.equal(false);
    });
  });

  describe("requireGroupPermissions", () => {
    const check = () => permission.requireGroupPermissions(["MEMBER_VIEW"]);
    const inGroup = () => request({ params: { grp_id: GROUP_ID } });

    it("refuses someone outside the group before checking permissions", async () => {
      rbac.isGroupMember.resolves(false);
      rbac.hasPermission.resolves(true);

      expect(await status(check(), inGroup())).to.equal(403);
      expect(rbac.hasPermission.called).to.equal(false);
    });

    it("allows a member with the permission in that group", async () => {
      rbac.hasPermission
        .withArgs(USER_ID, ["MEMBER_VIEW"], false, GROUP_ID, "group")
        .resolves(true);
      const req = inGroup();

      expect(await status(check(), req)).to.equal("allowed");
      expect(req.groupContext).to.deep.equal({
        groupId: GROUP_ID,
        userPermissions: ["MEMBER_VIEW"],
      });
    });

    it("refuses a member without the permission", async () => {
      const error = await run(check(), inGroup());

      expect(error.statusCode).to.equal(403);
      expect(error.message).to.include("[MEMBER_VIEW]");
    });

    [
      ["INACTIVE", "deactivated"],
      ["SUSPENDED", "suspended"],
      ["ARCHIVED", "archived"],
      ["MAINTENANCE", "under maintenance"],
      ["CLOSED", "closed"],
    ].forEach(([groupStatus, label]) => {
      it(`tells members of a group with status ${groupStatus}`, async () => {
        rbac.getUserPermissionsByContext.resolves({
          groupPermissions: {},
          deactivatedGroupMemberships: [
            { group: { id: GROUP_ID, title: "Org", status: groupStatus } },
          ],
        });

        const error = await run(check(), inGroup());

        expect(error.statusCode).to.equal(403);
        expect(JSON.stringify(error.errors)).to.include(
          `This organisation has been ${label}.`,
        );
      });
    });
  });

  describe("group membership and manager checks", () => {
    const inGroup = () => request({ body: { grp_id: GROUP_ID } });

    it("requireGroupMembership allows members and system super admins", async () => {
      const check = permission.requireGroupMembership();
      expect(await status(check, inGroup())).to.equal(403);

      isVerifiedGroupMember.resolves(true);
      expect(await status(check, inGroup())).to.equal("allowed");

      isVerifiedGroupMember.resolves(false);
      rbac.isSystemSuperAdmin.resolves(true);
      expect(await status(check, inGroup())).to.equal("allowed");
    });

    it("requireGroupManager allows the manager and super admins", async () => {
      const check = permission.requireGroupManager();
      expect(await status(check, inGroup())).to.equal(403);
      expect(await status(check, request())).to.equal(403);

      rbac.isGroupManager.withArgs(USER_ID, GROUP_ID).resolves(true);
      expect(await status(check, inGroup())).to.equal("allowed");

      rbac.isGroupManager.withArgs(USER_ID, GROUP_ID).resolves(false);
      rbac.hasRole.resolves(true);
      expect(await status(check, inGroup())).to.equal("allowed");
    });
  });

  describe("debugPermissions", () => {
    const debug = () => request({ query: { debug: "true" } });

    it("adds debug headers only when asked", async () => {
      await run(permission.debugPermissions(), request());
      expect(res.set.called).to.equal(false);

      await run(permission.debugPermissions(), debug());
      expect(res.set.calledWith("X-User-Permissions")).to.equal(true);
    });

    it("does nothing in production", async () => {
      sinon.stub(constants, "ENVIRONMENT").value("PRODUCTION ENVIRONMENT");

      await run(permission.debugPermissions(), debug());

      expect(rbac.debugUserPermissions.called).to.equal(false);
      expect(res.set.called).to.equal(false);
    });

    it("never blocks the request", async () => {
      rbac.debugUserPermissions.rejects(new Error("database down"));

      expect(await status(permission.debugPermissions(), debug())).to.equal(
        "allowed",
      );
    });
  });

  describe("access requests", () => {
    const forRequest = (request_id) => request({ params: { request_id } });

    it("checks the manager of the group that the request is for", async () => {
      findRequest.resolves({ requestType: "group", targetId: GROUP_ID });
      const req = forRequest(REQUEST_ID);
      // A group sent by the caller must not decide which group is checked.
      req.params.grp_id = "60d21b4667d0d8992e610c99";
      const groupsChecked = [];
      requireGroupManagerAccess.withArgs("grp_id").returns((r, _res, next) => {
        groupsChecked.push(r.params.grp_id);
        next();
      });
      const check = accessRequest.requireAccessRequestManagerAccess();

      expect(await status(check, req)).to.equal("allowed");
      expect(groupsChecked).to.deep.equal([GROUP_ID]);
    });

    it("refuses missing, invalid, unknown and unsupported requests", async () => {
      const check = accessRequest.requireAccessRequestManagerAccess();
      expect(await status(check, forRequest())).to.equal(400);
      expect(await status(check, forRequest("abc"))).to.equal(400);

      findRequest.resolves(null);
      expect(await status(check, forRequest(REQUEST_ID))).to.equal(404);

      findRequest.resolves({ requestType: "network", targetId: GROUP_ID });
      expect(await status(check, forRequest(REQUEST_ID))).to.equal(501);
      expect(requireGroupManagerAccess.called).to.equal(false);
    });

    it("limits lists to the caller unless they are a system super admin", async () => {
      const check = accessRequest.scopeAccessRequestListToCaller();
      const member = request({ query: { user_id: "someone-else" } });
      await run(check, member);
      expect(member.query.user_id).to.equal(USER_ID);
      expect(member.isSystemSuperAdmin).to.equal(false);

      rbac.isSystemSuperAdmin.resolves(true);
      const superAdmin = request({ query: { user_id: "someone-else" } });
      await run(check, superAdmin);
      expect(superAdmin.query.user_id).to.equal("someone-else");
      expect(superAdmin.isSystemSuperAdmin).to.equal(true);
    });

    it("needs the member view permission to list the requests of a group", async () => {
      const check = accessRequest.requireGroupAccessRequestViewAccess();
      const inGroup = () => request({ params: { grp_id: GROUP_ID } });
      expect(await status(check, inGroup())).to.equal(403);

      rbac.hasPermission
        .withArgs(USER_ID, ["MEMBER_VIEW"], true, GROUP_ID, "group")
        .resolves(true);
      expect(await status(check, inGroup())).to.equal("allowed");
    });
  });
});
