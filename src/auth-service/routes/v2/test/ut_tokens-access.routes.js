require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controller, access rules and database (in memory).
// Only sign-in is replaced.
describe("token administration access", function () {
  this.timeout(30000);
  const created = [];
  let models, api, caller, owner, member, admin, client;

  const insert = async (name, doc) => {
    const _id = id();
    await models[name].collection.insertOne({ _id, ...doc });
    created.push([name, _id]);
    return _id;
  };
  const addUser = (roleId) =>
    insert("User", {
      email: `${id()}@example.com`,
      userName: `${id()}`,
      firstName: "Jane",
      lastName: "Doe",
      group_roles: roleId ? [{ group: id(), role: roleId }] : [],
    });
  const addToken = async (days, clientId = client) => {
    const token = `T${id()}`.toUpperCase();
    await insert("AccessToken", {
      token,
      client_id: clientId,
      name: "test",
      expires: new Date(Date.now() + days * 24 * 60 * 60 * 1000),
    });
    return token;
  };
  const exists = async (token) =>
    !!(await models.AccessToken.findOne({ token }).lean());

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    models = {};
    [
      "User",
      "Role",
      "Client",
      "AccessToken",
      "BlacklistedIP",
      "WhitelistedIP",
      "BlockedDomain",
    ].forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });

    const router = proxyquire("@routes/v2/tokens.routes", {
      "@middleware/passport": {
        enhancedJWTAuth: (req, res, next) => {
          req.user = { _id: caller, email: `${caller}@example.com` };
          next();
        },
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
    const role = await insert("Role", {
      role_name: "AIRQO_SUPER_ADMIN",
      role_code: `AIRQO_SUPER_ADMIN_${id()}`,
      role_status: "ACTIVE",
      group_id: id(),
      role_permissions: [],
    });
    owner = await addUser();
    member = await addUser();
    admin = await addUser(role);
    client = await insert("Client", {
      name: "test",
      user_id: owner,
      isActive: true,
    });
  });

  afterEach(async () => {
    await Promise.all(
      created.splice(0).map(([name, _id]) => models[name].deleteOne({ _id })),
    );
    await Promise.all([
      models.BlacklistedIP.deleteMany({ ip: /^203\.0\.113\./ }),
      models.WhitelistedIP.deleteMany({ ip: /^203\.0\.113\./ }),
      models.BlockedDomain.deleteMany({ domain: "example.org" }),
    ]);
  });

  const ip = "203.0.113.7";
  const range = "203.0.113.0-203.0.113.255";
  const adminOnly = [
    ["get", "/expired"],
    ["get", "/expiring"],
    ["get", "/unknown-ip"],
    ["get", "/bot-like-ip-stats"],
    ["get", "/whitelist/stats"],
    ["post", "/blacklist-ip", { ip }],
    ["post", "/blacklist-ips", { ips: [ip] }],
    ["get", "/blacklist-ip"],
    ["delete", `/blacklist-ip/${ip}`],
    ["post", "/blacklist-ip-range", { range }],
    ["post", "/blacklist-ip-range/bulk", { ranges: [range] }],
    ["get", "/blacklist-ip-range"],
    ["delete", `/blacklist-ip-range/${id()}`],
    ["post", "/whitelist-ip", { ip }],
    ["post", "/bulk-whitelist-ip", { ips: [ip] }],
    ["get", "/whitelist-ip"],
    ["delete", `/whitelist-ip/${ip}`],
    ["post", "/ip-prefix", { prefix: "/24" }],
    ["post", "/ip-prefix/bulk", { prefixes: ["/24"] }],
    ["get", "/ip-prefix"],
    ["delete", `/ip-prefix/${id()}`],
    ["post", "/blacklist-ip-prefix", { prefix: "/24" }],
    ["post", "/blacklist-ip-prefix/bulk", { prefixes: ["/24"] }],
    ["get", "/blacklist-ip-prefix"],
    ["delete", `/blacklist-ip-prefix/${id()}`],
    ["post", "/blocked-domains", { domain: "example.org" }],
    ["get", "/blocked-domains"],
    ["delete", "/blocked-domains/example.org"],
  ];

  adminOnly.forEach(([method, path, body]) => {
    it(`${method.toUpperCase()} ${path} is for system admins`, async () => {
      caller = member;
      const response = await api[method](path).send(body);
      expect(response.status, JSON.stringify(response.body)).to.equal(403);
    });
  });

  it("system admins keep the lists and block-list changes", async () => {
    const expiring = await addToken(1);
    const otherClient = await insert("Client", { name: "other", user_id: owner });
    const expired = await addToken(-1, otherClient);
    caller = admin;

    const soon = await api.get("/expiring").expect(200);
    expect(soon.body.tokens.map((t) => t.token)).to.include(expiring);
    const past = await api.get("/expired").expect(200);
    expect(past.body.tokens.map((t) => t.token)).to.include(expired);

    await api.post("/blacklist-ip").send({ ip }).expect(200);
    const listed = await api.get("/blacklist-ip").expect(200);
    expect(JSON.stringify(listed.body)).to.include(ip);
    await api.delete(`/blacklist-ip/${ip}`).expect(200);
    await api.post("/whitelist-ip").send({ ip }).expect(200);
    await api.delete(`/whitelist-ip/${ip}`).expect(200);
    await api
      .post("/blocked-domains")
      .send({ domain: "example.org" })
      .expect(200);
    await api.delete("/blocked-domains/example.org").expect(200);
  });

  it("accepts the tenant in any letter case", async () => {
    for (const user of [owner, admin]) {
      const token = await addToken(1);
      caller = user;
      await api
        .get("/expiring?tenant=AIRQO")
        .expect(user === admin ? 200 : 403);
      await api.delete(`/${token}?tenant=AIRQO`).expect(200);
      expect(await exists(token)).to.equal(false);
    }
  });

  describe("DELETE /:token", () => {
    it("works for the owner and for system admins", async () => {
      for (const user of [owner, admin]) {
        const token = await addToken(1);
        caller = user;
        const { body } = await api.delete(`/${token}`).expect(200);
        expect(body.deleted_token.token).to.equal(token);
        expect(await exists(token)).to.equal(false);
      }
    });

    it("is refused for anyone else", async () => {
      const token = await addToken(1);
      caller = member;
      await api.delete(`/${token}`).expect(403);
      expect(await exists(token)).to.equal(true);
    });

    it("leaves a token without a client to system admins", async () => {
      const token = await addToken(1, id());
      caller = member;
      await api.delete(`/${token}`).expect(403);
      caller = admin;
      await api.delete(`/${token}`).expect(200);
    });

    it("answers as before when the token does not exist", async () => {
      caller = member;
      const { body } = await api.delete(`/T${id()}`).expect(400);
      expect(JSON.stringify(body)).to.include("Token does not exist");
    });
  });
});
