require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const tokenUtil = require("@utils/token.util");
const controller = require("@controllers/token.controller");

// Every handler passes the outcome of its util on in the same way.
const handlers = {
  list: "listAccessToken",
  listExpired: "listExpiredTokens",
  listExpiring: "listExpiringTokens",
  create: "createAccessToken",
  delete: "deleteAccessToken",
  regenerate: "regenerateAccessToken",
  update: "updateAccessToken",
};
[
  "blackListIp",
  "blackListIps",
  "removeBlacklistedIp",
  "listBlacklistedIp",
  "blackListIpRange",
  "bulkInsertBlacklistIpRanges",
  "removeBlacklistedIpRange",
  "listBlacklistedIpRange",
  "getWhitelistedIPStats",
  "whiteListIp",
  "bulkWhiteListIps",
  "removeWhitelistedIp",
  "listWhitelistedIp",
  "listUnknownIPs",
  "blackListIpPrefix",
  "bulkInsertBlacklistIpPrefix",
  "removeBlacklistedIpPrefix",
  "listBlacklistedIpPrefix",
  "ipPrefix",
  "bulkInsertIpPrefix",
  "removeIpPrefix",
  "listIpPrefix",
  "getBotLikeIPStats",
  "createBlockedDomain",
  "listBlockedDomains",
  "removeBlockedDomain",
  "createBlockedASN",
  "listBlockedASNs",
  "deleteBlockedASN",
  "listFlaggedTokens",
  "listBypassedTokens",
  "searchTokens",
  "resolveFlaggedToken",
].forEach((name) => {
  handlers[name] = name;
});

describe("token controller responses", () => {
  let res, next, req;

  beforeEach(() => {
    req = { query: {}, params: {}, body: {}, headers: {} };
    res = {
      headersSent: false,
      status: sinon.stub().returnsThis(),
      json: sinon.stub().returnsThis(),
    };
    next = sinon.spy();
  });
  afterEach(() => sinon.restore());

  Object.entries(handlers).forEach(([handler, util]) => {
    describe(handler, () => {
      it("answers with the status and message of its util", async () => {
        sinon
          .stub(tokenUtil, util)
          .resolves({ success: true, status: 202, message: "done", data: {} });
        await controller[handler](req, res, next);
        expect(res.status.calledOnceWith(202)).to.equal(true);
        expect(res.json.firstCall.args[0].message).to.equal("done");
        expect(next.called).to.equal(false);
      });

      it("passes a failure on with its errors", async () => {
        const errors = { message: "why" };
        sinon
          .stub(tokenUtil, util)
          .resolves({ success: false, status: 409, message: "no", errors });
        await controller[handler](req, res, next);
        expect(res.status.calledOnceWith(409)).to.equal(true);
        expect(res.json.firstCall.args[0]).to.deep.include({
          message: "no",
          errors,
        });
      });

      it("answers 500 when its util throws", async () => {
        sinon.stub(tokenUtil, util).rejects(new Error("broken"));
        await controller[handler](req, res, next);
        expect(res.json.called).to.equal(false);
        expect(next.calledOnce).to.equal(true);
        expect(next.firstCall.args[0].statusCode).to.equal(500);
      });

      it("adds nothing when its util has already answered", async () => {
        sinon.stub(tokenUtil, util).resolves(undefined);
        await controller[handler](req, res, next);
        expect(res.json.called).to.equal(false);
        expect(next.called).to.equal(false);
      });
    });
  });
});
