require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire").noCallThru();
const httpStatus = require("http-status");
const constants = require("@config/constants");

const GROUP_ID = "60d21b4667d0d8992e610c92";
const OTHER_GROUP_ID = "60d21b4667d0d8992e610c93";
const AIRQO_GROUP_ID = "60d21b4667d0d8992e610c99";
const USER_ID = "60d21b4667d0d8992e610c90";

// Runs an Express-style middleware and resolves with whatever it passed to next().
const run = async (middleware, req) => {
  const next = sinon.spy();
  await middleware(req, { set: sinon.spy() }, next);
  expect(next.calledOnce, "next() called exactly once").to.equal(true);
  return next.firstCall.args[0];
};

const request = ({ user, params = {}, body = {}, query = {} } = {}) => ({
  user,
  params,
  body,
  query,
  originalUrl: "/test",
  method: "GET",
});

const user = (extra = {}) => ({ _id: USER_ID, email: "user@example.com", ...extra });

describe("Middleware: groupNetworkAuth", () => {
  let rbac, getInstance, auth;

  beforeEach(() => {
    rbac = {
      isSystemSuperAdmin: sinon.stub().resolves(false),
      isGroupManager: sinon.stub().resolves(false),
      isGroupMember: sinon.stub().resolves(false),
      hasPermission: sinon.stub().resolves(false),
      hasRole: sinon.stub().resolves(false),
      getUserPermissionsInContext: sinon.stub().resolves(["GROUP_VIEW"]),
      debugUserPermissions: sinon.stub().resolves({}),
    };
    getInstance = sinon.stub().returns(rbac);
    auth = proxyquire("@middleware/groupNetworkAuth", {
      "@services/rbac.service": { getInstance },
    });
  });

  afterEach(() => sinon.restore());

  describe("requireGroupManagerAccess", () => {
    const middleware = () => auth.requireGroupManagerAccess();

    it("rejects unauthenticated requests with 401", async () => {
      const err = await run(middleware(), request({ params: { grp_id: GROUP_ID } }));
      expect(err.statusCode).to.equal(httpStatus.UNAUTHORIZED);
    });

    it("rejects requests without a group id with 400", async () => {
      const err = await run(middleware(), request({ user: user() }));
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("lets a system super admin through without further checks", async () => {
      rbac.isSystemSuperAdmin.resolves(true);
      const err = await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(err).to.equal(undefined);
      expect(rbac.isGroupManager.called).to.equal(false);
    });

    it("denies with 403 when the user is not a manager and has no manager permissions or roles", async () => {
      const err = await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
    });

    for (const [label, grant] of [
      ["being the group manager", (r) => r.isGroupManager.resolves(true)],
      ["holding a manager permission", (r) => r.hasPermission.resolves(true)],
      ["holding a manager role", (r) => r.hasRole.resolves(true)],
    ]) {
      it(`allows access by ${label} and records the manager context`, async () => {
        grant(rbac);
        const req = request({ user: user(), params: { grp_id: GROUP_ID } });
        const err = await run(middleware(), req);
        expect(err).to.equal(undefined);
        expect(req.groupManagerContext).to.include({ groupId: GROUP_ID });
        expect(req.groupManagerContext.userPermissions).to.deep.equal(["GROUP_VIEW"]);
      });
    }

    it("checks the manager permissions and roles in the requested group", async () => {
      await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(rbac.hasPermission.firstCall.args).to.deep.equal([
        USER_ID,
        [constants.GROUP_MANAGEMENT, constants.USER_MANAGEMENT, constants.GROUP_SETTINGS],
        false,
        GROUP_ID,
        "group",
      ]);
      expect(rbac.hasRole.firstCall.args).to.deep.equal([
        USER_ID,
        ["SUPER_ADMIN", "ADMIN", "MANAGER"],
        GROUP_ID,
        "group",
      ]);
    });

    it("reads the group id from the body when it isn't in the URL", async () => {
      rbac.isGroupManager.resolves(true);
      const req = request({ user: user(), body: { grp_id: GROUP_ID } });
      expect(await run(middleware(), req)).to.equal(undefined);
      expect(rbac.isGroupManager.firstCall.args).to.deep.equal([USER_ID, GROUP_ID]);
    });

    it("supports a custom group id parameter name", async () => {
      rbac.isGroupManager.resolves(true);
      const req = request({ user: user(), params: { group_id: GROUP_ID } });
      expect(await run(auth.requireGroupManagerAccess("group_id"), req)).to.equal(undefined);
    });

    it("uses the requested tenant's RBAC service", async () => {
      await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID }, query: { tenant: "kcca" } }));
      expect(getInstance.firstCall.args[0]).to.equal("kcca");
    });

    it("turns an RBAC failure into a 500 instead of letting the request through", async () => {
      rbac.isSystemSuperAdmin.rejects(new Error("db down"));
      const err = await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("requireGroupAdminAccess", () => {
    const middleware = () => auth.requireGroupAdminAccess();
    let originalAirqoGroupId;

    beforeEach(() => {
      originalAirqoGroupId = constants.AIRQO_GROUP_ID;
      constants.AIRQO_GROUP_ID = AIRQO_GROUP_ID;
    });
    afterEach(() => {
      constants.AIRQO_GROUP_ID = originalAirqoGroupId;
    });

    it("rejects unauthenticated requests with 401 and missing group ids with 400", async () => {
      expect((await run(middleware(), request({ params: { grp_id: GROUP_ID } }))).statusCode).to.equal(
        httpStatus.UNAUTHORIZED
      );
      expect((await run(middleware(), request({ user: user() }))).statusCode).to.equal(
        httpStatus.BAD_REQUEST
      );
    });

    for (const userType of ["admin", "super_admin"]) {
      it(`lets an AirQo ${userType} through without RBAC lookups`, async () => {
        const req = request({
          user: user({ group_roles: [{ userType, group: AIRQO_GROUP_ID }] }),
          params: { grp_id: GROUP_ID },
        });
        expect(await run(middleware(), req)).to.equal(undefined);
        expect(req.groupAdminContext).to.include({ isAirqoSuperAdmin: true, isSystemSuperAdmin: true });
        expect(getInstance.called).to.equal(false);
      });
    }

    it("does not treat an admin of another organisation as an AirQo admin", async () => {
      const req = request({
        user: user({ group_roles: [{ userType: "admin", group: OTHER_GROUP_ID }] }),
        params: { grp_id: GROUP_ID },
      });
      expect((await run(middleware(), req)).statusCode).to.equal(httpStatus.FORBIDDEN);
    });

    for (const permission of ["SUPER_ADMIN", "SYSTEM_ADMIN"]) {
      it(`lets a user with the ${permission} system permission through`, async () => {
        const req = request({ user: user({ systemPermissions: [permission] }), params: { grp_id: GROUP_ID } });
        expect(await run(middleware(), req)).to.equal(undefined);
        expect(req.groupAdminContext.userPermissions).to.deep.equal([permission]);
      });
    }

    it("lets an RBAC system super admin through", async () => {
      rbac.isSystemSuperAdmin.resolves(true);
      expect(await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }))).to.equal(undefined);
    });

    it("allows a group SUPER_ADMIN/ADMIN and records the admin context", async () => {
      rbac.hasRole.resolves(true);
      const req = request({ user: user(), params: { grp_id: GROUP_ID } });
      expect(await run(middleware(), req)).to.equal(undefined);
      expect(rbac.hasRole.firstCall.args).to.deep.equal([USER_ID, ["SUPER_ADMIN", "ADMIN"], GROUP_ID, "group"]);
      expect(req.groupAdminContext).to.include({ groupId: GROUP_ID, isGroupAdmin: true });
    });

    it("denies a group manager who is not a group admin", async () => {
      rbac.isGroupManager.resolves(true);
      const err = await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
    });

    it("turns an RBAC failure into a 500", async () => {
      rbac.hasRole.rejects(new Error("db down"));
      const err = await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("requireSuperAdminAccess", () => {
    it("rejects unauthenticated requests with 401", async () => {
      const err = await run(auth.requireSuperAdminAccess, request());
      expect(err.statusCode).to.equal(httpStatus.UNAUTHORIZED);
    });

    it("grants access through the system-wide bypass helper", async () => {
      const bypass = sinon.stub(constants.HELPERS, "isSystemWideBypass").returns(true);
      const req = request({
        user: user({ userType: "super_admin", systemPermissions: ["SUPER_ADMIN"], group_roles: [{ group: AIRQO_GROUP_ID }] }),
      });
      expect(await run(auth.requireSuperAdminAccess, req)).to.equal(undefined);
      expect(req.superAdminContext.accessMethod).to.equal("composite_helper_bypass");
      expect(bypass.firstCall.args[0]).to.include({ userType: "super_admin" });
      expect(bypass.firstCall.args[0].groupId).to.deep.equal([AIRQO_GROUP_ID]);
      expect(getInstance.called).to.equal(false);
    });

    it("falls back to the RBAC super admin flag", async () => {
      sinon.stub(constants.HELPERS, "isSystemWideBypass").returns(false);
      rbac.isSystemSuperAdmin.resolves(true);
      const req = request({ user: user() });
      expect(await run(auth.requireSuperAdminAccess, req)).to.equal(undefined);
      expect(req.superAdminContext.accessMethod).to.equal("is_super_admin_flag");
    });

    it("denies everyone else with 403", async () => {
      sinon.stub(constants.HELPERS, "isSystemWideBypass").returns(false);
      const err = await run(auth.requireSuperAdminAccess, request({ user: user() }));
      expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
    });

    it("turns an RBAC failure into a 500", async () => {
      sinon.stub(constants.HELPERS, "isSystemWideBypass").returns(false);
      rbac.isSystemSuperAdmin.rejects(new Error("db down"));
      const err = await run(auth.requireSuperAdminAccess, request({ user: user() }));
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("requireGroupMemberManagementAccess", () => {
    const middleware = () => auth.requireGroupMemberManagementAccess();

    it("rejects unauthenticated requests with 401 and missing group ids with 400", async () => {
      expect((await run(middleware(), request({ params: { grp_id: GROUP_ID } }))).statusCode).to.equal(
        httpStatus.UNAUTHORIZED
      );
      expect((await run(middleware(), request({ user: user() }))).statusCode).to.equal(
        httpStatus.BAD_REQUEST
      );
    });

    it("lets a system super admin through", async () => {
      rbac.isSystemSuperAdmin.resolves(true);
      expect(await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }))).to.equal(undefined);
    });

    it("allows a member-management permission and checks the right permissions", async () => {
      rbac.hasPermission.resolves(true);
      expect(await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }))).to.equal(undefined);
      expect(rbac.hasPermission.firstCall.args[1]).to.deep.equal([
        constants.USER_MANAGEMENT,
        constants.ORG_USER_ASSIGN,
        constants.MEMBER_INVITE,
        constants.MEMBER_REMOVE,
      ]);
    });

    it("allows a management role", async () => {
      rbac.hasRole.resolves(true);
      expect(await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }))).to.equal(undefined);
    });

    it("denies with 403 without a permission or role", async () => {
      const err = await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
    });

    it("turns an RBAC failure into a 500", async () => {
      rbac.hasPermission.rejects(new Error("db down"));
      const err = await run(middleware(), request({ user: user(), params: { grp_id: GROUP_ID } }));
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("isVerifiedGroupMember", () => {
    it("is false without a user, user id or group id", async () => {
      expect(await auth.isVerifiedGroupMember(null, GROUP_ID, "airqo")).to.equal(false);
      expect(await auth.isVerifiedGroupMember({}, GROUP_ID, "airqo")).to.equal(false);
      expect(await auth.isVerifiedGroupMember(user(), undefined, "airqo")).to.equal(false);
    });

    it("is false for unverified or inactive users, without asking RBAC", async () => {
      expect(await auth.isVerifiedGroupMember(user({ verified: false, isActive: true }), GROUP_ID, "airqo")).to.equal(false);
      expect(await auth.isVerifiedGroupMember(user({ verified: true, status: "inactive" }), GROUP_ID, "airqo")).to.equal(false);
      expect(rbac.isGroupMember.called).to.equal(false);
    });

    it("reflects group membership for verified, active users", async () => {
      rbac.isGroupMember.resolves(true);
      expect(await auth.isVerifiedGroupMember(user({ verified: true, status: "active" }), GROUP_ID, "airqo")).to.equal(true);
      rbac.isGroupMember.resolves(false);
      expect(await auth.isVerifiedGroupMember(user({ verified: true, isActive: true }), GROUP_ID, "airqo")).to.equal(false);
    });

    it("is false when the membership lookup fails", async () => {
      rbac.isGroupMember.rejects(new Error("db down"));
      expect(await auth.isVerifiedGroupMember(user({ verified: true, isActive: true }), GROUP_ID, "airqo")).to.equal(false);
    });
  });

  describe("requireMultipleGroupAccess", () => {
    const middleware = () => auth.requireMultipleGroupAccess([GROUP_ID, OTHER_GROUP_ID]);

    it("rejects unauthenticated requests with 401", async () => {
      expect((await run(middleware(), request())).statusCode).to.equal(httpStatus.UNAUTHORIZED);
    });

    it("allows access only when the user is a member with permission in every group", async () => {
      rbac.isGroupMember.resolves(true);
      rbac.hasPermission.resolves(true);
      const req = request({ user: user() });
      expect(await run(middleware(), req)).to.equal(undefined);
      expect(req.multiGroupContext.allGroupsAccessible).to.equal(true);
      expect(req.multiGroupContext.accessResults).to.have.length(2);
    });

    // Deny each group in turn, so a check that only looks at one of them fails.
    for (const [denied, granted] of [
      [GROUP_ID, OTHER_GROUP_ID],
      [OTHER_GROUP_ID, GROUP_ID],
    ]) {
      it(`denies with 403 and names ${denied === GROUP_ID ? "the first" : "the second"} group when it fails`, async () => {
        rbac.isGroupMember.resolves(true);
        rbac.hasPermission.withArgs(USER_ID, ["GROUP_VIEW"], false, granted, "group").resolves(true);
        rbac.hasPermission.withArgs(USER_ID, ["GROUP_VIEW"], false, denied, "group").resolves(false);
        const err = await run(middleware(), request({ user: user() }));
        expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
        expect(err.errors.failedGroups).to.deep.equal([denied]);
      });
    }

    it("denies a non-member even when the permission check passes", async () => {
      rbac.hasPermission.resolves(true);
      const err = await run(middleware(), request({ user: user() }));
      expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
    });

    it("turns an RBAC failure into a 500", async () => {
      rbac.isGroupMember.rejects(new Error("db down"));
      const err = await run(middleware(), request({ user: user() }));
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("debugGroupNetworkAccess", () => {
    it("always calls next(), even when the debug lookup fails", async () => {
      rbac.debugUserPermissions.rejects(new Error("db down"));
      expect(await run(auth.debugGroupNetworkAccess(), request({ user: user() }))).to.equal(undefined);
    });
  });

  for (const name of ["requireOrganizationContext", "requireOrganizationContextEnhanced"]) {
    describe(name, () => {
      const middleware = (options) => auth[name](options);
      const member = (extra = {}) => user({ tenant: "airqo", ...extra });

      it("rejects unauthenticated requests with 401", async () => {
        const err = await run(middleware(), request({ params: { grp_id: GROUP_ID } }));
        expect(err.statusCode).to.equal(httpStatus.UNAUTHORIZED);
      });

      it("requires an organisation id by default (400)", async () => {
        const err = await run(middleware(), request({ user: member() }));
        expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
      });

      it("skips the check when the organisation id is optional and absent", async () => {
        expect(await run(middleware({ required: false }), request({ user: member() }))).to.equal(undefined);
        expect(rbac.isSystemSuperAdmin.called).to.equal(false);
      });

      it("lets a super admin into any organisation, unless that is disabled", async () => {
        rbac.isSystemSuperAdmin.resolves(true);
        const req = request({ user: member(), params: { grp_id: GROUP_ID } });
        expect(await run(middleware(), req)).to.equal(undefined);
        expect(req.organizationContext).to.equal(GROUP_ID);

        const strict = await run(
          middleware({ allowSuperAdmin: false }),
          request({ user: member(), params: { grp_id: GROUP_ID } })
        );
        expect(strict.statusCode).to.equal(httpStatus.FORBIDDEN);
      });

      it("allows the user's current organisation", async () => {
        const req = request({ user: member({ currentContext: { id: GROUP_ID } }), params: { grp_id: GROUP_ID } });
        expect(await run(middleware(), req)).to.equal(undefined);
        expect(req.organizationContext).to.equal(GROUP_ID);
      });

      it("allows an organisation the user has full access to, found in the body or query", async () => {
        const fullAccess = { groups: { [GROUP_ID]: { permissions: ["GROUP_VIEW"] } } };
        const viaBody = request({ user: member({ fullAccess }), body: { groupId: GROUP_ID } });
        expect(await run(middleware(), viaBody)).to.equal(undefined);
        const viaQuery = request({ user: member({ fullAccess }), query: { groupId: GROUP_ID } });
        expect(await run(middleware(), viaQuery)).to.equal(undefined);
      });

      it("denies another organisation with 403", async () => {
        const req = request({
          user: member({
            currentContext: { id: OTHER_GROUP_ID },
            fullAccess: { groups: { [OTHER_GROUP_ID]: {} } },
          }),
          params: { grp_id: GROUP_ID },
        });
        const err = await run(middleware(), req);
        expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
        expect(req.organizationContext).to.equal(undefined);
      });

      it("denies a user with no organisation access at all", async () => {
        const err = await run(middleware(), request({ user: member(), params: { grp_id: GROUP_ID } }));
        expect(err.statusCode).to.equal(httpStatus.FORBIDDEN);
      });

      it("turns an RBAC failure into a 500", async () => {
        rbac.isSystemSuperAdmin.rejects(new Error("db down"));
        const err = await run(middleware(), request({ user: member(), params: { grp_id: GROUP_ID } }));
        expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
      });
    });
  }

  describe("requireOrganizationContextEnhanced: role-based access", () => {
    for (const role of ["SUPER_ADMIN", "GROUP_ADMIN", "SYSTEM_ADMIN"]) {
      it(`allows a user holding the ${role} role`, async () => {
        const req = request({ user: user({ roles: [role] }), params: { grp_id: GROUP_ID } });
        expect(await run(auth.requireOrganizationContextEnhanced(), req)).to.equal(undefined);
        expect(req.organizationAccess.accessType).to.equal("role_based");
      });
    }

    it("records the access type and the organisation's permissions", async () => {
      const req = request({
        user: user({ fullAccess: { groups: { [GROUP_ID]: { permissions: ["GROUP_VIEW"] } } } }),
        params: { grp_id: GROUP_ID },
      });
      expect(await run(auth.requireOrganizationContextEnhanced(), req)).to.equal(undefined);
      expect(req.organizationAccess).to.include({ accessType: "full_access", organizationId: GROUP_ID });
      expect(req.organizationAccess.permissions).to.deep.equal(["GROUP_VIEW"]);
    });
  });
});
