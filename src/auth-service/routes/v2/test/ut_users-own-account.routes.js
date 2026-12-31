require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();
const constants = require("@config/constants");

const id = () => new mongoose.Types.ObjectId();
const strategy = constants.TOKEN_STRATEGIES.NO_ROLES_AND_PERMISSIONS;

// Real routes, validators, controller, access rules and database (in memory).
// Only sign-in is replaced.
describe("session and permission endpoints that take a userId", function () {
  this.timeout(30000);
  let User, Role, users, role;
  let caller;

  const addUser = async (roleId = null) => {
    const _id = id();
    await User.collection.insertOne({
      _id,
      email: `${_id}@example.com`,
      userName: `${_id}`,
      firstName: "Jane",
      lastName: "Doe",
      group_roles: roleId ? [{ group: id(), role: roleId }] : [],
    });
    users.push(_id);
    return _id;
  };

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    User = require("@models/User")("airqo");
    Role = require("@models/Role")("airqo");
  });

  beforeEach(async () => {
    users = [];
    role = id();
    await Role.collection.insertOne({
      _id: role,
      role_name: "AIRQO_SUPER_ADMIN",
      role_code: `AIRQO_SUPER_ADMIN_${role}`,
      role_status: "ACTIVE",
      group_id: id(),
      role_permissions: [],
    });
  });

  afterEach(() =>
    Promise.all([
      User.deleteMany({ _id: { $in: users } }),
      Role.deleteOne({ _id: role }),
    ]),
  );

  ["v2", "v3"].forEach((version) => {
    describe(version, () => {
      let api;

      before(() => {
        const pass = (req, res, next) => next();
        const stubs = {
          "@middleware/passport": {
            enhancedJWTAuth: (req, res, next) => {
              req.user = { _id: caller };
              next();
            },
            refreshTokenAuth: pass,
          },
          // The permission itself has its own tests.
          "@middleware/permissionAuth": {
            requirePermissions: () => pass,
            requireGroupMembership: () => pass,
            debugPermissions: () => pass,
          },
        };
        const router = express.Router();
        ["sessions", "user-permissions"].forEach((name) =>
          proxyquire(`@routes/${version}/users/${name}.routes`, stubs)(router),
        );
        api = supertest(
          express()
            .use(express.json())
            .use(router)
            .use((error, req, res, next) =>
              res.status(error.statusCode || 500).json({ errors: error.errors }),
            ),
        );
      });

      const requests = (userId) => {
        const list = [
          api.post("/generate-token").send({ userId, strategy }),
          api.post("/refresh-permissions").send({ userId, strategy }),
          api.put("/token-strategy").send({ userId, strategy }),
        ];
        if (version === "v2") {
          list.push(
            api.get("/context-permissions").query({ userId: `${userId}` }),
          );
          list.push(api.get("/context-permissions").send({ userId }));
        }
        return list;
      };
      const statuses = async (userId) => {
        const responses = await Promise.all(requests(userId));
        return [...new Set(responses.map((res) => res.status))];
      };

      it("work for the caller's own account", async () => {
        caller = await addUser();

        expect(await statuses(caller)).to.deep.equal([200]);
        expect(await statuses(`${caller}`.toUpperCase())).to.deep.equal([200]);
        await api.post("/refresh-permissions").send({}).expect(200);
        await api.put("/token-strategy").send({ strategy }).expect(200);
        await api.get("/context-permissions").expect(200);
      });

      it("refuse another account", async () => {
        const other = await addUser(role);
        caller = await addUser();

        expect(await statuses(other)).to.deep.equal([403]);
        const { preferredTokenStrategy } = await User.findById(other).lean();
        expect(preferredTokenStrategy).to.not.equal(strategy);
      });

      it("let system admins act on another account", async () => {
        const other = await addUser();
        caller = await addUser(role);

        expect(await statuses(other)).to.deep.equal([200]);
      });

      it("still answer 400 for an invalid id", async () => {
        caller = await addUser();

        const userId = "not-an-id";
        await api.post("/generate-token").send({ userId }).expect(400);
        await api.post("/refresh-permissions").send({ userId }).expect(400);
        await api.put("/token-strategy").send({ userId, strategy }).expect(400);
      });
    });
  });
});
