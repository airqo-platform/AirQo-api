require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const sinon = require("sinon");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();
const daysAgo = (days) => new Date(Date.now() - days * 86400000);

// Real routes, validators, access rules, controller, utils and database (in
// memory). Only sign-in, emails and Kafka are replaced.
describe("managing a group", function () {
  this.timeout(30000);
  const created = [];
  const models = {};
  let api, caller, admin, outsider, group, memberRole, managerRole, adminRole;

  const insert = async (name, doc) => {
    const _id = doc._id || id();
    await models[name].collection.insertOne({ ...doc, _id });
    created.push([name, _id]);
    return _id;
  };
  const addRole = (role_name, group_id = group, role_permissions = []) =>
    insert("Role", {
      role_name,
      role_code: `${role_name}_${id()}`,
      role_status: "ACTIVE",
      group_id,
      role_permissions,
    });
  const addUser = (role, fields = {}, group_id = group) =>
    insert("User", {
      email: `${id()}@example.com`,
      userName: `${id()}`,
      firstName: "Jane",
      lastName: "Doe",
      isActive: true,
      verified: true,
      lastLogin: new Date(),
      createdAt: new Date(),
      group_roles: role
        ? [{ group: group_id, role, userType: "user", createdAt: daysAgo(3) }]
        : [],
      ...fields,
    });
  const addRequest = (fields = {}) =>
    insert("AccessRequest", {
      email: `${id()}@example.com`,
      requestType: "group",
      targetId: group,
      status: "pending",
      createdAt: new Date(),
      invitationToken: `${id()}`,
      ...fields,
    });
  const send = (method, path, body) => {
    const request = api[method](path.replace(":group", group));
    return method === "get" ? request : request.send(body || {});
  };
  const rolesOf = async (user) => {
    const { group_roles } = await models.User.findById(user).lean();
    return group_roles
      .filter((entry) => `${entry.group}` === `${group}`)
      .map(({ role }) => `${role}`);
  };
  // Some lists are for members with the right permissions, not for everyone
  // who administers the system.
  const addViewer = async () => {
    const permissions = [];
    for (const permission of [
      "MEMBER_VIEW",
      "MEMBER_SEARCH",
      "USER_VIEW",
      "GROUP_VIEW",
      "DASHBOARD_VIEW",
    ]) {
      const found = await models.Permission.findOne({ permission }).lean();
      permissions.push(
        found ? found._id : await insert("Permission", { permission }),
      );
    }
    const role = await addRole("KAMPALA_AIR_VIEWER", group, permissions);
    return addUser(role, { firstName: "Vera", createdAt: daysAgo(9) });
  };
  const findGroup = () => models.Group.findById(group).lean();

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    [
      "User",
      "Role",
      "Group",
      "Permission",
      "Preference",
      "AccessRequest",
      "ActivityLog",
    ].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    const router = proxyquire("@routes/v2/groups.routes", {
      "@middleware/passport": {
        enhancedJWTAuth: async (req, res, next) => {
          req.user = await models.User.findById(caller).lean();
          next();
        },
      },
    });
    api = supertest(
      express()
        .use(express.json())
        .use(router)
        .use((error, req, res, next) =>
          res
            .status(error.statusCode || 500)
            .json({ message: error.message, errors: error.errors }),
        ),
    );
  });

  beforeEach(async () => {
    const mailer = require("@utils/common/mailer.util");
    Object.keys(mailer)
      .filter((name) => typeof mailer[name] === "function")
      .forEach((name) =>
        sinon.stub(mailer, name).resolves({ success: true, data: {} }),
      );
    sinon.stub(require("kafkajs").Kafka.prototype, "producer").returns({
      connect: async () => {},
      send: async () => {},
      disconnect: async () => {},
    });
    const airqo = id();
    adminRole = await insert("Role", {
      role_name: "AIRQO_SUPER_ADMIN",
      role_code: `AIRQO_SUPER_ADMIN_${id()}`,
      role_status: "ACTIVE",
      group_id: airqo,
      role_permissions: [],
    });
    group = await insert("Group", {
      grp_title: "Kampala Air",
      grp_description: "About us",
      organization_slug: `kampala-air-${id()}`,
      grp_status: "ACTIVE",
      cohorts: [],
      createdAt: new Date(),
    });
    memberRole = await insert("Role", {
      role_name: "KAMPALA_AIR_DEFAULT_MEMBER",
      role_code: "KAMPALA_AIR_DEFAULT_MEMBER",
      role_status: "ACTIVE",
      group_id: group,
      role_permissions: [],
    });
    managerRole = await addRole("KAMPALA AIR_GROUP_MANAGER");
    admin = await addUser(adminRole, {}, airqo);
    outsider = await addUser();
    caller = admin;
  });

  afterEach(async () => {
    // Activity entries are written after the response.
    await new Promise((resolve) => setTimeout(resolve, 20));
    sinon.restore();
    await Promise.all([
      ...created
        .splice(0)
        .map(([name, _id]) => models[name].collection.deleteOne({ _id })),
      models.Role.deleteMany({ group_id: group }),
      models.ActivityLog.deleteMany({ group_id: group }),
      models.Preference.deleteMany({ group_id: group }),
    ]);
  });

  describe("access", () => {
    [
      ["get", "/:group/members"],
      ["get", "/:group/assigned-users"],
      ["get", "/:group/all-users"],
      ["get", "/:group/available-users"],
      ["get", "/:group/manager/dashboard"],
      ["get", "/:group/analytics"],
      ["get", "/:group/access-requests"],
      ["get", "/:group/invitations"],
      ["get", "/:group/activity-log"],
      ["get", "/:group/members/search"],
      ["get", "/:group/export"],
      ["get", "/:group/health"],
      ["patch", "/:group/status", { status: "ARCHIVED" }],
      ["patch", "/:group/onboarding", { action: "dismiss_checklist" }],
      ["post", "/:group/cohorts/assign", { cohort_ids: [`${id()}`] }],
      ["delete", "/:group/leave"],
    ].forEach(([method, path, body]) => {
      it(`${method.toUpperCase()} ${path} is refused to people outside the group`, async () => {
        caller = outsider;
        const { status } = await send(method, path, body);
        expect(status).to.equal(403);
        expect((await findGroup()).grp_status).to.equal("ACTIVE");
      });
    });
  });

  describe("people waiting to join", () => {
    let person, inviter, request;

    beforeEach(async () => {
      person = await addUser(null, { firstName: "Amina" });
      inviter = await addUser(memberRole, { firstName: "Peter" });
      request = await addRequest({ user_id: person, inviter_id: inviter });
      await addRequest({ status: "approved", createdAt: daysAgo(1) });
      await addRequest({ targetId: id() });
    });

    it("shows pending requests on the manager dashboard", async () => {
      const { body } = await send("get", "/:group/manager/dashboard").expect(200);
      expect(body.data.group_info.name).to.equal("Kampala Air");
      expect(body.data.member_statistics.total_members).to.equal(1);
      expect(body.data.role_distribution).to.have.length(1);
      const [pending, ...rest] = body.data.pending_requests;
      expect(rest).to.deep.equal([]);
      expect(pending.request_id).to.equal(`${request}`);
      expect(pending.user.firstName).to.equal("Amina");
      expect(pending.user).to.have.all.keys("_id", "firstName", "lastName", "email");
    });

    it("lists invitations with the person and the inviter", async () => {
      const { body } = await send("get", "/:group/invitations").expect(200);
      expect(body.data.total_count).to.equal(2);
      expect(body.data.invitations).to.have.length(2);
      const [latest] = body.data.invitations;
      expect(latest.user.firstName).to.equal("Amina");
      expect(latest.inviter.firstName).to.equal("Peter");
    });

    it("filters and pages invitations", async () => {
      const list = async (query) =>
        (await send("get", `/:group/invitations?${query}`).expect(200)).body.data;
      expect((await list("status=approved")).invitations).to.have.length(1);
      expect((await list("limit=1&skip=1")).invitations[0].status).to.equal(
        "approved",
      );
    });
  });

  describe("members", () => {
    beforeEach(async () => {
      caller = await addViewer();
    });

    it("says what type of member each person is", async () => {
      await addUser(memberRole);
      const { body } = await send("get", "/:group/all-users").expect(200);
      const types = body.data.map(({ userType }) => userType);
      expect(types).to.deep.equal(["user", "user"]);
    });

    it("lists members who have no role", async () => {
      await addUser(null, { group_roles: [{ group, role: null }] });
      const { body } = await send("get", "/:group/all-users").expect(200);
      const names = body.data.map(({ role_name }) => role_name);
      expect(names).to.have.members(["KAMPALA_AIR_VIEWER", "No Role Assigned"]);
    });

    it("lists pending people with the members", async () => {
      await addRequest();
      const { body } = await send("get", "/:group/all-users").expect(200);
      expect(body.data.map(({ status }) => status)).to.have.members([
        "approved",
        "pending",
      ]);
    });

    it("lists the assigned people with their roles", async () => {
      const { body } = await send("get", "/:group/assigned-users").expect(200);
      expect(body.data).to.have.length(1);
      expect(body.data[0].role_name).to.equal("KAMPALA_AIR_VIEWER");
    });

    it("lists the people who can still be added", async () => {
      const member = caller;
      caller = admin;
      const { body } = await send("get", "/:group/available-users").expect(200);
      const ids = body.data.map(({ _id }) => _id);
      expect(ids).to.include(`${outsider}`);
      expect(ids).to.not.include(`${member}`);
    });

    it("searches for the exact text, with sorting and paging", async () => {
      await addUser(memberRole, { firstName: "Zed", email: "a.b@example.com" });
      await addUser(memberRole, { firstName: "Abe", email: "axb@example.com" });
      await addUser(managerRole, { firstName: "Moe", isActive: false });
      const search = async (query) =>
        (await send("get", `/:group/members/search?${query}`).expect(200)).body
          .data;
      const names = async (query) =>
        (await search(query)).members.map(({ firstName }) => firstName);

      expect(await names("search=a.b@example")).to.deep.equal(["Zed"]);
      expect(await names("sort_by=name")).to.deep.equal(["Abe", "Moe", "Vera", "Zed"]);
      expect(await names("sort_order=desc&limit=1")).to.deep.equal(["Zed"]);
      expect(await names("status=inactive")).to.deep.equal(["Moe"]);
      expect(await names(`role_id=${managerRole}`)).to.deep.equal(["Moe"]);
      expect((await search("limit=2&skip=2")).pagination).to.deep.equal({
        total_count: 4,
        current_page: 2,
        total_pages: 2,
        limit: 2,
        skip: 2,
      });
      for (const field of ["joined_date", "last_login", "role", "email"]) {
        expect(await names(`sort_by=${field}`)).to.have.length(4);
      }
    });
  });

  describe("group pages for system administrators", () => {
    // 12 characters: the length of a short database id.
    const slug = "kampala-air1";

    beforeEach(() =>
      models.Group.updateOne({ _id: group }, { organization_slug: slug }),
    );

    it("shows the members", async () => {
      const member = await addUser(memberRole);
      const { body } = await send("get", "/:group/members").expect(200);
      expect(body.data.totalCount).to.equal(1);
      expect(body.data.members[0]._id).to.equal(`${member}`);
    });

    it("shows the dashboard", async () => {
      await addUser(memberRole);
      const { body } = await send("get", `/${slug}/dashboard`).expect(200);
      expect(body.data.groupName).to.equal("Kampala Air");
      expect(body.data.userCount).to.equal(1);
    });

    it("shows and changes the settings", async () => {
      const path = `/${slug}/settings`;
      const change = { description: "New text", name: "kampala clean air" };
      await send("put", path, {}).expect(200);
      await send("put", path, change).expect(200);
      const { body } = await send("get", path).expect(200);
      expect(body.data).to.include(change);
    });

    it("works the same for members with the right permissions", async () => {
      caller = await addViewer();
      await send("get", `/${slug}/dashboard`).expect(200);
      await send("get", "/:group/members").expect(200);
      caller = outsider;
      await send("get", `/${slug}/dashboard`).expect(403);
    });
  });

  describe("exports", () => {
    it("includes the roles of the group with their permissions", async () => {
      // Written next to the roles, where the lookup reads it: another test
      // file may have registered the model on a different database.
      const permission = id();
      const permissions = models.Role.db.collection("permissions");
      await permissions.insertOne({
        _id: permission,
        permission: `TEST_${permission}`,
        description: "For tests",
      });
      const role = await addRole("KAMPALA_AIR_EDITOR", group, [permission]);
      await addUser(role);
      const { body } = await send("get", "/:group/export").expect(200);
      await permissions.deleteOne({ _id: permission });
      expect(body.roles.map(({ name }) => name)).to.have.members([
        "KAMPALA_AIR_DEFAULT_MEMBER",
        "KAMPALA AIR_GROUP_MANAGER",
        "KAMPALA_AIR_EDITOR",
      ]);
      const saved = body.roles.find(({ id: _id }) => _id === `${role}`);
      expect(saved.permissions).to.have.length(1);
      expect(saved.permissions[0].description).to.equal("For tests");
      expect(body.member_count).to.equal(1);
    });

    it("leaves out what is not asked for", async () => {
      const path = "/:group/export?include_members=false&include_roles=false";
      const { body } = await send("get", `${path}&include_activity=true`).expect(200);
      expect(body).to.not.have.any.keys("members", "roles");
      expect(body.recent_activity).to.have.length(1);
    });

    it("keeps quotes in CSV values", async () => {
      await addUser(memberRole, { firstName: 'Jane "JJ"', lastName: "Doe, Jr" });
      const { text } = await send("get", "/:group/export?format=csv").expect(200);
      const [header, row] = text.split("\n");
      expect(header).to.match(/^First Name,Last Name,Email/);
      expect(row).to.match(/^"Jane ""JJ""","Doe, Jr",/);
    });

    it("says when there is nothing to export or the format is not ready", async () => {
      const { text } = await send("get", "/:group/export?format=csv").expect(200);
      expect(text).to.equal("No member data to export");
      await send("get", "/:group/export?format=xlsx").expect(501);
      await send("get", "/:group/export?format=doc").expect(400);
    });
  });

  describe("analytics and health", () => {
    it("shows the 30 most recent days of new members, oldest first", async () => {
      await Promise.all(
        Array.from({ length: 32 }, (_, day) =>
          addUser(memberRole, { createdAt: daysAgo(day) }),
        ),
      );
      const path = "/:group/analytics?metric_type=members";
      const { daily_growth, total_members } = (await send("get", path).expect(200))
        .body.data.data;
      const day = (date) => date.toISOString().slice(0, 10);
      expect(total_members).to.equal(32);
      expect(daily_growth).to.have.length(30);
      expect(daily_growth[29]._id).to.equal(day(daysAgo(0)));
      expect(daily_growth[0]._id).to.equal(day(daysAgo(29)));
    });

    it("answers every kind of analytics", async () => {
      await addUser(memberRole);
      await addUser(memberRole, { isActive: false });
      const get = async (type) =>
        (await send("get", `/:group/analytics?metric_type=${type}`).expect(200))
          .body.data.data;
      expect((await get("overview")).summary).to.deep.equal({
        total_members: 2,
        active_members: 1,
        total_roles: 1,
        engagement_score: 50,
      });
      expect((await get("roles")).role_distribution[0].count).to.equal(2);
      expect(await get("activity")).to.include.keys("login_frequency");
      await send("get", "/:group/analytics?metric_type=other").expect(400);
    });

    it("scores the health of a group", async () => {
      const health = async () =>
        (await send("get", "/:group/health").expect(200)).body.data;
      const empty = await health();
      expect(empty.health_status).to.equal("poor");
      expect(empty.health_issues.map(({ issue }) => issue)).to.deep.equal([
        "No members",
        "No group manager",
      ]);
      await addUser(memberRole, { isActive: false, lastLogin: daysAgo(90) });
      expect(
        (await health()).health_issues.map(({ issue }) => issue),
      ).to.include.members(["Low member activity", "No recent activity"]);
    });
  });

  describe("activity log", () => {
    beforeEach(async () => {
      const actor = { user_id: admin, email: "admin@example.com" };
      for (const [activity_type, days] of [
        ["MEMBER_ADDED", 1],
        ["MEMBER_ADDED", 9],
        ["INVITE_SENT", 2],
      ]) {
        await insert("ActivityLog", {
          group_id: group,
          activity_type,
          actor,
          createdAt: daysAgo(days),
        });
      }
    });
    const types = async (query) =>
      (
        await send("get", `/:group/activity-log?${query}`).expect(200)
      ).body.data.activities.map(({ activity_type }) => activity_type);

    it("filters by type, in the names it accepts and in those it returns", async () => {
      const added = ["MEMBER_ADDED", "MEMBER_ADDED"];
      expect(await types("activity_type=member_added")).to.deep.equal(added);
      expect(await types("activity_type=MEMBER_ADDED")).to.deep.equal(added);
      expect(await types("activity_type=invitation_sent")).to.deep.equal([
        "INVITE_SENT",
      ]);
      expect(await types("activity_type=all")).to.have.length(3);
      await send("get", "/:group/activity-log?activity_type=x").expect(400);
    });

    it("filters by date and person", async () => {
      const start = daysAgo(5).toISOString();
      expect(await types(`start_date=${start}`)).to.have.length(2);
      expect(await types(`end_date=${start}`)).to.have.length(1);
      expect(await types(`user_id=${admin}`)).to.have.length(3);
      expect(await types(`user_id=${outsider}`)).to.have.length(0);
    });

    it("says how many entries there are in all", async () => {
      const { body } = await send("get", "/:group/activity-log?limit=1").expect(200);
      expect(body.data.activities).to.have.length(1);
      expect(body.meta.total).to.equal(3);
    });
  });

  describe("changing the manager", () => {
    const setManager = (user) => send("put", `/:group/set-manager/${user}`);
    const setCurrent = (user) =>
      models.Group.updateOne({ _id: group }, { grp_manager: user });

    it("keeps the previous manager as an ordinary member", async () => {
      const previous = await addUser(managerRole);
      const next = await addUser(memberRole);
      await setCurrent(previous);
      const { body } = await setManager(next).expect(200);
      expect(body.data.previous_manager_updated).to.equal(true);
      expect(`${(await findGroup()).grp_manager}`).to.equal(`${next}`);
      expect(await rolesOf(previous)).to.deep.equal([`${memberRole}`]);
      expect(await rolesOf(next)).to.include(`${managerRole}`);
    });

    it("leaves the previous manager no admin access", async () => {
      const superAdmin = await addRole("KAMPALA_AIR_SUPER_ADMIN");
      const previous = await addUser(null, {
        group_roles: [{ group, role: superAdmin, userType: "super_admin" }],
      });
      await setCurrent(previous);
      await setManager(await addUser(memberRole)).expect(200);
      const { group_roles } = await models.User.findById(previous).lean();
      expect(group_roles.map(({ userType }) => userType)).to.deep.equal(["user"]);
      caller = previous;
      await send("get", "/:group/available-users").expect(403);
    });

    it("takes the role away even when there is no role to replace it", async () => {
      const roles = require("@utils/role-permissions.util");
      sinon.stub(roles, "getDefaultGroupRole").rejects(new Error("no role"));
      const previous = await addUser(managerRole);
      await setCurrent(previous);
      await setManager(await addUser(memberRole)).expect(200);
      expect(await rolesOf(previous)).to.deep.equal(["null"]);
    });

    it("changes nothing when the role cannot be taken away", async () => {
      const previous = await addUser(managerRole);
      const next = await addUser(memberRole);
      await setCurrent(previous);
      // Whichever write fails, so a second one would be caught as well.
      const before = await models.User.findById(previous).lean();
      const error = new Error("database error");
      const update = sinon.stub(models.User, "findByIdAndUpdate").rejects(error);
      await setManager(next).expect(500);
      update.restore();
      expect(await models.User.findById(previous).lean()).to.deep.equal(before);
      expect(`${(await findGroup()).grp_manager}`).to.equal(`${previous}`);
      expect(await rolesOf(next)).to.deep.equal([`${memberRole}`]);
    });

    it("keeps the other role of the previous manager", async () => {
      const editor = await addRole("KAMPALA_AIR_EDITOR");
      const previous = await addUser(null, {
        group_roles: [editor, managerRole].map((role) => ({ group, role })),
      });
      await setCurrent(previous);
      await setManager(await addUser(memberRole)).expect(200);
      expect(await rolesOf(previous)).to.deep.equal([`${editor}`]);
    });

    it("knows renamed manager roles, but not custom ones with a similar name", async () => {
      const renamed = await addRole("KAMPALA AIR_MANAGER");
      const custom = await addRole("KAMPALA_AIR_FIELD_MANAGER");
      const previous = await addUser(renamed);
      const next = await addUser(custom);
      await setCurrent(previous);
      await setManager(next).expect(200);
      expect(await rolesOf(previous)).to.deep.equal([`${memberRole}`]);
      expect(await rolesOf(next)).to.include(`${custom}`);
    });

    it("refuses unknown people, outsiders and the current manager", async () => {
      await setManager(id()).expect(400);
      await setManager(outsider).expect(400);
      const current = await addUser(managerRole);
      await setCurrent(current);
      await setManager(current).expect(400);
    });
  });

  describe("people with two memberships in a group", () => {
    const addPermission = async () => {
      const permission = `TEST_${id()}`;
      const _id = await insert("Permission", { permission });
      // Also next to the roles, where the lists read it: another test file may
      // have registered the model on a different database.
      await models.Role.db
        .collection("permissions")
        .updateOne({ _id }, { $set: { permission } }, { upsert: true });
      return _id;
    };
    const addBoth = (first, second, fields = {}) =>
      addUser(null, {
        group_roles: [
          { _id: id(), group, role: first, userType: "user", createdAt: daysAgo(9) },
          { _id: id(), group, role: second, userType: "user", createdAt: daysAgo(2) },
        ],
        ...fields,
      });
    const permissionsOf = async (role) => {
      const { role_permissions } = await models.Role.findById(role).lean();
      return role_permissions.map(String);
    };
    const allow = (role, ...role_permissions) =>
      models.Role.collection.updateOne(
        { _id: role },
        { $set: { role_permissions } },
      );
    const setManager = (user) =>
      send("put", `/:group/set-manager/${user}`).expect(200);

    describe("in lists", () => {
      let person, memberOnly, managerOnly, shared;
      const entries = (list) => list.filter(({ _id }) => _id === `${person}`);

      beforeEach(async () => {
        [memberOnly, managerOnly, shared] = [
          await addPermission(),
          await addPermission(),
          await addPermission(),
        ];
        await allow(memberRole, memberOnly, shared);
        await allow(managerRole, managerOnly, shared);
        person = await addBoth(memberRole, managerRole, { firstName: "Two" });
      });

      ["assigned-users", "all-users"].forEach((list) =>
        it(`${list} shows them once, with every permission they have`, async () => {
          caller = await addViewer();
          const { body } = await send("get", `/:group/${list}`).expect(200);
          expect(body.data).to.have.length(2);
          const [entry, ...rest] = entries(body.data);
          expect(rest).to.deep.equal([]);
          expect(entry.role_id).to.equal(`${managerRole}`);
          expect(entry.role_permissions.map(({ _id }) => _id)).to.have.members(
            [memberOnly, managerOnly, shared].map(String),
          );
          expect(entry).to.not.have.any.keys("member_roles", "permission_ids");
        }),
      );

      it("the members page, search and export show them once", async () => {
        const joined = daysAgo(9).toISOString().slice(0, 10);
        const members = await send("get", "/:group/members").expect(200);
        expect(members.body.data.members).to.have.length(1);
        expect(members.body.data.totalCount).to.equal(1);
        expect(members.body.data.members[0].role_id).to.equal(`${managerRole}`);
        expect(members.body.data.members[0].joined).to.equal(joined);

        const exported = await send("get", "/:group/export").expect(200);
        expect(exported.body.member_count).to.equal(1);
        expect(exported.body.members[0].joined_date).to.equal(joined);

        caller = await addViewer();
        const search = async (query) =>
          (await send("get", `/:group/members/search?${query}`).expect(200))
            .body.data;
        const found = await search("search=Two");
        expect(found.members).to.have.length(1);
        expect(found.members[0].role_id).to.equal(`${managerRole}`);
        expect(found.pagination.total_count).to.equal(1);
        expect((await search(`role_id=${managerRole}`)).members).to.have.length(1);
      });

      it("role counts include them once", async () => {
        const { body } = await send("get", "/:group/manager/dashboard").expect(200);
        expect(body.data.role_distribution).to.deep.equal([
          {
            role_name: "KAMPALA AIR_GROUP_MANAGER",
            role_id: `${managerRole}`,
            member_count: 1,
          },
        ]);
        const analytics = await send("get", "/:group/analytics").expect(200);
        const counts = analytics.body.data.data.role_overview.map(({ count }) => count);
        expect(counts).to.deep.equal([1]);
      });

      it("shows the role of someone whose other membership has none", async () => {
        caller = await addViewer();
        person = await addBoth(null, memberRole);
        const { body } = await send("get", "/:group/assigned-users").expect(200);
        const roles = entries(body.data).map(({ role_id }) => role_id);
        expect(roles).to.deep.equal([`${memberRole}`]);
      });
    });

    describe("when someone becomes the manager", () => {
      it("replaces the default membership and keeps the date they joined", async () => {
        await allow(memberRole, await addPermission());
        const elsewhere = { group: id(), role: id(), userType: "user" };
        const own = { group, role: memberRole, userType: "guest", createdAt: daysAgo(9) };
        const next = await addUser(null, { group_roles: [elsewhere, own] });
        await setManager(next);
        const { group_roles } = await models.User.findById(next).lean();
        expect(group_roles).to.have.length(2);
        expect(group_roles[0]).to.deep.equal(elsewhere);
        expect(`${group_roles[1].role}`).to.equal(`${managerRole}`);
        expect(group_roles[1].userType).to.equal("user");
        expect(group_roles[1].createdAt).to.deep.equal(own.createdAt);
      });

      it("does not lower an admin type", async () => {
        const next = await addUser(null, {
          group_roles: [{ group, role: memberRole, userType: "admin" }],
        });
        await setManager(next);
        const { group_roles } = await models.User.findById(next).lean();
        expect(group_roles.map(({ userType }) => userType)).to.deep.equal(["admin"]);
      });

      it("keeps any other role", async () => {
        const editor = await addRole("KAMPALA_AIR_EDITOR");
        const next = await addUser(editor);
        await setManager(next);
        expect(await rolesOf(next)).to.have.members([`${editor}`, `${managerRole}`]);
      });

      it("keeps a custom role named like the default one", async () => {
        const custom = await addRole("KAMPALA_AIR_RESEARCH_DEFAULT_MEMBER");
        const next = await addUser(custom);
        await setManager(next);
        expect(await rolesOf(next)).to.have.members([`${custom}`, `${managerRole}`]);
      });

      it("keeps the default role while the manager role does not cover it", async () => {
        await allow(memberRole, await addPermission());
        const roles = require("@utils/role-permissions.util");
        sinon.stub(roles, "syncGroupManagerRolePermissions").resolves(0);
        const next = await addUser(memberRole);
        await setManager(next);
        expect(await rolesOf(next)).to.have.members([
          `${memberRole}`,
          `${managerRole}`,
        ]);
      });
    });

    describe("when their role is changed", () => {
      let editor, person, elsewhere;

      beforeEach(async () => {
        editor = await addRole("KAMPALA_AIR_EDITOR");
        person = await addBoth(memberRole, managerRole);
        elsewhere = { _id: id(), group: id(), role: id(), userType: "user" };
        await models.User.collection.updateOne(
          { _id: person },
          { $push: { group_roles: elsewhere } },
        );
      });
      afterEach(async () => {
        // No earlier role stays in force, and other groups are untouched.
        expect(await rolesOf(person)).to.deep.equal([`${editor}`]);
        const { group_roles } = await models.User.findById(person).lean();
        expect(group_roles).to.have.length(2);
        expect(group_roles[1]).to.deep.equal(elsewhere);
      });

      it("one at a time", () =>
        send("put", `/:group/members/${person}/role`, {
          role_id: `${editor}`,
        }).expect(200));

      it("in bulk", async () => {
        const { body } = await send("post", "/:group/bulk-member-management", {
          actions: [
            {
              user_id: `${person}`,
              action_type: "assign_role",
              role_id: `${editor}`,
            },
          ],
        }).expect(200);
        expect(body.data.summary.successful).to.equal(1);
      });

    });

    describe("when their role is changed and older memberships have no id", () => {
      const own = (fields) => ({ group, role: memberRole, userType: "user", ...fields });
      [
        ["both", {}, {}],
        ["the first", {}, { _id: id() }],
        ["the second", { _id: id() }, {}],
        ["neither", { _id: id() }, { _id: id() }],
      ].forEach(([which, first, second]) =>
        it(`keeps one and leaves other groups alone (${which})`, async () => {
          const editor = await addRole("KAMPALA_AIR_EDITOR");
          const others = [1, 2].map(() => ({ group: id(), role: id() }));
          const person = await addUser(null, {
            group_roles: [
              others[0],
              own(first),
              others[1],
              own({ ...second, role: managerRole }),
            ],
          });
          await send("put", `/:group/members/${person}/role`, {
            role_id: `${editor}`,
          }).expect(200);
          const { group_roles } = await models.User.findById(person).lean();
          expect(group_roles).to.deep.equal([
            others[0],
            own({ ...first, role: editor }),
            others[1],
          ]);
        }),
      );
    });

    describe("when the default member role gains permissions", () => {
      const roles = require("@utils/role-permissions.util");
      let added, renamed, custom;
      const fail = (error) => {
        throw error;
      };

      beforeEach(async () => {
        added = await addPermission();
        renamed = await addRole("KAMPALA AIR_MANAGER");
        custom = await addRole("KAMPALA_AIR_FIELD_MANAGER");
      });

      it("sending the change again repairs a manager role that missed it", async () => {
        const change = () =>
          roles.assignPermissionsToRole(
            {
              query: { tenant: "airqo" },
              params: { role_id: memberRole },
              body: { permissions: [`${added}`] },
            },
            fail,
          );
        const update = sinon
          .stub(models.Role, "updateMany")
          .throws(new Error("database error"));
        expect((await change()).success).to.equal(true);
        update.restore();
        expect(await permissionsOf(managerRole)).to.deep.equal([]);
        expect((await change()).success).to.equal(true);
        expect(await permissionsOf(managerRole)).to.deep.equal([`${added}`]);
      });

      [
        [
          "added",
          (role_id) =>
            roles.assignPermissionsToRole(
              { query: { tenant: "airqo" }, params: { role_id }, body: { permissions: [`${added}`] } },
              fail,
            ),
        ],
        [
          "replaced",
          (role_id) =>
            roles.updateRolePermissions(
              { query: { tenant: "airqo" }, params: { role_id }, body: { permission_ids: [`${added}`] } },
              fail,
            ),
        ],
        [
          "sent with the role",
          (role_id) =>
            roles.updateRole(
              { query: { tenant: "airqo" }, params: { role_id }, body: { role_permissions: [`${added}`] } },
              fail,
            ),
        ],
      ].forEach(([how, change]) =>
        it(`the manager roles gain them too (${how})`, async () => {
          const own = await addPermission();
          await allow(managerRole, own);
          expect((await change(memberRole)).success).to.equal(true);
          expect(await permissionsOf(memberRole)).to.include(`${added}`);
          expect(await permissionsOf(managerRole)).to.have.members([
            `${own}`,
            `${added}`,
          ]);
          expect(await permissionsOf(renamed)).to.deep.equal([`${added}`]);
          expect(await permissionsOf(custom)).to.deep.equal([]);

          // Other roles of the group do not affect the manager role.
          await allow(managerRole);
          const similar = await addRole("KAMPALA_AIR_RESEARCH_DEFAULT_MEMBER");
          for (const other of [custom, similar]) {
            expect((await change(other)).success).to.equal(true);
          }
          expect(await permissionsOf(managerRole)).to.deep.equal([]);
        }),
      );
    });
  });

  describe("removing members", () => {
    const remove = (user) => send("delete", `/:group/unassign-user/${user}`);
    const removeMany = (...user_ids) =>
      send("delete", "/:group/unassign-many-users", { user_ids });
    const addManager = async (role) => {
      const user = await addUser(role);
      await models.Group.updateOne({ _id: group }, { grp_manager: user });
      return user;
    };

    it("does not delete a group when the request is refused", async () => {
      const manager = await addManager(null);
      await remove(manager).expect(400);
      await removeMany(manager).expect(400);
      await removeMany(manager, id()).expect(400);
      expect(await findGroup()).to.not.equal(null);
      expect(await models.Role.countDocuments({ group_id: group })).to.equal(2);
    });

    it("deletes the group when its last member, the manager, is removed", async () => {
      const manager = await addManager(managerRole);
      await remove(manager).expect(200);
      expect(await findGroup()).to.equal(null);
      expect(await rolesOf(manager)).to.deep.equal([]);
    });

    it("does the same when everyone is removed at once", async () => {
      const manager = await addManager(managerRole);
      const member = await addUser(memberRole);
      await removeMany(manager).expect(403);
      await removeMany(manager, member).expect(200);
      expect(await findGroup()).to.equal(null);
      expect(await rolesOf(member)).to.deep.equal([]);
    });

    it("keeps the group when other members remain", async () => {
      const manager = await addManager(managerRole);
      const member = await addUser(memberRole);
      await remove(manager).expect(403);
      await remove(member).expect(200);
      await remove(member).expect(400);
      expect(await findGroup()).to.not.equal(null);
    });

    it("lets a member leave, but not the manager before others", async () => {
      const manager = await addManager(managerRole);
      const member = await addUser(memberRole);
      caller = manager;
      await send("delete", "/:group/leave").expect(403);
      caller = member;
      await send("delete", "/:group/leave").expect(200);
      expect(await rolesOf(member)).to.deep.equal([]);
    });
  });

  describe("unknown groups", () => {
    const user_ids = [`${id()}`];
    [
      ["assignUsersHybrid", { body: { user_ids } }],
      ["listAvailableUsers"],
      ["listAssignedUsers"],
      ["listAllGroupUsers"],
    ].forEach(([name, request]) => {
      it(`${name} reports the problem once`, async () => {
        const next = sinon.spy();
        const params = { grp_id: `${id()}` };
        await require("@utils/group.util")[name](
          { query: { tenant: "airqo" }, params, body: {}, ...request },
          next,
        );
        sinon.assert.calledOnce(next);
        expect(next.firstCall.args[0].statusCode).to.equal(400);
      });
    });

    [
      ["get", "/export"],
      ["get", "/health"],
      ["get", "/invitations"],
      ["get", "/activity-log"],
      ["get", "/members/search"],
      ["put", `/set-manager/${id()}`],
      ["patch", "/status", { status: "ACTIVE" }],
      ["post", "/cohorts/assign", { cohort_ids: [`${id()}`] }],
    ].forEach(([method, path, body]) => {
      it(`${method.toUpperCase()} /:grp_id${path.split("/6")[0]} answers with a client error`, async () => {
        const { status } = await send(method, `/${id()}${path}`, body);
        expect(status).to.be.within(400, 404);
      });
    });
  });

  describe("status, setup steps and cohorts", () => {
    it("archives a group and tells its members", async () => {
      const mailer = require("@utils/common/mailer.util");
      await addUser(memberRole, { email: "member@example.com" });
      const body = { status: "ARCHIVED", reason: "Closed" };
      const response = await send("patch", "/:group/status", body).expect(200);
      expect(response.body.data).to.include({
        previous_status: "ACTIVE",
        new_status: "ARCHIVED",
        notifications_queued: true,
      });
      expect((await findGroup()).grp_status).to.equal("ARCHIVED");
      await new Promise((resolve) => setTimeout(resolve, 100));
      sinon.assert.calledWithMatch(mailer.notifyGroupStatusChanged, {
        email: "member@example.com",
        new_status: "ARCHIVED",
      });
      const again = await send("patch", "/:group/status", body).expect(200);
      expect(again.body.data.notifications_queued).to.equal(false);
    });

    it("never deactivates the default group", async () => {
      await models.Group.updateOne({ _id: group }, { is_default: true });
      await models.Group.collection.updateOne(
        { _id: group },
        { $set: { grp_title: "AirQo" } },
      );
      await send("patch", "/:group/status", { status: "INACTIVE" }).expect(403);
      await send("patch", "/:group/title", { grp_title: "Other" }).expect(403);
    });

    it("records setup steps", async () => {
      const step = { action: "mark_step_complete", step_id: "invite-team" };
      await send("patch", "/:group/onboarding", step).expect(200);
      const { body } = await send("patch", "/:group/onboarding", {
        action: "dismiss_checklist",
      }).expect(200);
      expect(body.data.onboarding_checklist).to.deep.equal({
        is_dismissed: true,
        completed_steps: ["invite-team"],
      });
      await send("patch", "/:group/onboarding", { action: "x" }).expect(400);
    });

    it("assigns and removes cohorts", async () => {
      const cohort_ids = [`${id()}`, `${id()}`];
      await send("post", "/:group/cohorts/assign", { cohort_ids }).expect(200);
      await send("delete", "/:group/cohorts/unassign", {
        cohort_ids: cohort_ids.slice(0, 1),
      }).expect(200);
      caller = await addUser(memberRole);
      const { body } = await send("get", "/:group/cohorts").expect(200);
      expect(body.data).to.deep.equal(cohort_ids.slice(1));
    });
  });
});
