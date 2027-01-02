require("module-alias/register");
const chai = require("chai");
const expect = chai.expect;
const sinon = require("sinon");
const rewire = require("rewire");
const httpStatus = require("http-status");

const rewireToken = rewire("@utils/token.util");

describe("token util", () => {
  let req, next;
  let origAccessTokenModel,
    origBlacklistedIPModel,
    origBlacklistedIPRangeModel,
    origBlacklistedIPPrefixModel,
    origWhitelistedIPModel,
    origBlockedDomainModel,
    origApiUsageCounterModel,
    origGenerateFilter,
    origClientModel,
    origUserModel;

  beforeEach(() => {
    req = {
      body: {},
      query: { tenant: "airqo" },
      params: {},
      headers: {},
    };
    next = sinon.stub();

    origAccessTokenModel = rewireToken.__get__("AccessTokenModel");
    origBlacklistedIPModel = rewireToken.__get__("BlacklistedIPModel");
    origBlacklistedIPRangeModel = rewireToken.__get__("BlacklistedIPRangeModel");
    origBlacklistedIPPrefixModel = rewireToken.__get__("BlacklistedIPPrefixModel");
    origWhitelistedIPModel = rewireToken.__get__("WhitelistedIPModel");
    origBlockedDomainModel = rewireToken.__get__("BlockedDomainModel");
    origApiUsageCounterModel = rewireToken.__get__("ApiUsageCounterModel");
    origGenerateFilter = rewireToken.__get__("generateFilter");
    origClientModel = rewireToken.__get__("ClientModel");
    origUserModel = rewireToken.__get__("UserModel");
  });

  afterEach(() => {
    rewireToken.__set__("AccessTokenModel", origAccessTokenModel);
    rewireToken.__set__("BlacklistedIPModel", origBlacklistedIPModel);
    rewireToken.__set__("BlacklistedIPRangeModel", origBlacklistedIPRangeModel);
    rewireToken.__set__("BlacklistedIPPrefixModel", origBlacklistedIPPrefixModel);
    rewireToken.__set__("WhitelistedIPModel", origWhitelistedIPModel);
    rewireToken.__set__("BlockedDomainModel", origBlockedDomainModel);
    rewireToken.__set__("ApiUsageCounterModel", origApiUsageCounterModel);
    rewireToken.__set__("generateFilter", origGenerateFilter);
    rewireToken.__set__("ClientModel", origClientModel);
    rewireToken.__set__("UserModel", origUserModel);
    sinon.restore();
  });

  describe("listAccessToken()", () => {
    it("should return access tokens on success", async () => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        tokens: sinon.stub().returns({}),
      });
      rewireToken.__set__("AccessTokenModel", () => ({
        list: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: [{ token: "tok1" }],
        }),
      }));

      const result = await rewireToken.listAccessToken(req, next);

      expect(result.success).to.equal(true);
      expect(result.data).to.be.an("array");
    });

    it("should call next on unexpected error", async () => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        tokens: sinon.stub().returns({}),
      });
      rewireToken.__set__("AccessTokenModel", () => ({
        list: sinon.stub().throws(new Error("DB failure")),
      }));

      req.query.token = "some-token";

      await rewireToken.listAccessToken(req, next);

      expect(next.called).to.equal(true);
    });
  });

  describe("verifyEmail()", () => {
    let origVerifyTokenModel, origMailer, origAbstractTokenFactory;
    const validUserId = "507f1f77bcf86cd799439011";
    const baseUser = {
      _id: validUserId,
      firstName: "Jane",
      userName: "jane",
      email: "jane@example.com",
      verified: false,
    };

    const stubTokenFactory = (behavior) =>
      function () {
        return { createToken: behavior };
      };

    beforeEach(() => {
      origVerifyTokenModel = rewireToken.__get__("VerifyTokenModel");
      origMailer = rewireToken.__get__("mailer");
      origAbstractTokenFactory = rewireToken.__get__("AbstractTokenFactory");
      req.params = { user_id: validUserId, token: "some-verify-token" };
    });

    afterEach(() => {
      rewireToken.__set__("VerifyTokenModel", origVerifyTokenModel);
      rewireToken.__set__("mailer", origMailer);
      rewireToken.__set__("AbstractTokenFactory", origAbstractTokenFactory);
    });

    it("calls next with a 400 error when the user does not exist", async () => {
      rewireToken.__set__("UserModel", () => ({
        find: sinon.stub().returns({ lean: sinon.stub().resolves([]) }),
      }));

      const result = await rewireToken.verifyEmail(req, next);

      expect(next.calledOnce).to.equal(true);
      expect(next.getCall(0).args[0].message).to.equal("Bad Reqest Error");
      expect(result).to.equal(undefined);
    });

    it("short-circuits with success and mints no token when already verified", async () => {
      rewireToken.__set__("UserModel", () => ({
        find: sinon
          .stub()
          .returns({ lean: sinon.stub().resolves([{ ...baseUser, verified: true }]) }),
      }));
      const createTokenSpy = sinon.stub().resolves("signed.jwt.token");
      rewireToken.__set__("AbstractTokenFactory", stubTokenFactory(createTokenSpy));

      const result = await rewireToken.verifyEmail(req, next);

      // Security: this branch is reached on user_id alone, before the token
      // param is checked against anything, so it must never mint a session --
      // otherwise anyone who knows/guesses a verified user's id could log in
      // as them without ever presenting a valid verify token.
      expect(createTokenSpy.called).to.equal(false);
      expect(next.called).to.equal(false);
      expect(result).to.deep.equal({
        success: true,
        message: "email already verified",
        status: httpStatus.OK,
      });
    });

    it("calls next with 'Invalid link' when the token is missing or expired", async () => {
      rewireToken.__set__("UserModel", () => ({
        find: sinon.stub().returns({ lean: sinon.stub().resolves([baseUser]) }),
      }));
      rewireToken.__set__("VerifyTokenModel", () => ({
        list: sinon
          .stub()
          .resolves({ success: true, status: httpStatus.NOT_FOUND }),
      }));

      const result = await rewireToken.verifyEmail(req, next);

      expect(next.calledOnce).to.equal(true);
      expect(next.getCall(0).args[0].message).to.equal("Invalid link");
      expect(result).to.equal(undefined);
    });

    it("scopes the verify-token lookup to this user_id, accepting legacy tokens with no user_id stored", async () => {
      const listStub = sinon
        .stub()
        .resolves({ success: true, status: httpStatus.OK });
      rewireToken.__set__("UserModel", () => ({
        find: sinon.stub().returns({ lean: sinon.stub().resolves([baseUser]) }),
        modify: sinon.stub().resolves({ success: true, status: httpStatus.OK }),
      }));
      rewireToken.__set__("VerifyTokenModel", () => ({
        list: listStub,
        remove: sinon.stub().resolves({ success: true }),
      }));
      rewireToken.__set__("mailer", {
        afterEmailVerification: sinon.stub().resolves({ success: true }),
      });
      rewireToken.__set__(
        "AbstractTokenFactory",
        stubTokenFactory(sinon.stub().resolves("signed.jwt.token"))
      );

      await rewireToken.verifyEmail(req, next);

      const passedFilter = listStub.getCall(0).args[0].filter;
      expect(passedFilter.token).to.equal("some-verify-token");
      expect(passedFilter.$or).to.deep.include({
        user_id: { $exists: false },
      });
      expect(
        passedFilter.$or.some(
          (clause) =>
            clause.user_id && clause.user_id.toString() === validUserId
        )
      ).to.equal(true);
    });

    it("verifies the user, deletes the token, and returns success with an auto-login token", async () => {
      const modifyStub = sinon
        .stub()
        .resolves({ success: true, status: httpStatus.OK });
      const removeStub = sinon.stub().resolves({ success: true });
      rewireToken.__set__("UserModel", () => ({
        find: sinon.stub().returns({ lean: sinon.stub().resolves([baseUser]) }),
        modify: modifyStub,
      }));
      rewireToken.__set__("VerifyTokenModel", () => ({
        list: sinon.stub().resolves({ success: true, status: httpStatus.OK }),
        remove: removeStub,
      }));
      rewireToken.__set__("mailer", {
        afterEmailVerification: sinon.stub().resolves({ success: true }),
      });
      rewireToken.__set__(
        "AbstractTokenFactory",
        stubTokenFactory(sinon.stub().resolves("signed.jwt.token"))
      );

      const result = await rewireToken.verifyEmail(req, next);

      expect(modifyStub.calledOnce).to.equal(true);
      expect(removeStub.calledOnce).to.equal(true);
      expect(result.success).to.equal(true);
      expect(result.message).to.equal("email verified successfully");
      expect(result.data.token).to.equal("JWT signed.jwt.token");
    });

    it("falls back to the legacy {success, message, status} shape when token minting fails post-verification", async () => {
      rewireToken.__set__("UserModel", () => ({
        find: sinon.stub().returns({ lean: sinon.stub().resolves([baseUser]) }),
        modify: sinon.stub().resolves({ success: true, status: httpStatus.OK }),
      }));
      rewireToken.__set__("VerifyTokenModel", () => ({
        list: sinon.stub().resolves({ success: true, status: httpStatus.OK }),
        remove: sinon.stub().resolves({ success: true }),
      }));
      rewireToken.__set__("mailer", {
        afterEmailVerification: sinon.stub().resolves({ success: true }),
      });
      rewireToken.__set__(
        "AbstractTokenFactory",
        stubTokenFactory(sinon.stub().rejects(new Error("boom")))
      );

      const result = await rewireToken.verifyEmail(req, next);

      expect(result).to.deep.equal({
        success: true,
        message: "email verified successfully",
        status: httpStatus.OK,
      });
    });
  });

  describe("blackListIp()", () => {
    it("should blacklist an IP and return success", async () => {
      req.body = { ip: "192.168.1.100" };

      rewireToken.__set__("BlacklistedIPModel", () => ({
        register: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: { ip: "192.168.1.100" },
        }),
      }));

      const result = await rewireToken.blackListIp(req, next);

      expect(result.success).to.equal(true);
    });

    it("should call next on error", async () => {
      req.body = { ip: "10.0.0.1" };

      rewireToken.__set__("BlacklistedIPModel", () => ({
        register: sinon.stub().throws(new Error("DB failure")),
      }));

      await rewireToken.blackListIp(req, next);

      expect(next.calledOnce).to.equal(true);
    });
  });

  describe("removeBlacklistedIp()", () => {
    it("should remove a blacklisted IP and return success", async () => {
      req.params = { ip: "10.0.0.1" };

      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        blacklistedIPs: sinon.stub().returns({ ip: "10.0.0.1" }),
      });
      rewireToken.__set__("BlacklistedIPModel", () => ({
        remove: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: {},
        }),
      }));

      const result = await rewireToken.removeBlacklistedIp(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("listBlacklistedIp()", () => {
    it("should list blacklisted IPs", async () => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        blacklistedIPs: sinon.stub().returns({}),
      });
      rewireToken.__set__("BlacklistedIPModel", () => ({
        list: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: [{ ip: "1.2.3.4" }],
        }),
      }));

      const result = await rewireToken.listBlacklistedIp(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("whiteListIp()", () => {
    it("should whitelist an IP and return success", async () => {
      req.body = { ip: "10.0.0.2" };

      rewireToken.__set__("WhitelistedIPModel", () => ({
        register: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: { ip: "10.0.0.2" },
        }),
      }));

      const result = await rewireToken.whiteListIp(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("removeWhitelistedIp()", () => {
    it("should remove a whitelisted IP", async () => {
      req.params = { ip: "10.0.0.2" };

      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        whitelistedIPs: sinon.stub().returns({ ip: "10.0.0.2" }),
      });
      rewireToken.__set__("WhitelistedIPModel", () => ({
        remove: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: {},
        }),
      }));

      const result = await rewireToken.removeWhitelistedIp(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("listWhitelistedIp()", () => {
    it("should list whitelisted IPs", async () => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        whitelistedIPs: sinon.stub().returns({}),
      });
      rewireToken.__set__("WhitelistedIPModel", () => ({
        list: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: [{ ip: "10.0.0.2" }],
        }),
      }));

      const result = await rewireToken.listWhitelistedIp(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("blackListIpRange()", () => {
    it("should blacklist an IP range and return success", async () => {
      req.body = { range_start: "192.168.1.0", range_end: "192.168.1.255" };

      rewireToken.__set__("BlacklistedIPRangeModel", () => ({
        register: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: {},
        }),
      }));

      const result = await rewireToken.blackListIpRange(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("removeBlacklistedIpRange()", () => {
    it("should remove an IP range", async () => {
      req.params = { range_id: "rangeid1" };

      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        blacklistedIPRanges: sinon.stub().returns({ _id: "rangeid1" }),
      });
      rewireToken.__set__("BlacklistedIPRangeModel", () => ({
        remove: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: {},
        }),
      }));

      const result = await rewireToken.removeBlacklistedIpRange(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("listBlacklistedIpRange()", () => {
    it("should list blacklisted IP ranges", async () => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        blacklistedIPRanges: sinon.stub().returns({}),
      });
      rewireToken.__set__("BlacklistedIPRangeModel", () => ({
        list: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: [],
        }),
      }));

      const result = await rewireToken.listBlacklistedIpRange(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("blackListIpPrefix()", () => {
    it("should blacklist an IP prefix and return success", async () => {
      req.body = { prefix: "192.168.1" };

      rewireToken.__set__("BlacklistedIPPrefixModel", () => ({
        register: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: { prefix: "192.168.1" },
        }),
      }));

      const result = await rewireToken.blackListIpPrefix(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("listBlacklistedIpPrefix()", () => {
    it("should list blacklisted IP prefixes", async () => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        blacklistedIPPrefixes: sinon.stub().returns({}),
      });
      rewireToken.__set__("BlacklistedIPPrefixModel", () => ({
        list: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: [],
        }),
      }));

      const result = await rewireToken.listBlacklistedIpPrefix(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("extractAndNormalizeDomain()", () => {
    it("should extract domain from a full URL", () => {
      const domain = rewireToken.extractAndNormalizeDomain("https://example.com/path?q=1");
      expect(domain).to.equal("example.com");
    });

    it("should handle a bare hostname", () => {
      const domain = rewireToken.extractAndNormalizeDomain("example.com");
      expect(domain).to.equal("example.com");
    });

    it("should return null for a completely invalid URL", () => {
      const domain = rewireToken.extractAndNormalizeDomain(":::invalid");
      expect(domain).to.equal(null);
    });
  });

  describe("createBlockedDomain()", () => {
    it("should create a blocked domain and return success", async () => {
      req.body = { domain: "spam.com" };

      rewireToken.__set__("BlockedDomainModel", () => ({
        register: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: { domain: "spam.com" },
        }),
      }));

      const result = await rewireToken.createBlockedDomain(req, next);

      expect(result).to.not.equal(undefined);
      expect(result.success).to.equal(true);
    });
  });

  describe("listBlockedDomains()", () => {
    it("should list blocked domains", async () => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        blockedDomains: sinon.stub().returns({}),
      });
      rewireToken.__set__("BlockedDomainModel", () => ({
        list: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: [{ domain: "spam.com" }],
        }),
      }));

      const result = await rewireToken.listBlockedDomains(req, next);

      expect(result).to.not.equal(undefined);
      expect(result.success).to.equal(true);
    });
  });

  describe("blocked domains cache", () => {
    it("is read again after it has been cleared", async () => {
      const cache = new Map();
      const names = ["redisGetAsync", "redisSetAsync", "redisDelAsync"];
      const originals = names.map((name) => rewireToken.__get__(name));
      const originalModel = rewireToken.__get__("BlockedDomainModel");
      let stored = [{ domain: "one.example" }];
      rewireToken.__set__({
        redisGetAsync: async (key) => cache.get(key),
        redisSetAsync: async (key, value) => cache.set(key, value),
        redisDelAsync: async (key) => cache.delete(key),
        BlockedDomainModel: () => ({
          find: () => ({ select: () => ({ lean: async () => stored }) }),
        }),
      });

      try {
        const read = async () => [...(await rewireToken.getBlockedDomains())];
        expect(await read()).to.deep.equal(["one.example"]);
        stored = [];
        expect(await read()).to.deep.equal(["one.example"]);
        await rewireToken.clearBlockedDomainsCache();
        expect(await read()).to.deep.equal([]);
      } finally {
        names.forEach((name, i) => rewireToken.__set__(name, originals[i]));
        rewireToken.__set__("BlockedDomainModel", originalModel);
      }
    });
  });

  describe("deleteAccessToken()", () => {
    it("should delete an access token and return success", async () => {
      req.params = { token: "tok123" };

      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        tokens: sinon.stub().returns({ token: "tok123" }),
      });
      rewireToken.__set__("AccessTokenModel", () => ({
        findOne: () => ({ select: () => ({ lean: async () => null }) }),
        remove: sinon.stub().resolves({
          success: true,
          status: httpStatus.OK,
          data: {},
        }),
      }));

      const result = await rewireToken.deleteAccessToken(req, next);

      expect(result.success).to.equal(true);
    });
  });

  describe("updateAccessToken()", () => {
    it("should update an access token and return success", async () => {
      req.body = { name: "Updated Token" };
      req.params = { token: "tok123" };
      req.user = { email: "admin@airqo.net", _id: "uid1" };

      const tokenRecord = { _id: "tid1", token: "tok123", client_id: "cid1" };
      const updatedToken = { _id: "tid1", name: "Updated Token" };
      const origConstants = rewireToken.__get__("constants");

      rewireToken.__set__("constants", {
        ...origConstants,
        SUPER_ADMIN_EMAIL_ALLOWLIST: ["admin@airqo.net"],
      });

      rewireToken.__set__("AccessTokenModel", () => ({
        find: sinon.stub().returns({
          lean: sinon.stub().resolves([tokenRecord]),
        }),
        findByIdAndUpdate: sinon.stub().returns({
          lean: sinon.stub().resolves(updatedToken),
        }),
      }));

      let result;
      try {
        result = await rewireToken.updateAccessToken(req, next);
      } finally {
        rewireToken.__set__("constants", origConstants);
      }

      expect(result).to.not.equal(undefined);
      expect(result).to.have.property("success", true);
    });
  });

  describe("updateAccessToken() - bypass field admin gating", () => {
    it("strips bypass_* fields for a non-admin owner but keeps other fields", async () => {
      req.body = {
        name: "Updated Token",
        bypass_compromise_detection: true,
        bypass_ip_blacklist_expires_at: "2050-01-01T00:00:00Z",
      };
      req.params = { token: "tok123" };
      req.user = { email: "owner@example.com", _id: "uid1" };

      const tokenRecord = { _id: "tid1", token: "tok123", client_id: "cid1" };
      const updatedToken = { _id: "tid1", name: "Updated Token" };
      const origConstants = rewireToken.__get__("constants");

      rewireToken.__set__("constants", {
        ...origConstants,
        SUPER_ADMIN_EMAIL_ALLOWLIST: ["admin@airqo.net"],
      });
      rewireToken.__set__("ClientModel", () => ({
        findById: sinon.stub().returns({
          select: sinon.stub().returns({
            lean: sinon.stub().resolves({ user_id: "uid1" }),
          }),
        }),
      }));

      let capturedUpdate;
      rewireToken.__set__("AccessTokenModel", () => ({
        find: sinon.stub().returns({
          lean: sinon.stub().resolves([tokenRecord]),
        }),
        findByIdAndUpdate: sinon.stub().callsFake((id, update) => {
          capturedUpdate = update;
          return { lean: sinon.stub().resolves(updatedToken) };
        }),
      }));

      let result;
      try {
        result = await rewireToken.updateAccessToken(req, next);
      } finally {
        rewireToken.__set__("constants", origConstants);
      }

      expect(result).to.have.property("success", true);
      expect(capturedUpdate).to.not.have.property("bypass_compromise_detection");
      expect(capturedUpdate).to.not.have.property("bypass_ip_blacklist_expires_at");
      expect(capturedUpdate).to.have.property("name", "Updated Token");
    });

    it("allows an admin to set bypass_* fields and their expiry", async () => {
      req.body = {
        bypass_ip_blacklist: true,
        bypass_ip_blacklist_expires_at: "2050-01-01T00:00:00Z",
      };
      req.params = { token: "tok123" };
      req.user = { email: "admin@airqo.net", _id: "uid1" };

      const tokenRecord = { _id: "tid1", token: "tok123", client_id: "cid1" };
      const updatedToken = {
        _id: "tid1",
        bypass_ip_blacklist: true,
        bypass_ip_blacklist_expires_at: "2050-01-01T00:00:00Z",
      };
      const origConstants = rewireToken.__get__("constants");

      rewireToken.__set__("constants", {
        ...origConstants,
        SUPER_ADMIN_EMAIL_ALLOWLIST: ["admin@airqo.net"],
      });

      let capturedUpdate;
      rewireToken.__set__("AccessTokenModel", () => ({
        find: sinon.stub().returns({
          lean: sinon.stub().resolves([tokenRecord]),
        }),
        findByIdAndUpdate: sinon.stub().callsFake((id, update) => {
          capturedUpdate = update;
          return { lean: sinon.stub().resolves(updatedToken) };
        }),
      }));

      let result;
      try {
        result = await rewireToken.updateAccessToken(req, next);
      } finally {
        rewireToken.__set__("constants", origConstants);
      }

      expect(result).to.have.property("success", true);
      expect(capturedUpdate).to.have.property("bypass_ip_blacklist", true);
      expect(capturedUpdate).to.have.property(
        "bypass_ip_blacklist_expires_at",
        "2050-01-01T00:00:00Z"
      );
    });
  });

  describe("_isBypassActive()", () => {
    const isBypassActive = rewireToken.__get__("_isBypassActive");

    it("returns false when the flag is false", () => {
      expect(isBypassActive(false, null)).to.equal(false);
    });

    it("returns true when the flag is true and no expiry is set", () => {
      expect(isBypassActive(true, null)).to.equal(true);
    });

    it("returns true when the flag is true and the expiry is in the future", () => {
      const future = new Date(Date.now() + 60 * 60 * 1000);
      expect(isBypassActive(true, future)).to.equal(true);
    });

    it("returns false when the flag is true but the expiry is in the past", () => {
      const past = new Date(Date.now() - 60 * 60 * 1000);
      expect(isBypassActive(true, past)).to.equal(false);
    });
  });

  describe("listActiveBypasses()", () => {
    it("returns an empty array when no tokens have an active bypass", async () => {
      rewireToken.__set__("AccessTokenModel", () => ({
        find: sinon.stub().returns({
          select: sinon.stub().returns({ lean: sinon.stub().resolves([]) }),
        }),
      }));

      const result = await rewireToken.listActiveBypasses("airqo");
      expect(result).to.deep.equal([]);
    });

    it("excludes bypasses whose expiry has already passed and resolves owner info", async () => {
      const future = new Date(Date.now() + 60 * 60 * 1000);
      const past = new Date(Date.now() - 60 * 60 * 1000);
      const docs = [
        {
          _id: "t1",
          name: "Tok One",
          token: "abcd1234wxyzWXYZ",
          client_id: "cid1",
          bypass_anomaly_detection: true,
          bypass_anomaly_detection_expires_at: future,
          bypass_compromise_detection: true,
          bypass_compromise_detection_expires_at: past,
          bypass_ip_blacklist: false,
          bypass_ip_blacklist_expires_at: null,
        },
      ];

      rewireToken.__set__("AccessTokenModel", () => ({
        find: sinon.stub().returns({
          select: sinon.stub().returns({ lean: sinon.stub().resolves(docs) }),
        }),
      }));
      rewireToken.__set__("ClientModel", () => ({
        find: sinon.stub().returns({
          select: sinon.stub().returns({
            lean: sinon.stub().resolves([{ _id: "cid1", user_id: "uid1" }]),
          }),
        }),
      }));
      rewireToken.__set__("UserModel", () => ({
        find: sinon.stub().returns({
          select: sinon.stub().returns({
            lean: sinon.stub().resolves([
              { _id: "uid1", email: "owner@example.com", firstName: "O", lastName: "Wner" },
            ]),
          }),
        }),
      }));

      const result = await rewireToken.listActiveBypasses("airqo");

      expect(result).to.have.lengthOf(1);
      expect(result[0].owner_email).to.equal("owner@example.com");
      expect(result[0].bypasses).to.have.lengthOf(1);
      expect(result[0].bypasses[0].type).to.equal("bypass_anomaly_detection");
    });
  });

  describe("getApiUsageStats()", () => {
    it("should return usage stats with hourly/daily/monthly structure", async () => {
      rewireToken.__set__("ApiUsageCounterModel", () => ({
        findOne: sinon.stub().returns({
          select: sinon.stub().returnsThis(),
          lean: sinon.stub().resolves({ count: 5 }),
        }),
      }));

      const result = await rewireToken.getApiUsageStats("user-id-123", "Free");

      expect(result).to.have.property("hourly");
      expect(result).to.have.property("daily");
      expect(result).to.have.property("monthly");
    });
  });

  describe("invalidateBlockedAsnCache()", () => {
    it("should call without throwing", async () => {
      let threw = false;
      try {
        await rewireToken.invalidateBlockedAsnCache("airqo");
      } catch {
        threw = true;
      }
      expect(threw).to.equal(false);
    });
  });

  describe("verifyToken() - permissions in response", () => {
    let origIsIPBlacklisted, origRBACService;

    const stubHappyPathDeps = () => {
      rewireToken.__set__("AccessTokenModel", () => ({
        findOne: () => ({
          select: sinon.stub().resolves({
            client_id: "client-1",
            token: "raw-token-123",
            allowed_grids: [],
            allowed_cohorts: [],
            scopes: [],
          }),
        }),
      }));

      rewireToken.__set__("ClientModel", () => ({
        findById: () => ({
          select: sinon.stub().resolves({
            isActive: true,
            user_id: "user-1",
            enforce_origin: false,
          }),
        }),
      }));

      rewireToken.__set__("UserModel", () => ({
        updateOne: sinon.stub().resolves({}),
      }));

      rewireToken.__set__("isIPBlacklisted", sinon.stub().resolves(false));
    };

    beforeEach(() => {
      origIsIPBlacklisted = rewireToken.__get__("isIPBlacklisted");
      origRBACService = rewireToken.__get__("RBACService");
    });

    afterEach(() => {
      rewireToken.__set__("isIPBlacklisted", origIsIPBlacklisted);
      rewireToken.__set__("RBACService", origRBACService);
    });

    it("includes the token owner's permissions in a successful verify response", async () => {
      stubHappyPathDeps();
      rewireToken.__set__("RBACService", {
        getInstance: sinon.stub().returns({
          getUserPermissions: sinon
            .stub()
            .resolves(["DEVICE_VIEW", "DEVICE_UPDATE"]),
        }),
      });

      const request = {
        headers: { "x-client-ip": "1.2.3.4" },
        params: { token: "raw-token-123" },
      };

      const result = await rewireToken.verifyToken(request, next);

      expect(result.success).to.equal(true);
      expect(result.data.permissions).to.deep.equal([
        "DEVICE_VIEW",
        "DEVICE_UPDATE",
      ]);
      // Existing fields must be preserved — this must be an additive change.
      expect(result.data).to.have.property("allowed_grids");
      expect(result.data).to.have.property("allowed_cohorts");
    });

    it("returns an empty permissions array (so callers fail closed) if permission lookup throws", async () => {
      stubHappyPathDeps();
      rewireToken.__set__("RBACService", {
        getInstance: sinon.stub().returns({
          getUserPermissions: sinon
            .stub()
            .rejects(new Error("RBAC lookup failed")),
        }),
      });

      const request = {
        headers: { "x-client-ip": "1.2.3.4" },
        params: { token: "raw-token-123" },
      };

      const result = await rewireToken.verifyToken(request, next);

      expect(result.success).to.equal(true);
      expect(result.data.permissions).to.deep.equal([]);
    });

    it("calls getUserPermissions with { strict: true }, so a real RBAC lookup failure cannot silently fall back to default 'user' permissions", async () => {
      stubHappyPathDeps();
      const getUserPermissionsStub = sinon
        .stub()
        .rejects(new Error("RBAC lookup failed"));
      rewireToken.__set__("RBACService", {
        getInstance: sinon.stub().returns({
          getUserPermissions: getUserPermissionsStub,
        }),
      });

      const request = {
        headers: { "x-client-ip": "1.2.3.4" },
        params: { token: "raw-token-123" },
      };

      const result = await rewireToken.verifyToken(request, next);

      expect(
        getUserPermissionsStub.calledWithMatch(sinon.match.any, {
          strict: true,
        }),
      ).to.equal(true);
      expect(result.data.permissions).to.deep.equal([]);
    });
  });

  describe("client IP allowlist and rejection reasons", () => {
    const BLOCKED_IP = "99.80.25.45";
    let origLoadAsn, origRedisGet, origPostProcessing, postProcessingStub;

    const stubIpCheckDeps = ({ blacklisted = true } = {}) => {
      rewireToken.__set__("generateFilter", {
        ...origGenerateFilter,
        tokens: sinon.stub().returns({ token: "raw-token-123" }),
      });
      rewireToken.__set__("AccessTokenModel", () => ({
        findOne: () => ({
          select: sinon.stub().resolves({
            _doc: { token: "raw-token-123", name: "nightly", client_id: "c1" },
          }),
        }),
      }));
      rewireToken.__set__("BlacklistedIPModel", () => ({
        findOne: sinon.stub().resolves(blacklisted ? { ip: BLOCKED_IP } : null),
      }));
      rewireToken.__set__("WhitelistedIPModel", () => ({
        findOne: sinon.stub().resolves(null),
      }));
      // Cloud range is CIDR-blocked as well, so only an allowlist can let it in.
      rewireToken.__set__(
        "_loadBlockedAsnCidrs",
        sinon.stub().resolves(["99.80.0.0/16"]),
      );
      rewireToken.__set__("redisGetAsync", sinon.stub().resolves("[]"));
      postProcessingStub = sinon.stub().resolves();
      rewireToken.__set__("postProcessing", postProcessingStub);
    };

    const ipRequest = (ip = BLOCKED_IP) => ({
      headers: { "x-client-ip": ip, "x-original-uri": "/api/v2/devices" },
      params: { token: "raw-token-123" },
      query: {},
    });

    beforeEach(() => {
      origLoadAsn = rewireToken.__get__("_loadBlockedAsnCidrs");
      origRedisGet = rewireToken.__get__("redisGetAsync");
      origPostProcessing = rewireToken.__get__("postProcessing");
    });

    afterEach(() => {
      rewireToken.__set__("_loadBlockedAsnCidrs", origLoadAsn);
      rewireToken.__set__("redisGetAsync", origRedisGet);
      rewireToken.__set__("postProcessing", origPostProcessing);
    });

    describe("sending IP addresses to be checked", () => {
      const names = ["kafka", "ipProducer", "ipProducerRetryAt", "blacklistQueue"];
      let saved, producer, kafka;
      const publish = (ip) => rewireToken.__get__("publishIpCheck")(ip);

      beforeEach(() => {
        saved = names.map((name) => [name, rewireToken.__get__(name)]);
        producer = {
          connect: sinon.stub().resolves(),
          send: sinon.stub().resolves(),
          disconnect: sinon.stub().resolves(),
        };
        kafka = { producer: sinon.stub().returns(producer) };
        rewireToken.__set__({ kafka, ipProducer: null, ipProducerRetryAt: 0 });
      });
      afterEach(() => {
        saved.forEach(([name, value]) => rewireToken.__set__(name, value));
      });

      it("uses one connection for all of them", async () => {
        for (const ip of ["41.1.1.1", "41.1.1.2", "41.1.1.3"]) await publish(ip);
        expect(kafka.producer.callCount).to.equal(1);
        expect(producer.connect.callCount).to.equal(1);
        expect(producer.disconnect.called).to.equal(false);
        expect(producer.send.args.map(([m]) => [m.topic, JSON.parse(m.messages[0].value).ip])).to.deep.equal([
          ["ip-address", "41.1.1.1"], ["ip-address", "41.1.1.2"], ["ip-address", "41.1.1.3"],
        ]);
      });

      for (const step of ["connect", "send"]) {
        it(`pauses for a minute when it can't ${step}, then connects again`, async () => {
          producer[step].onCall(0).rejects(new Error("down"));
          producer.disconnect.onCall(0).rejects(new Error("down"));
          await publish("41.1.1.1");
          await publish("41.1.1.2");
          expect(producer.connect.callCount).to.equal(1);
          expect(producer.disconnect.callCount).to.equal(1);
          expect(rewireToken.__get__("ipProducerRetryAt")).to.be.closeTo(Date.now() + 60 * 1000, 5000);
          rewireToken.__set__("ipProducerRetryAt", Date.now());
          await publish("41.1.1.3");
          expect(producer.connect.callCount).to.equal(2);
          expect(JSON.parse(producer.send.lastCall.args[0].messages[0].value).ip).to.equal("41.1.1.3");
        });
      }

      it("keeps a limited number waiting", () => {
        let waiting = 998;
        const queue = { length: () => waiting, push: sinon.stub().callsFake(() => (waiting += 1)) };
        rewireToken.__set__("blacklistQueue", queue);
        for (let i = 0; i < 5; i++) rewireToken.__get__("queueIpCheck")("41.1.1.1");
        expect(queue.push.callCount).to.equal(2);
      });
    });

    describe("isIPBlacklisted()", () => {
      it("allows an IP on the token's own active client allowlist, overriding blacklist and CIDR blocks", async () => {
        stubIpCheckDeps();
        const isIPBlacklisted = rewireToken.__get__("isIPBlacklisted");
        const result = await isIPBlacklisted({
          request: ipRequest(),
          next,
          client: { isActive: true, ip_addresses: [BLOCKED_IP] },
        });
        expect(result).to.equal(false);
      });

      it("matches IPv4-mapped IPv6 and the legacy single ip_address field", async () => {
        stubIpCheckDeps();
        const isIPBlacklisted = rewireToken.__get__("isIPBlacklisted");
        const result = await isIPBlacklisted({
          request: ipRequest(`::ffff:${BLOCKED_IP}`),
          next,
          client: { isActive: true, ip_address: BLOCKED_IP },
        });
        expect(result).to.equal(false);
      });

      it("returns IP_BLOCKED when the IP is not on the client's allowlist", async () => {
        stubIpCheckDeps();
        const isIPBlacklisted = rewireToken.__get__("isIPBlacklisted");
        const result = await isIPBlacklisted({
          request: ipRequest(),
          next,
          client: { isActive: true, ip_addresses: ["203.0.113.10"] },
        });
        expect(result).to.equal("IP_BLOCKED");
      });

      it("ignores the allowlist of an inactive (e.g. pending approval) client", async () => {
        stubIpCheckDeps();
        const isIPBlacklisted = rewireToken.__get__("isIPBlacklisted");
        const result = await isIPBlacklisted({
          request: ipRequest(),
          next,
          client: { isActive: false, ip_addresses: [BLOCKED_IP] },
        });
        expect(result).to.equal("IP_BLOCKED");
      });

      it("still blocks when called without a client (backwards compatible)", async () => {
        stubIpCheckDeps();
        const isIPBlacklisted = rewireToken.__get__("isIPBlacklisted");
        const result = await isIPBlacklisted({ request: ipRequest(), next });
        expect(result).to.equal("IP_BLOCKED");
      });

      describe("blocked IP prefixes", () => {
        const check = async (prefixes, extra = {}) => {
          stubIpCheckDeps({ blacklisted: false });
          rewireToken.__set__("_loadBlockedAsnCidrs", sinon.stub().resolves(["10.0.0.0/8"]));
          rewireToken.__set__(
            "redisGetAsync",
            sinon.stub().resolves(JSON.stringify(prefixes.map((prefix) => ({ prefix })))),
          );
          const record = sinon.stub().resolves();
          const restore = rewireToken.__set__("recordSecurityEvent", record);
          const result = await rewireToken.__get__("isIPBlacklisted")({
            request: ipRequest(),
            next,
            ...extra,
          });
          restore();
          return { result, record };
        };

        it("counts what a one-number prefix blocks, by prefix and client", async () => {
          const { result, record } = await check(["99"]);
          expect(result).to.equal("IP_BLOCKED");
          expect(record.args).to.deep.equal([
            ["ip_prefix_blocked", "99:c1", `ip=${BLOCKED_IP}`],
          ]);
        });

        it("does not block or count for a two-number prefix", async () => {
          const { result, record } = await check(["99.80"]);
          expect(result).to.equal(false);
          expect(record.called).to.equal(false);
        });

        it("does not count an IP that the client allowlisted", async () => {
          const client = { isActive: true, ip_addresses: [BLOCKED_IP] };
          const { result, record } = await check(["99"], { client });
          expect(result).to.equal(false);
          expect(record.called).to.equal(false);
        });
      });
    });

    describe("verifyToken()", () => {
      let origIsIPBlacklisted;

      const stubVerifyDeps = ({ client, tokenExtras = {} } = {}) => {
        rewireToken.__set__("AccessTokenModel", () => ({
          findOne: () => ({
            select: sinon.stub().resolves({
              client_id: "client-1",
              token: "raw-token-123",
              allowed_grids: [],
              allowed_cohorts: [],
              scopes: [],
              ...tokenExtras,
            }),
          }),
        }));
        rewireToken.__set__("ClientModel", () => ({
          findById: () => ({
            select: sinon.stub().resolves(
              client || { isActive: true, user_id: "user-1" },
            ),
          }),
        }));
      };

      beforeEach(() => {
        origIsIPBlacklisted = rewireToken.__get__("isIPBlacklisted");
      });

      afterEach(() => {
        rewireToken.__set__("isIPBlacklisted", origIsIPBlacklisted);
      });

      it("returns CLIENT_INACTIVE with a docs link when the client is not approved", async () => {
        stubVerifyDeps({ client: { isActive: false } });
        const result = await rewireToken.verifyToken(ipRequest(), next);
        expect(result.status).to.equal(httpStatus.UNAUTHORIZED);
        expect(result.message).to.equal("Unauthorized");
        expect(result.errors.code).to.equal("CLIENT_INACTIVE");
        expect(result.errors.docs).to.be.a("string").and.not.be.empty;
      });

      it("returns TOKEN_SUSPENDED when the token is auto-suspended", async () => {
        stubVerifyDeps({
          tokenExtras: { request_pattern: { auto_suspended: true } },
        });
        const result = await rewireToken.verifyToken(ipRequest(), next);
        expect(result.status).to.equal(httpStatus.UNAUTHORIZED);
        expect(result.errors.code).to.equal("TOKEN_SUSPENDED");
      });

      it("returns IP_BLOCKED naming the caller's IP, and passes the client to the IP check", async () => {
        stubVerifyDeps();
        const ipCheck = sinon.stub().resolves("IP_BLOCKED");
        rewireToken.__set__("isIPBlacklisted", ipCheck);
        const result = await rewireToken.verifyToken(ipRequest(), next);
        expect(result.status).to.equal(httpStatus.UNAUTHORIZED);
        expect(result.errors.code).to.equal("IP_BLOCKED");
        expect(result.errors.message).to.include(BLOCKED_IP);
        expect(ipCheck.firstCall.args[0].client).to.have.property(
          "isActive",
          true,
        );
      });

      it("keeps the generic body for unrecognised reasons (e.g. a legacy `true`)", async () => {
        stubVerifyDeps();
        rewireToken.__set__("isIPBlacklisted", sinon.stub().resolves(true));
        const result = await rewireToken.verifyToken(ipRequest(), next);
        expect(result.errors).to.deep.equal({ message: "Unauthorized" });
      });

      it("keeps the generic body for an unknown token", async () => {
        rewireToken.__set__("AccessTokenModel", () => ({
          findOne: () => ({ select: sinon.stub().resolves(null) }),
        }));
        const result = await rewireToken.verifyToken(ipRequest(), next);
        expect(result.status).to.equal(httpStatus.UNAUTHORIZED);
        expect(result.errors).to.deep.equal({ message: "Unauthorized" });
      });
    });
  });

  describe("analyzeIPRequestPatterns() - client allowlist", () => {
    let origIPRequestLogModel, registerStub;

    // 12 requests exactly 30 minutes apart: a clear scheduled-job pattern.
    const periodicRequests = () =>
      Array.from({ length: 12 }, (_, i) => ({
        timestamp: new Date(Date.UTC(2026, 9, 1, 0, 30 * i)),
      }));

    const stubAnalysisDeps = ({ clientIps }) => {
      rewireToken.__set__("WhitelistedIPModel", () => ({
        exists: sinon.stub().resolves(null),
      }));
      registerStub = sinon.stub().resolves({ success: true, inserted: false });
      rewireToken.__set__("BlacklistedIPModel", () => ({
        exists: sinon.stub().resolves(null),
        register: registerStub,
      }));
      rewireToken.__set__("IPRequestLogModel", () => ({
        getRequestsForEndpoint: sinon.stub().resolves(periodicRequests()),
        markAsBot: sinon.stub().resolves(),
      }));
      rewireToken.__set__("AccessTokenModel", () => ({
        findOne: () => ({
          select: () => ({ lean: sinon.stub().resolves({ client_id: "c1" }) }),
        }),
      }));
      rewireToken.__set__("ClientModel", () => ({
        findById: () => ({
          select: () => ({
            lean: sinon
              .stub()
              .resolves({ isActive: true, ip_addresses: clientIps }),
          }),
        }),
      }));
    };

    beforeEach(() => {
      origIPRequestLogModel = rewireToken.__get__("IPRequestLogModel");
    });

    afterEach(() => {
      rewireToken.__set__("IPRequestLogModel", origIPRequestLogModel);
    });

    it("does not blacklist a bot-like IP that is on the token's client allowlist", async () => {
      stubAnalysisDeps({ clientIps: ["99.80.25.45"] });
      await rewireToken.analyzeIPRequestPatterns({
        ip: "99.80.25.45",
        endpoint: "/api/v2/devices/readings",
        token: "raw-token-123",
      });
      expect(registerStub.called).to.equal(false);
    });

    it("still blacklists a bot-like IP that is not on the client allowlist", async () => {
      stubAnalysisDeps({ clientIps: ["203.0.113.10"] });
      await rewireToken.analyzeIPRequestPatterns({
        ip: "99.80.25.45",
        endpoint: "/api/v2/devices/readings",
        token: "raw-token-123",
      });
      expect(registerStub.calledOnce).to.equal(true);
    });

    it("never blocks the whole network of a bot", async () => {
      stubAnalysisDeps({ clientIps: [] });
      registerStub.resolves({ success: true, inserted: true });
      const prefixModel = sinon.stub();
      const restore = [
        rewireToken.__set__("BlacklistedIPPrefixModel", prefixModel),
        rewireToken.__set__("recordSecurityEvent", sinon.stub().resolves()),
      ];
      await rewireToken.analyzeIPRequestPatterns({
        ip: "99.80.25.45",
        endpoint: "/api/v2/devices/readings",
        token: "raw-token-123",
      });
      restore.forEach((undo) => undo());
      expect(registerStub.calledOnce).to.equal(true);
      expect(prefixModel.called).to.equal(false);
    });

    it("counts a newly blocked bot for the weekly report instead of emailing admins", async () => {
      stubAnalysisDeps({ clientIps: [] });
      registerStub.resolves({ success: true, inserted: true });
      const record = sinon.stub().resolves();
      const restore = rewireToken.__set__("recordSecurityEvent", record);
      await rewireToken.analyzeIPRequestPatterns({
        ip: "99.80.25.45",
        endpoint: "/api/v2/devices/readings",
        token: "raw-token-123",
      });
      restore();
      expect(record.calledOnceWith("bot_ip_blocked", "99.80")).to.equal(true);
    });
  });
});
