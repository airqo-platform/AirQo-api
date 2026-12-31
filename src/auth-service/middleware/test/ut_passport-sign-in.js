require("module-alias/register");

// Prevent the Cloudinary config guard from aborting module load in test env.
process.env.CLOUD_NAME = process.env.CLOUD_NAME || "test-cloud";
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || "test-key";
process.env.CLOUDINARY_API_SECRET =
  process.env.CLOUDINARY_API_SECRET || "test-secret";

const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire");
const jwt = require("jsonwebtoken");
const { Passport, Strategy } = require("passport");
const constants = require("@config/constants");
const { HttpError } = require("@utils/shared");

const NEXUS = "https://nexus.example.com";
const VERTEX = "https://vertex.example.com";
const FAILURE_PAGE = `${NEXUS}/user/login`;
const SECRET = "test-only-secret";
const HOUR = 3600;
const DAY = 24 * HOUR;

// These tests run the real passport library and real JWTs. Only the database,
// the emails and the logs are replaced.
describe("passport sign-in", () => {
  let middleware, passport, user, conflictUser, userModel, userUtil, logger;
  let configureStrategies, req, res;

  const nowSec = () => Math.floor(Date.now() / 1000);

  // Answers both `await query` and `await query.exec()`.
  const query = (value) => {
    const promise = Promise.resolve().then(value);
    promise.exec = () => promise;
    promise.lean = () => promise;
    return promise;
  };

  const load = (overrides = {}) => {
    passport = new Passport();
    middleware = proxyquire("@middleware/passport", {
      passport,
      "@models/User": sinon.stub().returns(userModel),
      "@models/Permission": sinon.stub().returns({
        find: () => ({ select: () => ({ lean: async () => [{ _id: "p1" }] }) }),
      }),
      "@utils/user.util": userUtil,
      "@utils/common": {
        winstonLogger: { info: sinon.stub() },
        mailer: {},
        stringify: JSON.stringify,
      },
      "@config/passport-strategies": { configureStrategies },
      "@config/constants": {
        ...constants,
        JWT_SECRET: SECRET,
        JWT_REFRESH_MAX_AGE_SECONDS: 7 * DAY,
        JWT_GRACE_PERIOD_SECONDS: 300,
        DEFAULT_TENANT: "airqo",
        NEXUS_BASE_URL: NEXUS,
        VERTEX_BASE_URL: VERTEX,
        ALLOWED_REDIRECT_ORIGINS: "not a url",
        ALLOWED_CUSTOM_SCHEME_PREFIXES: "vertex://",
        OAUTH_COOKIE_DOMAIN: ".example.com",
        GMAIL_VERIFICATION_FAILURE_REDIRECT: FAILURE_PAGE,
        ...overrides,
      },
      log4js: { getLogger: () => logger },
    });
  };

  // Runs middleware one after the other, like an Express route: they share one
  // next(), and the first error or answer ends it.
  const run = (...handlers) =>
    new Promise((resolve) => {
      const answer = (name) => (value) => {
        resolve({ [name]: value });
        return res;
      };
      res.redirect = sinon.stub().callsFake(answer("redirect"));
      res.json = sinon.stub().callsFake(answer("json"));
      const next = (error) => {
        const handler = handlers.shift();
        if (error || !handler) return resolve({ next: true, error });
        return handler(req, res, next);
      };
      next();
    });

  beforeEach(() => {
    logger = { info: sinon.stub(), warn: sinon.stub(), error: sinon.stub() };
    conflictUser = null;
    user = {
      _id: "user1",
      email: "jane@example.com",
      userName: "jane",
      password: "a-hash",
      verified: true,
      authenticateUser: (password) => password === "right",
    };
    userModel = {
      findOne: sinon
        .stub()
        .callsFake((filter) => query(() => (filter._id ? conflictUser : user))),
      findById: sinon.stub().callsFake(() => query(() => user)),
      findByIdAndUpdate: sinon.stub().resolves(),
      findOneAndUpdate: sinon.stub().resolves(),
    };
    userUtil = {
      _handleVerification: sinon.stub().returns({ shouldProceed: true }),
      _constructLoginUpdate: sinon.stub().returns({ $set: { a: 1 } }),
      verificationReminder: sinon.stub().resolves(),
      mobileVerificationReminder: sinon.stub().resolves(),
      ensureDefaultAirqoRole: sinon.stub().resolves(),
    };
    configureStrategies = sinon.stub();
    req = { headers: {}, query: {}, params: {}, cookies: {}, body: {} };
    res = {
      set: sinon.stub(),
      cookie: sinon.stub(),
      clearCookie: sinon.stub(),
      status: sinon.stub().returnsThis(),
    };
    load();
  });

  afterEach(() => sinon.restore());

  describe("with a password", () => {
    const signIn = (userName, password = "right") => {
      req.body = { userName, password };
      return run(middleware.setLocalAuth, middleware.authLocal);
    };

    [
      ["an email", "jane@example.com", { email: "jane@example.com" }],
      ["a username", "jane", { userName: "jane" }],
    ].forEach(([kind, userName, filter]) => {
      describe(`and ${kind}`, () => {
        it("signs the user in and records the login", async () => {
          const { error } = await signIn(` ${userName} `);

          expect(error).to.equal(undefined);
          expect(req.user).to.equal(user);
          expect(req.auth.success).to.equal(true);
          expect(userModel.findOne.firstCall.args[0]).to.deep.equal(filter);
          expect(userModel.findOneAndUpdate.firstCall.args[0]).to.deep.equal({
            _id: "user1",
          });
          expect(userUtil.ensureDefaultAirqoRole.calledOnce).to.equal(true);
        });

        it("answers the same for a wrong password and an unknown account", async () => {
          const wrong = await signIn(userName, "wrong");
          user = null;
          const unknown = await signIn(userName);

          [wrong, unknown].forEach(({ error }) => {
            expect(error).to.be.instanceOf(HttpError);
            expect(error.statusCode).to.equal(400);
            expect(error.message).to.equal("incorrect username or password");
          });
          expect(req.user).to.equal(undefined);
          expect(userModel.findOneAndUpdate.called).to.equal(false);
        });

        [
          ["requiresV3Reminder", "verificationReminder"],
          ["requiresV4Reminder", "mobileVerificationReminder"],
        ].forEach(([flag, reminder]) => {
          it(`refuses an unverified account and calls ${reminder}`, async () => {
            userUtil._handleVerification.returns({
              shouldProceed: false,
              [flag]: true,
              errorCode: "EMAIL_NOT_VERIFIED",
              message: "Account not verified",
            });

            const { error } = await signIn(userName);

            expect(error.statusCode).to.equal(403);
            expect(error.errorCode).to.equal("EMAIL_NOT_VERIFIED");
            expect(userUtil[reminder].firstCall.args[0]).to.deep.equal({
              tenant: "airqo",
              email: "jane@example.com",
            });
            expect(req.user).to.equal(undefined);
          });
        });

        it("still refuses an unverified account when the reminder fails", async () => {
          userUtil._handleVerification.returns({
            shouldProceed: false,
            requiresV3Reminder: true,
            message: "Account not verified",
          });
          userUtil.verificationReminder.rejects(new Error("no email"));

          const { error } = await signIn(userName);

          expect(error.statusCode).to.equal(403);
          expect(req.user).to.equal(undefined);
        });

        it("marks only older account types as verified", async () => {
          const autoVerify = async (fields) => {
            Object.assign(user, { analyticsVersion: undefined }, fields);
            await signIn(userName);
            return userUtil._constructLoginUpdate.lastCall.args[2].autoVerify;
          };

          expect(await autoVerify({ verified: false })).to.equal(true);
          expect(await autoVerify({ verified: true })).to.equal(false);
          expect(
            await autoVerify({ verified: false, analyticsVersion: 3 }),
          ).to.equal(false);
          expect(
            await autoVerify({ verified: false, analyticsVersion: 4 }),
          ).to.equal(false);
        });

        it("saves a mixed-case email in lower case", async () => {
          user.email = "Jane@Example.com";

          await signIn(userName);

          expect(
            userModel.findByIdAndUpdate.calledWith("user1", {
              email: "jane@example.com",
            }),
          ).to.equal(true);
        });

        it("leaves a mixed-case email alone when another account has it", async () => {
          user.email = "Jane@Example.com";
          conflictUser = { _id: "user2" };

          const { error } = await signIn(userName);

          expect(error).to.equal(undefined);
          expect(
            userModel.findByIdAndUpdate.calledWith("user1", {
              email: "jane@example.com",
            }),
          ).to.equal(false);
        });

        it("signs the user in even if the login can't be recorded", async () => {
          userModel.findOneAndUpdate.rejects(new Error("write failed"));

          const { error } = await signIn(userName);

          expect(error).to.equal(undefined);
          expect(req.user).to.equal(user);
        });

        it("returns a 500 and no user when the database fails", async () => {
          userModel.findOne.callsFake(() =>
            query(() => {
              throw new Error("database down");
            }),
          );

          const { error } = await signIn(userName);

          expect(error.statusCode).to.equal(500);
          expect(req.auth.success).to.equal(false);
          expect(req.user).to.equal(undefined);
        });
      });
    });

    [undefined, "", "   ", { $ne: null }, 5].forEach((userName) => {
      it(`refuses ${JSON.stringify(userName)} as the username`, async () => {
        const { error } = await signIn(userName);

        expect(error.statusCode).to.equal(400);
        expect(userModel.findOne.called).to.equal(false);
      });
    });
  });

  describe("with Google or another provider", () => {
    // A provider that is registered and ends the way `finish` says.
    const register = (name, finish) => {
      const strategy = new Strategy();
      strategy.name = name;
      strategy.authenticate = function (...args) {
        finish.apply(this, args);
      };
      passport.use(strategy);
    };
    const failWith = (fields) =>
      function () {
        this.error(Object.assign(new Error("provider secret"), fields));
      };

    describe("setOAuthProvider", () => {
      it("refuses a provider that isn't supported", async () => {
        req.params.provider = "myspace";

        const { error } = await run(middleware.setOAuthProvider);

        expect(error.statusCode).to.equal(400);
        expect(error.message).to.include("Unsupported OAuth provider");
        expect(configureStrategies.called).to.equal(false);
      });

      it("refuses a provider without credentials", async () => {
        req.params.provider = "github";

        const { error } = await run(middleware.setOAuthProvider);

        expect(error.statusCode).to.equal(400);
        expect(error.message).to.include("not configured");
      });

      it("remembers the tenant and an allowed return address", async () => {
        register("github", () => {});
        req.params.provider = "GitHub";
        req.session = { oauthRedirectAfter: "https://old.example.com" };
        req.query = { tenant: "kcca", redirect_after: `${VERTEX}/home` };

        const { error } = await run(middleware.setOAuthProvider);

        expect(error).to.equal(undefined);
        expect(req.oauthProvider).to.equal("github");
        expect(req.session.oauthTenant).to.equal("kcca");
        expect(req.session.oauthRedirectAfter).to.equal(`${VERTEX}/home`);
        const [name, value, options] = res.cookie.firstCall.args;
        expect([name, value]).to.deep.equal([
          "_oauth_redirect_after",
          `${VERTEX}/home`,
        ]);
        expect(options).to.include({ httpOnly: true, domain: ".example.com" });
      });

      [
        "https://evil.example.org",
        `${NEXUS}.evil.example.org`,
        `https://nexus.example.com@evil.example.org`,
        "javascript:alert(1)",
        "not a url",
      ].forEach((address) => {
        it(`ignores ${address} as the return address`, async () => {
          register("github", () => {});
          req.params.provider = "github";
          req.session = {};
          req.query = { redirect_after: address };

          const { error } = await run(middleware.setOAuthProvider);

          expect(error).to.equal(undefined);
          expect(res.cookie.called).to.equal(false);
          expect(req.session.oauthRedirectAfter).to.equal(undefined);
        });
      });

      it("refuses an unknown response mode", async () => {
        register("github", () => {});
        req.params.provider = "github";
        req.query = { response_mode: "token" };

        const { error } = await run(middleware.setOAuthProvider);

        expect(error.statusCode).to.equal(400);
      });

      it("returns a 500 when the providers can't be set up", async () => {
        configureStrategies.throws(new Error("bad settings"));

        const provider = await run(middleware.setOAuthProvider);
        const google = await run(middleware.setGoogleAuth);

        expect(provider.error.statusCode).to.equal(500);
        expect(google.error.statusCode).to.equal(500);
      });
    });

    describe("authOAuth", () => {
      const optionsFor = async (provider) => {
        let options;
        register(provider, function (_req, given) {
          options = given;
          this.pass();
        });
        req.params.provider = provider;
        await run(middleware.authOAuth);
        return options;
      };

      it("asks each provider for the email and basic profile", async () => {
        expect((await optionsFor("github")).scope).to.deep.equal(["user:email"]);
        expect((await optionsFor("linkedin")).scope).to.include("email");
        expect((await optionsFor("microsoft")).scope).to.deep.equal([
          "user.read",
        ]);
        const google = await optionsFor("google");
        expect(google.scope).to.deep.equal(["profile", "email"]);
        expect(google.prompt).to.equal("select_account");
      });

      it("sends no scope to Twitter, which doesn't accept one", async () => {
        expect(await optionsFor("twitter")).to.not.have.property("scope");
      });
    });

    [
      ["authOAuthCallback", "github"],
      ["authGoogleCallback", "google"],
    ].forEach(([callback, provider]) => {
      describe(callback, () => {
        beforeEach(() => {
          req.params.provider = provider;
        });

        it("signs the user in", async () => {
          register(provider, function () {
            this.success(user);
          });

          const result = await run(middleware[callback]);

          expect(result.error).to.equal(undefined);
          expect(req.user).to.equal(user);
        });

        it("goes back to the login page of the app that started it", async () => {
          register(provider, function () {
            this.fail();
          });
          const pageFor = async (address) => {
            req.cookies = address ? { _oauth_redirect_after: address } : {};
            return (await run(middleware[callback])).redirect;
          };
          const failed = `${FAILURE_PAGE}?error=oauth_failed`;

          expect(await pageFor()).to.equal(failed);
          expect(await pageFor(`${NEXUS}/home`)).to.equal(failed);
          expect(await pageFor("vertex://login")).to.equal(failed);
          expect(await pageFor("https://evil.example.org/x")).to.equal(failed);
          expect(await pageFor(`${VERTEX}/home`)).to.equal(
            `${VERTEX}/login?error=oauth_failed`,
          );
        });

        it("redirects on a provider error without logging its message", async () => {
          register(provider, failWith({ name: "InternalOAuthError" }));

          const { redirect } = await run(middleware[callback]);

          expect(redirect).to.equal(`${FAILURE_PAGE}?error=oauth_failed`);
          expect(logger.error.calledOnce).to.equal(true);
          expect(JSON.stringify(logger.error.args)).to.not.include(
            "provider secret",
          );
          expect(req.user).to.equal(undefined);
        });
      });
    });

    it("passes other Google errors on", async () => {
      register("google", failWith({}));

      const { error } = await run(middleware.authGoogleCallback);

      expect(error.message).to.equal("provider secret");
    });

    it("falls back to the home page when no failure page is set", async () => {
      load({ GMAIL_VERIFICATION_FAILURE_REDIRECT: undefined });
      register("google", failWith({ name: "InternalOAuthError" }));

      const { redirect } = await run(middleware.authGoogleCallback);

      expect(redirect).to.equal("/?error=oauth_failed");
    });

    it("keeps an existing query string on the failure page", async () => {
      load({ GMAIL_VERIFICATION_FAILURE_REDIRECT: `${FAILURE_PAGE}?from=a` });
      register("github", failWith({}));
      req.params.provider = "github";

      const { redirect } = await run(middleware.authOAuthCallback);

      expect(redirect).to.equal(`${FAILURE_PAGE}?from=a&error=oauth_failed`);
    });

    // logger.error is forwarded to Slack, so what users cause is only a warning.
    [
      ["warn", "a refused consent", { name: "AuthorizationError" }],
      [
        "warn",
        "a code that was already used",
        { name: "TokenError", code: "invalid_grant" },
      ],
      [
        "error",
        "a lost session",
        { message: "Failed to find request token in session" },
      ],
      ["error", "any other error", {}],
    ].forEach(([level, reason, fields]) => {
      it(`redirects on ${reason} and logs it as ${level}`, async () => {
        register("twitter", failWith(fields));
        req.params.provider = "twitter";

        const { redirect } = await run(middleware.authOAuthCallback);

        expect(redirect).to.equal(`${FAILURE_PAGE}?error=oauth_failed`);
        expect(logger[level].calledOnce).to.equal(true);
        expect(logger[level === "warn" ? "error" : "warn"].called).to.equal(
          false,
        );
      });
    });
  });

  describe("as a guest", () => {
    const enter = (authorization) => {
      req.headers.authorization = authorization;
      return run(middleware.authGuest);
    };

    it("accepts the token that setGuestToken gives", async () => {
      const { json } = await run(middleware.setGuestToken);
      const { next } = await enter(json.token);

      expect(next).to.equal(true);
      expect(req.user).to.include({ guest: true, role: "guest" });
    });

    it("refuses a missing, forged or other token", async () => {
      const tokens = [
        undefined,
        "nonsense",
        jwt.sign({ role: "guest" }, "another-secret"),
        jwt.sign({ role: "admin" }, SECRET),
      ];
      for (const token of tokens) {
        const { json } = await enter(token);
        expect(json).to.deep.equal({ message: "Unauthorized" });
        expect(res.status.lastCall.args[0]).to.equal(401);
      }
      expect(req.user).to.equal(undefined);
    });
  });

  describe("refreshTokenAuth", () => {
    const refresh = (payload, secret = SECRET, options) => {
      req.headers.authorization = `JWT ${jwt.sign(payload, secret, options)}`;
      return run(middleware.refreshTokenAuth);
    };

    it("accepts a token that expired within the refresh window", async () => {
      const { error } = await refresh({ _id: "user1", exp: nowSec() - 6 * DAY });

      expect(error).to.equal(undefined);
      expect(req.user.email).to.equal("jane@example.com");
    });

    it("refuses tokens it can't trust", async () => {
      const valid = nowSec() + HOUR;
      const refused = {
        "expired beyond the refresh window": await refresh({
          _id: "user1",
          exp: nowSec() - 8 * DAY,
        }),
        "missing expiry claim": await refresh({ _id: "user1" }),
        "missing user identifier": await refresh({ exp: valid }),
        "invalid signature": await refresh({ _id: "user1", exp: valid }, "x"),
        "invalid algorithm": await refresh(
          { _id: "user1", exp: valid },
          SECRET,
          { algorithm: "HS512" },
        ),
      };

      Object.entries(refused).forEach(([reason, { error }]) => {
        expect(error.statusCode, reason).to.equal(401);
        expect(JSON.stringify(error.errors)).to.include(reason);
      });
      expect(req.user).to.equal(undefined);
    });

    it("refuses a missing header or another scheme", async () => {
      const missing = await run(middleware.refreshTokenAuth);
      req.headers.authorization = "Bearer abc";
      const bearer = await run(middleware.refreshTokenAuth);

      expect(missing.error.statusCode).to.equal(401);
      expect(bearer.error.statusCode).to.equal(401);
    });

    it("refuses a user who no longer exists", async () => {
      user = null;

      const { error } = await refresh({ _id: "user1", exp: nowSec() + HOUR });

      expect(error.statusCode).to.equal(401);
    });

    it("returns a 500 without details when the database fails", async () => {
      userModel.findById.throws(new Error("database down"));

      const { error } = await refresh({ _id: "user1", exp: nowSec() + HOUR });

      expect(error.statusCode).to.equal(500);
      expect(JSON.stringify(error.errors)).to.not.include("database down");
    });
  });

  describe("optionalJWTAuth", () => {
    const visit = (authorization) => {
      req.headers.authorization = authorization;
      return run(middleware.optionalJWTAuth);
    };
    const token = (exp, secret = SECRET) =>
      `JWT ${jwt.sign({ _id: "user1", exp }, secret)}`;

    it("lets a request with an unusable token through as anonymous", async () => {
      const unusable = [
        undefined,
        "Bearer abc",
        "JWT nonsense",
        token(nowSec() + HOUR, "another-secret"),
        token(nowSec() - HOUR),
      ];
      for (const header of unusable) {
        const { next, error } = await visit(header);
        expect(next).to.equal(true);
        expect(error).to.equal(undefined);
        expect(req.user).to.equal(undefined);
      }
    });

    it("stays anonymous when the user can't be read", async () => {
      userModel.findById.throws(new Error("database down"));

      const { error } = await visit(token(nowSec() + HOUR));

      expect(error).to.equal(undefined);
      expect(req.user).to.equal(undefined);
    });

    it("refuses a login token on endpoints that need an API token", async () => {
      req.headers["x-original-uri"] = "/api/v2/devices/readings/map?a=1";

      const { error } = await visit(token(nowSec() + HOUR));

      expect(error.statusCode).to.equal(401);
      expect(JSON.stringify(error.errors)).to.include("query token");
    });
  });

  describe("matchesRoute", () => {
    it("matches whole path parts only", () => {
      const matches = (uri) =>
        middleware.matchesRoute(uri, ["/api/v2/devices/events"]);

      expect(matches("/api/v2/devices/events")).to.equal(true);
      expect(matches("/api/v2/devices/events?a=1")).to.equal(true);
      expect(matches("/api/v2/devices/events/recent")).to.equal(true);
      expect(matches("/api/v2/devices/events-summary")).to.equal(false);
      expect(matches("/api/v2/devices")).to.equal(false);
      expect(matches(undefined)).to.equal(false);
    });
  });
});
