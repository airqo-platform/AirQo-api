require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const sinon = require("sinon");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();
const constants = require("@config/constants");

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controller, utils and database (in memory). Only
// sign-in, the admin check of the bulk route, emails and Kafka are replaced.
describe("roles given through the group endpoints", function () {
  this.timeout(30000);
  const created = [];
  const models = {};
  let api, caller, own, other, ownRole, otherRole;

  const insert = async (name, doc) => {
    const _id = id();
    await models[name].collection.insertOne({ _id, ...doc });
    created.push([name, _id]);
    return _id;
  };
  const addGroup = (title) =>
    insert("Group", {
      grp_title: title,
      organization_slug: `${title}-${id()}`,
      grp_status: "ACTIVE",
    });
  const addRole = (role_name, group_id, role_permissions = []) =>
    insert("Role", {
      role_name,
      role_code: `${role_name}_${id()}`,
      role_status: "ACTIVE",
      group_id,
      role_permissions,
    });
  const addUser = (...memberships) =>
    insert("User", {
      email: `${id()}@example.com`,
      userName: `${id()}`,
      firstName: "Jane",
      lastName: "Doe",
      isActive: true,
      group_roles: memberships.map(([group, role]) => ({
        group,
        role,
        userType: "user",
      })),
    });
  const rolesOf = async (user) => {
    const { group_roles } = await models.User.findById(user).lean();
    return group_roles.map(({ role }) => (role ? `${role}` : null));
  };

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    ["User", "Role", "Group", "Permission"].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    const router = proxyquire("@routes/v2/groups.routes", {
      "@middleware/passport": {
        enhancedJWTAuth: async (req, res, next) => {
          req.user = await models.User.findById(caller).lean();
          next();
        },
      },
      "@middleware/groupAuth": {
        requireGroupAdminAccess: () => (req, res, next) => next(),
      },
    });
    api = supertest(
      express()
        .use(express.json())
        .use(router)
        .use((error, req, res, next) =>
          res.status(error.statusCode || 500).json({ errors: error.errors }),
        ),
    );
  });

  beforeEach(async () => {
    own = await addGroup("own");
    other = await addGroup("other");
    ownRole = await addRole("OWN_MEMBER", own);
    otherRole = await addRole("OTHER_MEMBER", other);
  });

  afterEach(async () => {
    sinon.restore();
    await Promise.all(
      created.splice(0).map(([name, _id]) => models[name].deleteOne({ _id })),
    );
  });

  describe("POST /:grp_id/bulk-member-management", () => {
    const act = async (action) => {
      const { body } = await api
        .post(`/${own}/bulk-member-management`)
        .send({ actions: [action] })
        .expect(200);
      return body.data.results[0];
    };

    it("assigns and removes a role of the group", async () => {
      const role = await addRole("OWN_ANALYST", own);
      const user = await addUser([other, otherRole], [own, ownRole]);

      const added = await act({
        user_id: user,
        action_type: "assign_role",
        role_id: role,
      });
      expect(added).to.include({ success: true, message: "Role assigned" });
      expect(await rolesOf(user)).to.deep.equal([`${otherRole}`, `${role}`]);

      const removed = await act({
        user_id: user,
        action_type: "remove_role",
        role_id: role,
      });
      expect(removed).to.include({ success: true, message: "Role removed" });
      expect(await rolesOf(user)).to.deep.equal([`${otherRole}`, null]);
    });

    it("only handles roles of the group itself", async () => {
      const user = await addUser([own, ownRole], [other, otherRole]);
      for (const action_type of ["assign_role", "remove_role"]) {
        const result = await act({
          user_id: user,
          action_type,
          role_id: otherRole,
        });
        expect(result.success).to.equal(false);
        expect(await rolesOf(user)).to.deep.equal([
          `${ownRole}`,
          `${otherRole}`,
        ]);
      }
    });
  });

  describe("POST / with default_permissions", () => {
    it("adds organization permissions and leaves system ones out", async () => {
      const mailer = require("@utils/common/mailer.util");
      sinon.stub(mailer, "notifyAdminsOfNewOrgRequest").resolves({});
      sinon.stub(mailer, "confirmOrgRequestReceived").resolves({});
      sinon.stub(require("kafkajs").Kafka.prototype, "producer").returns({
        connect: async () => {},
        send: async () => {},
        disconnect: async () => {},
      });

      const extra = constants.MEMBER_EDIT;
      const wanted = [
        ...constants.DEFAULTS.DEFAULT_ADMIN,
        constants.MEMBER_VIEW,
        constants.MEMBER_INVITE,
        constants.MEMBER_SEARCH,
        constants.MEMBER_EXPORT,
        constants.MEMBER_REMOVE,
        extra,
        ...constants.SYSTEM_ONLY_PERMISSIONS,
      ];
      const ids = {};
      for (const permission of new Set(wanted)) {
        const found = await models.Permission.findOne({ permission }).lean();
        ids[permission] = found
          ? found._id
          : await insert("Permission", { permission, description: "test" });
      }
      const creator = await addRole("OWN_ADMIN", own, [
        ids[constants.GROUP_CREATE],
      ]);
      caller = await addUser([own, creator]);

      const title = `new ${id()}`;
      const { body } = await api
        .post("/")
        .send({
          grp_title: title,
          grp_description: "test",
          default_permissions: [extra, ...constants.SYSTEM_ONLY_PERMISSIONS],
        })
        .expect(200);
      const group = body.created_group || body.data;
      created.push(["Group", group._id]);

      const role = await models.Role.findOne({ group_id: group._id }).lean();
      created.push(["Role", role._id]);
      const given = role.role_permissions.map(String);
      expect(given).to.include(`${ids[extra]}`);
      expect(given).to.include(`${ids[constants.GROUP_VIEW]}`);
      constants.SYSTEM_ONLY_PERMISSIONS.forEach((permission) =>
        expect(given, permission).to.not.include(`${ids[permission]}`),
      );
    });
  });
});
