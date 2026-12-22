require("module-alias/register");
const chai = require("chai");
const expect = chai.expect;
const sinon = require("sinon");
const rewire = require("rewire");
const httpStatus = require("http-status");
const mongoose = require("mongoose");

const rewireToken = rewire("@utils/token.util");

const CLIENT_ID = new mongoose.Types.ObjectId();
const USER_ID = new mongoose.Types.ObjectId();

// Builds a stub model whose find() chain resolves to `docs` and records the
// filter passed in, so tests can assert on the Mongo query that was built.
const tokenModelStub = (docs, total = docs.length) => {
  const calls = { find: [], count: [] };
  const chain = {
    select: sinon.stub().returnsThis(),
    sort: sinon.stub().returnsThis(),
    skip: sinon.stub().returnsThis(),
    limit: sinon.stub().returnsThis(),
    lean: sinon.stub().resolves(docs),
  };
  const model = {
    find: (filter) => {
      calls.find.push(filter);
      return chain;
    },
    countDocuments: (filter) => {
      calls.count.push(filter);
      return Promise.resolve(total);
    },
  };
  return { factory: () => model, calls, chain };
};

const leanFindStub = (results) => {
  const calls = [];
  const queue = Array.isArray(results[0]) ? [...results] : [results];
  return {
    calls,
    factory: () => ({
      find: (filter) => {
        calls.push(filter);
        const next = queue.length > 1 ? queue.shift() : queue[0];
        return {
          select: sinon.stub().returns({ lean: sinon.stub().resolves(next) }),
        };
      },
    }),
  };
};

describe("token util — searchTokens()", () => {
  let next, origAccess, origClient, origUser;

  beforeEach(() => {
    next = sinon.stub();
    origAccess = rewireToken.__get__("AccessTokenModel");
    origClient = rewireToken.__get__("ClientModel");
    origUser = rewireToken.__get__("UserModel");
  });

  afterEach(() => {
    rewireToken.__set__("AccessTokenModel", origAccess);
    rewireToken.__set__("ClientModel", origClient);
    rewireToken.__set__("UserModel", origUser);
    sinon.restore();
  });

  const req = (query) => ({ query: { tenant: "airqo", ...query } });

  it("builds a case-insensitive, regex-escaped partial match for search", async () => {
    const tokens = tokenModelStub([]);
    rewireToken.__set__("AccessTokenModel", tokens.factory);

    const result = await rewireToken.searchTokens(req({ search: "open.aq (epic)" }), next);

    expect(result.success).to.equal(true);
    expect(result.data).to.deep.equal([]);
    const filter = tokens.calls.find[0];
    expect(filter.name.$options).to.equal("i");
    expect(filter.name.$regex).to.equal("open\\.aq \\(epic\\)");
    expect(new RegExp(filter.name.$regex, "i").test("OpenAQ")).to.equal(false);
    expect(new RegExp(filter.name.$regex, "i").test("My OPEN.AQ (EPIC) key")).to.equal(true);
  });

  it("keeps name as an exact match", async () => {
    const tokens = tokenModelStub([]);
    rewireToken.__set__("AccessTokenModel", tokens.factory);

    await rewireToken.searchTokens(req({ name: "OpenAQ EPIC" }), next);

    expect(tokens.calls.find[0]).to.deep.equal({ name: "OpenAQ EPIC" });
  });

  it("anchors token_suffix to the end of the token", async () => {
    const tokens = tokenModelStub([]);
    rewireToken.__set__("AccessTokenModel", tokens.factory);

    await rewireToken.searchTokens(req({ token_suffix: "rpfn" }), next);

    const { $regex, $options } = tokens.calls.find[0].token;
    const re = new RegExp($regex, $options);
    expect(re.test("ABCDEFRPFN")).to.equal(true);
    expect(re.test("RPFNABCDEF")).to.equal(false);
  });

  it("combines multiple filters with $and", async () => {
    const tokens = tokenModelStub([]);
    rewireToken.__set__("AccessTokenModel", tokens.factory);

    await rewireToken.searchTokens(
      req({ search: "openaq", client_id: CLIENT_ID.toString() }),
      next
    );

    const filter = tokens.calls.find[0];
    expect(filter.$and).to.have.lengthOf(2);
    expect(filter.$and[1].client_id.toString()).to.equal(CLIENT_ID.toString());
  });

  it("returns an empty result without querying tokens when owner_email matches no user", async () => {
    const tokens = tokenModelStub([]);
    rewireToken.__set__("AccessTokenModel", tokens.factory);
    rewireToken.__set__("UserModel", leanFindStub([]).factory);

    const result = await rewireToken.searchTokens(req({ owner_email: "nobody@example.com" }), next);

    expect(result.success).to.equal(true);
    expect(result.data).to.deep.equal([]);
    expect(result.meta.total).to.equal(0);
    expect(tokens.calls.find).to.have.lengthOf(0);
  });

  it("matches owner_email case-insensitively and exactly, then filters by that user's clients", async () => {
    const tokens = tokenModelStub([]);
    const users = leanFindStub([{ _id: USER_ID }]);
    const clients = leanFindStub([{ _id: CLIENT_ID }]);
    rewireToken.__set__("AccessTokenModel", tokens.factory);
    rewireToken.__set__("UserModel", users.factory);
    rewireToken.__set__("ClientModel", clients.factory);

    await rewireToken.searchTokens(req({ owner_email: "Russ@OpenAQ.org" }), next);

    const re = new RegExp(users.calls[0].email.$regex, users.calls[0].email.$options);
    expect(re.test("russ@openaq.org")).to.equal(true);
    expect(re.test("xrusss@openaq.org")).to.equal(false);
    expect(re.test("russ@openaqXorg")).to.equal(false);
    expect(tokens.calls.find[0].client_id.$in).to.deep.equal([CLIENT_ID]);
  });

  it("returns enriched tokens with owner, suspension state and only active bypasses", async () => {
    const future = new Date(Date.now() + 60 * 60 * 1000);
    const past = new Date(Date.now() - 60 * 60 * 1000);
    const docs = [
      {
        _id: "t1",
        name: "OpenAQ EPIC",
        token: "ABCDEFGHRPFN",
        client_id: CLIENT_ID,
        createdAt: past,
        request_pattern: {
          auto_suspended: true,
          suspension_reason: "High compromise activity",
          suspension_count: 1,
        },
        bypass_compromise_detection: true,
        bypass_compromise_detection_expires_at: past,
        bypass_ip_blacklist: true,
        bypass_ip_blacklist_expires_at: future,
      },
    ];
    const tokens = tokenModelStub(docs, 7);
    rewireToken.__set__("AccessTokenModel", tokens.factory);
    rewireToken.__set__(
      "ClientModel",
      leanFindStub([{ _id: CLIENT_ID, name: "OpenAQ", user_id: USER_ID }]).factory
    );
    rewireToken.__set__(
      "UserModel",
      leanFindStub([{ _id: USER_ID, email: "russ@openaq.org", firstName: "Russ", lastName: "B" }]).factory
    );

    const result = await rewireToken.searchTokens(req({ search: "openaq", limit: 5, skip: 0 }), next);

    expect(result.status).to.equal(httpStatus.OK);
    expect(result.meta).to.deep.equal({ total: 7, limit: 5, skip: 0 });
    const [t] = result.data;
    expect(t.token).to.equal("ABCDEFGHRPFN");
    expect(t.token_suffix).to.equal("RPFN");
    expect(t.client_name).to.equal("OpenAQ");
    expect(t.owner_email).to.equal("russ@openaq.org");
    expect(t.owner_name).to.equal("Russ B");
    expect(t.suspension.auto_suspended).to.equal(true);
    expect(t.suspension.suspension_count).to.equal(1);
    expect(t.bypasses).to.deep.equal([
      { type: "bypass_ip_blacklist", expires_at: future },
    ]);
    expect(tokens.chain.limit.calledWith(5)).to.equal(true);
  });

  it("calls next with an HttpError when the database fails", async () => {
    rewireToken.__set__("AccessTokenModel", () => ({
      find: () => {
        throw new Error("DB down");
      },
      countDocuments: () => Promise.resolve(0),
    }));

    const result = await rewireToken.searchTokens(req({ name: "x" }), next);

    expect(result).to.equal(undefined);
    expect(next.calledOnce).to.equal(true);
    expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
  });
});
