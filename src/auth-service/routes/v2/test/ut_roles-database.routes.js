require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();
const { HttpError } = require("@utils/shared");

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controller, database (in memory) and rules on who
// may view a user. Sign-in, and the checks on who may manage roles, are
// replaced; they have their own tests.
describe("role routes with a database", function () {
  this.timeout(30000);
  let Role, User, Permission, Group;
  let api, me, caller;
  let group, otherGroup, editor, viewer, permissions, names;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    Role = require("@models/Role")("airqo");
    User = require("@models/User")("airqo");
    Permission = require("@models/Permission")("airqo");
    Group = require("@models/Group")("airqo");

    const allow = (req, res, next) => next();
    const signIn = (req, res, next) => {
      req.user = { _id: caller };
      next();
    };
    const router = proxyquire("@routes/v2/roles.routes", {
      "@middleware/passport": { enhancedJWTAuth: signIn },
      "@middleware/adminAccess": { requireSystemAdmin: () => allow },
      "@middleware/roleAccessAuth": { requireRoleManagementAccess: () => allow },
    });
    const app = express()
      .use(express.json())
      .use("/roles", router)
      .use((error, req, res, next) => {
        if (res.headersSent) return;
        expect(error).to.be.instanceOf(HttpError);
        res.status(error.statusCode).json({ errors: error.errors });
      });
    api = supertest(app);
  });

  // Some model tests register their own copy of a model on the default
  // connection, which puts its data in another database than the roles. Role
  // queries join permissions and groups, so they must be found in both.
  const collectionsOf = (Model) =>
    Model.db.name === Role.db.name
      ? [Model.collection]
      : [Model.collection, Role.db.collection(Model.collection.name)];
  const insert = (Model, docs) =>
    Promise.all(collectionsOf(Model).map((c) => c.insertMany(docs)));
  const remove = (Model, ids) =>
    Promise.all(
      collectionsOf(Model).map((c) => c.deleteMany({ _id: { $in: ids } })),
    );

  const addRole = async (group_id, role_name, role_permissions = []) => {
    const _id = id();
    await Role.collection.insertOne({
      _id,
      role_name,
      role_code: `${role_name}_${_id}`,
      group_id,
      role_status: "ACTIVE",
      role_permissions,
    });
    return _id;
  };
  const addUser = async (...group_roles) => {
    const _id = id();
    await User.collection.insertOne({
      _id,
      email: `${_id}@example.com`,
      userName: `${_id}`,
      firstName: "Jane",
      lastName: "Doe",
      group_roles,
    });
    return _id;
  };
  const text = (value) => (value ? String(value) : null);
  // The role that the user holds in the group: an id, or null for none.
  const roleIn = async (userId, groupId = group) => {
    const user = await User.findById(userId).lean();
    const entries = user.group_roles.filter((g) => g.group.equals(groupId));
    expect(entries.length, "entries for the group").to.be.at.most(1);
    return entries[0] ? text(entries[0].role) : undefined;
  };
  const permissionsOf = async (roleId) =>
    (await Role.findById(roleId).lean()).role_permissions.map(String);
  const message = (res) => JSON.stringify(res.body);

  beforeEach(async () => {
    [group, otherGroup] = [id(), id()];
    permissions = [id(), id(), id()];
    names = permissions.map((permission) => `P_${permission}`);
    await insert(
      Permission,
      permissions.map((_id, i) => ({
        _id,
        permission: names[i],
        description: "For tests",
        createdAt: new Date(2026, 0, 10 - i),
      })),
    );
    await insert(Group, [
      { _id: group, grp_title: `Alpha ${group}`, grp_status: "ACTIVE" },
      { _id: otherGroup, grp_title: `Beta ${otherGroup}`, grp_status: "ACTIVE" },
    ]);
    editor = await addRole(group, "ALPHA_EDITOR", permissions.slice(0, 2));
    viewer = await addRole(otherGroup, "BETA_VIEWER", [permissions[2]]);
    me = await addUser(
      { group, role: editor, userType: "user" },
      { group: otherGroup, role: viewer, userType: "guest" },
    );
    caller = me;
  });

  const signInAsSystemAdmin = async () => {
    const role = await addRole(group, "AIRQO_SUPER_ADMIN");
    caller = await addUser({ group, role });
  };

  afterEach(async () => {
    const groups = { $in: [group, otherGroup] };
    await Promise.all([
      Role.deleteMany({ group_id: groups }),
      User.deleteMany({ "group_roles.group": groups }),
      remove(Permission, permissions),
      remove(Group, [group, otherGroup]),
    ]);
  });

  describe("permissions of a role", () => {
    const listed = (res) => res.body.permissions_list.map((p) => p.permission);

    it("lists the permissions that the role has", async () => {
      const res = await api.get(`/roles/${editor}/permissions`);

      expect(res.status).to.equal(200);
      expect(listed(res)).to.have.members(names.slice(0, 2));
    });

    it("pages through them", async () => {
      const res = await api.get(`/roles/${editor}/permissions?limit=1&skip=1`);

      expect(listed(res)).to.deep.equal([names[1]]);
      expect(res.body.meta.total).to.equal(2);
    });

    it("lists the permissions that can still be added", async () => {
      const res = await api
        .get(`/roles/${editor}/available_permissions?limit=1000`)
        .expect(200);

      const available = JSON.stringify(res.body);
      expect(available).to.include(names[2]);
      expect(available).to.not.include(names[0]);
    });

    it("adds only the ones that are missing", async () => {
      const res = await api
        .post(`/roles/${editor}/permissions`)
        .send({ permissions: [permissions[0], permissions[2]] });

      expect(res.body.message).to.include("1 added, 1 skipped");
      expect(await permissionsOf(editor)).to.have.members(
        permissions.map(String),
      );
    });

    it("removes one or several", async () => {
      await api
        .delete(`/roles/${editor}/permissions/${permissions[0]}`)
        .expect(200);
      expect(await permissionsOf(editor)).to.deep.equal([`${permissions[1]}`]);

      await api
        .delete(`/roles/${editor}/permissions`)
        .send({ permission_ids: [permissions[1]] })
        .expect(200);
      expect(await permissionsOf(editor)).to.deep.equal([]);
    });

    it("replaces them all", async () => {
      await api
        .put(`/roles/${editor}/permissions`)
        .send({ permission_ids: [permissions[2], permissions[2]] })
        .expect(200);

      expect(await permissionsOf(editor)).to.deep.equal([`${permissions[2]}`]);
    });

    it("changes nothing when any permission is unknown", async () => {
      const before = await permissionsOf(editor);
      const permission_ids = [permissions[0], id()];
      const path = `/roles/${editor}/permissions`;

      const refused = [
        await api.put(path).send({ permission_ids }),
        await api.delete(path).send({ permission_ids }),
        await api.post(path).send({ permissions: [permissions[2], id()] }),
        await api.delete(`${path}/${id()}`),
      ];

      refused.forEach((res) => expect(res.status).to.equal(400));
      expect(await permissionsOf(editor)).to.deep.equal(before);
    });

    it("changes nothing when a permission to remove is not assigned", async () => {
      const before = await permissionsOf(editor);
      const path = `/roles/${editor}/permissions`;

      await api
        .delete(path)
        .send({ permission_ids: [permissions[0], permissions[2]] })
        .expect(400);
      await api.delete(`${path}/${permissions[2]}`).expect(400);

      expect(await permissionsOf(editor)).to.deep.equal(before);
    });

    it("refuses an unknown role", async () => {
      const path = `/roles/${id()}/permissions`;
      const permission_ids = [permissions[0]];

      await api.put(path).send({ permission_ids }).expect(400);
      await api.delete(path).send({ permission_ids }).expect(400);
      await api.post(path).send({ permissions: permission_ids }).expect(400);
      await api.delete(`${path}/${permissions[0]}`).expect(400);
    });
  });

  // The plain and the "enhanced" endpoints must apply the same rules.
  [
    ["", "plain"],
    ["/enhanced", "enhanced"],
  ].forEach(([suffix, label]) => {
    describe(`one user and a role (${label})`, () => {
      const assign = (roleId, user) =>
        api.post(`/roles/${roleId}/user${suffix}`).send({ user });
      const unassign = (roleId, user) =>
        api.delete(`/roles/${roleId}/user/${user}${suffix}`);

      it("replaces the role in that group only", async () => {
        const manager = await addRole(group, "ALPHA_MANAGER");

        await assign(manager, me).expect(200);

        expect(await roleIn(me)).to.equal(`${manager}`);
        expect(await roleIn(me, otherGroup)).to.equal(`${viewer}`);
      });

      it("takes the role away but keeps the user in the group", async () => {
        await unassign(editor, me).expect(200);

        expect(await roleIn(me)).to.equal(null);
        expect(await roleIn(me, otherGroup)).to.equal(`${viewer}`);
      });

      it("refuses a role of a group that the user is not in", async () => {
        const outsider = await addUser({ group: otherGroup, role: viewer });

        const res = await assign(editor, outsider);

        expect(res.status).to.equal(400);
        expect(message(res)).to.include("not associated with any of the groups");
        expect(await roleIn(outsider)).to.equal(undefined);
      });

      it("never changes the role of a super admin", async () => {
        const superRole = await addRole(group, "ALPHA_SUPER_ADMIN");
        const superAdmin = await addUser({ group, role: superRole });

        await assign(editor, superAdmin).expect(400);
        await unassign(superRole, superAdmin).expect(400);

        expect(await roleIn(superAdmin)).to.equal(`${superRole}`);
      });

      it("refuses a role that the user already has, or does not have", async () => {
        const member = await addUser({ group, role: null });

        await assign(editor, me).expect(400);
        await unassign(editor, member).expect(400);

        expect(await roleIn(me)).to.equal(`${editor}`);
      });

      it("refuses unknown users and roles, and roles without a group", async () => {
        const noGroup = await addRole(undefined, "NO_GROUP");
        try {
          await assign(editor, id()).expect(400);
          await assign(id(), me).expect(400);
          await assign(noGroup, me).expect(400);
          await unassign(editor, id()).expect(400);
          await unassign(id(), me).expect(400);
          await unassign(noGroup, me).expect(400);
        } finally {
          await Role.deleteOne({ _id: noGroup });
        }

  
        expect(await roleIn(me)).to.equal(`${editor}`);
      });

      it("refuses two user ids in one request", async () => {
        await api
          .put(`/roles/${editor}/user/${me}${suffix}`)
          .send({ user: id() })
          .expect(400);
      });
    });
  });

  it("refuses an eleventh group role on the enhanced endpoint", async () => {
    const full = await addUser(
      { group, role: null },
      ...Array.from({ length: 10 }, () => ({ group: id(), role: id() })),
    );

    const res = await api
      .post(`/roles/${editor}/user/enhanced`)
      .send({ user: full });

    expect(res.status).to.equal(400);
    expect(message(res)).to.include("maximum limit of 10");
    expect(await roleIn(full)).to.equal(null);
  });

  describe("several users and a role", () => {
    let member, outsider, superAdmin, superRole;

    beforeEach(async () => {
      superRole = await addRole(group, "ALPHA_SUPER_ADMIN");
      member = await addUser({ group, role: null });
      outsider = await addUser({ group: otherGroup, role: viewer });
      superAdmin = await addUser({ group, role: superRole });
    });

    it("assigns those who qualify and explains the others", async () => {
      const res = await api
        .post(`/roles/${editor}/users`)
        .send({ user_ids: [member, me, outsider, superAdmin] });

      expect(res.status).to.equal(200);
      expect(await roleIn(member)).to.equal(`${editor}`);
      expect(await roleIn(superAdmin)).to.equal(`${superRole}`);
      expect(await roleIn(outsider)).to.equal(undefined);
      const reasons = message(res);
      expect(reasons).to.include(`User ${me} is already assigned`);
      expect(reasons).to.include(`SUPER ADMIN user ${superAdmin}`);
      expect(reasons).to.include(`already assigned to USER ${outsider}`);
    });

    it("assigns everyone, or refuses when nobody qualifies", async () => {
      await api
        .post(`/roles/${editor}/users`)
        .send({ user_ids: [member] })
        .expect(200);
      await api
        .post(`/roles/${editor}/users`)
        .send({ user_ids: [member, outsider] })
        .expect(400);
    });

    it("takes the role from those who have it", async () => {
      const res = await api
        .delete(`/roles/${editor}/users`)
        .send({ user_ids: [me, member] });

      expect(res.status).to.equal(200);
      expect(await roleIn(me)).to.equal(null);
      expect(message(res)).to.include(`User ${member} is not assigned`);

      await api
        .delete(`/roles/${editor}/users`)
        .send({ user_ids: [me] })
        .expect(400);
      await api
        .delete(`/roles/${superRole}/users`)
        .send({ user_ids: [superAdmin] })
        .expect(400);
      expect(await roleIn(superAdmin)).to.equal(`${superRole}`);
    });

    it("changes nobody when any user to unassign is unknown", async () => {
      const unknown = id();

      const res = await api
        .delete(`/roles/${editor}/users`)
        .send({ user_ids: [me, unknown] });

      expect(res.status).to.equal(400);
      expect(message(res)).to.include(`${unknown}`);
      // Checked through a second request, so that a write that carried on
      // after the answer would be seen.
      await api.get(`/roles/${editor}/users`);
      expect(await roleIn(me)).to.equal(`${editor}`);
    });

    it("explains which users do not exist", async () => {
      const unknown = id();
      const assign = (...user_ids) =>
        api.post(`/roles/${editor}/users`).send({ user_ids });

      const some = await assign(member, unknown).expect(200);
      expect(await roleIn(member)).to.equal(`${editor}`);
      expect(some.body.message).to.include("Some users");
      expect(message(some)).to.include(`User ${unknown} does not exist`);

      const none = await assign(unknown).expect(400);
      expect(message(none)).to.include(`User ${unknown} does not exist`);
    });

    it("refuses an unknown role", async () => {
      const user_ids = [member];
      await api.post(`/roles/${id()}/users`).send({ user_ids }).expect(400);
      await api.delete(`/roles/${id()}/users`).send({ user_ids }).expect(400);
    });

    it("lists who has the role and who does not", async () => {
      await signInAsSystemAdmin();
      const withRole = await api.get(`/roles/${editor}/users`).expect(200);
      const without = await api
        .get(`/roles/${editor}/available_users`)
        .expect(200);

      expect(message(withRole)).to.include(`${me}`);
      expect(message(withRole)).to.not.include(`${member}`);
      expect(message(without)).to.include(`${member}`);
      expect(message(without)).to.not.include(`${me}`);

      await api.get(`/roles/${id()}/users`).expect(400);
      await api.get(`/roles/${id()}/available_users`).expect(400);
    });
  });

  describe("bulk operations", () => {
    let member, outsider;
    const bulk = (operation, ...user_ids) =>
      api
        .post("/roles/bulk-operations")
        .send({ operation, role_id: editor, user_ids });

    beforeEach(async () => {
      member = await addUser({ group, role: null });
      outsider = await addUser({ group: otherGroup, role: viewer });
    });

    it("reports on every user when some are refused", async () => {
      const unknown = id();

      const res = await bulk("assign", outsider, member, unknown).expect(206);

      expect(await roleIn(member)).to.equal(`${editor}`);
      expect(res.body.success).to.equal(false);
      const results = res.body.bulk_operation_results;
      expect(results).to.include({ total_users: 3, successful: 1, failed: 2 });
      expect(results.details.map((d) => d.user_id)).to.deep.equal([
        `${member}`,
      ]);
      expect(results.errors.map((e) => e.user_id)).to.deep.equal([
        `${outsider}`,
        `${unknown}`,
      ]);
      expect(results.errors[0].error).to.include("not associated with any");
      expect(results.errors[1].error).to.equal(`User ${unknown} not found`);
    });

    it("answers 200 when all succeed", async () => {
      const other = await addUser({ group, role: null });

      const res = await bulk("assign", member, other).expect(200);
      expect(res.body.success).to.equal(true);
      expect(res.body.bulk_operation_results.successful).to.equal(2);

      await bulk("unassign", member, other).expect(200);
      expect(await roleIn(member)).to.equal(null);
    });

    it("still answers 400 when nobody succeeds", async () => {
      const res = await bulk("unassign", member, outsider).expect(400);

      expect(res.body.errors.bulk_operation_results.failed).to.equal(2);
      expect(message(res)).to.include("User is not assigned to this");
    });

    it("reassigns users with or without the role", async () => {
      const res = await bulk("reassign", me, member).expect(200);

      expect(res.body.bulk_operation_results.errors).to.deep.equal([]);
      expect(await roleIn(me)).to.equal(`${editor}`);
      expect(await roleIn(member)).to.equal(`${editor}`);
    });

    it("never takes a role away when reassigning", async () => {
      const otherRoles = () =>
        Array.from({ length: 10 }, () => ({ group: id(), role: id() }));
      const holder = await addUser({ group, role: editor }, ...otherRoles());
      const full = await addUser({ group, role: null }, ...otherRoles());

      const res = await bulk("reassign", holder, full).expect(206);

      const { details, errors } = res.body.bulk_operation_results;
      expect(details.map((d) => d.user_id)).to.deep.equal([`${holder}`]);
      expect(await roleIn(holder)).to.equal(`${editor}`);
      expect(errors[0].error).to.include("maximum limit of 10");
    });
  });

  describe("creating and deleting roles", () => {
    const create = (body) =>
      api.post("/roles").send({ group_id: group, role_name: "Data Lead", ...body });

    it("puts the organisation in the name and makes a code", async () => {
      const res = await create();

      expect(res.status).to.equal(200);
      const role = res.body.created_role;
      expect(role.role_name).to.match(/^ALPHA_.*_DATA_LEAD$/);
      expect(role.role_code).to.be.a("string").and.not.equal("");
    });

    it("refuses the same name or code twice in a group", async () => {
      await create({ role_code: "LEAD" }).expect(200);

      const sameName = await create();
      expect(sameName.status).to.equal(409);
      const sameCode = await create({ role_name: "Other", role_code: "LEAD" });
      expect(sameCode.status).to.equal(409);
      expect(await Role.countDocuments({ group_id: group })).to.equal(2);
    });

    it("refuses an unknown group", async () => {
      await create({ group_id: id() }).expect(400);
    });

    it("clears a deleted role from its users", async () => {
      await api.delete(`/roles/${editor}`).expect(200);

      expect(await Role.exists({ _id: editor })).to.not.equal(true);
      expect(await roleIn(me)).to.equal(null);
      expect(await roleIn(me, otherGroup)).to.equal(`${viewer}`);
    });
  });

  describe("roles and permissions of a user", () => {
    const get = async (path) => {
      const res = await api.get(`/roles/users/${me}/${path}`);
      expect(res.status, message(res)).to.equal(200);
      return res.body;
    };

    it("summarises the roles", async () => {
      const { user_role_summary } = await get("role-summary");
      const { group_roles } = await get("group-roles");

      expect(user_role_summary.total_roles).to.equal(2);
      expect(user_role_summary.group_roles.remaining).to.equal(8);
      expect(group_roles.group_roles.roles.map((r) => r.role_id)).to.deep.equal(
        [`${editor}`, `${viewer}`],
      );
    });

    it("keeps the permissions of each group apart", async () => {
      const { user_roles } = await get("roles-simplified");
      const byGroup = Object.fromEntries(
        user_roles.groups.map((g) => [g.group_id, g.permissions]),
      );
      expect(byGroup[group]).to.have.members(names.slice(0, 2));
      expect(byGroup[otherGroup]).to.deep.equal([names[2]]);

      const one = await get(`groups/${group}/permissions`);
      expect(one.group_permissions.permissions).to.have.members(
        names.slice(0, 2),
      );
      const simple = await get(`groups/${group}/permissions/simplified`);
      expect(simple.simplified_permissions.permissions).to.not.include(names[2]);
    });

    it("gives no permissions in a group that the user is not in", async () => {
      const { group_permissions } = await get(`groups/${id()}/permissions`);

      expect(group_permissions.permissions).to.deep.equal([]);
      expect(group_permissions.role_info).to.equal(null);
    });

    it("details the roles, for all groups or for one", async () => {
      const all = await get("detailed-roles-permissions");
      expect(
        all.user_roles_and_permissions.summary.all_permissions,
      ).to.have.members(names);

      const one = await get(`detailed-roles-permissions?group_id=${group}`);
      expect(one.user_roles_and_permissions.group_roles).to.have.length(1);

      const byGroup = await get("roles/by-group");
      expect(byGroup.filtered_user_roles.summary.total_group_roles).to.equal(2);
      const summary = await get("groups/permissions-summary");
      expect(summary.groups_permissions_summary.groups_summary).to.have.length(
        2,
      );
    });

    it("answers for the signed-in user on /me", async () => {
      const res = await api.get("/roles/me/roles-simplified").expect(200);

      expect(res.body.user_roles.user_id).to.equal(`${me}`);
      await api
        .get(`/roles/me/groups/${group}/permissions/simplified`)
        .expect(200);
      await api.get("/roles/me/detailed-roles-permissions").expect(200);
    });

    it("checks several permissions in several groups", async () => {
      const res = await api
        .post(`/roles/users/${me}/permissions/bulk-check`)
        .send({
          group_ids: [group, otherGroup],
          permissions: [names[0], names[2]],
        })
        .expect(200);

      const checks = res.body.bulk_permissions_check.results.map(
        (r) => r.permission_checks,
      );
      expect(checks).to.deep.equal([
        { [names[0]]: true, [names[2]]: false },
        { [names[0]]: false, [names[2]]: true },
      ]);
    });

    it("analyses the roles and permissions", async () => {
      const { user_roles_and_permissions: analysis } =
        await get("rbac-analysis");

      expect(analysis.user._id).to.equal(`${me}`);
      expect(analysis.summary.total_groups).to.equal(2);
      expect(analysis.summary.all_permissions).to.include.members(names);
      expect(analysis.rbac_analysis.is_system_super_admin).to.equal(false);
      const inGroup = analysis.group_roles.find(
        (g) => g.group._id === `${group}`,
      );
      expect(inGroup.group.name).to.equal(`Alpha ${group}`);
      expect(inGroup.role).to.deep.equal({
        id: `${editor}`,
        name: "ALPHA_EDITOR",
      });
      expect(inGroup.permissions).to.have.members(names.slice(0, 2));
      expect(inGroup.permissions_count).to.equal(2);

      await api.get("/roles/me/rbac-analysis").expect(200);
    });

    it("analyses the current permissions after a role changes", async () => {
      await get("rbac-analysis");
      await api
        .put(`/roles/${editor}/permissions`)
        .send({ permission_ids: [permissions[2]] })
        .expect(200);

      const { user_roles_and_permissions: analysis } =
        await get("rbac-analysis");

      expect(analysis.summary.all_permissions).to.include(names[2]);
      expect(analysis.summary.all_permissions).to.not.include(names[0]);
      expect(analysis.group_roles[0].permissions).to.deep.equal([names[2]]);
    });

    it("counts a group once for a user with two roles in it", async () => {
      const manager = await addRole(group, "ALPHA_MANAGER", [permissions[2]]);
      caller = await addUser({ group, role: editor }, { group, role: manager });

      const res = await api.get("/roles/me/rbac-analysis").expect(200);

      const analysis = res.body.user_roles_and_permissions;
      expect(analysis.summary.total_groups).to.equal(1);
      expect(analysis.group_roles).to.have.length(1);
      expect(analysis.group_roles[0].permissions).to.have.members(names);
    });

    it("gives the details of the user with their roles", async () => {
      const { enhanced_user_details } = await get("enhanced-details");

      expect(enhanced_user_details).to.have.length(1);
      const [details] = enhanced_user_details;
      expect(details._id).to.equal(`${me}`);
      expect(details.role_summary.total_roles).to.equal(2);
      expect(
        details.enhanced_group_roles.map((r) => r.role.role_name),
      ).to.deep.equal(["ALPHA_EDITOR", "BETA_VIEWER"]);
    });

    it("answers those who may view the members of a shared group", async () => {
      const views = [
        "group-roles",
        "role-summary",
        "enhanced-details",
        "detailed-roles-permissions",
        `groups/${group}/permissions`,
        `groups/${group}/permissions/simplified`,
        `permissions/by-group?group_id=${group}`,
        "roles/by-group",
        "groups/permissions-summary",
        "rbac-analysis",
        "roles-simplified",
      ].map((path) => `/roles/users/${me}/${path}`);
      views.push(`/roles/${editor}/users`);
      const statuses = async () => {
        const responses = await Promise.all(views.map((view) => api.get(view)));
        return [...new Set(responses.map((res) => res.status))];
      };

      const existing = await Permission.findOne({
        permission: "MEMBER_VIEW",
      }).lean();
      const memberView = existing ? existing._id : id();
      if (!existing) {
        await insert(Permission, [
          { _id: memberView, permission: "MEMBER_VIEW", description: "Test" },
        ]);
        permissions.push(memberView);
      }
      const role = await addRole(group, "ALPHA_MEMBERS_VIEWER", [memberView]);

      caller = await addUser({ group, role });
      expect(await statuses()).to.deep.equal([200]);
      caller = await addUser({ group, role: null });
      expect(await statuses()).to.deep.equal([403]);
      const check = `/roles/users/${me}/permissions`;
      await api
        .post(`${check}/bulk-check`)
        .send({ group_ids: [group], permissions: [names[0]] })
        .expect(403);
      await api
        .post(`${check}/check-actions?group_id=${group}`)
        .send({ actions: ["DEVICE_VIEW"] })
        .expect(403);
      await signInAsSystemAdmin();
      expect(await statuses()).to.deep.equal([200]);
    });

    it("does not find an unknown user", async () => {
      await signInAsSystemAdmin();
      const unknown = `/roles/users/${id()}`;

      await api.get(`${unknown}/roles-simplified`).expect(404);
      await api.get(`${unknown}/role-summary`).expect(404);
      await api.get(`${unknown}/group-roles`).expect(400);
    });

    it("counts users with and without roles", async () => {
      const { body } = await api.get("/roles/system/health").expect(200);
      const health = body.system_role_health;

      expect(health.users_with_roles + health.users_without_roles).to.equal(
        health.total_users,
      );
      await api.get("/roles/admin/deprecated-field-audit").expect(200);
    });
  });
});
