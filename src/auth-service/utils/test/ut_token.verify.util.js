// verifyToken() is what the nginx gateway calls on every API-token request,
// so each rejection path and each fail-open/fail-closed rule is pinned here.
// Complements the verifyToken() cases in ut_token.util.js (inactive client,
// suspended token, blocked IP, unknown token, permissions on success).
require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const rewire = require("rewire");
const httpStatus = require("http-status");
const constants = require("@config/constants");

const TOKEN = "raw-token-123";
const IP = "203.0.113.7";

const FLAGS = [
  "ENABLE_TOKEN_RATE_LIMITING",
  "ENABLE_DAILY_RATE_LIMITING",
  "ENABLE_WEEKLY_RATE_LIMITING",
  "ENABLE_MONTHLY_RATE_LIMITING",
  "ENABLE_ERROR_RATE_BREAKER",
  "ENABLE_SCOPE_ENFORCEMENT",
];

describe("token util: verifyToken() gateway checks", () => {
  let tokenUtil, accessToken, client, deps, savedFlags;

  const request = ({ headers = {}, ip = IP } = {}) => ({
    headers: { ...(ip ? { "x-client-ip": ip } : {}), "x-original-uri": "/api/v2/devices/measurements", ...headers },
    params: { token: TOKEN },
    query: {},
  });
  const verify = (req = request()) => tokenUtil.verifyToken(req, sinon.stub());

  beforeEach(() => {
    tokenUtil = rewire("@utils/token.util");
    savedFlags = Object.fromEntries(FLAGS.map((f) => [f, constants[f]]));
    FLAGS.forEach((f) => (constants[f] = false));

    accessToken = {
      client_id: "client-1",
      token: TOKEN,
      tier: "Free",
      scopes: [],
      allowed_grids: ["grid-1"],
      allowed_cohorts: ["cohort-1"],
    };
    client = { isActive: true, user_id: "user-1", enforce_origin: false };

    deps = {
      findOneAndUpdate: sinon.stub().returns({ catch: () => {} }),
      updateOne: sinon.stub().returns({ catch: () => {} }),
      getUserPermissions: sinon.stub().resolves(["DEVICE_VIEW"]),
      incrementUsage: sinon.stub(),
      recordKeyCall: sinon.stub(),
      trackAnomaly: sinon.stub().resolves(),
      rateLimits: {
        checkTokenVerifyRateLimit: sinon.stub().resolves(true),
        checkDailyRateLimit: sinon.stub().resolves(true),
        checkWeeklyRateLimit: sinon.stub().resolves(true),
        checkMonthlyRateLimit: sinon.stub().resolves(true),
      },
      redisGetAsync: sinon.stub().resolves(null),
    };

    tokenUtil.__set__("AccessTokenModel", () => ({
      findOne: () => ({ select: sinon.stub().resolves(accessToken) }),
      findOneAndUpdate: deps.findOneAndUpdate,
    }));
    tokenUtil.__set__("ClientModel", () => ({
      findById: () => ({ select: sinon.stub().resolves(client) }),
    }));
    tokenUtil.__set__("UserModel", () => ({ updateOne: deps.updateOne }));
    tokenUtil.__set__("isIPBlacklisted", sinon.stub().resolves(false));
    tokenUtil.__set__("RBACService", {
      getInstance: () => ({ getUserPermissions: deps.getUserPermissions }),
    });
    tokenUtil.__set__("_incrementUsageCounters", deps.incrementUsage);
    tokenUtil.__set__("apiKeyUsageRecorder", { recordKeyCall: deps.recordKeyCall });
    tokenUtil.__set__("_trackBehaviouralAnomaly", deps.trackAnomaly);
    tokenUtil.__set__("redisGetAsync", deps.redisGetAsync);
    for (const [name, stub] of Object.entries(deps.rateLimits)) tokenUtil.__set__(name, stub);
  });

  afterEach(() => {
    Object.assign(constants, savedFlags);
    sinon.restore();
  });

  describe("identity checks", () => {
    it("rejects a request that carries no client IP", async () => {
      const result = await verify(request({ ip: null }));
      expect(result.status).to.equal(httpStatus.UNAUTHORIZED);
    });

    it("accepts the original-IP header when the client-IP header is absent", async () => {
      const result = await verify(request({ ip: null, headers: { "x-client-original-ip": IP } }));
      expect(result.status).to.equal(httpStatus.OK);
    });

    it("rejects a token whose client no longer exists", async () => {
      client = null;
      const result = await verify();
      expect(result.status).to.equal(httpStatus.UNAUTHORIZED);
      expect(result.errors).to.deep.equal({ message: "Unauthorized" });
    });
  });

  describe("a valid token", () => {
    it("returns the token's grid/cohort bindings, the owner's permissions and user id", async () => {
      const result = await verify();
      expect(result).to.include({ success: true, status: httpStatus.OK });
      expect(result.data).to.deep.equal({
        allowed_grids: ["grid-1"],
        allowed_cohorts: ["cohort-1"],
        permissions: ["DEVICE_VIEW"],
        user_id: "user-1",
      });
      expect(deps.getUserPermissions.firstCall.args).to.deep.equal(["user-1", { strict: true }]);
    });

    it("fails closed on permissions: a lookup error yields no permissions, not defaults", async () => {
      deps.getUserPermissions.rejects(new Error("db down"));
      const result = await verify();
      expect(result.status).to.equal(httpStatus.OK);
      expect(result.data.permissions).to.deep.equal([]);
    });

    it("returns empty bindings and a null user id for a client without an owner", async () => {
      client = { isActive: true, enforce_origin: false };
      accessToken = { client_id: "client-1", token: TOKEN, scopes: [] };
      const result = await verify();
      expect(result.data).to.deep.equal({ allowed_grids: [], allowed_cohorts: [], permissions: [], user_id: null });
      expect(deps.getUserPermissions.called).to.equal(false);
      expect(deps.incrementUsage.called).to.equal(false);
      expect(deps.updateOne.called).to.equal(false);
    });

    it("records usage, per-key call details and the owner's activity", async () => {
      await verify(request({ headers: { "x-original-method": "GET" } }));
      expect(deps.incrementUsage.calledOnceWith("user-1")).to.equal(true);
      expect(deps.recordKeyCall.firstCall.args[0]).to.deep.equal({
        clientId: "client-1",
        userId: "user-1",
        uri: "/api/v2/devices/measurements",
        method: "GET",
        ip: IP,
      });
      expect(deps.updateOne.firstCall.args[0]).to.include({ _id: "user-1", verified: true });
    });
  });

  describe("rate limits (each behind its own flag)", () => {
    const cases = [
      ["ENABLE_TOKEN_RATE_LIMITING", "checkTokenVerifyRateLimit", "Hourly"],
      ["ENABLE_DAILY_RATE_LIMITING", "checkDailyRateLimit", "Daily"],
      ["ENABLE_WEEKLY_RATE_LIMITING", "checkWeeklyRateLimit", "Weekly"],
      ["ENABLE_MONTHLY_RATE_LIMITING", "checkMonthlyRateLimit", "Monthly"],
    ];

    it("checks no limits while the flags are off", async () => {
      Object.values(deps.rateLimits).forEach((s) => s.resolves(false));
      const result = await verify();
      expect(result.status).to.equal(httpStatus.OK);
      Object.values(deps.rateLimits).forEach((s) => expect(s.called).to.equal(false));
    });

    for (const [flag, check, period] of cases) {
      describe(period, () => {
        beforeEach(() => (constants[flag] = true));

        it("returns 429 when the limit is exceeded, checked per owner and tier", async () => {
          accessToken.tier = "Standard";
          deps.rateLimits[check].resolves(false);
          const result = await verify();
          expect(result.status).to.equal(httpStatus.TOO_MANY_REQUESTS);
          expect(result.message).to.equal(`${period} request limit reached for Standard tier`);
          expect(deps.rateLimits[check].firstCall.args).to.deep.equal(["user-1", "Standard"]);
        });

        it("lets the request through while within the limit", async () => {
          expect((await verify()).status).to.equal(httpStatus.OK);
        });

        it("fails open when the limit check itself errors", async () => {
          deps.rateLimits[check].rejects(new Error("redis down"));
          expect((await verify()).status).to.equal(httpStatus.OK);
        });
      });
    }

    it("limits by client id when the client has no owner, and defaults the tier to Free", async () => {
      constants.ENABLE_TOKEN_RATE_LIMITING = true;
      client = { isActive: true, enforce_origin: false };
      delete accessToken.tier;
      deps.rateLimits.checkTokenVerifyRateLimit.resolves(false);
      const result = await verify();
      expect(deps.rateLimits.checkTokenVerifyRateLimit.firstCall.args).to.deep.equal(["client-1", "Free"]);
      expect(result.errors.message).to.equal("Upgrade to Standard or Premium for higher API limits");
    });
  });

  describe("error-rate circuit breaker", () => {
    beforeEach(() => (constants.ENABLE_ERROR_RATE_BREAKER = true));

    it("suspends the token and returns 429 once 4xx errors reach the threshold", async () => {
      deps.redisGetAsync.resolves(String(constants.ERROR_RATE_THRESHOLD || 50));
      const result = await verify();
      expect(result.status).to.equal(httpStatus.TOO_MANY_REQUESTS);
      expect(result.message).to.include("Error-rate");
      const [filter, update] = deps.findOneAndUpdate.firstCall.args;
      expect(filter).to.deep.equal({ token: TOKEN });
      expect(update.$set["request_pattern.auto_suspended"]).to.equal(true);
      expect(deps.redisGetAsync.firstCall.args[0]).to.match(/^errcb:[0-9a-f]{64}:\d+$/);
    });

    it("lets the request through below the threshold", async () => {
      deps.redisGetAsync.resolves("1");
      expect((await verify()).status).to.equal(httpStatus.OK);
      expect(deps.findOneAndUpdate.called).to.equal(false);
    });

    it("fails open when the counter can't be read", async () => {
      deps.redisGetAsync.rejects(new Error("redis down"));
      expect((await verify()).status).to.equal(httpStatus.OK);
    });
  });

  describe("scope enforcement", () => {
    it("is skipped while the flag is off, even for scoped tokens", async () => {
      const checkUriScope = sinon.stub().returns({ required: true, granted: false, scope: "x" });
      tokenUtil.__set__("checkUriScope", checkUriScope);
      accessToken.scopes = ["read:devices"];
      expect((await verify()).status).to.equal(httpStatus.OK);
      expect(checkUriScope.called).to.equal(false);
    });

    describe("with the flag on", () => {
      let checkUriScope;
      beforeEach(() => {
        constants.ENABLE_SCOPE_ENFORCEMENT = true;
        checkUriScope = sinon.stub();
        tokenUtil.__set__("checkUriScope", checkUriScope);
        accessToken.scopes = ["read:devices"];
      });

      it("returns 403 when the endpoint needs a scope the token lacks", async () => {
        checkUriScope.returns({ required: true, granted: false, scope: "read:analytics" });
        const result = await verify();
        expect(result.status).to.equal(httpStatus.FORBIDDEN);
        expect(result.errors.message).to.include("read:analytics");
        expect(checkUriScope.firstCall.args).to.deep.equal(["/api/v2/devices/measurements", ["read:devices"]]);
      });

      it("allows a granted scope and endpoints that need none", async () => {
        checkUriScope.returns({ required: true, granted: true, scope: "read:devices" });
        expect((await verify()).status).to.equal(httpStatus.OK);
        checkUriScope.returns({ required: false });
        expect((await verify()).status).to.equal(httpStatus.OK);
      });

      it("always lets legacy tokens without scopes through", async () => {
        accessToken.scopes = [];
        expect((await verify()).status).to.equal(httpStatus.OK);
        expect(checkUriScope.called).to.equal(false);
      });

      it("fails open when the scope check errors", async () => {
        checkUriScope.throws(new Error("bad pattern"));
        expect((await verify()).status).to.equal(httpStatus.OK);
      });
    });
  });

  describe("origin enforcement (opt-in per client)", () => {
    beforeEach(() => {
      client.enforce_origin = true;
      client.allowed_origins = ["https://app.example.org"];
    });

    it("allows a listed Origin header", async () => {
      const result = await verify(request({ headers: { origin: "https://app.example.org" } }));
      expect(result.status).to.equal(httpStatus.OK);
    });

    it("falls back to the Referer's origin", async () => {
      const result = await verify(request({ headers: { referer: "https://app.example.org/dashboard?x=1" } }));
      expect(result.status).to.equal(httpStatus.OK);
    });

    for (const [label, headers] of [
      ["an unlisted origin", { origin: "https://evil.example.com" }],
      ["no Origin or Referer", {}],
      ["an unparseable Referer", { referer: "not a url" }],
    ]) {
      it(`returns 403 ORIGIN_NOT_ALLOWED for ${label}`, async () => {
        const result = await verify(request({ headers }));
        expect(result.status).to.equal(httpStatus.FORBIDDEN);
        expect(result.errors.code).to.equal("ORIGIN_NOT_ALLOWED");
      });
    }

    it("accepts origins listed on the token as well as the client", async () => {
      accessToken.allowed_origins = ["https://partner.example.net"];
      const result = await verify(request({ headers: { origin: "https://partner.example.net" } }));
      expect(result.status).to.equal(httpStatus.OK);
    });

    it("allows any origin when no origins are configured", async () => {
      client.allowed_origins = [];
      const result = await verify(request({ headers: { origin: "https://anything.example" } }));
      expect(result.status).to.equal(httpStatus.OK);
    });

    it("is not applied to clients that haven't opted in", async () => {
      client.enforce_origin = false;
      const result = await verify(request({ headers: { origin: "https://evil.example.com" } }));
      expect(result.status).to.equal(httpStatus.OK);
    });
  });

  describe("access schedule (opt-in per token)", () => {
    // 2026-12-01 is a Tuesday (UTC day 2). rewire copies globals such as Date
    // into the module when it loads, so the faked Date must be handed to the
    // module explicitly after the clock is installed.
    let clock;
    const at = (isoUtc) => {
      if (clock) clock.restore(); // an earlier at() in the same test
      clock = sinon.useFakeTimers({ now: new Date(isoUtc), toFake: ["Date"] });
      tokenUtil.__set__("Date", Date);
    };
    afterEach(() => {
      if (clock) clock.restore();
      clock = undefined;
    });
    const schedule = (allowed_days, start, end) => {
      accessToken.access_schedule = { enabled: true, allowed_days, allowed_hours_utc: { start, end } };
    };

    it("allows a request inside a same-day window", async () => {
      schedule([2], 8, 17);
      at("2026-12-01T12:00:00Z");
      expect((await verify()).status).to.equal(httpStatus.OK);
    });

    it("returns 403 OUTSIDE_ACCESS_SCHEDULE outside the hours", async () => {
      schedule([2], 8, 17);
      at("2026-12-01T18:00:00Z");
      const result = await verify();
      expect(result.status).to.equal(httpStatus.FORBIDDEN);
      expect(result.errors.code).to.equal("OUTSIDE_ACCESS_SCHEDULE");
    });

    it("returns 403 on a day that isn't allowed", async () => {
      schedule([1], 0, 23);
      at("2026-12-01T12:00:00Z");
      expect((await verify()).errors.code).to.equal("OUTSIDE_ACCESS_SCHEDULE");
    });

    it("treats the early hours of an overnight window as the previous day's window", async () => {
      schedule([1], 22, 6); // Monday 22:00 -> Tuesday 06:00
      at("2026-12-01T03:00:00Z"); // Tuesday 03:00
      expect((await verify()).status).to.equal(httpStatus.OK);
      at("2026-11-30T23:00:00Z"); // Monday 23:00
      expect((await verify()).status).to.equal(httpStatus.OK);
    });

    it("rejects the early hours of an overnight window that started on a disallowed day", async () => {
      schedule([2], 22, 6); // Tuesday 22:00 -> Wednesday 06:00
      at("2026-12-01T03:00:00Z"); // Tuesday 03:00 belongs to Monday's window
      expect((await verify()).errors.code).to.equal("OUTSIDE_ACCESS_SCHEDULE");
    });

    it("allows any day when no days are listed, and any hour when hours are unset", async () => {
      accessToken.access_schedule = { enabled: true, allowed_days: [], allowed_hours_utc: {} };
      at("2026-12-01T03:00:00Z");
      expect((await verify()).status).to.equal(httpStatus.OK);
    });

    it("is ignored when the schedule is disabled", async () => {
      accessToken.access_schedule = { enabled: false, allowed_days: [1], allowed_hours_utc: { start: 8, end: 9 } };
      at("2026-12-01T12:00:00Z");
      expect((await verify()).status).to.equal(httpStatus.OK);
    });
  });
});
