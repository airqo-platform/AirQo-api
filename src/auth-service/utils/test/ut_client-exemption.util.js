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
    ClientExemptionModel("airqo").create({ client_id: client._id, reason: "test", ...fields });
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
    for (const name of ["isClientExempt", "alertExemptActivity", "listExemptClients"]) {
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
      BlacklistedIPModel("airqo").deleteMany({ ip: BLOCKED_IP }),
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

    it("alerts admins once instead of suspending an exempt client's token", async () => {
      await grant({ bypass_compromise_detection: true });
      await createToken(asOwner());
      await trip();
      await until(() => audit.warn.called);
      await verify((await tokenDoc()).token);
      await new Promise((r) => setTimeout(r, 150));
      expect(audit.warn.callCount).to.equal(1);
      expect(audit.warn.firstCall.args[0]).to.include(String(client._id));
      expect((await tokenDoc()).request_pattern.auto_suspended).to.not.equal(true);
      expect(mailer.autoSuspendedToken.called).to.equal(false);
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

    it("alerts and restarts the score for an exempt client", async () => {
      await grant({ bypass_anomaly_detection: true });
      await createToken(asOwner());
      const pattern = await track();
      expect(pattern.auto_suspended).to.not.equal(true);
      expect(pattern.anomaly_score).to.equal(0);
      expect(audit.warn.calledOnce).to.equal(true);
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

    it("alerts admins when a suspended token is replaced, and only then", async () => {
      await createToken(asOwner());
      await createToken(asOwner());
      expect(audit.warn.called).to.equal(false);
      await AccessTokenModel("airqo").updateOne(
        { client_id: client._id },
        { $set: { "request_pattern.auto_suspended": true, "request_pattern.suspension_reason": "spike" } },
      );
      expect((await createToken(asOwner())).success).to.equal(true);
      expect(audit.warn.calledOnce).to.equal(true);
      expect(audit.warn.firstCall.args[0]).to.include("spike");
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

    it("ignores raw update operators, which would skip the admin-only fields check", async () => {
      await edit({ name: "x", $set: { bypass_ip_blacklist: true } });
      expect((await tokenDoc()).bypass_ip_blacklist).to.not.equal(true);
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

    it("still checks a day that an earlier run missed", async () => {
      await grant({ bypass_ip_blacklist: true });
      const day = new Date(Date.now() - 3 * DAY).toISOString().slice(0, 10);
      await ApiKeyUsageDailyModel("airqo").updateOne(
        { tenant: "airqo", client_id: client._id, day },
        { $set: { ips: { a: 1, b: 1, c: 1 }, calls: 3, expireAt: new Date(Date.now() + DAY) } },
        { upsert: true },
      );
      await exemption.alertOnIpSpread("airqo");
      expect(audit.warn.callCount).to.equal(1);
    });

    it("alerts once a week when an IP-exempt client is used from many IPs", async () => {
      await grant({ bypass_ip_blacklist: true });
      const day = new Date(Date.now() - DAY).toISOString().slice(0, 10);
      const usage = (ips) =>
        ApiKeyUsageDailyModel("airqo").updateOne(
          { tenant: "airqo", client_id: client._id, day },
          { $set: { ips, calls: 10, expireAt: new Date(Date.now() + DAY) } },
          { upsert: true },
        );
      await usage({ a: 5, b: 5 });
      await exemption.alertOnIpSpread("airqo");
      expect(audit.warn.called).to.equal(false);

      await usage({ a: 4, b: 3, c: 3 });
      await exemption.alertOnIpSpread("airqo");
      await exemption.alertOnIpSpread("airqo");
      expect(audit.warn.callCount).to.equal(1);

      await ClientExemptionModel("airqo").updateOne({ client_id: client._id }, { $set: { last_alert_at: new Date(Date.now() - 8 * DAY) } });
      await exemption.alertOnIpSpread("airqo");
      expect(audit.warn.callCount).to.equal(2);
    });
  });
});
