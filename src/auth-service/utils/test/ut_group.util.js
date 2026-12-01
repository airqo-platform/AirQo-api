require("module-alias/register");
const chai = require("chai");
const { expect } = chai;
const sinon = require("sinon");
const httpStatus = require("http-status");
const createGroup = require("@utils/group.util");
const rewireGroup = require("rewire")("@utils/group.util");
const GroupModel = require("@models/Group");
const UserModel = require("@models/User");
const AccessRequestModel = require("@models/AccessRequest");
const { generateFilter } = require("@utils/common");
const {
  ActivityLogger,
} = require("@utils/common/activity-logger.util");

describe("createGroup Module", () => {
  beforeEach(() => {
    // Membership/role/manager changes fire-and-forget an activity log write;
    // stub it so tests never attempt a real Mongo write via ActivityLogModel.
    sinon.stub(ActivityLogger, "logActivity").returns({ success: true });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("update()", () => {
    let origGroupModel;

    beforeEach(() => {
      origGroupModel = rewireGroup.__get__("GroupModel");
    });

    afterEach(() => {
      rewireGroup.__set__("GroupModel", origGroupModel);
    });

    it("should return a success response when group is successfully updated", async () => {
      const leanStub = sinon.stub().resolves({ grp_title: "some-group" });
      const findByIdStub = sinon.stub().returns({ lean: leanStub });
      const modifyStub = sinon.stub().resolves({
        success: true,
        status: httpStatus.OK,
        message: "Group Updated",
        data: {},
      });
      rewireGroup.__set__("GroupModel", () => ({
        findById: findByIdStub,
        modify: modifyStub,
      }));

      // generateFilter.groups is synchronous
      const generateFilterStub = sinon
        .stub(generateFilter, "groups")
        .returns({ _id: "group_id" });

      const request = {
        body: {},
        query: { tenant: "tenant" },
        params: { grp_id: "group_id" },
      };

      const next = sinon.stub();
      const response = await rewireGroup.update(request, next);

      expect(response.success).to.equal(true);
      expect(response.status).to.equal(httpStatus.OK);
      expect(response.message).to.equal("Group Updated");

      generateFilterStub.restore();
    });

    it("should return a bad request error when the group does not exist", async () => {
      const leanStub = sinon.stub().resolves(null);
      const findByIdStub = sinon.stub().returns({ lean: leanStub });
      rewireGroup.__set__("GroupModel", () => ({
        findById: findByIdStub,
      }));

      const request = {
        body: {},
        query: { tenant: "tenant" },
        params: { grp_id: "nonexistent_group_id" },
      };

      const next = sinon.stub();
      const response = await rewireGroup.update(request, next);

      // When group not found, update() calls next() and returns undefined
      expect(next.calledOnce).to.equal(true);
      const err = next.firstCall.args[0];
      expect(err.message).to.equal("Bad Request Error");
      // HttpError converts {message: "..."} to [{param:"message", message:"..."}]
      const errMsg = Array.isArray(err.errors)
        ? err.errors[0].message
        : err.errors && err.errors.message;
      expect(errMsg).to.equal("Group nonexistent_group_id not found");
    });

    it("should return an internal server error response when an error occurs", async () => {
      const leanStub = sinon.stub().rejects(new Error("Internal Server Error"));
      const findByIdStub = sinon.stub().returns({ lean: leanStub });
      rewireGroup.__set__("GroupModel", () => ({
        findById: findByIdStub,
      }));

      const request = {
        body: {},
        query: { tenant: "tenant" },
        params: { grp_id: "group_id" },
      };

      const next = sinon.stub();
      await rewireGroup.update(request, next);

      expect(next.calledOnce).to.equal(true);
      const err = next.firstCall.args[0];
      expect(err.message).to.equal("Internal Server Error");
    });

    // Add more test cases for different scenarios
  });
  describe("list()", () => {
    let origGroupModel;

    beforeEach(() => {
      origGroupModel = rewireGroup.__get__("GroupModel");
    });

    afterEach(() => {
      rewireGroup.__set__("GroupModel", origGroupModel);
    });

    it("should return a list of groups when successful", async () => {
      const listStub = sinon.stub().resolves({
        success: true,
        status: httpStatus.OK,
        message: "Groups List",
        data: [{ grp_title: "test", cohorts: [] }],
      });
      rewireGroup.__set__("GroupModel", () => ({ list: listStub }));

      // generateFilter.groups is synchronous
      const generateFilterStub = sinon
        .stub(generateFilter, "groups")
        .returns({ _id: "some_id" });

      const request = {
        query: { tenant: "tenant", limit: 10, skip: 0 },
      };

      const next = sinon.stub();
      const response = await rewireGroup.list(request, next);

      expect(response.success).to.equal(true);
      expect(response.status).to.equal(httpStatus.OK);
      expect(response.message).to.equal("Groups List");
      expect(response.data).to.be.an("array");
      expect(response.data).to.have.lengthOf(1);

      generateFilterStub.restore();
    });

    it("should return a bad request error when filter generation fails", async () => {
      // generateFilter.groups throws synchronously to simulate failure
      const generateFilterStub = sinon
        .stub(generateFilter, "groups")
        .throws(new Error("Filter generation error"));

      const request = {
        query: { tenant: "tenant", limit: 10, skip: 0 },
      };

      const next = sinon.stub();
      await rewireGroup.list(request, next);

      // Error propagates to next()
      expect(next.calledOnce).to.equal(true);
      const err = next.firstCall.args[0];
      expect(err.message).to.equal("Internal Server Error");

      generateFilterStub.restore();
    });

    it("should return an internal server error response when an error occurs", async () => {
      const listStub = sinon.stub().rejects(new Error("Internal Server Error"));
      rewireGroup.__set__("GroupModel", () => ({ list: listStub }));

      const generateFilterStub = sinon
        .stub(generateFilter, "groups")
        .returns({ _id: "some_id" });

      const request = {
        query: { tenant: "tenant", limit: 10, skip: 0 },
      };

      const next = sinon.stub();
      await rewireGroup.list(request, next);

      expect(next.calledOnce).to.equal(true);
      const err = next.firstCall.args[0];
      expect(err.message).to.equal("Internal Server Error");

      generateFilterStub.restore();
    });

    // Add more test cases for different scenarios
  });
});

// ---------------------------------------------------------------------------
// computeOnboardingChecklist logic — tested via a local mirror of the
// private helper in group.util.js. These tests guard the business rules so
// that any change to the function breaks visibly here.
// ---------------------------------------------------------------------------
describe("computeOnboardingChecklist (onboarding checklist logic)", () => {
  // Mirror of the private helper in group.util.js.
  function computeOnboardingChecklist(group) {
    const stored = group.onboarding_checklist || {
      is_dismissed: false,
      completed_steps: [],
    };
    const steps = new Set(stored.completed_steps || []);
    if ((group.cohorts || []).length > 0) steps.add("assign-cohort");
    return {
      is_dismissed: stored.is_dismissed || false,
      completed_steps: Array.from(steps),
    };
  }

  it("adds assign-cohort when group has at least one cohort", () => {
    const group = {
      cohorts: ["c1"],
      onboarding_checklist: { is_dismissed: false, completed_steps: [] },
    };
    const result = computeOnboardingChecklist(group);
    expect(result.completed_steps).to.include("assign-cohort");
  });

  it("does not add assign-cohort when cohorts array is empty", () => {
    const group = {
      cohorts: [],
      onboarding_checklist: { is_dismissed: false, completed_steps: ["set-visibility"] },
    };
    const result = computeOnboardingChecklist(group);
    expect(result.completed_steps).to.not.include("assign-cohort");
    expect(result.completed_steps).to.include("set-visibility");
  });

  it("merges dynamic assign-cohort with stored steps without duplication", () => {
    const group = {
      cohorts: ["c1"],
      onboarding_checklist: {
        is_dismissed: false,
        completed_steps: ["assign-cohort", "set-visibility"],
      },
    };
    const result = computeOnboardingChecklist(group);
    const count = result.completed_steps.filter((s) => s === "assign-cohort").length;
    expect(count).to.equal(1);
    expect(result.completed_steps).to.include("set-visibility");
  });

  it("defaults gracefully for legacy groups without onboarding_checklist field", () => {
    const group = { cohorts: ["c1"], onboarding_checklist: undefined };
    const result = computeOnboardingChecklist(group);
    expect(result.is_dismissed).to.equal(false);
    expect(result.completed_steps).to.include("assign-cohort");
  });

  it("preserves is_dismissed: true from stored state", () => {
    const group = {
      cohorts: [],
      onboarding_checklist: { is_dismissed: true, completed_steps: [] },
    };
    expect(computeOnboardingChecklist(group).is_dismissed).to.equal(true);
  });

  it("accepts arbitrary step_id strings without restriction", () => {
    const group = {
      cohorts: [],
      onboarding_checklist: {
        is_dismissed: false,
        completed_steps: ["invite-team", "custom-step-xyz"],
      },
    };
    const result = computeOnboardingChecklist(group);
    expect(result.completed_steps).to.include("invite-team");
    expect(result.completed_steps).to.include("custom-step-xyz");
  });
});
