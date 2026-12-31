require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire").noCallThru();
const constants = require("@config/constants");

const CALLER = "60d21b4667d0d8992e610c90";
const TARGET = "60d21b4667d0d8992e610c91";
const ORG = "60d21b4667d0d8992e610c92";
const DEFAULT_GROUP = "60d21b4667d0d8992e610c93";

describe("Middleware: requireUserRecordAccess", () => {
  let rbac, target, groupPermissions, requireUserRecordAccess, savedDefault;
  let airqoGroup, lastReq;

  const run = async (
    params = { user_id: TARGET },
    user = { _id: CALLER },
    query = {},
    body = {}
  ) => {
    const next = sinon.spy();
    lastReq = { user, params, query, body };
    await requireUserRecordAccess("user_id")(lastReq, {}, next);
    expect(next.calledOnce).to.equal(true);
    return next.firstCall.args[0];
  };

  beforeEach(() => {
    savedDefault = constants.DEFAULT_GROUP;
    constants.DEFAULT_GROUP = DEFAULT_GROUP;
    target = { _id: TARGET, group_roles: [] };
    groupPermissions = {};
    airqoGroup = null;
    rbac = {
      getGroupModel: () => ({
        findOne: () => ({ select: () => ({ lean: async () => airqoGroup }) }),
      }),
      isSystemSuperAdmin: sinon.stub().resolves(false),
      getUserModel: () => ({
        findById: () => ({ select: () => ({ lean: async () => target }) }),
      }),
      getUserPermissionsByContext: sinon
        .stub()
        .callsFake(async () => ({ groupPermissions })),
    };
    ({ requireUserRecordAccess } = proxyquire("@middleware/user-access", {
      "@services/rbac.service": { getInstance: () => rbac },
    }));
  });

  afterEach(() => {
    constants.DEFAULT_GROUP = savedDefault;
    sinon.restore();
  });

  it("rejects a request without an authenticated user (401)", async () => {
    const err = await run({ user_id: TARGET }, null);
    expect(err.statusCode || err.status).to.equal(401);
  });

  it("lets users read their own record without any lookups", async () => {
    const err = await run({ user_id: CALLER });
    expect(err).to.equal(undefined);
    expect(rbac.isSystemSuperAdmin.called).to.equal(false);
  });

  it("recognises the caller's own id in upper case", async () => {
    const err = await run({ user_id: CALLER.toUpperCase() });
    expect(err).to.equal(undefined);
    expect(rbac.isSystemSuperAdmin.called).to.equal(false);
  });

  it("leaves malformed ids to the route validators", async () => {
    const err = await run({ user_id: "not-an-id" });
    expect(err).to.equal(undefined);
    expect(rbac.isSystemSuperAdmin.called).to.equal(false);
  });

  it("lets system admins read any user", async () => {
    rbac.isSystemSuperAdmin.resolves(true);
    expect(await run()).to.equal(undefined);
  });

  it("lets a member with MEMBER_VIEW in a shared organisation read the user", async () => {
    target.group_roles = [{ group: ORG }];
    groupPermissions = { [ORG]: ["MEMBER_VIEW"] };
    expect(await run()).to.equal(undefined);
  });

  it("denies a member of a shared organisation without MEMBER_VIEW (403)", async () => {
    target.group_roles = [{ group: ORG }];
    groupPermissions = { [ORG]: ["DEVICE_VIEW"] };
    const err = await run();
    expect(err.statusCode || err.status).to.equal(403);
  });

  it("denies MEMBER_VIEW in an organisation the user is not part of (403)", async () => {
    target.group_roles = [{ group: DEFAULT_GROUP }];
    groupPermissions = { [ORG]: ["MEMBER_VIEW"] };
    const err = await run();
    expect(err.statusCode || err.status).to.equal(403);
  });

  it("does not treat the default AirQo group's MEMBER_VIEW as access (403)", async () => {
    target.group_roles = [{ group: DEFAULT_GROUP }];
    groupPermissions = { [DEFAULT_GROUP]: ["MEMBER_VIEW"] };
    const err = await run();
    expect(err.statusCode || err.status).to.equal(403);
  });

  it("allows member managers of the default AirQo group", async () => {
    target.group_roles = [{ group: DEFAULT_GROUP }];
    groupPermissions = { [DEFAULT_GROUP]: ["MEMBER_VIEW", "MEMBER_REMOVE"] };
    expect(await run()).to.equal(undefined);
  });

  it("denies when the target user does not exist (403, no enumeration)", async () => {
    target = null;
    const err = await run();
    expect(err.statusCode || err.status).to.equal(403);
  });

  it("drops query/body selectors so the path id picks the record", async () => {
    const other = "60d21b4667d0d8992e610c99";
    const err = await run(
      { user_id: CALLER },
      { _id: CALLER },
      { user: other, id: other, tenant: "airqo" },
      { user: other }
    );
    expect(err).to.equal(undefined);
    expect(lastReq.query).to.deep.equal({ tenant: "airqo" });
    expect(lastReq.body).to.deep.equal({});
  });

  it("finds the AirQo group by title when DEFAULT_GROUP is not set", async () => {
    constants.DEFAULT_GROUP = undefined;
    const savedAlias = constants.AIRQO_GROUP_ID;
    constants.AIRQO_GROUP_ID = undefined;
    try {
      airqoGroup = { _id: DEFAULT_GROUP };
      target.group_roles = [{ group: DEFAULT_GROUP }];
      groupPermissions = { [DEFAULT_GROUP]: ["MEMBER_VIEW"] };
      const err = await run();
      expect(err.statusCode || err.status).to.equal(403);
    } finally {
      constants.AIRQO_GROUP_ID = savedAlias;
    }
  });

  it("fails closed on group access when the AirQo group can't be resolved", async () => {
    constants.DEFAULT_GROUP = undefined;
    const savedAlias = constants.AIRQO_GROUP_ID;
    constants.AIRQO_GROUP_ID = undefined;
    try {
      target.group_roles = [{ group: ORG }];
      groupPermissions = { [ORG]: ["MEMBER_VIEW"] };
      const err = await run();
      expect(err.statusCode || err.status).to.equal(403);
    } finally {
      constants.AIRQO_GROUP_ID = savedAlias;
    }
  });

  it("returns 500 when the access check itself fails", async () => {
    rbac.isSystemSuperAdmin.rejects(new Error("db down"));
    const err = await run();
    expect(err.statusCode || err.status).to.equal(500);
  });

  describe("requireOwnAccount", () => {
    const runWith = async ({ user = { _id: CALLER }, query = {}, body } = {}) => {
      const next = sinon.spy();
      const { requireOwnAccount } = proxyquire("@middleware/user-access", {
        "@services/rbac.service": { getInstance: () => rbac },
      });
      await requireOwnAccount()({ user, query, body }, {}, next);
      expect(next.calledOnce).to.equal(true);
      const err = next.firstCall.args[0];
      return err && err.statusCode;
    };

    it("allows no userId, or the caller's own, without lookups", async () => {
      expect(await runWith()).to.equal(undefined);
      expect(await runWith({ body: { userId: CALLER } })).to.equal(undefined);
      expect(rbac.isSystemSuperAdmin.called).to.equal(false);
    });

    it("checks the query and the body", async () => {
      const own = { userId: CALLER };
      const other = { userId: TARGET };
      expect(await runWith({ query: own, body: other })).to.equal(403);
      expect(await runWith({ query: other, body: own })).to.equal(403);
      rbac.isSystemSuperAdmin.resolves(true);
      expect(await runWith({ query: other })).to.equal(undefined);
    });

    it("answers 401 without a user and 500 when the check fails", async () => {
      expect(await runWith({ user: null })).to.equal(401);
      rbac.isSystemSuperAdmin.rejects(new Error("db down"));
      expect(await runWith({ body: { userId: TARGET } })).to.equal(500);
    });
  });

  describe("requireRoleMembersAccess", () => {
    const ROLE = "60d21b4667d0d8992e610c94";
    let role;

    const runForRole = async (role_id = ROLE, user = { _id: CALLER }) => {
      const next = sinon.spy();
      const { requireRoleMembersAccess } = proxyquire(
        "@middleware/user-access",
        { "@services/rbac.service": { getInstance: () => rbac } }
      );
      await requireRoleMembersAccess()(
        { user, params: { role_id }, query: {} },
        {},
        next
      );
      expect(next.calledOnce).to.equal(true);
      const err = next.firstCall.args[0];
      return err && err.statusCode;
    };

    beforeEach(() => {
      role = { _id: ROLE, group_id: ORG };
      rbac.getRoleModel = () => ({
        findById: () => ({ select: () => ({ lean: async () => role }) }),
      });
    });

    it("needs MEMBER_VIEW in the group of the role", async () => {
      expect(await runForRole()).to.equal(403);
      groupPermissions = { [ORG]: ["DEVICE_VIEW"] };
      expect(await runForRole()).to.equal(403);
      groupPermissions = { [ORG]: ["MEMBER_VIEW"] };
      expect(await runForRole()).to.equal(undefined);
    });

    it("needs member management for roles of the default group", async () => {
      role.group_id = DEFAULT_GROUP;
      groupPermissions = { [DEFAULT_GROUP]: ["MEMBER_VIEW"] };
      expect(await runForRole()).to.equal(403);
      groupPermissions = { [DEFAULT_GROUP]: ["USER_MANAGEMENT"] };
      expect(await runForRole()).to.equal(undefined);
    });

    it("leaves roles without a group to system admins", async () => {
      role.group_id = null;
      groupPermissions = { [ORG]: ["MEMBER_VIEW"] };
      expect(await runForRole()).to.equal(403);
      rbac.isSystemSuperAdmin.resolves(true);
      expect(await runForRole()).to.equal(undefined);
    });

    it("leaves malformed ids and unknown roles to the route", async () => {
      expect(await runForRole("not-an-id")).to.equal(undefined);
      role = null;
      expect(await runForRole()).to.equal(undefined);
    });

    it("answers 401 without a user and 500 when the check fails", async () => {
      expect(await runForRole(ROLE, null)).to.equal(401);
      rbac.isSystemSuperAdmin.rejects(new Error("db down"));
      expect(await runForRole()).to.equal(500);
    });
  });
});
