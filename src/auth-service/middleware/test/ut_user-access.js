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

  const run = async (params = { user_id: TARGET }, user = { _id: CALLER }) => {
    const next = sinon.spy();
    await requireUserRecordAccess("user_id")(
      { user, params, query: {} },
      {},
      next
    );
    expect(next.calledOnce).to.equal(true);
    return next.firstCall.args[0];
  };

  beforeEach(() => {
    savedDefault = constants.DEFAULT_GROUP;
    constants.DEFAULT_GROUP = DEFAULT_GROUP;
    target = { _id: TARGET, group_roles: [] };
    groupPermissions = {};
    rbac = {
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

  it("returns 500 when the access check itself fails", async () => {
    rbac.isSystemSuperAdmin.rejects(new Error("db down"));
    const err = await run();
    expect(err.statusCode || err.status).to.equal(500);
  });
});
