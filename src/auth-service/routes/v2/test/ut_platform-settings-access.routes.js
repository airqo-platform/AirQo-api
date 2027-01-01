require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();
const code = () =>
  `TEST_${`${id()}`.replace(/\d/g, (digit) => "GHIJKLMNOP"[digit])}`.toUpperCase();

// Real routes, validators, controllers, access rules and database (in memory).
// Only sign-in is replaced.
describe("platform settings access", function () {
  this.timeout(30000);
  const models = {};
  const created = [];
  let api, caller, member, admin;

  const insert = async (name, doc) => {
    const _id = id();
    await models[name].collection.insertOne({ _id, ...doc });
    created.push([name, _id]);
    return _id;
  };
  const addUser = (role) =>
    insert("User", {
      email: `${id()}@example.com`,
      userName: `${id()}`,
      firstName: "Jane",
      lastName: "Doe",
      group_roles: role ? [{ group: id(), role }] : [],
    });
  const send = (user, method, path, body) => {
    caller = user;
    return api[method](path).send(body);
  };

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    ["User", "Role", "Permission", "ScopeRule"].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    const app = express().use(express.json());
    ["permissions", "scopes", "scope-rules", "tenant-settings"].forEach(
      (name) =>
        app.use(
          `/${name}`,
          proxyquire(`@routes/v2/${name}.routes`, {
            "@middleware/passport": {
              enhancedJWTAuth: (req, res, next) => {
                req.user = { _id: caller, email: `${caller}@example.com` };
                next();
              },
            },
          }),
        ),
    );
    app.use((error, req, res, next) =>
      res.status(error.statusCode || 500).json({ errors: error.errors }),
    );
    api = supertest(app);
  });

  beforeEach(async () => {
    const role = await insert("Role", {
      role_name: "AIRQO_SUPER_ADMIN",
      role_code: `AIRQO_SUPER_ADMIN_${id()}`,
      role_status: "ACTIVE",
      group_id: id(),
      role_permissions: [],
    });
    member = await addUser();
    admin = await addUser(role);
  });

  afterEach(async () => {
    await Promise.all(
      created.splice(0).map(([name, _id]) => models[name].deleteOne({ _id })),
    );
  });

  [
    ["post", "/permissions"],
    ["put", `/permissions/${id()}`],
    ["delete", `/permissions/${id()}`],
    ["post", "/scopes"],
    ["post", "/scopes/bulk"],
    ["post", "/scopes/initialize"],
    ["put", `/scopes/${id()}`],
    ["delete", `/scopes/${id()}`],
    ["post", "/scope-rules"],
    ["post", "/scope-rules/seed-defaults"],
    ["put", `/scope-rules/${id()}`],
    ["delete", `/scope-rules/${id()}`],
    ["post", "/tenant-settings"],
    ["put", `/tenant-settings/${id()}`],
    ["delete", `/tenant-settings/${id()}`],
  ].forEach(([method, path]) => {
    it(`${method.toUpperCase()} ${path.replace(/[0-9a-f]{24}/, ":id")} is for system administrators`, async () => {
      // Valid for every endpoint above, so that only the access rule can refuse.
      const body = {
        permission: code(),
        scope: code(),
        description: "test",
        pattern: `^/test/${id()}`,
        scopes: [{ scope: code(), description: "test" }],
        defaultGroup: `${id()}`,
        defaultGroupRole: `${id()}`,
        defaultNetwork: `${id()}`,
        defaultNetworkRole: `${id()}`,
      };
      const { status } = await send(member, method, path, body);
      expect(status).to.equal(403);
    });
  });

  ["/permissions", "/scopes", "/scope-rules", "/tenant-settings"].forEach(
    (path) => {
      it(`GET ${path} stays open to every signed-in user`, async () => {
        const { status } = await send(member, "get", path);
        expect(status).to.equal(200);
      });
    },
  );

  it("lets a system administrator make changes, with the tenant in any letter case", async () => {
    const permission = code();
    await send(admin, "post", "/permissions", {
      permission,
      description: "test",
    }).expect(200);
    const saved = await models.Permission.findOne({ permission }).lean();
    created.push(["Permission", saved._id]);

    const pattern = `^/test/${id()}`;
    await send(admin, "post", "/scope-rules?tenant=AIRQO", {
      pattern,
      scope: "read:test",
    }).expect((res) => expect(res.status).to.be.oneOf([200, 201]));
    const rule = await models.ScopeRule.findOne({ pattern }).lean();
    created.push(["ScopeRule", rule._id]);
    await send(admin, "delete", `/scope-rules/${rule._id}`).expect(200);
    expect(await models.ScopeRule.findById(rule._id).lean()).to.equal(null);
  });
});
