require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire").noCallThru();
const constants = require("@config/constants");

describe("Middleware: signup-protection", () => {
  let recordSignupEvent;
  let mod, rateLimiter, captcha, resolveTxt, saved, logs;

  const req = (body = {}) => ({
    body,
    headers: { "x-client-ip": "203.0.113.5" },
    route: { path: "/register" },
    originalUrl: "/api/v2/users/register?x=1",
  });

  beforeEach(() => {
    saved = {
      mode: constants.SIGNUP_PROTECTION_MODE,
      required: constants.SIGNUP_CAPTCHA_REQUIRED,
      risky: constants.SIGNUP_RISKY_EMAIL_DOMAINS,
    };
    constants.SIGNUP_PROTECTION_MODE = "monitor";
    constants.SIGNUP_CAPTCHA_REQUIRED = false;
    constants.SIGNUP_RISKY_EMAIL_DOMAINS = [];
    rateLimiter = {
      ...require("@middleware/rate-limiter"),
      signup: sinon.stub().callsFake((q, s, n) => n()),
    };
    recordSignupEvent = sinon.stub().resolves();
    captcha = { verify: sinon.stub().callsFake((q, s, n) => n()) };
    resolveTxt = sinon.stub().rejects(new Error("ENODATA"));
    logs = [];
    sinon.stub(console, "log").callsFake((line) => logs.push(line));
    mod = proxyquire("@middleware/signup-protection", {
      "@middleware/rate-limiter": rateLimiter,
      "@middleware/captcha": captcha,
      "@utils/common/signup-tally.util": { recordSignupEvent },
      dns: { promises: { resolveTxt } },
    });
  });

  afterEach(() => {
    constants.SIGNUP_PROTECTION_MODE = saved.mode;
    constants.SIGNUP_CAPTCHA_REQUIRED = saved.required;
    constants.SIGNUP_RISKY_EMAIL_DOMAINS = saved.risky;
    sinon.restore();
  });

  const events = () =>
    logs
      .filter((l) => typeof l === "string" && l.includes("signup-protection"))
      .map((l) => JSON.parse(l));

  describe("mode off", () => {
    it("skips every check", async () => {
      constants.SIGNUP_PROTECTION_MODE = "off";
      for (const mw of mod.signupProtection) {
        const next = sinon.spy();
        mw(req({ captchaToken: "t", email: "a@mailinator.com" }), {}, next);
        expect(next.calledOnceWithExactly()).to.equal(true);
      }
      await new Promise((r) => setImmediate(r));
      expect(rateLimiter.signup.called).to.equal(false);
      expect(captcha.verify.called).to.equal(false);
      expect(events()).to.have.length(0);
    });
  });

  describe("signupRateLimit", () => {
    it("delegates to the sign-up limiter when not off", () => {
      const next = sinon.spy();
      mod.signupRateLimit(req(), { once: sinon.spy() }, next);
      expect(rateLimiter.signup.calledOnce).to.equal(true);
      expect(next.calledOnce).to.equal(true);
    });
  });

  describe("signupCaptcha in monitor mode", () => {
    it("lets a sign-up without a token through and records it", () => {
      const next = sinon.spy();
      mod.signupCaptcha(req(), {}, next);
      expect(next.calledOnceWithExactly()).to.equal(true);
      expect(captcha.verify.called).to.equal(false);
      expect(events()[0]).to.include({
        event: "captcha_missing",
        path: "/api/v2/users/register",
      });
    });

    it("does not block a failed token, only records it", () => {
      captcha.verify.callsFake((q, s, n) =>
        n(Object.assign(new Error("bad captcha"), { statusCode: 400 }))
      );
      const next = sinon.spy();
      mod.signupCaptcha(req({ captchaToken: "bad" }), {}, next);
      expect(next.calledOnceWithExactly()).to.equal(true);
      expect(events()[0].event).to.equal("captcha_failed");
    });

    it("records a timeout as captcha_error and continues exactly once", () => {
      captcha.verify.callsFake((q, s, n) => {
        const err = Object.assign(new Error("timeout"), { statusCode: 500 });
        n(err);
        n(err);
      });
      const next = sinon.spy();
      mod.signupCaptcha(req({ captchaToken: "slow" }), {}, next);
      expect(next.calledOnceWithExactly()).to.equal(true);
      expect(events().map((e) => e.event)).to.deep.equal(["captcha_error"]);
    });

    it("records a passing token", () => {
      const next = sinon.spy();
      mod.signupCaptcha(req({ captchaToken: "good" }), {}, next);
      expect(next.calledOnceWithExactly()).to.equal(true);
      expect(events()[0].event).to.equal("captcha_passed");
    });
  });

  describe("signupCaptcha in enforce mode", () => {
    beforeEach(() => {
      constants.SIGNUP_PROTECTION_MODE = "enforce";
    });

    it("verifies a token that is sent, passing its error on", () => {
      const err = new Error("bad captcha");
      captcha.verify.callsFake((q, s, n) => n(err));
      const next = sinon.spy();
      mod.signupCaptcha(req({ captchaToken: "bad" }), {}, next);
      expect(next.calledOnceWithExactly(err)).to.equal(true);
    });

    it("allows a missing token unless captcha is required", () => {
      const next = sinon.spy();
      mod.signupCaptcha(req(), {}, next);
      expect(next.calledOnceWithExactly()).to.equal(true);
      expect(captcha.verify.called).to.equal(false);
    });

    it("sends a missing token to verification when captcha is required", () => {
      constants.SIGNUP_CAPTCHA_REQUIRED = true;
      const next = sinon.spy();
      mod.signupCaptcha(req(), {}, next);
      expect(captcha.verify.calledOnce).to.equal(true);
    });
  });

  describe("email risk", () => {
    it("extracts the domain from an email", () => {
      expect(mod.emailDomainOf("Jane.Doe@Example.COM ")).to.equal("example.com");
      expect(mod.emailDomainOf("no-at-sign")).to.equal("");
      expect(mod.emailDomainOf(undefined)).to.equal("");
    });

    it("flags listed and configured domains", async () => {
      constants.SIGNUP_RISKY_EMAIL_DOMAINS = ["bad.example"];
      expect(await mod.emailRiskReasons("mailinator.com")).to.deep.equal([
        "listed_domain",
      ]);
      expect(await mod.emailRiskReasons("bad.example")).to.deep.equal([
        "listed_domain",
      ]);
      expect(await mod.emailRiskReasons("gmail.com")).to.deep.equal([]);
    });

    it("flags receive-only domains (SPF v=spf1 -all)", async () => {
      resolveTxt.resolves([["v=spf1 -all"], ["other=1"]]);
      expect(await mod.emailRiskReasons("inbox.example")).to.deep.equal([
        "receive_only_domain",
      ]);
      resolveTxt.resolves([["v=spf1 include:_spf.google.com ~all"]]);
      expect(await mod.emailRiskReasons("sends.example")).to.deep.equal([]);
    });

    it("continues the sign-up immediately and flags afterwards", async () => {
      resolveTxt.resolves([["v=spf1 -all"]]);
      const next = sinon.spy();
      mod.signupEmailRisk(req({ email: "bot@inbox.example" }), {}, next);
      expect(next.calledOnceWithExactly()).to.equal(true);
      await new Promise((r) => setTimeout(r, 10));
      const flagged = events().find((e) => e.event === "risky_email_domain");
      expect(flagged).to.deep.include({
        domain: "inbox.example",
        reasons: ["receive_only_domain"],
      });
      expect(JSON.stringify(flagged)).to.not.include("bot@");
    });
  });
});

describe("Rate limiter: sign-up limiter monitor mode", () => {
  const express = require("express");
  const request = require("supertest");
  let savedMode, savedBypass;

  beforeEach(() => {
    savedMode = constants.SIGNUP_PROTECTION_MODE;
    savedBypass = constants.BYPASS_RATE_LIMIT;
    constants.BYPASS_RATE_LIMIT = false;
    sinon.stub(console, "log");
  });

  afterEach(() => {
    constants.SIGNUP_PROTECTION_MODE = savedMode;
    constants.BYPASS_RATE_LIMIT = savedBypass;
    sinon.restore();
  });

  const app = () => {
    const rateLimiter = require("@middleware/rate-limiter");
    const a = express();
    a.post("/signup", rateLimiter.signup, (req, res) => res.sendStatus(201));
    return a;
  };

  const burst = async (a, agent, count, ip) => {
    const statuses = [];
    for (let i = 0; i < count; i++) {
      // A documentation-range client IP, so a local whitelist can't skip it.
      const res = await request(a)
        .post("/signup")
        .set("User-Agent", agent)
        .set("x-client-ip", ip);
      statuses.push(res.status);
    }
    return statuses;
  };

  it("lets over-limit sign-ups through in monitor mode", async () => {
    constants.SIGNUP_PROTECTION_MODE = "monitor";
    const statuses = await burst(
      app(),
      `monitor-${Date.now()}`,
      constants.SIGNUP_RATE_LIMIT_MAX + 2,
      "203.0.113.7"
    );
    expect(statuses.every((s) => s === 201)).to.equal(true);
  });

  it("counts by client IP, so rotating the User-Agent doesn't reset it", async () => {
    constants.SIGNUP_PROTECTION_MODE = "enforce";
    const a = app();
    const ip = "203.0.113.42";
    const statuses = [];
    for (let i = 0; i <= constants.SIGNUP_RATE_LIMIT_MAX; i++) {
      const res = await request(a)
        .post("/signup")
        .set("User-Agent", `rotating-${Date.now()}-${i}`)
        .set("x-client-ip", ip);
      statuses.push(res.status);
    }
    expect(statuses[statuses.length - 1]).to.equal(429);
  });

  it("returns 429 past the limit in enforce mode", async () => {
    constants.SIGNUP_PROTECTION_MODE = "enforce";
    const statuses = await burst(
      app(),
      `enforce-${Date.now()}`,
      constants.SIGNUP_RATE_LIMIT_MAX + 1,
      "203.0.113.8"
    );
    expect(statuses.slice(0, -1).every((s) => s === 201)).to.equal(true);
    expect(statuses[statuses.length - 1]).to.equal(429);
  });
});

describe("Rate limiter: IP whitelist matching", () => {
  let saved;
  const { isWhitelistedIp } = require("@middleware/rate-limiter");

  beforeEach(() => {
    saved = constants.RATE_LIMIT_WHITELIST;
    constants.RATE_LIMIT_WHITELIST = "34.78.78.202, 10.240.0.0/24,127.0.0.1";
  });

  afterEach(() => {
    constants.RATE_LIMIT_WHITELIST = saved;
  });

  it("matches exact IPs and IPs inside CIDR ranges", () => {
    expect(isWhitelistedIp("34.78.78.202")).to.equal(true);
    expect(isWhitelistedIp("10.240.0.17")).to.equal(true);
    expect(isWhitelistedIp("::ffff:127.0.0.1")).to.equal(true);
  });

  it("does not match IPs that are only substrings of an entry", () => {
    expect(isWhitelistedIp("4.78.78.20")).to.equal(false);
    expect(isWhitelistedIp("7.0.0.1")).to.equal(false);
    expect(isWhitelistedIp("10.240.1.1")).to.equal(false);
  });

  it("handles a missing whitelist, an array form and empty IPs", () => {
    constants.RATE_LIMIT_WHITELIST = undefined;
    expect(isWhitelistedIp("127.0.0.1")).to.equal(false);
    constants.RATE_LIMIT_WHITELIST = ["203.0.113.0/28"];
    expect(isWhitelistedIp("203.0.113.5")).to.equal(true);
    expect(isWhitelistedIp(undefined)).to.equal(false);
  });
});
