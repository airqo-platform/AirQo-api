// Runs against the suite's in-memory MongoDB, because what matters here is
// what survives in the database when a client's token is replaced.
require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const rewire = require("rewire");
const mongoose = require("mongoose");
const constants = require("@config/constants");
const ClientModel = require("@models/Client");
const UserModel = require("@models/User");
const AccessTokenModel = require("@models/AccessToken");
const ClientExemptionModel = require("@models/ClientExemption");
const BlacklistedIPModel = require("@models/BlacklistedIP");
const ApiKeyUsageDailyModel = require("@models/ApiKeyUsageDaily");
const SecurityEventTallyModel = require("@models/SecurityEventTally");
const BlacklistedIPPrefixModel = require("@models/BlacklistedIPPrefix");

const ADMIN = "exemption-admin@example.com";
const BLOCKED_IP = "203.0.113.50";
const DAY = 24 * 60 * 60 * 1000;
const newId = () => new mongoose.Types.ObjectId();

const until = async (check) => {
  for (let i = 0; i < 100; i++) {
    const value = await check();
    if (value) return value;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("condition not met in time");
};

describe("client-level security exemptions", function () {
  this.timeout(20000);
  let exemption, tokenUtil, audit, mailer, client, owner, saved, next;

  const tokenDoc = () => AccessTokenModel("airqo").findOne({ client_id: client._id }).lean();
  const exemptionDoc = () => ClientExemptionModel("airqo").findOne({ client_id: client._id }).lean();
  const grant = (fields) =>
    ClientExemptionModel("airqo").create({ client_id: client._id, owner_id: owner._id, reason: "test", ...fields });
  const createToken = (user, body = {}) =>
    tokenUtil.createAccessToken(
      { query: { tenant: "airqo" }, body: { name: "t", client_id: String(client._id), ...body }, user },
      next,
    );
  const verify = (token, ip = BLOCKED_IP) =>
    tokenUtil.verifyToken(
      { headers: { "x-client-ip": ip, "x-original-uri": "/api/v2/devices/readings/recent" }, params: { token }, query: {} },
      next,
    );
  const tally = (type) => SecurityEventTallyModel("airqo").findOne({ type, subject: String(client._id) }).lean();
  const asOwner = () => ({ _id: owner._id, email: owner.email });

  // The database connects in the background while the suite loads.
  before(() =>
    until(() => {
      try {
        return !!UserModel("airqo");
      } catch (_) {
        return false;
      }
    }),
  );

  beforeEach(async () => {
    saved = {
      allowlist: constants.SUPER_ADMIN_EMAIL_ALLOWLIST,
      threshold: constants.COMPROMISE_SUSPEND_THRESHOLD,
    };
    constants.SUPER_ADMIN_EMAIL_ALLOWLIST = [ADMIN];
    constants.COMPROMISE_SUSPEND_THRESHOLD = 3;
    next = sinon.stub();
    audit = { info: sinon.stub(), warn: sinon.stub() };
    exemption = rewire("@utils/client-exemption.util");
    exemption.__set__("securityAuditLogger", audit);
    tokenUtil = rewire("@utils/token.util");
    mailer = { autoSuspendedToken: sinon.stub().resolves({ success: true }) };
    tokenUtil.__set__("mailer", mailer);
    tokenUtil.__set__("securityAuditLogger", audit);
    tokenUtil.__set__("postProcessing", sinon.stub().resolves());
    tokenUtil.__set__("_loadBlockedAsnCidrs", sinon.stub().resolves([]));
    for (const name of ["isClientExempt", "recordSecurityEvent", "listExemptClients"]) {
      tokenUtil.__set__(name, exemption[name]);
    }

    owner = { _id: newId(), email: `owner-${newId()}@example.com`, firstName: "Jane", lastName: "Doe" };
    await UserModel("airqo").collection.insertOne({ ...owner, userName: owner.email });
    client = await ClientModel("airqo").create({ user_id: owner._id, name: "Partner", isActive: true });
    await BlacklistedIPModel("airqo").create({ ip: BLOCKED_IP });
  });

  afterEach(async () => {
    constants.SUPER_ADMIN_EMAIL_ALLOWLIST = saved.allowlist;
    constants.COMPROMISE_SUSPEND_THRESHOLD = saved.threshold;
    await Promise.all([
      UserModel("airqo").deleteMany({ _id: owner._id }),
      ClientModel("airqo").deleteMany({}),
      AccessTokenModel("airqo").deleteMany({}),
      ClientExemptionModel("airqo").deleteMany({}),
      SecurityEventTallyModel("airqo").deleteMany({}),
      BlacklistedIPModel("airqo").deleteMany({ ip: BLOCKED_IP }),
      BlacklistedIPPrefixModel("airqo").deleteMany({}),
      ApiKeyUsageDailyModel("airqo").deleteMany({}),
    ]);
    sinon.restore();
  });

  describe("IP blacklist", () => {
    it("still blocks a client that has no exemption", async () => {
      await createToken(asOwner());
      expect((await verify((await tokenDoc()).token)).status).to.equal(401);
    });

    it("covers every token the client creates, including after replacement", async () => {
      await grant({ bypass_ip_blacklist: true });
      await createToken(asOwner());
      const first = (await tokenDoc()).token;
      expect((await verify(first)).status).to.equal(200);

      await createToken(asOwner());
      const second = (await tokenDoc()).token;
      expect(second).to.not.equal(first);
      expect((await verify(second)).status).to.equal(200);
    });

    it("stops applying once the exemption has ended", async () => {
      await grant({ bypass_ip_blacklist: true, bypass_ip_blacklist_expires_at: new Date(Date.now() - 1000) });
      await createToken(asOwner());
      expect((await verify((await tokenDoc()).token)).status).to.equal(401);
    });

    it("still honours an existing token-level exemption", async () => {
      await createToken(asOwner());
      await AccessTokenModel("airqo").updateOne({ client_id: client._id }, { $set: { bypass_ip_blacklist: true } });
      expect((await verify((await tokenDoc()).token)).status).to.equal(200);
    });

    it("blocks when the exemption lookup fails", async () => {
      await grant({ bypass_ip_blacklist: true });
      await createToken(asOwner());
      tokenUtil.__set__("isClientExempt", sinon.stub().rejects(new Error("db down")));
      expect((await verify((await tokenDoc()).token)).status).to.equal(401);
    });
  });

  describe("a token whose owner's account was deleted", () => {
    let token, logger;
    beforeEach(async () => {
      await createToken(asOwner());
      ({ token } = await tokenDoc());
      await UserModel("airqo").deleteMany({ _id: owner._id });
      logger = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
      tokenUtil.__set__("logger", logger);
      mailer.expiredToken = sinon.stub().resolves({ success: true });
    });

    it("is refused from a flagged IP and counted for the weekly report, without being suspended", async () => {
      for (let i = 0; i < 4; i++) expect((await verify(token)).status).to.equal(401);
      const saved = await until(async () => {
        const event = await tally("ownerless_token_blocked");
        return event && event.count === 4 && event;
      });
      expect(saved.last_detail).to.equal(`token=...${token.slice(-4)} ip=${BLOCKED_IP}`);
      expect(((await tokenDoc()).request_pattern || {}).auto_suspended).to.not.equal(true);
      expect(mailer.autoSuspendedToken.called).to.equal(false);
      expect(logger.error.called).to.equal(false);
      expect(JSON.stringify(logger.info.args)).to.not.include(token);
    });

    it("is refused once expired, without an email or an error for each request", async () => {
      await AccessTokenModel("airqo").collection.updateOne({ token }, { $set: { expires: new Date(Date.now() - DAY) } });
      expect((await verify(token, "41.1.1.1")).status).to.equal(401);
      expect(mailer.expiredToken.called).to.equal(false);
      expect(logger.error.called).to.equal(false);
    });
  });

  it("tells the owner of an expired token once, without logging the token", async () => {
    await createToken(asOwner());
    const { token } = await tokenDoc();
    const logger = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    tokenUtil.__set__("logger", logger);
    mailer.expiredToken = sinon.stub().resolves({ success: true });
    await AccessTokenModel("airqo").collection.updateOne({ token }, { $set: { expires: new Date(Date.now() - DAY) } });
    // Stubbed because in the full suite the owner can be in another database.
    sinon.stub(AccessTokenModel("airqo"), "list").callsFake(async () => ({
      success: true,
      data: [{ ...(await tokenDoc()), user: owner }],
    }));
    for (let i = 0; i < 2; i++) expect((await verify(token, "41.1.1.1")).status).to.equal(401);
    expect(mailer.expiredToken.callCount).to.equal(1);
    expect(mailer.expiredToken.firstCall.args[0]).to.include({ email: owner.email, token });
    expect(JSON.stringify(logger.info.args)).to.not.include(token);
  });

  describe("compromise detection", () => {
    // Reports the token as over the unique-IP threshold. The log model and the
    // owner lookup are stubbed because other suites alter state they share.
    const trip = async () => {
      sinon.stub(AccessTokenModel("airqo"), "list").resolves({
        success: true,
        data: [{ name: "t", user: owner }],
      });
      tokenUtil.__set__("CompromisedTokenLogModel", () => ({
        logCompromise: sinon.stub().resolves({ success: true }),
        aggregate: sinon.stub().resolves([{ n: 3 }]),
      }));
      await verify((await tokenDoc()).token);
    };

    it("suspends the token of a client that is not exempt", async () => {
      await createToken(asOwner());
      await trip();
      await until(async () => (await tokenDoc()).request_pattern.auto_suspended);
      await until(() => mailer.autoSuspendedToken.calledOnce);
    });

    it("counts the activity for the weekly report instead of suspending an exempt client's token", async () => {
      await grant({ bypass_compromise_detection: true });
      await createToken(asOwner());
      await trip();
      await verify((await tokenDoc()).token);
      const event = await until(async () => {
        const doc = await tally("exempt_activity");
        return doc && doc.count === 2 && doc;
      });
      expect(event.last_detail).to.include("flagged IPs");
      expect((await tokenDoc()).request_pattern.auto_suspended).to.not.equal(true);
      expect(mailer.autoSuspendedToken.called).to.equal(false);
      expect(audit.warn.called).to.equal(false);
    });
  });

  describe("anomaly detection", () => {
    const track = async () => {
      await AccessTokenModel("airqo").updateOne(
        { client_id: client._id },
        { $set: { "request_pattern.anomaly_score": 9, last_user_agent: "agent-a" } },
      );
      const accessToken = await tokenDoc();
      await tokenUtil.__get__("_trackBehaviouralAnomaly")({
        accessToken, token: accessToken.token, ip: "198.51.100.9", userAgent: "agent-b",
      });
      return (await tokenDoc()).request_pattern;
    };

    beforeEach(() => tokenUtil.__set__("redisIncrAsync", sinon.stub().resolves(null)));

    it("suspends a client that is not exempt", async () => {
      await createToken(asOwner());
      expect((await track()).auto_suspended).to.equal(true);
    });

    it("counts it and restarts the score for an exempt client", async () => {
      await grant({ bypass_anomaly_detection: true });
      await createToken(asOwner());
      const pattern = await track();
      expect(pattern.auto_suspended).to.not.equal(true);
      expect(pattern.anomaly_score).to.equal(0);
      expect((await tally("exempt_activity")).count).to.equal(1);
    });
  });

  describe("creating a token", () => {
    const forged = { bypass_ip_blacklist: true, request_pattern: { suspension_count: -10 } };

    it("ignores security fields sent by a non-admin, but still creates the token", async () => {
      const result = await createToken(asOwner(), forged);
      expect(result).to.include({ success: true, status: 200 });
      const doc = await tokenDoc();
      expect(doc.bypass_ip_blacklist).to.equal(false);
      expect((doc.request_pattern || {}).suspension_count || 0).to.equal(0);
    });

    it("keeps honouring them for an allowlisted admin", async () => {
      await createToken({ _id: newId(), email: ADMIN }, { bypass_ip_blacklist: true });
      expect((await tokenDoc()).bypass_ip_blacklist).to.equal(true);
    });

    it("rejects anyone but the owner or an admin and keeps the current token", async () => {
      await createToken(asOwner());
      const { token } = await tokenDoc();
      for (const user of [{ _id: newId(), email: "other@example.com" }, undefined]) {
        next.resetHistory();
        expect(await createToken(user)).to.equal(undefined);
        expect(next.calledOnce).to.equal(true);
        expect(next.firstCall.args[0].statusCode).to.equal(403);
      }
      expect((await tokenDoc()).token).to.equal(token);
    });

    it("lets an allowlisted admin or a system super admin create it for the owner", async () => {
      expect((await createToken({ _id: newId(), email: ADMIN })).success).to.equal(true);
      const isSystemSuperAdmin = sinon.stub().resolves(true);
      tokenUtil.__set__("RBACService", { getInstance: () => ({ isSystemSuperAdmin }) });
      expect((await createToken({ _id: newId(), email: "super@example.com" })).success).to.equal(true);
      expect(isSystemSuperAdmin.calledOnce).to.equal(true);
    });

    it("saves the expiry the owner asks for, up to the standard lifetime", async () => {
      const expires = new Date(Date.now() + 30 * DAY).toISOString();
      expect((await createToken(asOwner(), { expires })).success).to.equal(true);
      expect((await tokenDoc()).expires.toISOString()).to.equal(expires);

      const { token } = await tokenDoc();
      const tooLate = new Date(Date.now() + 365 * DAY).toISOString();
      expect(await createToken(asOwner(), { expires: tooLate })).to.equal(undefined);
      expect(next.calledOnce).to.equal(true);
      expect(next.firstCall.args[0].statusCode).to.equal(400);
      expect((await tokenDoc()).token).to.equal(token);
    });

    it("lets an administrator set a later expiry", async () => {
      const expires = new Date(Date.now() + 365 * DAY).toISOString();
      expect((await createToken({ _id: newId(), email: ADMIN }, { expires })).success).to.equal(true);
      expect((await tokenDoc()).expires.toISOString()).to.equal(expires);
    });

    it("binds the token to the client that was authorised, not one named in the body", async () => {
      const victim = await ClientModel("airqo").create({ user_id: newId(), name: "Victim", isActive: true });
      await tokenUtil.createAccessToken(
        {
          query: { tenant: "airqo", client_id: String(client._id) },
          body: { name: "t", client_id: String(victim._id) },
          user: asOwner(),
        },
        next,
      );
      expect(await AccessTokenModel("airqo").countDocuments({ client_id: victim._id })).to.equal(0);
      expect(await tokenDoc()).to.not.equal(null);
    });

    it("counts a suspended token being replaced, and only that", async () => {
      await createToken(asOwner());
      await createToken(asOwner());
      expect(await tally("suspended_token_replaced")).to.equal(null);
      await AccessTokenModel("airqo").updateOne(
        { client_id: client._id },
        { $set: { "request_pattern.auto_suspended": true, "request_pattern.suspension_reason": "spike" } },
      );
      expect((await createToken(asOwner())).success).to.equal(true);
      const event = await tally("suspended_token_replaced");
      expect(event.count).to.equal(1);
      expect(event.last_detail).to.include("spike");
      expect(audit.warn.called).to.equal(false);
    });
  });

  describe("editing a token", () => {
    const edit = async (body, user = asOwner()) => {
      const { token } = await tokenDoc();
      return tokenUtil.updateAccessToken({ query: { tenant: "airqo" }, params: { token }, body, user }, next);
    };
    beforeEach(() => createToken(asOwner()));

    it("rejects moving it to a client the caller doesn't own", async () => {
      const victim = await ClientModel("airqo").create({ user_id: newId(), name: "Victim", isActive: true });
      expect(await edit({ client_id: String(victim._id) })).to.equal(undefined);
      expect(next.firstCall.args[0].statusCode).to.equal(403);
      expect(await tokenDoc()).to.not.equal(null);
    });

    it("still allows renaming it and moving it between the caller's own clients", async () => {
      expect((await edit({ name: "new", client_id: String(client._id) })).success).to.equal(true);
      const second = await ClientModel("airqo").create({ user_id: owner._id, name: "Second", isActive: true });
      expect((await edit({ client_id: String(second._id) })).success).to.equal(true);
    });

    it("accepts a token sent back as it was read, and leaves its expiry alone", async () => {
      const { expires } = await tokenDoc();
      const result = await edit({ name: "new", expires: new Date(Date.now() + 365 * DAY).toISOString() });
      expect(result.success).to.equal(true);
      expect((await tokenDoc()).expires.getTime()).to.equal(expires.getTime());
    });

    it("ignores raw update operators, which would skip the admin-only fields check", async () => {
      await edit({ name: "x", $set: { bypass_ip_blacklist: true } });
      expect((await tokenDoc()).bypass_ip_blacklist).to.not.equal(true);
    });
  });

  describe("a token's plan", () => {
    const { TIER_SCOPE_MAP } = require("@config/tier-limits");
    const edit = async (body, user = asOwner()) => {
      const { token } = await tokenDoc();
      return tokenUtil.updateAccessToken({ query: { tenant: "airqo" }, params: { token }, body, user }, next);
    };
    beforeEach(() => createToken(asOwner()));

    it("isn't changed by the owner, whose other changes still go through", async () => {
      const result = await edit({ name: "new", tier: "Premium", scopes: TIER_SCOPE_MAP.Premium, "scopes.0": "read:forecasts" });
      expect(result).to.include({ success: true, status: 200 });
      const doc = await tokenDoc();
      expect(doc).to.include({ name: "new", tier: "Free" });
      expect(doc.scopes).to.deep.equal(TIER_SCOPE_MAP.Free);
    });

    it("lets the owner narrow the scopes and widen them back, but not empty them", async () => {
      await edit({ scopes: ["read:devices"] });
      expect((await tokenDoc()).scopes).to.deep.equal(["read:devices"]);
      for (const scopes of [[], null, ["read:forecasts"], [{ a: 1 }]]) {
        expect((await edit({ scopes })).success).to.equal(true);
        expect((await tokenDoc()).scopes).to.deep.equal(["read:devices"]);
      }
      await edit({ scopes: TIER_SCOPE_MAP.Free });
      expect((await tokenDoc()).scopes).to.deep.equal(TIER_SCOPE_MAP.Free);
    });

    it("can be set by an admin, and is logged", async () => {
      await edit({ tier: "Premium", scopes: TIER_SCOPE_MAP.Premium }, { _id: newId(), email: ADMIN });
      const doc = await tokenDoc();
      expect(doc.tier).to.equal("Premium");
      expect(doc.scopes).to.deep.equal(TIER_SCOPE_MAP.Premium);
      expect(audit.info.lastCall.args[0]).to.include("tier=Premium");
    });
  });

  describe("internal services", () => {
    const FLAGS = ["HOURLY", "DAILY", "WEEKLY", "MONTHLY"].map((p) =>
      p === "HOURLY" ? "ENABLE_TOKEN_RATE_LIMITING" : `ENABLE_${p}_RATE_LIMITING`,
    );
    const limits = (n) => ({ hourlyLimit: n, dailyLimit: n, weeklyLimit: n, monthlyLimit: n });
    let flags, token;
    const statuses = async (calls, value = token) => {
      const result = [];
      for (let i = 0; i < calls; i++) result.push((await verify(value, "41.1.1.1")).status);
      return result;
    };

    beforeEach(async () => {
      flags = FLAGS.map((f) => constants[f]);
      FLAGS.forEach((f) => (constants[f] = false));
      tokenUtil.__set__("redisIncrAsync", sinon.stub().resolves(null));
      tokenUtil.__set__("TIER_RATE_LIMITS", { Free: limits(2) });
      tokenUtil.__set__("INTERNAL_SERVICE_LIMITS", limits(3));
      await createToken(asOwner());
      token = (await tokenDoc()).token;
    });
    afterEach(() => FLAGS.forEach((f, i) => (constants[f] = flags[i])));

    FLAGS.forEach((flag) =>
      it(`continue past the plan's limit up to their own, counted for the weekly report (${flag})`, async () => {
        constants[flag] = true;
        await grant({ internal_service: true });
        expect(await statuses(7)).to.deep.equal([200, 200, 200, 200, 200, 429, 429]);
        await until(async () => ((await tally("internal_service_limited")) || {}).count === 2);
        expect(await tally("plan_limit_refused")).to.equal(null);
      }),
    );

    it("are the only ones to do so: others stop at their plan's limit", async () => {
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      await grant({ bypass_ip_blacklist: true });
      expect(await statuses(4)).to.deep.equal([200, 200, 429, 429]);
      await until(async () => ((await tally("plan_limit_refused")) || {}).count === 2);
      expect((await tally("plan_limit_refused")).last_detail).to.equal("Free plan, hourly limit");
      expect(await tally("internal_service_limited")).to.equal(null);
    });

    it("stop being internal once the setting has ended", async () => {
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      await grant({ internal_service: true, internal_service_expires_at: new Date(Date.now() - 1000) });
      expect(await statuses(3)).to.deep.equal([200, 200, 429]);
    });

    it("are not held back by their owner's other clients", async () => {
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      await grant({ internal_service: true });
      const other = await ClientModel("airqo").create({ user_id: owner._id, name: "Other", isActive: true });
      await AccessTokenModel("airqo").create({ client_id: other._id, name: "o", token: "OTHER", expires: new Date(Date.now() + DAY) });
      expect(await statuses(4, "OTHER")).to.deep.equal([200, 200, 429, 429]);
      expect(await statuses(4)).to.deep.equal([200, 200, 200, 429]);
    });

    it("each have a limit of their own, even with the same owner", async () => {
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      await grant({ internal_service: true });
      const other = await ClientModel("airqo").create({ user_id: owner._id, name: "Other", isActive: true });
      await AccessTokenModel("airqo").create({ client_id: other._id, name: "o", token: "OTHER", expires: new Date(Date.now() + DAY) });
      await ClientExemptionModel("airqo").create({ client_id: other._id, owner_id: owner._id, reason: "x", internal_service: true });
      expect(await statuses(6)).to.deep.equal([200, 200, 200, 200, 200, 429]);
      expect(await statuses(4, "OTHER")).to.deep.equal([200, 200, 200, 429]);
    });

    it("can't be imitated by a tier stored on the token", async () => {
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      for (const tier of ["Internal", "Symbol(internal service)"]) {
        tokenUtil.__get__("_rlMemoryStore").clear();
        await AccessTokenModel("airqo").collection.updateOne({ token }, { $set: { tier } });
        expect(await statuses(3)).to.deep.equal([200, 200, 429]);
      }
    });

    it("fall back to the plan's limit when the setting can't be read", async () => {
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      await grant({ internal_service: true });
      tokenUtil.__set__("isClientExempt", sinon.stub().rejects(new Error("db down")));
      expect(await statuses(3)).to.deep.equal([200, 200, 429]);
    });

    it("are marked and unmarked by an admin, without exempting them from security checks", async () => {
      const update = (body) =>
        exemption.updateClientExemption({ params: { client_id: String(client._id) }, body, user: { email: ADMIN } }, next);
      const marked = await update({ internal_service: true, reason: "Data pipeline" });
      expect(marked.data.bypasses).to.deep.equal([{ type: "internal_service", expires_at: null }]);
      expect((await verify(token)).status).to.equal(401);
      expect((await update({ internal_service: false })).data.bypasses).to.deep.equal([]);
    });

    it("can't be created through the token itself", async () => {
      await tokenUtil.updateAccessToken(
        { query: { tenant: "airqo" }, params: { token }, body: { internal_service: true }, user: asOwner() }, next,
      );
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      expect(await statuses(3)).to.deep.equal([200, 200, 429]);
    });
  });

  describe("when the exemption store can't be read", () => {
    const fail = sinon.stub().rejects(new Error("store down"));

    it("keeps the anomaly score, so the next anomaly decides again", async () => {
      await createToken(asOwner());
      tokenUtil.__set__("redisIncrAsync", sinon.stub().resolves(null));
      const anomaly = async (userAgent) => {
        const accessToken = await tokenDoc();
        await tokenUtil.__get__("_trackBehaviouralAnomaly")({ accessToken, token: accessToken.token, ip: "198.51.100.9", userAgent });
        return (await tokenDoc()).request_pattern;
      };
      await AccessTokenModel("airqo").updateOne(
        { client_id: client._id },
        { $set: { "request_pattern.anomaly_score": 9, last_user_agent: "agent-a" } },
      );
      tokenUtil.__set__("isClientExempt", fail);
      const pending = await anomaly("agent-b");
      expect(pending.auto_suspended).to.not.equal(true);
      expect(pending.anomaly_score).to.equal(11);
      tokenUtil.__set__("isClientExempt", exemption.isClientExempt);
      expect((await anomaly("agent-c")).auto_suspended).to.equal(true);
    });

    it("still returns token results, marking client data as unavailable", async () => {
      await createToken(asOwner());
      tokenUtil.__set__("listExemptClients", fail);
      tokenUtil.__set__("ClientExemptionModel", () => ({ find: () => ({ lean: fail }) }));
      const report = await tokenUtil.listBypassedTokens({ query: { tenant: "airqo" } }, next);
      expect(report).to.include({ success: true, exemptClients: null });
      const search = await tokenUtil.searchTokens({ query: { client_id: String(client._id) } }, next);
      expect(search.data).to.have.length(1);
      expect(search.data[0].client_bypasses).to.equal(null);
    });
  });

  describe("handing a client to a new owner", () => {
    const clientUtil = require("@utils/client.util");
    const put = (body) =>
      clientUtil.updateClient(
        { query: { tenant: "airqo" }, params: { client_id: String(client._id) }, body, user: { email: ADMIN } },
        next,
      );

    it("ends its exemptions, so the new owner needs a fresh grant", async () => {
      await grant({ bypass_ip_blacklist: true });
      expect((await put({ user_id: String(newId()) })).success).to.equal(true);
      expect(await exemption.isClientExempt(client._id, "bypass_ip_blacklist")).to.equal(false);
    });

    it("keeps the current owner's exemptions when the handover fails", async () => {
      await grant({ bypass_ip_blacklist: true });
      sinon.stub(ClientModel("airqo"), "modify").resolves({ success: false, status: 500 });
      await put({ user_id: String(newId()) });
      expect(await exemption.isClientExempt(client._id, "bypass_ip_blacklist")).to.equal(true);
    });

    it("ends them even if tidying the record failed, and never revives them for the new owner", async () => {
      await grant({ bypass_ip_blacklist: true, bypass_anomaly_detection: true });
      await ClientModel("airqo").updateOne({ _id: client._id }, { $set: { user_id: newId() } });
      expect(await exemption.isClientExempt(client._id, "bypass_ip_blacklist")).to.equal(false);
      expect(await exemption.listExemptClients("airqo")).to.deep.equal([]);
      const granted = await exemption.updateClientExemption(
        { params: { client_id: String(client._id) }, body: { bypass_anomaly_detection: true, reason: "x" }, user: { email: ADMIN } },
        next,
      );
      expect(granted.data.bypasses.map((b) => b.type)).to.deep.equal(["bypass_anomaly_detection"]);
      expect(await exemption.isClientExempt(client._id, "bypass_ip_blacklist")).to.equal(false);
      expect((await tally("exemptions_ended_owner_change")).count).to.equal(1);
    });

    it("keeps them for any other update", async () => {
      await grant({ bypass_ip_blacklist: true });
      expect((await put({ description: "d", user_id: String(owner._id) })).success).to.equal(true);
      expect(await exemption.isClientExempt(client._id, "bypass_ip_blacklist")).to.equal(true);
    });
  });

  describe("updateClientExemption()", () => {
    const update = (body, id = client._id) =>
      exemption.updateClientExemption({ params: { client_id: String(id) }, body, user: { email: ADMIN } }, next);

    it("grants, extends and revokes without touching the other exemptions", async () => {
      const ends = new Date(Date.now() + 30 * DAY).toISOString();
      const granted = await update({
        bypass_ip_blacklist: true, bypass_compromise_detection: true,
        bypass_compromise_detection_expires_at: ends, reason: "Rotating IPs",
      });
      expect(granted.data).to.include({ client_name: "Partner", reason: "Rotating IPs", updated_by: ADMIN });
      expect(granted.data.bypasses.map((b) => b.type)).to.have.members(["bypass_ip_blacklist", "bypass_compromise_detection"]);

      const open = await update({ bypass_compromise_detection_expires_at: null });
      expect(open.data.bypasses.every((b) => b.expires_at === null)).to.equal(true);

      const revoked = await update({ bypass_ip_blacklist: false });
      expect(revoked.data.bypasses.map((b) => b.type)).to.deep.equal(["bypass_compromise_detection"]);
      expect(audit.info.callCount).to.equal(3);
    });

    it("returns 404 for an unknown client", async () => {
      expect((await update({ bypass_ip_blacklist: true, reason: "x" }, newId())).status).to.equal(404);
    });
  });

  describe("visibility", () => {
    it("adds client exemptions to the report and search without changing token entries", async () => {
      await grant({ bypass_ip_blacklist: true });
      await createToken(asOwner());
      const report = await tokenUtil.listBypassedTokens({ query: { tenant: "airqo" } }, next);
      expect(report.data).to.deep.equal([]);
      expect(report.exemptClients).to.have.length(1);
      expect(report.exemptClients[0]).to.include({ client_name: "Partner", owner_email: owner.email });

      const search = await tokenUtil.searchTokens({ query: { client_id: String(client._id) } }, next);
      expect(search.data[0].bypasses).to.deep.equal([]);
      expect(search.data[0].client_bypasses).to.deep.equal([{ type: "bypass_ip_blacklist", expires_at: null }]);
    });

    it("leaves out exemptions of deleted clients", async () => {
      await grant({ bypass_ip_blacklist: true });
      await ClientModel("airqo").deleteMany({ _id: client._id });
      expect(await exemption.listExemptClients("airqo")).to.deep.equal([]);
    });
  });

  describe("daily maintenance", () => {
    let job;
    beforeEach(() => {
      job = rewire("../../bin/jobs/bypass-expiry-job");
      job.__get__("dailyJob").stop();
      job.__get__("weeklyJob").stop();
      mailer = {
        bypassExpired: sinon.stub().resolves({ success: true }),
        bypassExpiryReminder: sinon.stub().resolves({ success: true }),
      };
      job.__set__("mailer", mailer);
    });

    it("clears an ended exemption, tells the owner once and reminds about one ending soon", async () => {
      await grant({
        bypass_ip_blacklist: true, bypass_ip_blacklist_expires_at: new Date(Date.now() - DAY),
        bypass_compromise_detection: true, bypass_compromise_detection_expires_at: new Date(Date.now() + DAY),
        bypass_anomaly_detection: true,
      });
      await job.maintainClientExemptions("airqo");
      await job.maintainClientExemptions("airqo");
      expect(mailer.bypassExpired.callCount).to.equal(1);
      expect(mailer.bypassExpired.firstCall.args[0]).to.include({ email: owner.email, clientName: "Partner" });
      expect(mailer.bypassExpiryReminder.called).to.equal(true);
      const doc = await exemptionDoc();
      expect(doc.bypass_ip_blacklist).to.equal(false);
      expect(doc.bypass_ip_blacklist_expires_at).to.equal(undefined);
      expect(doc.bypass_compromise_detection).to.equal(true);
      expect(doc.bypass_anomaly_detection).to.equal(true);
    });

    it("retries the expiry notice until the mailer accepts it", async () => {
      await grant({ bypass_ip_blacklist: true, bypass_ip_blacklist_expires_at: new Date(Date.now() - DAY) });
      mailer.bypassExpired.onCall(0).rejects(new Error("queue down"));
      mailer.bypassExpired.onCall(1).resolves({ success: false });
      await job.maintainClientExemptions("airqo");
      expect((await exemptionDoc()).bypass_ip_blacklist).to.equal(false);
      for (let i = 0; i < 3; i++) await job.maintainClientExemptions("airqo");
      expect(mailer.bypassExpired.callCount).to.equal(3);
    });

    it("sends a delayed expiry notice to the owner it was granted for, not their successor", async () => {
      await grant({ bypass_ip_blacklist: true, bypass_ip_blacklist_expires_at: new Date(Date.now() - DAY) });
      mailer.bypassExpired.onCall(0).resolves({ success: false });
      await job.maintainClientExemptions("airqo");
      const successor = { _id: newId(), email: `new-${newId()}@example.com` };
      await UserModel("airqo").collection.insertOne({ ...successor, userName: successor.email });
      await ClientModel("airqo").updateOne({ _id: client._id }, { $set: { user_id: successor._id } });
      await job.maintainClientExemptions("airqo");
      await UserModel("airqo").deleteOne({ _id: successor._id });
      expect(mailer.bypassExpired.args.map(([p]) => p.email)).to.deep.equal([owner.email, owner.email]);
    });

    it("tidies a former owner's exemptions, keeping the notice of one that had expired", async () => {
      await grant({
        bypass_ip_blacklist: true, bypass_ip_blacklist_expires_at: new Date(Date.now() - DAY),
        bypass_anomaly_detection: true,
      });
      await ClientModel("airqo").updateOne({ _id: client._id }, { $set: { user_id: newId() } });
      await job.maintainClientExemptions("airqo");
      expect((await exemptionDoc()).bypass_anomaly_detection).to.equal(false);
      expect(mailer.bypassExpired.callCount).to.equal(1);
      expect(mailer.bypassExpired.firstCall.args[0].email).to.equal(owner.email);
    });

    it("gives each expiry its own cooldown, so a later one is never held back by an earlier one", async () => {
      for (const ago of [2000, 1000]) {
        await ClientExemptionModel("airqo").deleteMany({});
        await grant({ bypass_ip_blacklist: true, bypass_ip_blacklist_expires_at: new Date(Date.now() - ago) });
        await job.maintainClientExemptions("airqo");
      }
      const keys = mailer.bypassExpired.args.map(([p]) => p.cooldownKey);
      expect(new Set(keys).size).to.equal(2);
    });

    it("drops an unsent expiry notice once the exemption is granted again", async () => {
      await grant({ bypass_ip_blacklist: true, bypass_ip_blacklist_expires_at: new Date(Date.now() - DAY) });
      mailer.bypassExpired.resolves({ success: false });
      await job.maintainClientExemptions("airqo");
      await exemption.updateClientExemption(
        { params: { client_id: String(client._id) }, body: { bypass_ip_blacklist: true, reason: "x" }, user: { email: ADMIN } },
        next,
      );
      await job.maintainClientExemptions("airqo");
      expect(mailer.bypassExpired.callCount).to.equal(1);
    });

    describe("weekly report", () => {
      beforeEach(() => {
        constants.SUPER_ADMIN_EMAIL_ALLOWLIST = [ADMIN];
        mailer.bypassReportDigest = sinon.stub().resolves({ success: true });
      });
      const sent = () => mailer.bypassReportDigest.lastCall.args[0];

      it("sends nothing when there is nothing to report", async () => {
        await job.sendWeeklyBypassDigest("airqo");
        expect(mailer.bypassReportDigest.called).to.equal(false);
      });

      it("lists internal services, but doesn't send a report just for them", async () => {
        await grant({ internal_service: true });
        await job.sendWeeklyBypassDigest("airqo");
        expect(mailer.bypassReportDigest.called).to.equal(false);
        await exemption.recordSecurityEvent("internal_service_limited", client._id, "hourly limit");
        await job.sendWeeklyBypassDigest("airqo");
        expect(sent().events[0]).to.include({ name: "Partner", count: 1 });
        expect(sent().exemptClients[0].bypasses[0].type).to.equal("internal_service");
      });

      it("reports many events as one total, then starts counting again", async () => {
        await Promise.all(Array.from({ length: 5 }, () => exemption.recordSecurityEvent("suspended_token_replaced", client._id, "x")));
        await job.sendWeeklyBypassDigest("airqo");
        expect(sent().events).to.have.length(1);
        expect(sent().events[0]).to.include({ count: 5, name: "Partner", client_id: String(client._id), owner_email: owner.email });
        await job.sendWeeklyBypassDigest("airqo");
        expect(mailer.bypassReportDigest.callCount).to.equal(1);
      });

      it("counts requests from an inactive or deleted client, showing only the token's ending", async () => {
        await createToken(asOwner());
        const { token } = await tokenDoc();
        await ClientModel("airqo").updateOne({ _id: client._id }, { $set: { isActive: false } });
        for (let i = 0; i < 3; i++) await verify(token, "41.1.1.1");
        await until(async () => ((await tally("inactive_client_request")) || {}).count === 3);
        const saved = await tally("inactive_client_request");
        expect(saved.last_detail).to.equal(`token=...${token.slice(-4)}`);
        await ClientModel("airqo").deleteOne({ _id: client._id });
        await verify(token, "41.1.1.1");
        await until(async () => !!(await tally("missing_client_request")));
      });

      it("reports blocked bots by network", async () => {
        await exemption.recordSecurityEvent("bot_ip_blocked", "41.75", "ip=41.75.1.1");
        await job.sendWeeklyBypassDigest("airqo");
        expect(sent().events[0]).to.include({ name: "41.75", unit: "network", count: 1 });
        expect(sent().events[0]).to.not.have.any.keys("client_id", "owner_email");
      });

      it("reports requests refused by an IP prefix with the client they affect", async () => {
        await createToken(asOwner());
        const { token } = await tokenDoc();
        await BlacklistedIPPrefixModel("airqo").create({ prefix: "11" });
        for (const ip of ["11.1.1.1", "11.1.1.2", "12.1.1.1"]) await verify(token, ip);
        await until(() => SecurityEventTallyModel("airqo").findOne({ subject: `11:${client._id}`, count: 2 }));
        await job.sendWeeklyBypassDigest("airqo");
        const reported = sent().events.filter((e) => e.type === "ip_prefix_blocked");
        expect(reported).to.have.length(1);
        expect(reported[0]).to.include({ name: "11.x.x.x, Partner", count: 2, client_id: String(client._id), owner_email: owner.email, unit: "prefix and client pair" });
      });

      it("keeps the events when sending fails, and those counted while it is sent", async () => {
        await exemption.recordSecurityEvent("exempt_activity", client._id);
        mailer.bypassReportDigest.onCall(0).resolves({ success: false });
        await job.sendWeeklyBypassDigest("airqo");
        expect((await tally("exempt_activity")).count).to.equal(1);
        mailer.bypassReportDigest.onCall(1).callsFake(async () => {
          await exemption.recordSecurityEvent("exempt_activity", client._id);
          return { success: true };
        });
        await job.sendWeeklyBypassDigest("airqo");
        expect((await tally("exempt_activity")).count).to.equal(1);
        await job.sendWeeklyBypassDigest("airqo");
        expect(await tally("exempt_activity")).to.equal(null);
      });

      describe("clients above their plan's limit, while limits are not enforced", () => {
        let enforced;
        const use = (clientId, ago, hours) =>
          ApiKeyUsageDailyModel("airqo").create({
            tenant: "airqo", client_id: clientId, hours, calls: Object.values(hours).reduce((a, b) => a + b, 0),
            day: new Date(Date.now() - ago * DAY).toISOString().slice(0, 10), expireAt: new Date(Date.now() + DAY),
          });
        beforeEach(async () => {
          enforced = constants.ENABLE_TOKEN_RATE_LIMITING;
          constants.ENABLE_TOKEN_RATE_LIMITING = false;
          await createToken(asOwner());
        });
        afterEach(() => (constants.ENABLE_TOKEN_RATE_LIMITING = enforced));

        it("lists them by calls over the limit of their own plan", async () => {
          const paying = await ClientModel("airqo").create({ user_id: owner._id, name: "Paying", isActive: true });
          await AccessTokenModel("airqo").create({ client_id: paying._id, name: "p", token: "PAYING", tier: "Standard", expires: new Date(Date.now() + DAY) });
          await use(client._id, 1, { 3: 100, 4: 101 });
          await use(client._id, 2, { 9: 150 });
          await use(client._id, 9, { 9: 900 });
          await use(paying._id, 1, { 1: 500, 2: 700 });
          const list = await exemption.listOverPlan([]);
          expect(list.map((c) => c.client_name)).to.deep.equal(["Paying", "Partner"]);
          expect(list[1]).to.include({ tier: "Free", limit: 100, hours: 2, max_calls: 150, calls_over: 51, client_id: String(client._id), owner_email: owner.email });
          expect(list[0]).to.include({ hours: 1, calls_over: 200 });
        });

        it("leaves out internal services, and everyone once limits are enforced", async () => {
          await use(client._id, 1, { 3: 5000 });
          expect(await exemption.listOverPlan([])).to.have.length(1);
          const internal = [{ client_id: client._id, bypasses: [{ type: "internal_service" }] }];
          expect(await exemption.listOverPlan(internal)).to.deep.equal([]);
          constants.ENABLE_TOKEN_RATE_LIMITING = true;
          expect(await exemption.listOverPlan([])).to.deep.equal([]);
        });

        it("adds them to the report, but doesn't send one just for them", async () => {
          await use(client._id, 1, { 3: 5000 });
          await job.sendWeeklyBypassDigest("airqo");
          expect(mailer.bypassReportDigest.called).to.equal(false);
          await exemption.recordSecurityEvent("bot_ip_blocked", "41.75", "x");
          await job.sendWeeklyBypassDigest("airqo");
          expect(sent().overPlan[0]).to.include({ client_name: "Partner", max_calls: 5000 });
        });

        it("reports them as unavailable when internal services can't be told apart", async () => {
          await use(client._id, 1, { 3: 5000 });
          job.__set__("clientExemptionUtil", { ...exemption, listExemptClients: sinon.stub().rejects(new Error("down")) });
          await job.sendWeeklyBypassDigest("airqo");
          expect(sent()).to.include({ exemptClients: null, overPlan: null });
        });
      });

      describe("tokens without an owner", () => {
        const add = async (name, clientFields, tokenFields = {}) => {
          const clientId = newId();
          if (clientFields) {
            await ClientModel("airqo").create({ _id: clientId, user_id: newId(), name, isActive: true, ...clientFields });
          }
          await AccessTokenModel("airqo").collection.insertOne({
            client_id: clientId, name, token: `${name}-${clientId}`, expires: new Date(Date.now() + DAY), ...tokenFields,
          });
          return clientId;
        };
        const use = (clientId, ago) =>
          ApiKeyUsageDailyModel("airqo").create({
            tenant: "airqo", client_id: clientId, calls: 5,
            day: new Date(Date.now() - ago * DAY).toISOString().slice(0, 10), expireAt: new Date(Date.now() + DAY),
          });

        it("counts them, those that still work, and those in use", async () => {
          await createToken(asOwner());
          await use(client._id, 1);
          expect(await exemption.countOwnerlessTokens()).to.deep.equal({ total: 0, working: 0, used: 0 });
          const inUse = await add("used", {});
          await use(inUse, 1);
          await use(inUse, 2);
          await use(await add("earlier", {}), 9);
          await add("inactive", { isActive: false });
          await add("suspended", {}, { request_pattern: { auto_suspended: true } });
          await add("no-client", null);
          await add("expired", {}, { expires: new Date(Date.now() - DAY) });
          expect(await exemption.countOwnerlessTokens()).to.deep.equal({ total: 5, working: 2, used: 1 });
        });

        it("adds the counts to the report, but doesn't send one just for them", async () => {
          await add("left", {});
          await job.sendWeeklyBypassDigest("airqo");
          expect(mailer.bypassReportDigest.called).to.equal(false);
          await exemption.recordSecurityEvent("bot_ip_blocked", "41.75", "x");
          await job.sendWeeklyBypassDigest("airqo");
          expect(sent().ownerlessTokens).to.deep.equal({ total: 1, working: 1, used: 0 });
        });

        it("still sends the report when they can't be counted", async () => {
          await exemption.recordSecurityEvent("bot_ip_blocked", "41.75", "x");
          job.__set__("clientExemptionUtil", { ...exemption, countOwnerlessTokens: sinon.stub().rejects(new Error("down")) });
          await job.sendWeeklyBypassDigest("airqo");
          expect(sent().ownerlessTokens).to.equal(null);
        });
      });

      it("summarises a week of use from many IPs per exempt client", async () => {
        await grant({ bypass_ip_blacklist: true });
        const usage = [[1, { a: 1, b: 1, c: 1 }], [4, { a: 1, b: 1, c: 1, d: 1 }], [5, { a: 9 }], [9, { a: 1, b: 1, c: 1 }]];
        await ApiKeyUsageDailyModel("airqo").insertMany(
          usage.map(([ago, ips]) => ({
            tenant: "airqo", client_id: client._id, ips, calls: 10,
            day: new Date(Date.now() - ago * DAY).toISOString().slice(0, 10), expireAt: new Date(Date.now() + DAY),
          })),
        );
        await job.sendWeeklyBypassDigest("airqo");
        expect(sent().ipSpread).to.have.length(1);
        expect(sent().ipSpread[0]).to.include({ client_name: "Partner", days: 2, max_ips: 4, calls: 20 });
      });
    });
  });
});
