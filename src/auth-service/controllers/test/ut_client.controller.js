require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const httpStatus = require("http-status");
const rewire = require("rewire");
const clientUtil = require("@utils/client.util");

const createClient = rewire("@controllers/client.controller");
const realExtractErrors = require("@utils/shared").extractErrorsFromRequest;
const mockBadRequest = () => [{ param: "key", message: "required" }];

describe("createClient", () => {
  let req, res, next;

  beforeEach(() => {
    req = { query: { tenant: "airqo" }, body: {}, params: {} };
    res = {
      status: sinon.stub().returnsThis(),
      json: sinon.stub(),
      headersSent: false,
    };
    next = sinon.stub();
  });

  afterEach(() => {
    sinon.restore();
    createClient.__set__("extractErrorsFromRequest", realExtractErrors);
  });

  describe("create()", () => {
    it("should create a client successfully", async () => {
      sinon.stub(clientUtil, "createClient").resolves({
        success: true,
        status: httpStatus.CREATED,
        message: "Client created successfully",
        data: { clientId: "client123" },
      });

      await createClient.create(req, res, next);

      expect(res.status.calledWith(httpStatus.CREATED)).to.be.true;
      expect(res.json.calledWithMatch({ success: true, created_client: sinon.match.object })).to.be.true;
    });

    it("should handle client creation failure", async () => {
      sinon.stub(clientUtil, "createClient").resolves({
        success: false,
        status: httpStatus.INTERNAL_SERVER_ERROR,
        message: "Failed to create client",
        errors: { message: "Client creation error" },
      });

      await createClient.create(req, res, next);

      expect(res.status.calledWith(httpStatus.INTERNAL_SERVER_ERROR)).to.be.true;
    });

    it("should handle bad request errors", async () => {
      createClient.__set__("extractErrorsFromRequest", mockBadRequest);

      await createClient.create(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should handle unexpected errors", async () => {
      sinon.stub(clientUtil, "createClient").rejects(new Error("Unexpected error"));

      await createClient.create(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("list()", () => {
    it("should list clients successfully", async () => {
      sinon.stub(clientUtil, "listClients").resolves({
        success: true,
        status: httpStatus.OK,
        message: "Clients listed successfully",
        data: [{ clientId: "client123" }],
      });

      await createClient.list(req, res, next);

      expect(res.status.calledWith(httpStatus.OK)).to.be.true;
      expect(res.json.calledWithMatch({ success: true, clients: sinon.match.array })).to.be.true;
    });

    it("should forward pagination meta from the util layer", async () => {
      const meta = { total: 192, skip: 0, limit: 100, page: 1, pages: 2 };
      sinon.stub(clientUtil, "listClients").resolves({
        success: true,
        status: httpStatus.OK,
        message: "Clients listed successfully",
        data: [{ clientId: "client123" }],
        meta,
      });

      await createClient.list(req, res, next);

      expect(res.status.calledWith(httpStatus.OK)).to.be.true;
      expect(res.json.calledWithMatch({ success: true, meta })).to.be.true;
    });

    it("should omit meta when the util layer doesn't provide it", async () => {
      sinon.stub(clientUtil, "listClients").resolves({
        success: true,
        status: httpStatus.OK,
        message: "Clients listed successfully",
        data: [{ clientId: "client123" }],
      });

      await createClient.list(req, res, next);

      const jsonArg = res.json.firstCall.args[0];
      expect(jsonArg.meta).to.be.undefined;
    });

    it("should handle client listing failure", async () => {
      sinon.stub(clientUtil, "listClients").resolves({
        success: false,
        status: httpStatus.INTERNAL_SERVER_ERROR,
        message: "Failed to list clients",
        errors: { message: "Error" },
      });

      await createClient.list(req, res, next);

      expect(res.status.calledWith(httpStatus.INTERNAL_SERVER_ERROR)).to.be.true;
    });

    it("should handle bad request errors", async () => {
      createClient.__set__("extractErrorsFromRequest", mockBadRequest);

      await createClient.list(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should handle unexpected errors", async () => {
      sinon.stub(clientUtil, "listClients").rejects(new Error("Unexpected error"));

      await createClient.list(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("delete()", () => {
    it("should delete client successfully", async () => {
      sinon.stub(clientUtil, "deleteClient").resolves({
        success: true,
        status: httpStatus.OK,
        message: "Client deleted successfully",
        data: { clientId: "client123" },
      });

      await createClient.delete(req, res, next);

      expect(res.status.calledWith(httpStatus.OK)).to.be.true;
      expect(res.json.calledWithMatch({ success: true, deleted_client: sinon.match.object })).to.be.true;
    });

    it("should handle client deletion failure", async () => {
      sinon.stub(clientUtil, "deleteClient").resolves({
        success: false,
        status: httpStatus.INTERNAL_SERVER_ERROR,
        message: "Failed to delete client",
        errors: { message: "Error" },
      });

      await createClient.delete(req, res, next);

      expect(res.status.calledWith(httpStatus.INTERNAL_SERVER_ERROR)).to.be.true;
    });

    it("should handle bad request errors", async () => {
      createClient.__set__("extractErrorsFromRequest", mockBadRequest);

      await createClient.delete(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should handle unexpected errors", async () => {
      sinon.stub(clientUtil, "deleteClient").rejects(new Error("Unexpected error"));

      await createClient.delete(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });

  describe("update()", () => {
    it("should update client successfully", async () => {
      sinon.stub(clientUtil, "updateClient").resolves({
        success: true,
        status: httpStatus.OK,
        message: "Client updated successfully",
        data: { clientId: "client123" },
      });

      await createClient.update(req, res, next);

      expect(res.status.calledWith(httpStatus.OK)).to.be.true;
      expect(res.json.calledWithMatch({ success: true, updated_client: sinon.match.object })).to.be.true;
    });

    it("should handle client update failure", async () => {
      sinon.stub(clientUtil, "updateClient").resolves({
        success: false,
        status: httpStatus.INTERNAL_SERVER_ERROR,
        message: "Failed to update client",
        errors: { message: "Error" },
      });

      await createClient.update(req, res, next);

      expect(res.status.calledWith(httpStatus.INTERNAL_SERVER_ERROR)).to.be.true;
    });

    it("should handle bad request errors", async () => {
      createClient.__set__("extractErrorsFromRequest", mockBadRequest);

      await createClient.update(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should handle unexpected errors", async () => {
      sinon.stub(clientUtil, "updateClient").rejects(new Error("Unexpected error"));

      await createClient.update(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });
  describe("declineClientActivation()", () => {
    it("returns the declined client on success", async () => {
      sinon.stub(clientUtil, "declineClientActivation").resolves({
        success: true,
        status: httpStatus.OK,
        message: "AirQo API client activation request declined",
        data: { _id: "client123", isActive: false },
      });

      await createClient.declineClientActivation(req, res, next);

      expect(res.status.calledWith(httpStatus.OK)).to.be.true;
      expect(
        res.json.calledWithMatch({
          success: true,
          message: "AirQo API client activation request declined",
          declined_client: { _id: "client123", isActive: false },
        })
      ).to.be.true;
    });

    it("defaults the tenant when none is given", async () => {
      req.query = {};
      const stub = sinon
        .stub(clientUtil, "declineClientActivation")
        .resolves({ success: true, data: {} });

      await createClient.declineClientActivation(req, res, next);

      expect(stub.firstCall.args[0].query.tenant).to.be.a("string").and.not.empty;
      expect(res.status.calledWith(httpStatus.OK)).to.be.true;
    });

    it("passes a util failure through with its status", async () => {
      sinon.stub(clientUtil, "declineClientActivation").resolves({
        success: false,
        status: httpStatus.CONFLICT,
        message: "Client is already active",
        errors: { message: "Deactivate it instead" },
      });

      await createClient.declineClientActivation(req, res, next);

      expect(res.status.calledWith(httpStatus.CONFLICT)).to.be.true;
      expect(
        res.json.calledWithMatch({
          success: false,
          errors: { message: "Deactivate it instead" },
        })
      ).to.be.true;
    });

    it("defaults a failure without status or errors to 500", async () => {
      sinon
        .stub(clientUtil, "declineClientActivation")
        .resolves({ success: false });

      await createClient.declineClientActivation(req, res, next);

      expect(res.status.calledWith(httpStatus.INTERNAL_SERVER_ERROR)).to.be.true;
      expect(
        res.json.calledWithMatch({ errors: { message: "Internal Server Error" } })
      ).to.be.true;
    });

    it("does nothing more when the util already responded", async () => {
      sinon.stub(clientUtil, "declineClientActivation").resolves(undefined);

      await createClient.declineClientActivation(req, res, next);

      expect(res.status.called).to.be.false;
    });

    it("handles bad request errors", async () => {
      createClient.__set__("extractErrorsFromRequest", mockBadRequest);

      await createClient.declineClientActivation(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("handles unexpected errors", async () => {
      sinon
        .stub(clientUtil, "declineClientActivation")
        .rejects(new Error("Unexpected error"));

      await createClient.declineClientActivation(req, res, next);

      expect(next.calledOnce).to.be.true;
      expect(next.firstCall.args[0].statusCode).to.equal(
        httpStatus.INTERNAL_SERVER_ERROR
      );
    });
  });
});
