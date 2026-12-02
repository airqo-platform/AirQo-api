require("module-alias/register");
const chai = require("chai");
const { expect } = chai;
const sinon = require("sinon");
const rewire = require("rewire");
const httpStatus = require("http-status");
const { generateFilter } = require("@utils/common");
const ChecklistModel = require("@models/Checklist");
const ObjectId = require("mongoose").Types.ObjectId;
const chaiHttp = require("chai-http");
chai.use(chaiHttp);
const createChecklisteUtil = require("@utils/checklist.util");
const rewireChecklisteUtil = rewire("@utils/checklist.util");
const UserModel = require("@models/User");

describe("create checklist UTIL", () => {
  describe("list()", () => {
    let request;
    let listStub;
    let generateFilterStub;
    let origChecklistModel;

    beforeEach(() => {
      request = {
        query: { tenant: "tenant1", limit: 10, skip: 0 },
      };
      listStub = sinon.stub();
      origChecklistModel = rewireChecklisteUtil.__get__("ChecklistModel");
      rewireChecklisteUtil.__set__("ChecklistModel", () => ({ list: listStub }));
      generateFilterStub = sinon.stub(generateFilter, "checklists");
    });

    afterEach(() => {
      rewireChecklisteUtil.__set__("ChecklistModel", origChecklistModel);
      sinon.restore();
    });

    it("should return filterResponse when filterResponse.success is false", async () => {
      const filterResponse = { success: false };
      generateFilterStub.returns(filterResponse);
      listStub.resolves({ success: false });

      const result = await rewireChecklisteUtil.list(request);
      expect(result).to.have.property("success", false);
    });

    it("should return the result of ChecklistModel.list when filterResponse.success is true", async () => {
      const filterResponse = { success: true, filter: {} };
      const listResult = { success: true, data: [] };
      listStub.resolves(listResult);
      generateFilterStub.returns(filterResponse);

      const result = await rewireChecklisteUtil.list(request);
      expect(result).to.equal(listResult);
    });

    it("should return an error response when an error is thrown", async () => {
      const error = new Error("Test error");
      generateFilterStub.returns({ success: true, filter: {} });
      listStub.rejects(error);
      const next = sinon.stub();

      await rewireChecklisteUtil.list(request, next);
      expect(next.called).to.be.true;
    });
  });
  describe("create()", () => {
    let request;
    let findByIdStub;
    let registerStub;
    let origChecklistModel;
    let origUserModel;

    beforeEach(() => {
      request = {
        body: { user_id: "user1" },
        query: { tenant: "tenant1" },
      };
      findByIdStub = sinon.stub().returns({ lean: sinon.stub().resolves(null) });
      registerStub = sinon.stub();
      origChecklistModel = rewireChecklisteUtil.__get__("ChecklistModel");
      origUserModel = rewireChecklisteUtil.__get__("UserModel");
      rewireChecklisteUtil.__set__("ChecklistModel", () => ({ register: registerStub }));
      rewireChecklisteUtil.__set__("UserModel", () => ({ findById: findByIdStub }));
    });

    afterEach(() => {
      rewireChecklisteUtil.__set__("ChecklistModel", origChecklistModel);
      rewireChecklisteUtil.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should return an error response when user_id is empty", async () => {
      request.body.user_id = "";
      const next = sinon.stub();

      await rewireChecklisteUtil.create(request, next);
      expect(next.called).to.be.true;
    });

    it("should return an error response when user is not found", async () => {
      findByIdStub.returns({ lean: sinon.stub().resolves(null) });
      const next = sinon.stub();

      await rewireChecklisteUtil.create(request, next);
      expect(next.called).to.be.true;
    });

    it("should return the result of ChecklistModel.register when user is found", async () => {
      const user = { _id: "user1" };
      findByIdStub.returns({ lean: sinon.stub().resolves(user) });
      const registerResult = { success: true };
      registerStub.resolves(registerResult);
      const next = sinon.stub();

      const result = await rewireChecklisteUtil.create(request, next);
      expect(result).to.equal(registerResult);
    });

    it("should return an error response when an error is thrown", async () => {
      findByIdStub.returns({ lean: sinon.stub().rejects(new Error("Test error")) });
      const next = sinon.stub();

      await rewireChecklisteUtil.create(request, next);
      expect(next.called).to.be.true;
    });
  });
  describe("update()", () => {
    let request;
    let modifyStub;
    let origChecklistModel;

    beforeEach(() => {
      request = {
        query: { tenant: "tenant1" },
        body: { user: "user1" },
        params: { user_id: "user1" },
      };
      modifyStub = sinon.stub();
      origChecklistModel = rewireChecklisteUtil.__get__("ChecklistModel");
      rewireChecklisteUtil.__set__("ChecklistModel", () => ({ modify: modifyStub }));
    });

    afterEach(() => {
      rewireChecklisteUtil.__set__("ChecklistModel", origChecklistModel);
      sinon.restore();
    });

    it("should call next when items are missing from body", async () => {
      const next = sinon.stub();

      await rewireChecklisteUtil.update(request, next);
      expect(next.called).to.be.true;
    });

    it("should return the result of ChecklistModel.modify when item is provided", async () => {
      request.body.items = [{ title: "item1", completed: false }];
      const modifyResult = { success: true };
      modifyStub.resolves(modifyResult);
      const next = sinon.stub();

      const result = await rewireChecklisteUtil.update(request, next);
      expect(result).to.equal(modifyResult);
    });

    it("should call next when modify throws", async () => {
      request.body.items = [{ title: "item1" }];
      modifyStub.rejects(new Error("Test error"));
      const next = sinon.stub();

      await rewireChecklisteUtil.update(request, next);
      expect(next.called).to.be.true;
    });
  });
  describe("upsert()", () => {
    let request;
    let findOneAndUpdateStub;
    let generateFilterStub;
    let origChecklistModel;

    beforeEach(() => {
      request = {
        query: { tenant: "tenant1" },
        body: { user: "user1" },
      };
      findOneAndUpdateStub = sinon.stub();
      origChecklistModel = rewireChecklisteUtil.__get__("ChecklistModel");
      rewireChecklisteUtil.__set__("ChecklistModel", () => ({ modify: findOneAndUpdateStub }));
      generateFilterStub = sinon.stub(generateFilter, "checklists");
    });

    afterEach(() => {
      rewireChecklisteUtil.__set__("ChecklistModel", origChecklistModel);
      sinon.restore();
    });

    it("should return modify result when modify returns success false", async () => {
      generateFilterStub.returns({});
      findOneAndUpdateStub.resolves({ success: false });

      const result = await rewireChecklisteUtil.upsert(request);
      expect(result).to.have.property("success", false);
    });

    it("should return the result of ChecklistModel.modify when filterResponse.success is true", async () => {
      const modifyResult = { success: true };
      generateFilterStub.returns({ success: true, filter: {} });
      findOneAndUpdateStub.resolves(modifyResult);

      const result = await rewireChecklisteUtil.upsert(request);
      expect(result).to.have.property("success", true);
    });

    it("should return an error response when an error is thrown", async () => {
      generateFilterStub.returns({ success: true, filter: {} });
      findOneAndUpdateStub.rejects(new Error("Test error"));
      const next = sinon.stub();

      await rewireChecklisteUtil.upsert(request, next);
      expect(next.called).to.be.true;
    });
  });
  describe("delete()", () => {
    let origChecklistModel, removeStub, filterStub;

    beforeEach(() => {
      removeStub = sinon.stub();
      origChecklistModel = rewireChecklisteUtil.__get__("ChecklistModel");
      rewireChecklisteUtil.__set__("ChecklistModel", () => ({ remove: removeStub }));
      filterStub = sinon.stub(generateFilter, "checklists");
    });

    afterEach(() => {
      rewireChecklisteUtil.__set__("ChecklistModel", origChecklistModel);
      sinon.restore();
    });

    it("removes the checklists matching the request's filter and returns the model's response", async () => {
      const filter = { user_id: new ObjectId() };
      filterStub.returns(filter);
      const modelResponse = { success: true, message: "removed", status: httpStatus.OK };
      removeStub.resolves(modelResponse);
      const next = sinon.spy();

      const result = await rewireChecklisteUtil.delete({ query: { tenant: "airqo" }, params: {} }, next);

      expect(result).to.deep.equal(modelResponse);
      expect(removeStub.firstCall.args[0]).to.deep.equal({ filter });
      expect(next.called).to.equal(false);
    });

    it("passes a 500 to next() when removal throws", async () => {
      filterStub.returns({});
      removeStub.rejects(new Error("db down"));
      const next = sinon.spy();

      const result = await rewireChecklisteUtil.delete({ query: { tenant: "airqo" }, params: {} }, next);

      expect(result).to.equal(undefined);
      expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });
});
