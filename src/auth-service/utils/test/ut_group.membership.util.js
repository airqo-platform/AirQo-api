// Integration tests for group creation and membership, run against the
// suite's in-memory MongoDB (config/test-global-setup.mjs). They replace the
// old skipped stub-based tests in ut_group.util.js, which were written for an
// earlier API (no `next` argument, `assignUsers`) and no longer ran.
// Only the side channels are stubbed: emails and Kafka.
require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const httpStatus = require("http-status");

const TENANT = "airqo";
const UNKNOWN_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
// Generated per run so no credential-like literal lives in the repo. The
// prefix covers the User model's complexity rules (upper, lower, digit, symbol).
const testUserPassword = () => `Aa1!${require("crypto").randomBytes(9).toString("base64url")}`;

describe("group util: creation and membership (in-memory MongoDB)", function () {
  this.timeout(30000);

  let UserModel, GroupModel, groupUtil, kafkaProducer;
  let runId = 0;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!getIsConnected()) throw new Error("in-memory MongoDB never connected");
    UserModel = require("@models/User");
    GroupModel = require("@models/Group");
    groupUtil = require("@utils/group.util");
  });

  beforeEach(() => {
    runId += 1;
    // Fire-and-forget side channels: never send real email or reach Kafka.
    const mailer = require("@utils/common/mailer.util");
    for (const name of Object.keys(mailer)) {
      if (typeof mailer[name] === "function") sinon.stub(mailer, name).resolves({ success: true });
    }
    // group.util builds its Kafka client at load time; stub the producer it
    // asks for, so create() publishes to a fake instead of a real broker.
    kafkaProducer = {
      connect: sinon.stub().resolves(),
      send: sinon.stub().resolves(),
      disconnect: sinon.stub().resolves(),
    };
    sinon.stub(require("kafkajs").Kafka.prototype, "producer").returns(kafkaProducer);
  });

  // create() publishes fire-and-forget; wait until its producer disconnects.
  const kafkaSettled = async () => {
    const deadline = Date.now() + 5000;
    while (!kafkaProducer.disconnect.called && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  };

  afterEach(() => sinon.restore());

  // Unique emails per test so tests never depend on each other's data.
  const makeUser = (name) =>
    UserModel(TENANT).create({
      email: `${name}.${runId}.${Date.now()}@example.com`,
      firstName: name,
      lastName: "Tester",
      userName: `${name}.${runId}.${Date.now()}`,
      password: testUserPassword(),
      verified: true,
    });

  const call = async (fn, request) => {
    const next = sinon.spy();
    const result = await groupUtil[fn]({ query: { tenant: TENANT }, params: {}, body: {}, ...request }, next);
    return { result, error: next.called ? next.firstCall.args[0] : undefined };
  };

  const createGroup = async (owner, title = `Org ${runId}`) => {
    const { result, error } = await call("create", { body: { grp_title: title, grp_description: "test" }, user: owner });
    expect(error, "create() should not fail").to.equal(undefined);
    return result.data._id.toString();
  };

  const groupRolesFor = async (userId, grpId) => {
    const user = await UserModel(TENANT).findById(userId).lean();
    return (user.group_roles || []).filter((r) => String(r.group) === grpId);
  };

  describe("create()", () => {
    it("creates the group, makes the creator its manager with a role, and generates a slug", async () => {
      const owner = await makeUser("owner");
      const { result, error } = await call("create", {
        body: { grp_title: "Kampala Clean Air", grp_description: "test" },
        user: owner,
      });
      expect(error).to.equal(undefined);
      expect(result.success).to.equal(true);
      expect(result.organizationSlugGenerated).to.equal(true);
      expect(result.generatedSlug).to.match(/^kampala-clean-air/);

      const grpId = result.data._id.toString();
      const group = await GroupModel(TENANT).findById(grpId).lean();
      expect(String(group.grp_manager)).to.equal(String(owner._id));
      expect(group.grp_manager_username).to.equal(owner.email);

      const roles = await groupRolesFor(owner._id, grpId);
      expect(roles).to.have.length(1);
      expect(roles[0].role).to.exist;
    });

    it("publishes one group.created event and disconnects the producer", async () => {
      const owner = await makeUser("owner");
      const grpId = await createGroup(owner);
      await kafkaSettled();
      expect(kafkaProducer.connect.calledOnce).to.equal(true);
      expect(kafkaProducer.send.calledOnce).to.equal(true);
      const [message] = kafkaProducer.send.firstCall.args[0].messages;
      expect(message.key).to.equal(grpId);
      const event = JSON.parse(message.value);
      expect(event.type).to.equal("group.created");
      expect(String(event.payload.groupId)).to.equal(grpId);
      expect(String(event.payload.createdBy)).to.equal(String(owner._id));
      expect(kafkaProducer.disconnect.calledOnce).to.equal(true);
    });

    it("gives two groups whose titles produce the same base slug different slugs", async () => {
      // Titles are unique, so use two that differ but slug to the same base.
      const owner = await makeUser("owner");
      const first = await call("create", { body: { grp_title: `Same Name ${runId}`, grp_description: "a" }, user: owner });
      const second = await call("create", { body: { grp_title: `Same-Name ${runId}`, grp_description: "b" }, user: owner });
      expect(first.error, "first create").to.equal(undefined);
      expect(second.error, "second create").to.equal(undefined);
      expect(first.result.success && second.result.success).to.equal(true);
      expect(first.result.generatedSlug).to.be.a("string");
      expect(second.result.generatedSlug).to.be.a("string");
      expect(first.result.generatedSlug).to.not.equal(second.result.generatedSlug);
    });

    it("rejects a second group with the same title", async () => {
      const owner = await makeUser("owner");
      await createGroup(owner, `Duplicate ${runId}`);
      const { result, error } = await call("create", { body: { grp_title: `Duplicate ${runId}`, grp_description: "b" }, user: owner });
      const failed = (result && result.success === false) || (error && error.statusCode >= 400);
      expect(failed, "duplicate title must not create a second group").to.equal(true);
    });

    it("ignores grp_email_domains, which only system admins may set", async () => {
      const owner = await makeUser("owner");
      const { result } = await call("create", {
        body: { grp_title: `Domains ${runId}`, grp_description: "d", grp_email_domains: ["example.com"] },
        user: owner,
      });
      const group = await GroupModel(TENANT).findById(result.data._id).lean();
      expect(group.grp_email_domains || []).to.deep.equal([]);
    });

    it("rejects a request without an authenticated user (401)", async () => {
      const { error } = await call("create", { body: { grp_title: "No User" } });
      expect(error.statusCode).to.equal(httpStatus.UNAUTHORIZED);
    });

    it("rejects a request without a title or slug (400)", async () => {
      const owner = await makeUser("owner");
      const { error } = await call("create", { body: {}, user: owner });
      expect(error.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("rejects an unknown user_id (400)", async () => {
      const { error } = await call("create", { body: { grp_title: "X", user_id: UNKNOWN_ID } });
      expect(error.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });
  });

  describe("membership", () => {
    let owner, alice, bob, carol, grpId;

    beforeEach(async () => {
      owner = await makeUser("owner");
      [alice, bob, carol] = await Promise.all(["alice", "bob", "carol"].map(makeUser));
      grpId = await createGroup(owner);
    });

    it("assigns one user, and treats a repeat assignment as a no-op", async () => {
      const first = await call("assignOneUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      expect(first.result.success).to.equal(true);
      expect(await groupRolesFor(alice._id, grpId)).to.have.length(1);

      const again = await call("assignOneUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      expect(again.result.message).to.equal("User is already a member of this group");
      expect(await groupRolesFor(alice._id, grpId)).to.have.length(1);
    });

    it("rejects assigning to a group that doesn't exist (400)", async () => {
      const { error } = await call("assignOneUser", { params: { grp_id: UNKNOWN_ID, user_id: String(alice._id) } });
      expect(error.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("assigns several users at once", async () => {
      const { result } = await call("assignUsersHybrid", {
        params: { grp_id: grpId },
        body: { user_ids: [String(bob._id), String(carol._id)] },
      });
      expect(result.success).to.equal(true);
      expect(await groupRolesFor(bob._id, grpId)).to.have.length(1);
      expect(await groupRolesFor(carol._id, grpId)).to.have.length(1);
    });

    it("lists assigned users and all users, and no longer lists them as available", async () => {
      await call("assignUsersHybrid", {
        params: { grp_id: grpId },
        body: { user_ids: [String(alice._id), String(bob._id)] },
      });
      const emails = (users) => users.map((u) => u.email).sort();
      const expected = [owner.email, alice.email, bob.email].sort();

      const assigned = await call("listAssignedUsers", { params: { grp_id: grpId } });
      expect(emails(assigned.result.data)).to.deep.equal(expected);

      const all = await call("listAllGroupUsers", { params: { grp_id: grpId } });
      expect(emails(all.result.data)).to.deep.equal(expected);

      const available = await call("listAvailableUsers", { params: { grp_id: grpId } });
      const availableEmails = emails(available.result.data);
      for (const email of expected) expect(availableEmails).to.not.include(email);
    });

    for (const fn of ["listAssignedUsers", "listAvailableUsers", "listAllGroupUsers"]) {
      it(`${fn} rejects an unknown group (400)`, async () => {
        const { error } = await call(fn, { params: { grp_id: UNKNOWN_ID } });
        expect(error.statusCode).to.equal(httpStatus.BAD_REQUEST);
      });
    }

    it("unassigns one user, and rejects unassigning them twice (400)", async () => {
      await call("assignOneUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      const removed = await call("unAssignUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      expect(removed.result.success).to.equal(true);
      expect(await groupRolesFor(alice._id, grpId)).to.have.length(0);

      const again = await call("unAssignUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      expect(again.error.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("unassigns several users at once", async () => {
      await call("assignUsersHybrid", {
        params: { grp_id: grpId },
        body: { user_ids: [String(bob._id), String(carol._id)] },
      });
      const { result } = await call("unAssignManyUsers", {
        params: { grp_id: grpId },
        body: { user_ids: [String(bob._id), String(carol._id)] },
      });
      expect(result.success).to.equal(true);
      expect(await groupRolesFor(bob._id, grpId)).to.have.length(0);
      expect(await groupRolesFor(carol._id, grpId)).to.have.length(0);
    });

    it("rejects bulk unassignment from an unknown group", async () => {
      const { error } = await call("unAssignManyUsers", {
        params: { grp_id: UNKNOWN_ID },
        body: { user_ids: [String(bob._id)] },
      });
      expect(error.statusCode).to.be.within(400, 499);
    });

    it("lets a member leave the group", async () => {
      await call("assignOneUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      const { result } = await call("leaveGroup", { params: { grp_id: grpId }, user: alice });
      expect(result.success).to.equal(true);
      expect(await groupRolesFor(alice._id, grpId)).to.have.length(0);
    });

    it("stops the manager leaving while other members remain (403), but allows it once they are alone", async () => {
      await call("assignOneUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      const blocked = await call("leaveGroup", { params: { grp_id: grpId }, user: owner });
      expect(blocked.error.statusCode).to.equal(httpStatus.FORBIDDEN);
      expect(blocked.error.errors.debugCode).to.equal("GROUP_MANAGER_MUST_TRANSFER_OWNERSHIP");

      await call("unAssignUser", { params: { grp_id: grpId, user_id: String(alice._id) } });
      const allowed = await call("leaveGroup", { params: { grp_id: grpId }, user: owner });
      expect(allowed.result.success).to.equal(true);
    });
  });

  describe("group details", () => {
    it("renames a group, storing the title in its normalised form (lowercase, underscores)", async () => {
      const owner = await makeUser("owner");
      const grpId = await createGroup(owner);
      const { result } = await call("updateName", { params: { grp_id: grpId }, body: { grp_title: `Renamed Org ${runId}` } });
      expect(result.success).to.equal(true);
      const group = await GroupModel(TENANT).findById(grpId).lean();
      expect(group.grp_title).to.equal(`renamed_org_${runId}`);
    });

    it("keeps group deletion disabled (501) and leaves the group in place", async () => {
      const owner = await makeUser("owner");
      const grpId = await createGroup(owner);
      const { result } = await call("delete", { params: { grp_id: grpId } });
      expect(result.status).to.equal(httpStatus.NOT_IMPLEMENTED);
      expect(await GroupModel(TENANT).findById(grpId).lean()).to.exist;
    });
  });
});
