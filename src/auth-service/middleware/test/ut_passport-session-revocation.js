require("module-alias/register");

// Prevent the Cloudinary config guard from aborting module load in test env.
process.env.CLOUD_NAME = process.env.CLOUD_NAME || "test-cloud";
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || "test-key";
process.env.CLOUDINARY_API_SECRET =
  process.env.CLOUDINARY_API_SECRET || "test-secret";

const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire");
const constants = require("@config/constants");

describe("passport session revocation", () => {
  const nowSec = () => Math.floor(Date.now() / 1000);
  const REVOKED_AT = new Date(Date.now() - 60 * 1000); // revoked a minute ago
  const BEFORE = Math.floor(REVOKED_AT.getTime() / 1000) - 3600;
  const AFTER = Math.floor(REVOKED_AT.getTime() / 1000) + 1;

  let req, res, next, nextCalled;
  let jwtVerifyStub, createTokenStub, user;
  let passport, HttpError;

  const decodedWith = (iat, exp = nowSec() + 3600) => ({
    _id: "user123",
    iat,
    exp,
  });
  const verifyReturns = (decoded) =>
    jwtVerifyStub.callsFake((token, secret, options, callback) =>
      callback(null, decoded),
    );

  beforeEach(() => {
    req = {
      headers: { authorization: "JWT sometoken" },
      query: {},
      body: {},
      originalUrl: "/api/v2/users/profile",
    };
    res = { set: sinon.stub().returnsThis() };
    nextCalled = new Promise((resolve) => {
      next = sinon.stub().callsFake(resolve);
    });

    HttpError = class MockHttpError extends Error {
      constructor(message, statusCode, errors) {
        super(message);
        this.statusCode = statusCode;
        this.errors = errors;
      }
    };

    jwtVerifyStub = sinon.stub();
    createTokenStub = sinon.stub().resolves("replacement-token");
    user = { _id: "user123", email: "test@example.com" };

    const UserModelStub = sinon.stub().returns({
      findById: sinon.stub().returns({
        lean: sinon.stub().callsFake(async () => user),
      }),
    });
    const loggerStub = {
      warn: sinon.stub(),
      error: sinon.stub(),
      info: sinon.stub(),
    };

    passport = proxyquire("@middleware/passport", {
      "@models/User": UserModelStub,
      "@utils/common": {
        winstonLogger: loggerStub,
        mailer: {},
        stringify: sinon.stub(),
      },
      "@services/atf.service": {
        AbstractTokenFactory: sinon
          .stub()
          .returns({ createToken: createTokenStub }),
      },
      "@utils/user.util": {
        _getEffectiveTokenStrategy: sinon.stub().returns("STANDARD"),
      },
      "@utils/shared": {
        HttpError,
        logObject: sinon.stub(),
        logText: sinon.stub(),
        logElement: sinon.stub(),
        extractErrorsFromRequest: sinon.stub(),
      },
      log4js: { getLogger: sinon.stub().returns(loggerStub) },
      jsonwebtoken: {
        verify: jwtVerifyStub,
        sign: sinon.stub(),
        "@noCallThru": true,
      },
    });
  });

  afterEach(() => sinon.restore());

  describe("enhancedJWTAuth", () => {
    it("accepts tokens of users who never revoked their sessions", async () => {
      verifyReturns(decodedWith(BEFORE));
      passport.enhancedJWTAuth(req, res, next);
      await nextCalled;

      expect(next.firstCall.args[0]).to.be.undefined;
      expect(req.user._id).to.equal("user123");
    });

    it("rejects a token issued before the revocation", async () => {
      user.sessionsRevokedAt = REVOKED_AT;
      verifyReturns(decodedWith(BEFORE));
      passport.enhancedJWTAuth(req, res, next);
      await nextCalled;

      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(HttpError);
      expect(err.statusCode).to.equal(401);
      expect(err.errors.message).to.include("revoked");
      expect(req.user).to.be.undefined;
    });

    it("accepts a token issued after the revocation", async () => {
      user.sessionsRevokedAt = REVOKED_AT;
      verifyReturns(decodedWith(AFTER));
      passport.enhancedJWTAuth(req, res, next);
      await nextCalled;

      expect(next.firstCall.args[0]).to.be.undefined;
    });

    it("rejects a token without an issue time once sessions are revoked", async () => {
      user.sessionsRevokedAt = REVOKED_AT;
      verifyReturns(decodedWith(undefined));
      passport.enhancedJWTAuth(req, res, next);
      await nextCalled;

      expect(next.firstCall.args[0]).to.be.instanceOf(HttpError);
    });

    it("does not hand a replacement token to a revoked token near expiry", async () => {
      user.sessionsRevokedAt = REVOKED_AT;
      const REFRESH_WINDOW = constants.JWT_REFRESH_WINDOW_SECONDS || 900;
      verifyReturns(decodedWith(BEFORE, nowSec() + REFRESH_WINDOW - 60));
      passport.enhancedJWTAuth(req, res, next);
      await nextCalled;

      expect(createTokenStub.called).to.be.false;
      expect(res.set.calledWith("X-Access-Token")).to.be.false;
      expect(next.firstCall.args[0]).to.be.instanceOf(HttpError);
    });
  });

  describe("refreshTokenAuth", () => {
    it("rejects refreshing a token issued before the revocation", async () => {
      user.sessionsRevokedAt = REVOKED_AT;
      // Long expired but within the refresh window
      verifyReturns(decodedWith(BEFORE, nowSec() - 3600));
      passport.refreshTokenAuth(req, res, next);
      await nextCalled;

      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(HttpError);
      expect(err.errors.message).to.include("revoked");
    });

    it("still refreshes tokens of users who never revoked", async () => {
      verifyReturns(decodedWith(BEFORE, nowSec() - 3600));
      passport.refreshTokenAuth(req, res, next);
      await nextCalled;

      expect(next.firstCall.args[0]).to.be.undefined;
      expect(req.user._id).to.equal("user123");
    });
  });

  describe("optionalJWTAuth", () => {
    it("treats a revoked token as anonymous", async () => {
      user.sessionsRevokedAt = REVOKED_AT;
      verifyReturns(decodedWith(BEFORE));
      passport.optionalJWTAuth(req, res, next);
      await nextCalled;

      expect(next.firstCall.args[0]).to.be.undefined;
      expect(req.user).to.be.undefined;
    });

    it("still attaches the user for a valid token", async () => {
      user.sessionsRevokedAt = REVOKED_AT;
      verifyReturns(decodedWith(AFTER));
      passport.optionalJWTAuth(req, res, next);
      await nextCalled;

      expect(req.user._id).to.equal("user123");
    });
  });
});
