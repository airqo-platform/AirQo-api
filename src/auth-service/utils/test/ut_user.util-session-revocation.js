require("module-alias/register");
// Provide dummy values for env vars that throw on missing config at require-time.
process.env.CLOUD_NAME = process.env.CLOUD_NAME || "test";
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || "test";
process.env.CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || "test";

const { expect } = require("chai");
const sinon = require("sinon");
const rewire = require("rewire");
const httpStatus = require("http-status");
const { mailer } = require("@utils/common");

describe("user.util session revocation", () => {
  let userUtil, origUserModel, origTokenFactory;
  let findByIdAndUpdateStub, findOneAndUpdateStub, findByIdStub, createTokenStub;
  let next;

  // findByIdAndUpdate(...).lean() and .select().lean() chains
  const chain = (value) => {
    const q = {
      lean: sinon.stub().resolves(value),
      select: sinon.stub(),
      then: (resolve, reject) => Promise.resolve(value).then(resolve, reject),
    };
    q.select.returns(q);
    return q;
  };

  beforeEach(() => {
    userUtil = rewire("@utils/user.util");
    findByIdAndUpdateStub = sinon.stub();
    findOneAndUpdateStub = sinon.stub();
    findByIdStub = sinon.stub();
    createTokenStub = sinon.stub().resolves("replacement-token");
    origUserModel = userUtil.__get__("UserModel");
    origTokenFactory = userUtil.__get__("AbstractTokenFactory");
    userUtil.__set__("UserModel", () => ({
      findByIdAndUpdate: findByIdAndUpdateStub,
      findOneAndUpdate: findOneAndUpdateStub,
      findById: findByIdStub,
    }));
    userUtil.__set__(
      "AbstractTokenFactory",
      function MockFactory() {
        this.createToken = createTokenStub;
      },
    );
    sinon
      .stub(userUtil.__get__("createUserModule"), "_getEffectiveTokenStrategy")
      .returns("STANDARD");
    next = sinon.stub();
  });

  afterEach(() => {
    userUtil.__set__("UserModel", origUserModel);
    userUtil.__set__("AbstractTokenFactory", origTokenFactory);
    sinon.restore();
  });

  const setFields = (stub) => stub.firstCall.args[1].$set;

  describe("revokeOwnSessions", () => {
    it("sets sessionsRevokedAt for the caller and returns no token by default", async () => {
      findByIdAndUpdateStub.returns(chain({ _id: "user1" }));
      const result = await userUtil.revokeOwnSessions(
        { query: { tenant: "airqo" }, body: {}, user: { _id: "user1" } },
        next,
      );

      expect(result.success).to.be.true;
      expect(result.status).to.equal(httpStatus.OK);
      expect(findByIdAndUpdateStub.firstCall.args[0]).to.equal("user1");
      expect(setFields(findByIdAndUpdateStub).sessionsRevokedAt).to.be.instanceOf(
        Date,
      );
      expect(result.data).to.have.property("sessionsRevokedAt");
      expect(result.data).to.not.have.property("token");
      expect(createTokenStub.called).to.be.false;
    });

    it("returns a replacement token with keepCurrentSession", async () => {
      findByIdAndUpdateStub.returns(chain({ _id: "user1" }));
      const result = await userUtil.revokeOwnSessions(
        {
          query: { tenant: "airqo" },
          body: { keepCurrentSession: true },
          user: { _id: "user1" },
        },
        next,
      );

      expect(result.data.token).to.equal("JWT replacement-token");
      expect(createTokenStub.calledOnce).to.be.true;
    });

    it("returns 404 when the user no longer exists", async () => {
      findByIdAndUpdateStub.returns(chain(null));
      const result = await userUtil.revokeOwnSessions(
        { query: { tenant: "airqo" }, body: {}, user: { _id: "gone" } },
        next,
      );

      expect(result).to.be.undefined;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.NOT_FOUND);
    });

    it("returns 401 without an authenticated user", async () => {
      await userUtil.revokeOwnSessions({ query: {}, body: {} }, next);

      expect(next.firstCall.args[0].statusCode).to.equal(
        httpStatus.UNAUTHORIZED,
      );
      expect(findByIdAndUpdateStub.called).to.be.false;
    });
  });

  describe("revokeUserSessions", () => {
    it("sets sessionsRevokedAt for the given user", async () => {
      findByIdAndUpdateStub.returns(chain({ _id: "target" }));
      const result = await userUtil.revokeUserSessions(
        {
          query: { tenant: "airqo" },
          params: { user_id: "target" },
          user: { _id: "admin" },
        },
        next,
      );

      expect(result.success).to.be.true;
      expect(result.data.userId).to.equal("target");
      expect(findByIdAndUpdateStub.firstCall.args[0]).to.equal("target");
      expect(setFields(findByIdAndUpdateStub).sessionsRevokedAt).to.be.instanceOf(
        Date,
      );
    });

    it("returns 404 for an unknown user", async () => {
      findByIdAndUpdateStub.returns(chain(null));
      await userUtil.revokeUserSessions(
        { query: {}, params: { user_id: "nobody" }, user: { _id: "admin" } },
        next,
      );

      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.NOT_FOUND);
    });
  });

  describe("password flows with revokeSessions", () => {
    const updatedUser = {
      email: "user@example.com",
      firstName: "A",
      lastName: "B",
      toJSON: () => ({}),
    };

    beforeEach(() => {
      sinon.stub(mailer, "updateForgottenPassword").resolves({ success: true });
      sinon.stub(mailer, "updateKnownPassword").resolves({ success: true });
    });

    it("updateKnownPassword leaves sessions alone by default", async () => {
      findByIdStub.resolves({ authenticateUser: sinon.stub().resolves(true) });
      findByIdAndUpdateStub.resolves(updatedUser);
      await userUtil.updateKnownPassword(
        {
          query: { tenant: "airqo" },
          body: { old_password: "oldPass1", password: "newPass12" },
          user: { _id: "user1" },
        },
        next,
      );

      expect(setFields(findByIdAndUpdateStub)).to.not.have.property(
        "sessionsRevokedAt",
      );
    });

    it("updateKnownPassword revokes sessions when asked", async () => {
      findByIdStub.resolves({ authenticateUser: sinon.stub().resolves(true) });
      findByIdAndUpdateStub.resolves(updatedUser);
      await userUtil.updateKnownPassword(
        {
          query: { tenant: "airqo" },
          body: {
            old_password: "oldPass1",
            password: "newPass12",
            revokeSessions: true,
          },
          user: { _id: "user1" },
        },
        next,
      );

      expect(setFields(findByIdAndUpdateStub).sessionsRevokedAt).to.be.instanceOf(
        Date,
      );
    });

    it("updateForgottenPassword revokes sessions when asked", async () => {
      findOneAndUpdateStub.resolves(updatedUser);
      await userUtil.updateForgottenPassword(
        {
          query: { tenant: "airqo" },
          body: {
            resetPasswordToken: "abc",
            password: "newPass12",
            revokeSessions: "true",
          },
        },
        next,
      );

      expect(setFields(findOneAndUpdateStub).sessionsRevokedAt).to.be.instanceOf(
        Date,
      );
    });

    it("resetPassword leaves sessions alone by default and revokes when asked", async () => {
      findOneAndUpdateStub.resolves(updatedUser);
      await userUtil.resetPassword(
        { token: "123456", password: "newPass12", tenant: "airqo" },
        next,
      );
      expect(setFields(findOneAndUpdateStub)).to.not.have.property(
        "sessionsRevokedAt",
      );

      await userUtil.resetPassword(
        {
          token: "123456",
          password: "newPass12",
          tenant: "airqo",
          revokeSessions: true,
        },
        next,
      );
      expect(
        findOneAndUpdateStub.secondCall.args[1].$set.sessionsRevokedAt,
      ).to.be.instanceOf(Date);
    });
  });
});
