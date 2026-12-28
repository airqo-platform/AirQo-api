require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const dns = require("dns");
const httpStatus = require("http-status");

const TENANT = "airqo";
const UNKNOWN_ID = "64b7f0f0f0f0f0f0f0f0f0f0";
const testUserPassword = () =>
  `Aa1!${require("crypto").randomBytes(9).toString("base64url")}`;

describe("client util: activation requests, approval and decline (in-memory MongoDB)", function () {
  this.timeout(30000);

  let UserModel, ClientModel, clientUtil, mailer, constants;
  let runId = 0;
  let owner, admin;
  let savedSupportEmail;

  before(async () => {
    const { getIsConnected } = require("@config/database");
    const deadline = Date.now() + 20000;
    while (!getIsConnected() && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (!getIsConnected()) throw new Error("in-memory MongoDB never connected");
    UserModel = require("@models/User");
    ClientModel = require("@models/Client");
    clientUtil = require("@utils/client.util");
    mailer = require("@utils/common/mailer.util");
    constants = require("@config/constants");
  });

  const makeUser = (name) =>
    UserModel(TENANT).create({
      email: `${name}.${runId}.${Date.now()}@example.com`,
      firstName: name,
      lastName: "Tester",
      userName: `${name}.${runId}.${Date.now()}`,
      password: testUserPassword(),
      verified: true,
    });

  const makeClient = (fields = {}) =>
    ClientModel(TENANT).create({
      user_id: owner._id,
      name: `Client ${runId}`,
      ...fields,
    });

  const reload = (client) => ClientModel(TENANT).findById(client._id).lean();

  const req = (client, { body = {}, user = admin } = {}) => ({
    query: { tenant: TENANT },
    params: { client_id: String(client._id || client) },
    body,
    user: user ? { _id: user._id } : undefined,
  });

  beforeEach(async () => {
    runId += 1;
    for (const name of Object.keys(mailer)) {
      if (typeof mailer[name] === "function") {
        sinon.stub(mailer, name).resolves({ success: true, status: httpStatus.OK });
      }
    }
    sinon.stub(dns.promises, "resolveTxt").resolves([["v=spf1 include:x ~all"]]);
    owner = await makeUser("owner");
    admin = await makeUser("admin");
    // The support notification is only sent when a recipient is configured.
    savedSupportEmail = constants.SUPPORT_EMAIL;
    constants.SUPPORT_EMAIL = "support@example.com";
  });

  afterEach(() => {
    constants.SUPPORT_EMAIL = savedSupportEmail;
    sinon.restore();
  });

  describe("activateClientRequest", () => {
    it("marks the request pending, counts it and emails the owner and support", async () => {
      const client = await makeClient();
      const next = sinon.spy();

      const result = await clientUtil.activateClientRequest(req(client), next);

      expect(next.called).to.be.false;
      expect(result).to.include({
        success: true,
        message: "activation request successfully received",
      });
      const saved = await reload(client);
      expect(saved.activationRequest.status).to.equal("pending");
      expect(saved.activationRequest.requestCount).to.equal(1);
      expect(saved.activationRequest.requestedAt).to.be.instanceOf(Date);
      expect(mailer.clientActivationRequest.calledOnce).to.be.true;
      expect(mailer.clientActivationRequestAdmin.calledOnce).to.be.true;
      expect(mailer.clientActivationRequest.firstCall.args[0].requestNumber).to.equal(1);
      expect(mailer.clientActivationRequestAdmin.firstCall.args[0].requestNumber).to.equal(1);
    });

    it("tells support, and only support, about the requester's account", async () => {
      dns.promises.resolveTxt.resolves([["v=spf1 -all"]]);
      const client = await makeClient();

      await clientUtil.activateClientRequest(req(client), sinon.spy());

      const { signals } = mailer.clientActivationRequestAdmin.firstCall.args[0];
      expect(signals.accountCreatedAt).to.be.instanceOf(Date);
      expect(signals).to.deep.include({
        verified: true,
        verifiedAtLogin: true,
        emailDomain: "example.com",
        emailRisks: ["receive_only_domain"],
      });
      expect(mailer.clientActivationRequest.firstCall.args[0]).to.not.have.property("signals");
    });

    it("knows which accounts had to confirm their email", async () => {
      await UserModel(TENANT).updateOne({ _id: owner._id }, { analyticsVersion: 3 });
      const client = await makeClient();
      await clientUtil.activateClientRequest(req(client), sinon.spy());
      const { signals } = mailer.clientActivationRequestAdmin.firstCall.args[0];
      expect(signals.verifiedAtLogin).to.be.false;
    });

    it("emails the owner without waiting for the account details", async () => {
      let answerDns;
      dns.promises.resolveTxt.returns(new Promise((resolve) => (answerDns = resolve)));
      const client = await makeClient();
      const ownerEmailed = new Promise((resolve) =>
        mailer.clientActivationRequest.callsFake(async () => {
          resolve();
          return { success: true, status: httpStatus.OK };
        }),
      );

      const pending = clientUtil.activateClientRequest(req(client), sinon.spy());
      await ownerEmailed;
      expect(mailer.clientActivationRequestAdmin.called).to.be.false;

      answerDns([["v=spf1 -all"]]);
      expect((await pending).success).to.be.true;
      expect(mailer.clientActivationRequestAdmin.calledOnce).to.be.true;
    });

    it("still notifies support when the account details can't be read", async () => {
      const client = await makeClient();
      sinon.stub(UserModel(TENANT), "findOne").throws(new Error("db down"));
      const result = await clientUtil.activateClientRequest(req(client), sinon.spy());
      expect(result.success).to.be.true;
      expect(mailer.clientActivationRequestAdmin.calledOnce).to.be.true;
      expect(mailer.clientActivationRequestAdmin.firstCall.args[0].signals).to.equal(null);
    });

    it("counts a repeat inside the cooldown without emailing anyone again", async () => {
      const client = await makeClient();
      await clientUtil.activateClientRequest(req(client), sinon.spy());
      mailer.clientActivationRequest.resetHistory();
      mailer.clientActivationRequestAdmin.resetHistory();

      const result = await clientUtil.activateClientRequest(req(client), sinon.spy());

      expect(result).to.include({
        success: true,
        message: "activation request successfully received",
        status: httpStatus.OK,
      });
      const saved = await reload(client);
      expect(saved.activationRequest.status).to.equal("pending");
      expect(saved.activationRequest.requestCount).to.equal(2);
      expect(mailer.clientActivationRequest.called).to.be.false;
      expect(mailer.clientActivationRequestAdmin.called).to.be.false;
    });

    it("emails again once the pending request is older than the cooldown", async () => {
      const cooldownMs =
        constants.CLIENT_ACTIVATION_REQUEST_COOLDOWN_HOURS * 60 * 60 * 1000;
      const client = await makeClient({
        activationRequest: {
          status: "pending",
          requestedAt: new Date(Date.now() - cooldownMs - 60000),
          requestCount: 1,
        },
      });

      await clientUtil.activateClientRequest(req(client), sinon.spy());

      const saved = await reload(client);
      expect(saved.activationRequest.requestCount).to.equal(2);
      expect(mailer.clientActivationRequestAdmin.calledOnce).to.be.true;
    });

    it("reopens a declined request as pending and clears the old review", async () => {
      const client = await makeClient({
        activationRequest: {
          status: "declined",
          requestedAt: new Date(Date.now() - 1000),
          requestCount: 1,
          reviewedAt: new Date(),
          reviewedBy: admin._id,
          declineReason: "Tell us more",
        },
      });

      await clientUtil.activateClientRequest(req(client), sinon.spy());

      const saved = await reload(client);
      expect(saved.activationRequest.status).to.equal("pending");
      expect(saved.activationRequest.requestCount).to.equal(2);
      expect(saved.activationRequest).to.not.have.property("declineReason");
      expect(saved.activationRequest).to.not.have.property("reviewedBy");
      expect(mailer.clientActivationRequestAdmin.calledOnce).to.be.true;
    });

    it("gives a reopened request a new request number for its emails", async () => {
      const client = await makeClient({
        activationRequest: { status: "declined", requestCount: 1 },
      });

      await clientUtil.activateClientRequest(req(client), sinon.spy());

      expect(mailer.clientActivationRequestAdmin.firstCall.args[0].requestNumber).to.equal(2);
    });

    it("does nothing when the client was activated between the read and the claim", async () => {
      const client = await makeClient({ isActive: true });
      const Model = ClientModel(TENANT);
      const realList = Model.list.bind(Model);
      sinon.stub(Model, "list").callsFake(async (...args) => {
        const response = await realList(...args);
        response.data = response.data.map((c) => ({ ...c, isActive: false }));
        return response;
      });

      const result = await clientUtil.activateClientRequest(req(client), sinon.spy());

      expect(result).to.include({ success: true, status: httpStatus.OK });
      const saved = await reload(client);
      expect(saved.isActive).to.be.true;
      expect(saved).to.not.have.property("activationRequest");
      expect(mailer.clientActivationRequest.called).to.be.false;
      expect(mailer.clientActivationRequestAdmin.called).to.be.false;
    });

    it("releases the cooldown when neither notification is accepted, so a retry notifies", async () => {
      mailer.clientActivationRequest.resolves({ success: false, message: "queue down" });
      mailer.clientActivationRequestAdmin.resolves({ success: false, message: "queue down" });
      const client = await makeClient();

      const result = await clientUtil.activateClientRequest(req(client), sinon.spy());

      expect(result.success).to.be.false;
      let saved = await reload(client);
      expect(saved.activationRequest.status).to.equal("pending");
      expect(saved.activationRequest).to.not.have.property("requestedAt");

      mailer.clientActivationRequest.resolves({ success: true, status: httpStatus.OK });
      mailer.clientActivationRequestAdmin.resolves({ success: true });
      mailer.clientActivationRequestAdmin.resetHistory();
      await clientUtil.activateClientRequest(req(client), sinon.spy());

      saved = await reload(client);
      expect(saved.activationRequest.requestedAt).to.be.instanceOf(Date);
      expect(mailer.clientActivationRequestAdmin.calledOnce).to.be.true;
    });

    it("keeps the cooldown when at least one notification is accepted", async () => {
      mailer.clientActivationRequest.resolves({ success: false, message: "queue down" });
      const client = await makeClient();

      await clientUtil.activateClientRequest(req(client), sinon.spy());

      const saved = await reload(client);
      expect(saved.activationRequest.requestedAt).to.be.instanceOf(Date);
    });

    it("leaves an already active client's state alone, as before", async () => {
      const client = await makeClient({ isActive: true });

      const result = await clientUtil.activateClientRequest(req(client), sinon.spy());

      expect(result.success).to.be.true;
      const saved = await reload(client);
      expect(saved).to.not.have.property("activationRequest");
    });
  });

  describe("declineClientActivation", () => {
    it("declines with a reason, records the reviewer and emails the owner", async () => {
      const client = await makeClient({
        activationRequest: { status: "pending", requestedAt: new Date(), requestCount: 3 },
      });

      const result = await clientUtil.declineClientActivation(
        req(client, { body: { reason: "  Please tell us how you will use the data  " } }),
        sinon.spy()
      );

      expect(result.success).to.be.true;
      expect(result.status).to.equal(httpStatus.OK);
      expect(result.message).to.equal("AirQo API client activation request declined");
      expect(result.data.isActive).to.be.false;
      expect(result.data.activationRequest.status).to.equal("declined");
      expect(result.data).to.not.have.property("client_id");

      const saved = await reload(client);
      expect(saved.isActive).to.be.false;
      expect(saved.activationRequest.status).to.equal("declined");
      expect(saved.activationRequest.declineReason).to.equal(
        "Please tell us how you will use the data"
      );
      expect(String(saved.activationRequest.reviewedBy)).to.equal(String(admin._id));
      expect(saved.activationRequest.reviewedAt).to.be.instanceOf(Date);
      expect(saved.activationRequest.requestCount).to.equal(3);

      expect(mailer.clientActivationDeclined.calledOnce).to.be.true;
      const emailArgs = mailer.clientActivationDeclined.firstCall.args[0];
      expect(emailArgs).to.include({
        email: owner.email,
        name: "owner",
        client_id: String(client._id),
        clientName: client.name,
        reason: "Please tell us how you will use the data",
      });
    });

    it("declines a client that never recorded a request (pre-existing requests)", async () => {
      const client = await makeClient();

      const result = await clientUtil.declineClientActivation(req(client), sinon.spy());

      expect(result.success).to.be.true;
      const saved = await reload(client);
      expect(saved.activationRequest.status).to.equal("declined");
      expect(saved.activationRequest).to.not.have.property("declineReason");
      expect(mailer.clientActivationDeclined.firstCall.args[0].reason).to.equal(null);
    });

    it("refuses to decline an active client with 409", async () => {
      const client = await makeClient({ isActive: true });

      const result = await clientUtil.declineClientActivation(req(client), sinon.spy());

      expect(result.success).to.be.false;
      expect(result.status).to.equal(httpStatus.CONFLICT);
      expect(mailer.clientActivationDeclined.called).to.be.false;
      const saved = await reload(client);
      expect(saved.isActive).to.be.true;
      expect(saved).to.not.have.property("activationRequest");
    });

    it("returns 404 for an unknown client", async () => {
      const result = await clientUtil.declineClientActivation(
        req(UNKNOWN_ID),
        sinon.spy()
      );

      expect(result.success).to.be.false;
      expect(result.status).to.equal(httpStatus.NOT_FOUND);
    });

    it("still succeeds when looking up the owner fails after the decline is saved", async () => {
      const client = await makeClient();
      sinon.stub(UserModel(TENANT), "findById").throws(new Error("users down"));
      const next = sinon.spy();

      const result = await clientUtil.declineClientActivation(req(client), next);

      expect(next.called).to.be.false;
      expect(result.success).to.be.true;
      expect((await reload(client)).activationRequest.status).to.equal("declined");
      expect(mailer.clientActivationDeclined.called).to.be.false;
    });

    it("still succeeds when the decline email fails", async () => {
      mailer.clientActivationDeclined.resolves({ success: false, message: "smtp down" });
      const client = await makeClient();

      const result = await clientUtil.declineClientActivation(req(client), sinon.spy());

      expect(result.success).to.be.true;
      expect((await reload(client)).activationRequest.status).to.equal("declined");
    });
  });

  describe("activateClient", () => {
    it("records the approval and clears an earlier decline reason", async () => {
      const client = await makeClient({
        activationRequest: {
          status: "declined",
          requestCount: 1,
          declineReason: "old reason",
        },
      });

      const result = await clientUtil.activateClient(
        req(client, { body: { isActive: "true" } }),
        sinon.spy()
      );

      expect(result.success).to.be.true;
      expect(result.data.action).to.equal("activate");
      const saved = await reload(client);
      expect(saved.isActive).to.be.true;
      expect(saved.activationRequest.status).to.equal("approved");
      expect(String(saved.activationRequest.reviewedBy)).to.equal(String(admin._id));
      expect(saved.activationRequest).to.not.have.property("declineReason");
      expect(saved.activationRequest.requestCount).to.equal(1);
    });

    it("leaves the request record alone on deactivation", async () => {
      const client = await makeClient({
        isActive: true,
        activationRequest: { status: "approved", requestCount: 1 },
      });

      await clientUtil.activateClient(
        req(client, { body: { isActive: "false" } }),
        sinon.spy()
      );

      const saved = await reload(client);
      expect(saved.isActive).to.be.false;
      expect(saved.activationRequest.status).to.equal("approved");
    });
  });

  describe("createClient", () => {
    it("creates the client inactive and drops any review state or operators in the body", async () => {
      const next = sinon.spy();

      const result = await clientUtil.createClient(
        {
          query: { tenant: TENANT },
          body: {
            user_id: owner._id,
            name: "Self-approved",
            isActive: true,
            activationRequest: { status: "approved", reviewedBy: owner._id },
            "activationRequest.status": "approved",
            $set: { isActive: true },
          },
        },
        next
      );

      expect(next.called).to.be.false;
      expect(result.success).to.be.true;
      const saved = await ClientModel(TENANT).findOne({ name: "Self-approved" }).lean();
      expect(saved.isActive).to.be.false;
      expect(saved).to.not.have.property("activationRequest");
      expect(saved.client_secret).to.be.a("string").with.lengthOf(100);
    });
  });

  describe("updateClient", () => {
    it("ignores a $set operator smuggled into the body (no self-activation)", async () => {
      const client = await makeClient();

      await clientUtil.updateClient(
        req(client, {
          body: { $set: { isActive: true }, description: "updated" },
          user: owner,
        }),
        sinon.spy()
      );

      const saved = await reload(client);
      expect(saved.isActive).to.be.false;
      expect(saved.description).to.equal("updated");
    });

    it("ignores attempts to set the review state", async () => {
      const client = await makeClient({
        activationRequest: { status: "declined", requestCount: 1 },
      });

      await clientUtil.updateClient(
        req(client, {
          body: {
            activationRequest: { status: "approved" },
            "activationRequest.status": "approved",
            name: "Renamed",
          },
          user: owner,
        }),
        sinon.spy()
      );

      const saved = await reload(client);
      expect(saved.name).to.equal("Renamed");
      expect(saved.activationRequest.status).to.equal("declined");
    });
  });
});
