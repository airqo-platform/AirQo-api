require("module-alias/register");
const { expect } = require("chai");
const express = require("express");
const mongoose = require("mongoose");
const supertest = require("supertest");
const proxyquire = require("proxyquire").noPreserveCache();

const id = () => new mongoose.Types.ObjectId();

// Real routes, validators, controller, utils and database (in memory). Only
// sign-in and the admin check are replaced: ut_tokens-access covers access.
describe("token administration with a database", function () {
  this.timeout(30000);
  const names = [
    "User",
    "Client",
    "AccessToken",
    "BlacklistedIP",
    "WhitelistedIP",
    "BlacklistedIPRange",
    "BlacklistedIPPrefix",
    "IPPrefix",
    "UnknownIP",
    "BlockedDomain",
    "BlockedASN",
    "FlaggedToken",
    "IPRequestLog",
  ];
  const models = {};
  let api, owner, client;

  const insert = async (name, doc) => {
    const _id = id();
    await models[name].collection.insertOne({ _id, ...doc });
    return _id;
  };
  const addToken = async (fields = {}) => {
    const token = `T${id()}`.toUpperCase();
    await insert("AccessToken", {
      token,
      client_id: client,
      name: "test",
      expires: new Date(Date.now() + 24 * 60 * 60 * 1000),
      ...fields,
    });
    return token;
  };
  const clear = () =>
    Promise.all(names.map((name) => models[name].deleteMany({})));
  const until = async (check) => {
    for (let i = 0; i < 100; i++) {
      const value = await check();
      if (value) return value;
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error("timed out");
  };

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    names.forEach((name) => {
      models[name] = require(`@models/${name}`)("airqo");
    });
    // The duplicate checks below rely on the unique indexes.
    await Promise.all(names.map((name) => models[name].init()));
    const router = proxyquire("@routes/v2/tokens.routes", {
      "@middleware/passport": {
        enhancedJWTAuth: (req, res, next) => {
          req.user = { _id: owner, email: `${owner}@example.com` };
          next();
        },
      },
      "@middleware/adminAccess": {
        requireSystemAdmin: () => (req, res, next) => next(),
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
    await clear();
    owner = await insert("User", {
      email: `${id()}@example.com`,
      userName: `${id()}`,
      firstName: "Jane",
      lastName: "Doe",
    });
    client = await insert("Client", {
      name: "test client",
      user_id: owner,
      isActive: true,
    });
  });

  after(clear);

  describe("blacklisted and whitelisted IPs", () => {
    const ip = "203.0.113.7";
    const ips = ["203.0.113.8", "203.0.113.9"];

    it("adds, lists and removes a blacklisted IP", async () => {
      const added = await api.post("/blacklist-ip").send({ ip }).expect(200);
      expect(added.body.blacklisted_ip.ip).to.equal(ip);
      const listed = await api.get("/blacklist-ip").expect(200);
      expect(listed.body.blacklisted_ip.map((d) => d.ip)).to.deep.equal([ip]);
      const removed = await api.delete(`/blacklist-ip/${ip}`).expect(200);
      expect(removed.body.removed_ip.ip).to.equal(ip);
      expect(await models.BlacklistedIP.countDocuments({})).to.equal(0);
      await api.delete(`/blacklist-ip/${ip}`).expect(400);
    });

    it("blacklists several IPs", async () => {
      const { body } = await api.post("/blacklist-ips").send({ ips }).expect(200);
      expect(body.message).to.equal("All responses were successful.");
      expect(await models.BlacklistedIP.countDocuments({})).to.equal(2);
    });

    it("adds, lists and removes a whitelisted IP", async () => {
      const added = await api.post("/whitelist-ip").send({ ip }).expect(200);
      expect(added.body.whitelisted_ip.ip).to.equal(ip);
      const listed = await api.get("/whitelist-ip").expect(200);
      expect(JSON.stringify(listed.body.whitelisted_ip_ranges)).to.include(ip);
      const removed = await api.delete(`/whitelist-ip/${ip}`).expect(200);
      expect(removed.body.removed_ip.ip).to.equal(ip);
      await api.delete(`/whitelist-ip/${ip}`).expect(400);
    });

    it("reports which IPs of a list were whitelisted", async () => {
      const first = await api
        .post("/bulk-whitelist-ip")
        .send({ ips })
        .expect(200);
      expect(first.body.success).to.equal(true);
      expect(await models.WhitelistedIP.countDocuments({})).to.equal(2);

      const mixed = await api
        .post("/bulk-whitelist-ip")
        .send({ ips: [ips[0], ip] })
        .expect(200);
      expect(mixed.body.whitelisting_summary.successful_responses).to.include(
        ip,
      );
      expect(await models.WhitelistedIP.countDocuments({})).to.equal(3);
    });
  });

  // Same behaviour for each list: one entry, several, duplicates, removal.
  [
    {
      path: "/blacklist-ip-range",
      model: "BlacklistedIPRange",
      field: "range",
      values: [
        "203.0.113.0-203.0.113.9",
        "203.0.113.10-203.0.113.19",
        "203.0.113.20-203.0.113.29",
      ],
      keys: [
        "blacklisted_ip_range",
        "blacklisted_ip_ranges",
        "blacklisted_ip_ranges",
        "removed_ip_range",
      ],
      duplicate: 409,
    },
    {
      path: "/ip-prefix",
      model: "IPPrefix",
      field: "prefix",
      values: ["/22", "/23", "/24"],
      keys: ["ip_prefix", "ip_prefix", "ip_prefix", "removed_ip_prefix"],
      duplicate: 409,
    },
    {
      path: "/blacklist-ip-prefix",
      model: "BlacklistedIPPrefix",
      field: "prefix",
      values: ["/22", "/23", "/24"],
      keys: [
        "blacklisted_ip_prefix",
        "blacklisted_ip_prefix",
        "blacklisted_ip_prefix",
        "removed_ip_prefix",
      ],
      duplicate: 200,
    },
  ].forEach(({ path, model, field, values, keys, duplicate }) => {
    describe(path, () => {
      const [addedKey, bulkKey, listKey, removedKey] = keys;
      const [one, two, three] = values;
      const bulk = (list) =>
        api.post(`${path}/bulk`).send({ [`${field}${field === "range" ? "s" : "es"}`]: list });

      it("adds, lists and removes an entry", async () => {
        const added = await api.post(path).send({ [field]: one }).expect(200);
        expect(added.body[addedKey][field]).to.equal(one);
        const listed = await api.get(path).expect(200);
        expect(listed.body[listKey].map((d) => d[field])).to.deep.equal([one]);

        const { _id } = await models[model].findOne({ [field]: one }).lean();
        const removed = await api.delete(`${path}/${_id}`).expect(200);
        expect(removed.body[removedKey][field]).to.equal(one);
        await api.delete(`${path}/${_id}`).expect(400);
        await api.delete(`${path}/not-an-id`).expect(400);
      });

      it("keeps one entry when it is added twice", async () => {
        await api.post(path).send({ [field]: one }).expect(200);
        await api.post(path).send({ [field]: one }).expect(duplicate);
        expect(await models[model].countDocuments({})).to.equal(1);
      });

      it("adds several entries and reports each one", async () => {
        const all = await bulk([one, two]).expect(200);
        expect(all.body.message).to.equal("All responses were successful.");
        expect(all.body[bulkKey]).to.deep.equal({
          successful_responses: [one, two],
          unsuccessful_responses: [],
        });
        const again = await bulk([two, three]).expect(200);
        expect(again.body[bulkKey].successful_responses).to.include(three);
        expect(await models[model].countDocuments({})).to.equal(3);
        await bulk([one, two]).expect(duplicate === 409 ? 400 : 200);
      });
    });
  });

  describe("IP statistics", () => {
    const at = (minute) => new Date(Date.UTC(2026, 0, 1, 10, minute));

    it("lists unknown IPs with their owners", async () => {
      await api.get("/unknown-ip").expect(404);
      await insert("UnknownIP", {
        ip: "203.0.113.7",
        client_ids: [client],
        endpoints: ["/a"],
        updatedAt: new Date(),
      });
      const { body } = await api.get("/unknown-ip").expect(200);
      expect(body.unknown_ips).to.have.length(1);
      expect(body.unknown_ips[0].ip).to.equal("203.0.113.7");
    });

    it("summarises the requests of whitelisted IPs without full tokens", async () => {
      const token = `ABCD${id()}WXYZ`;
      await insert("WhitelistedIP", { ip: "203.0.113.1" });
      await insert("WhitelistedIP", { ip: "203.0.113.2" });
      await insert("IPRequestLog", {
        ip: "203.0.113.1",
        createdAt: new Date(),
        requests: [
          { timestamp: at(5), endpoint: "/a", token },
          { timestamp: at(1), endpoint: "/b", token },
          { timestamp: at(9), endpoint: "/a", token: "short" },
          { timestamp: at(3), endpoint: "/a" },
        ],
      });

      const { body } = await api.get("/whitelist/stats").expect(200);
      expect(body.meta).to.include({ total: 2, page: 1, hasNextPage: false });
      const [used, unused] = body.whitelisted_ip_stats.sort((a, b) =>
        a.ip.localeCompare(b.ip),
      );
      expect(used).to.deep.equal({
        ip: "203.0.113.1",
        total_requests: 4,
        endpoint_frequency: { "/a": 3, "/b": 1 },
        tokens_used: [
          {
            masked_token: "ABCD...WXYZ",
            access_count: 2,
            endpoints: ["/a", "/b"],
          },
          {
            masked_token: "invalid-token",
            access_count: 1,
            endpoints: ["/a"],
          },
        ],
        first_request: at(1).toISOString(),
        last_request: at(9).toISOString(),
      });
      expect(unused.total_requests).to.equal(0);

      const active = await api
        .get("/whitelist/stats?active_only=true")
        .expect(200);
      expect(active.body.whitelisted_ip_stats.map((s) => s.ip)).to.deep.equal([
        "203.0.113.1",
      ]);
      const paged = await api.get("/whitelist/stats?limit=1").expect(200);
      expect(paged.body.meta).to.include({ pages: 2, hasNextPage: true });
    });

    it("answers with an empty list when nothing is whitelisted", async () => {
      const { body } = await api.get("/whitelist/stats").expect(200);
      expect(body.whitelisted_ip_stats).to.deep.equal([]);
      expect(body.meta.total).to.equal(0);
    });

    it("lists automated IPs, by endpoint when asked", async () => {
      const log = (ip, isBot, endpoints) =>
        insert("IPRequestLog", {
          ip,
          isBot,
          detectedInterval: 5,
          createdAt: new Date(),
          requests: endpoints.map((endpoint) => ({ timestamp: at(1), endpoint })),
        });
      await log("203.0.113.1", true, ["/a", "/a", "/b"]);
      await log("203.0.113.2", true, ["/c"]);
      await log("203.0.113.3", false, ["/a"]);

      const all = await api.get("/bot-like-ip-stats").expect(200);
      expect(all.body.meta.total).to.equal(2);
      const some = await api
        .get("/bot-like-ip-stats?endpoint_filter=/a")
        .expect(200);
      expect(some.body.bot_like_ips).to.have.length(1);
      expect(some.body.bot_like_ips[0]).to.include({
        ip: "203.0.113.1",
        totalRequests: 3,
      });
      expect(some.body.bot_like_ips[0].accessedEndpoints).to.have.members([
        "/a",
        "/b",
      ]);
    });
  });

  describe("blocked domains", () => {
    it("stores one normalised entry, lists it and removes it", async () => {
      const first = await api
        .post("/blocked-domains")
        .send({ domain: "www.Example.org", reason: "testing" })
        .expect(200);
      expect(first.body.blocked_domain).to.include({
        domain: "example.org",
        reason: "testing",
      });
      await api
        .post("/blocked-domains")
        .send({ domain: "example.org" })
        .expect(200);
      const listed = await api.get("/blocked-domains").expect(200);
      expect(listed.body.blocked_domains).to.have.length(1);

      const removed = await api
        .delete("/blocked-domains/www.example.org")
        .expect(200);
      expect(removed.body.removed_domain.domain).to.equal("example.org");
      await api.delete("/blocked-domains/example.org").expect(400);
      await api.post("/blocked-domains").send({ domain: "nope" }).expect(400);
    });
  });

  describe("blocked networks", () => {
    const range = "192.0.2.0/24";

    it("is active and has a reason unless told otherwise", async () => {
      const { body } = await api
        .post("/blocked-asns")
        .send({ provider: "test", cidr_ranges: [range] })
        .expect(200);
      expect(body.blocked_asn.active).to.equal(true);
      expect(body.blocked_asn.reason).to.be.a("string").that.is.not.empty;
    });

    it("merges ranges per provider, filters and removes", async () => {
      const send = (fields) =>
        api.post("/blocked-asns").send({ provider: "test", ...fields });
      await send({ cidr_ranges: [range], active: false, reason: "one" });
      const { body } = await send({ cidr_ranges: ["198.51.100.0/24"] });
      expect(body.blocked_asn.cidr_ranges).to.deep.equal([
        range,
        "198.51.100.0/24",
      ]);
      expect(body.blocked_asn).to.include({ active: false, reason: "one" });

      const on = await send({ cidr_ranges: [range], active: true });
      expect(on.body.blocked_asn).to.include({ active: true, reason: "one" });
      const kept = await send({ cidr_ranges: [range] });
      expect(kept.body.blocked_asn.active).to.equal(true);
      await send({ cidr_ranges: [range], active: false });

      await api.get("/blocked-asns?active=true").expect(404);
      const listed = await api.get("/blocked-asns?active=false").expect(200);
      expect(listed.body.blocked_asns).to.have.length(1);

      const { _id } = listed.body.blocked_asns[0];
      await api.delete(`/blocked-asns/${_id}`).expect(200);
      await api.delete(`/blocked-asns/${_id}`).expect(400);
    });

    it("needs a valid range", async () => {
      await api
        .post("/blocked-asns")
        .send({ provider: "test", cidr_ranges: ["nope"] })
        .expect(400);
    });
  });

  describe("flagged tokens", () => {
    it("records a report, suspends the token and resolves the entry", async () => {
      const token = await addToken();
      await api.post("/honeypot-flag").send({}).expect(400);
      await api
        .post("/honeypot-flag")
        .send({ token, path: "/x", ip: "203.0.113.7", service: "unknown" })
        .expect(200);

      const suspended = await until(async () => {
        const doc = await models.AccessToken.findOne({ token }).lean();
        return doc.request_pattern && doc.request_pattern.auto_suspended && doc;
      });
      expect(suspended.request_pattern.suspension_reason).to.include("/x");
      const flag = await until(() => models.FlaggedToken.findOne({}).lean());
      expect(flag.service).to.equal("device-registry");
      expect(JSON.stringify(flag)).to.not.include(token);

      const open = await api.get("/flagged-tokens?resolved=false").expect(200);
      expect(open.body.flagged_tokens).to.have.length(1);
      const resolved = await api
        .put(`/flagged-tokens/${flag._id}/resolve`)
        .send({ note: "checked" })
        .expect(200);
      expect(resolved.body.flagged_token).to.include({
        resolved: true,
        resolution_note: "checked",
      });
      await api.get("/flagged-tokens?resolved=false").expect(404);
      await api.put(`/flagged-tokens/${id()}/resolve`).send({}).expect(400);
    });
  });

  describe("tokens", () => {
    it("lists active bypasses only", async () => {
      await addToken({
        bypass_ip_blacklist: true,
        bypass_ip_blacklist_expires_at: new Date(Date.now() - 1000),
      });
      const other = await insert("Client", { name: "other", user_id: owner });
      await addToken({
        client_id: other,
        name: "exempt",
        bypass_anomaly_detection: true,
      });
      const { body } = await api.get("/bypasses").expect(200);
      expect(body.bypassed_tokens).to.have.length(1);
      expect(JSON.stringify(body.bypassed_tokens)).to.include("exempt");
    });

    it("finds tokens by name, suffix and owner", async () => {
      const token = await addToken({ name: "My Station" });
      const { email } = await models.User.findById(owner).lean();
      for (const query of [
        { search: "station" },
        { name: "My Station" },
        { token_suffix: token.slice(-6) },
        { owner_email: email },
        { client_id: `${client}` },
      ]) {
        const { body } = await api.get("/search").query(query).expect(200);
        expect(body.tokens, JSON.stringify(query)).to.have.length(1);
      }
      await api.get("/search").expect(400);
    });

    it("updates a name but never the token or its expiry", async () => {
      const token = await addToken();
      const before = await models.AccessToken.findOne({ token }).lean();
      const change = {
        name: "renamed",
        token: `T${id()}`,
        expires: new Date(Date.now() + 9e10).toISOString(),
      };
      await api.patch(`/${token}`).send(change).expect(200);
      await api.put(`/${token}/update`).send(change).expect(200);
      const after = await models.AccessToken.findOne({ token }).lean();
      expect(after.name).to.equal("renamed");
      expect(after.expires.getTime()).to.equal(before.expires.getTime());
      await api.patch(`/T${id()}`).send({ name: "x" }).expect(400);
    });

    it("keeps the switched-off endpoints switched off", async () => {
      const token = await addToken();
      await api.get("/").expect(501);
      await api.put(`/${token}/regenerate`).send({}).expect(503);
      const { body } = await api.get(`/${token}`).expect(200);
      expect(body.tokens[0].token).to.equal(token);
    });
  });
});
