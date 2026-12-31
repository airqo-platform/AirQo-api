require("module-alias/register");
// Provide dummy values for env vars that throw on missing config at require-time.
process.env.CLOUD_NAME = process.env.CLOUD_NAME || "test";
process.env.CLOUDINARY_API_KEY = process.env.CLOUDINARY_API_KEY || "test";
process.env.CLOUDINARY_API_SECRET = process.env.CLOUDINARY_API_SECRET || "test";
const chai = require("chai");
const expect = chai.expect;
const sinon = require("sinon");
const bcrypt = require("bcrypt");
const { mailer, generateFilter } = require("@utils/common");
const { stringify } = require("@utils/shared");
const redis = require("redis");
const moment = require("moment-timezone");
const { ObjectId } = require("mongoose").Types;
const createUser = require("@utils/user.util");
const mailchimp = require("@config/mailchimp");
const crypto = require("crypto");
const admin = require("firebase-admin");
// const { mockFirebaseAdmin } = require("@firebase/mocks");
const {
  lookUpFirebaseUser,
  generateSignInWithEmailLink,
  delete: deleteUser,
  create,
  register,
  forgotPassword,
  updateForgottenPassword,
  updateKnownPassword,
  generateResetToken,
  isPasswordTokenValid,
  subscribeToNewsLetter,
  createFirebaseUser,
  loginWithFirebase,
} = createUser;
const firebaseAuthModule = require("firebase-admin/auth");
const { getAuth } = firebaseAuthModule;
const constants = require("@config/constants");
const httpStatus = require("http-status");
const rewire = require("rewire");
const rewireCreateUser = rewire("@utils/user.util");
const UserModel = require("@models/User");
const LogModel = require("@models/log");
const RoleModel = require("@models/Role");
const ClientModel = require("@models/Client");
const AccessTokenModel = require("@models/AccessToken");
const accessCodeGenerator = require("generate-password");

// Mock the createUser.lookUpFirebaseUser and createUser.createFirebaseUser functions
const mockLookUpFirebaseUser = sinon.stub();
const mockCreateFirebaseUser = sinon.stub();

describe("create-user-util", function () {
  describe("listLogs", function () {
    let origLogModel;
    let logListStub;

    beforeEach(function () {
      logListStub = sinon.stub();
      origLogModel = rewireCreateUser.__get__("LogModel");
      rewireCreateUser.__set__("LogModel", () => ({ list: logListStub }));
    });

    afterEach(function () {
      rewireCreateUser.__set__("LogModel", origLogModel);
      sinon.restore();
    });

    it("should return a list of logs", async function () {
      const request = {
        query: {
          tenant: "example_tenant",
          limit: 10,
          skip: 0,
        },
      };

      sinon.stub(generateFilter, "logs").returns({});
      logListStub.resolves({
        success: true,
        message: "Logs retrieved successfully",
        data: [],
      });

      const result = await rewireCreateUser.listLogs(request);

      expect(result.success).to.be.true;
      expect(result.message).to.equal("Logs retrieved successfully");
      expect(result.data).to.be.an("array");
    });

    it("should handle errors from generateFilter.logs", async function () {
      const request = {
        query: {
          tenant: "example_tenant",
          limit: 10,
          skip: 0,
        },
      };
      const next = sinon.stub();

      sinon.stub(generateFilter, "logs").returns({});
      logListStub.resolves({
        success: false,
        message: "Invalid filter",
        errors: { message: "Invalid filter" },
      });

      await rewireCreateUser.listLogs(request, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.message).to.equal("Internal Server Error");
    });

    it("should handle errors from LogModel.list", async function () {
      const request = {
        query: {
          tenant: "example_tenant",
          limit: 10,
          skip: 0,
        },
      };
      const next = sinon.stub();

      sinon.stub(generateFilter, "logs").returns({});
      logListStub.resolves({
        success: false,
        message: "Error fetching logs",
        errors: { message: "Error fetching logs" },
      });

      await rewireCreateUser.listLogs(request, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.message).to.equal("Internal Server Error");
    });
  });
  describe("refreshUserPermissions", function () {
    it("clears the cached permissions before reading them", async function () {
      const RBACService = require("@services/rbac.service");
      const userId = new ObjectId().toString();
      const invalidate = sinon
        .stub(RBACService, "invalidateUserRBACCache")
        .resolves();
      const read = sinon
        .stub(RBACService.prototype, "getUserPermissionsForLogin")
        .resolves({ allPermissions: ["CURRENT"] });

      const result = await rewireCreateUser.refreshUserPermissions({
        body: { userId },
        query: { tenant: "airqo" },
      });

      expect(result.data.permissions.allPermissions).to.deep.equal(["CURRENT"]);
      expect(invalidate.calledOnceWith(userId, "airqo")).to.equal(true);
      expect(invalidate.calledBefore(read)).to.equal(true);
      sinon.restore();
    });
  });

  describe("listKnownDevices", function () {
    let origUserModel;
    let findByIdStub;
    let selectStub;
    let leanStub;

    beforeEach(function () {
      leanStub = sinon.stub();
      selectStub = sinon.stub().returns({ lean: leanStub });
      findByIdStub = sinon.stub().returns({ select: selectStub });
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findById: findByIdStub,
      }));
    });

    afterEach(function () {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should return known devices sorted by lastSeenAt, most recent first", async function () {
      leanStub.resolves({
        knownDevices: [
          {
            fingerprint: "older",
            os: "Windows",
            lastSeenAt: new Date("2026-01-01T00:00:00Z"),
          },
          {
            fingerprint: "newer",
            os: "macOS",
            lastSeenAt: new Date("2026-06-01T00:00:00Z"),
          },
        ],
      });

      const result = await rewireCreateUser.listKnownDevices({
        userId: "user_id",
        tenant: "airqo",
      });

      expect(result.success).to.be.true;
      expect(result.status).to.equal(httpStatus.OK);
      expect(result.data).to.be.an("array").with.lengthOf(2);
      expect(result.data[0].fingerprint).to.equal("newer");
      expect(result.data[1].fingerprint).to.equal("older");
      sinon.assert.calledWith(findByIdStub, "user_id");
      sinon.assert.calledWith(selectStub, "knownDevices");
    });

    it("should return an empty array when the user has no known devices", async function () {
      leanStub.resolves({ knownDevices: [] });

      const result = await rewireCreateUser.listKnownDevices({
        userId: "user_id",
        tenant: "airqo",
      });

      expect(result.success).to.be.true;
      expect(result.data).to.deep.equal([]);
    });

    it("should return a 404 when the user is not found", async function () {
      leanStub.resolves(null);

      const result = await rewireCreateUser.listKnownDevices({
        userId: "missing_user",
        tenant: "airqo",
      });

      expect(result.success).to.be.false;
      expect(result.status).to.equal(httpStatus.NOT_FOUND);
      expect(result.message).to.equal("User not found");
    });

    it("should return a generic error message without leaking the raw exception", async function () {
      leanStub.rejects(new Error("connection reset by peer"));

      const result = await rewireCreateUser.listKnownDevices({
        userId: "user_id",
        tenant: "airqo",
      });

      expect(result.success).to.be.false;
      expect(result.status).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
      expect(result.errors.message).to.equal(
        "Failed to retrieve known devices"
      );
      expect(result.errors.message).to.not.include("connection reset");
    });
  });
  describe("listStatistics", function () {
    let origUserModel;
    let listStatisticsStub;

    beforeEach(function () {
      listStatisticsStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        listStatistics: listStatisticsStub,
      }));
    });

    afterEach(function () {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should return statistics data", async function () {
      const tenant = "example_tenant";
      const sampleStatisticsData = { totalUsers: 10 };

      listStatisticsStub.resolves({
        success: true,
        message: "Statistics retrieved successfully",
        data: sampleStatisticsData,
      });

      const result = await rewireCreateUser.listStatistics(tenant);

      expect(result.success).to.be.true;
      expect(result.message).to.equal("Statistics retrieved successfully");
      expect(result.data).to.deep.equal(sampleStatisticsData);
    });

    it("should pass next (not tenant) to UserModel.listStatistics", async function () {
      const next = sinon.stub();
      listStatisticsStub.resolves({ success: true, data: {} });

      await rewireCreateUser.listStatistics("airqo", next);

      sinon.assert.calledOnceWithExactly(listStatisticsStub, next);
    });

    it("should handle errors from UserModel.listStatistics", async function () {
      const tenant = "example_tenant";
      const next = sinon.stub();

      listStatisticsStub.rejects(new Error("Error fetching statistics"));

      await rewireCreateUser.listStatistics(tenant, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.message).to.equal("Internal Server Error");
    });
  });
  describe("exportStatsSegment", function () {
    let origUserModel;
    let aggregateStub;
    let allowDiskUseStub;

    const buildRequest = (segment, extra = {}) => ({
      query: { tenant: "airqo", segment, ...extra },
    });

    const facetResult = (users = [], counts = []) => [{ users, counts }];

    const facetStage = (pipeline) => pipeline.find((s) => s.$facet).$facet;

    beforeEach(function () {
      allowDiskUseStub = sinon.stub();
      aggregateStub = sinon.stub().returns({ allowDiskUse: allowDiskUseStub });
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        aggregate: aggregateStub,
      }));
    });

    afterEach(function () {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("returns users, totals and paging info for the total segment without extra filters", async function () {
      const users = [{ _id: "1", email: "a@b.com", unsubscribed: false }];
      allowDiskUseStub.resolves(facetResult(users, [{ _id: false, count: 1 }]));

      const result = await rewireCreateUser.exportStatsSegment(
        buildRequest("total"),
      );

      expect(result.success).to.be.true;
      expect(result.data).to.deep.equal({
        segment: "total",
        total: 1,
        unsubscribed_total: 0,
        skip: 0,
        limit: 500,
        has_more: false,
        users,
      });
      const pipeline = aggregateStub.firstCall.args[0];
      expect(pipeline[0]).to.deep.equal({
        $match: { email: { $nin: [null, ""] } },
      });
      expect(pipeline.filter((s) => s.$match)).to.have.lengthOf(1);
    });

    it("filters the active segment on isActive", async function () {
      allowDiskUseStub.resolves(facetResult());

      await rewireCreateUser.exportStatsSegment(buildRequest("active"));

      const pipeline = aggregateStub.firstCall.args[0];
      expect(pipeline).to.deep.include({ $match: { isActive: true } });
    });

    it("filters the verified segment on verified", async function () {
      allowDiskUseStub.resolves(facetResult());

      await rewireCreateUser.exportStatsSegment(buildRequest("verified"));

      const pipeline = aggregateStub.firstCall.args[0];
      expect(pipeline).to.deep.include({ $match: { verified: true } });
    });

    it("keeps only users with at least one client for the api segment", async function () {
      allowDiskUseStub.resolves(facetResult());

      await rewireCreateUser.exportStatsSegment(buildRequest("api"));

      const pipeline = aggregateStub.firstCall.args[0];
      expect(pipeline.some((s) => s.$lookup && s.$lookup.from === "clients"))
        .to.be.true;
      expect(pipeline).to.deep.include({
        $match: { "clients.0": { $exists: true } },
      });
    });

    it("projects only lightweight contact fields", async function () {
      allowDiskUseStub.resolves(facetResult());

      await rewireCreateUser.exportStatsSegment(buildRequest("total"));

      const project = aggregateStub.firstCall.args[0].find((s) => s.$project)
        .$project;
      expect(project).to.include.keys(["email", "firstName", "lastName"]);
      expect(project).to.not.have.any.keys([
        "permissions",
        "clients",
        "group_roles",
      ]);
    });

    it("looks up local opt-outs and keeps unsubscribed users by default", async function () {
      allowDiskUseStub.resolves(
        facetResult(
          [
            { _id: "1", email: "a@b.com", unsubscribed: false },
            { _id: "2", email: "c@d.com", unsubscribed: true },
          ],
          [
            { _id: false, count: 1 },
            { _id: true, count: 1 },
          ],
        ),
      );

      const result = await rewireCreateUser.exportStatsSegment(
        buildRequest("total"),
      );

      expect(result.data.total).to.equal(2);
      expect(result.data.unsubscribed_total).to.equal(1);
      const pipeline = aggregateStub.firstCall.args[0];
      expect(pipeline.some((s) => s.$lookup && s.$lookup.from === "subscriptions"))
        .to.be.true;
      expect(facetStage(pipeline).users).to.not.deep.include({
        $match: { unsubscribed: false },
      });
    });

    it("excludes unsubscribed users and their count from total when exclude_unsubscribed is true", async function () {
      allowDiskUseStub.resolves(
        facetResult(
          [{ _id: "1", email: "a@b.com", unsubscribed: false }],
          [
            { _id: false, count: 1 },
            { _id: true, count: 1 },
          ],
        ),
      );

      const result = await rewireCreateUser.exportStatsSegment(
        buildRequest("total", { exclude_unsubscribed: true }),
      );

      expect(result.data.total).to.equal(1);
      expect(result.data.unsubscribed_total).to.equal(1);
      expect(facetStage(aggregateStub.firstCall.args[0]).users).to.deep.include({
        $match: { unsubscribed: false },
      });
    });

    it("applies skip and limit, sorts deterministically, and reports has_more", async function () {
      allowDiskUseStub.resolves(
        facetResult(
          [{ _id: "3", email: "c@d.com", unsubscribed: false }],
          [{ _id: false, count: 5 }],
        ),
      );

      const result = await rewireCreateUser.exportStatsSegment(
        buildRequest("total", { skip: 2, limit: 1 }),
      );

      const usersStages = facetStage(aggregateStub.firstCall.args[0]).users;
      expect(usersStages).to.deep.include({ $sort: { createdAt: -1, _id: -1 } });
      expect(usersStages).to.deep.include({ $skip: 2 });
      expect(usersStages).to.deep.include({ $limit: 1 });
      expect(result.data.skip).to.equal(2);
      expect(result.data.limit).to.equal(1);
      expect(result.data.total).to.equal(5);
      expect(result.data.has_more).to.be.true;
    });

    it("clamps limit to the maximum page size", async function () {
      allowDiskUseStub.resolves(facetResult());

      const result = await rewireCreateUser.exportStatsSegment(
        buildRequest("total", { limit: 999999 }),
      );

      expect(result.data.limit).to.equal(1000);
      expect(facetStage(aggregateStub.firstCall.args[0]).users).to.deep.include({
        $limit: 1000,
      });
    });

    it("returns empty totals when nothing matches", async function () {
      allowDiskUseStub.resolves([]);

      const result = await rewireCreateUser.exportStatsSegment(
        buildRequest("api"),
      );

      expect(result.data.total).to.equal(0);
      expect(result.data.users).to.deep.equal([]);
      expect(result.data.has_more).to.be.false;
    });

    it("forwards an Internal Server Error when the aggregation fails", async function () {
      const next = sinon.stub();
      allowDiskUseStub.rejects(new Error("db down"));

      await rewireCreateUser.exportStatsSegment(buildRequest("total"), next);

      sinon.assert.calledOnce(next);
      expect(next.firstCall.args[0].message).to.equal("Internal Server Error");
    });
  });
  describe("getStatsBreakdown", function () {
    let origUserModel;
    let origRedisGetAsync;
    let origRedisSetWithTTLAsync;
    let aggregateStub;

    const buildRequest = (query = {}) => ({
      query: { tenant: "airqo", ...query },
    });

    beforeEach(function () {
      aggregateStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        aggregate: aggregateStub,
      }));
      // Force every test through the live-aggregation path: a real cache
      // hit here would make tests order-dependent (same tenant/months/limit
      // cache key across tests).
      origRedisGetAsync = rewireCreateUser.__get__("redisGetAsync");
      origRedisSetWithTTLAsync = rewireCreateUser.__get__(
        "redisSetWithTTLAsync",
      );
      rewireCreateUser.__set__("redisGetAsync", sinon.stub().resolves(null));
      rewireCreateUser.__set__(
        "redisSetWithTTLAsync",
        sinon.stub().resolves(),
      );
    });

    afterEach(function () {
      rewireCreateUser.__set__("UserModel", origUserModel);
      rewireCreateUser.__set__("redisGetAsync", origRedisGetAsync);
      rewireCreateUser.__set__(
        "redisSetWithTTLAsync",
        origRedisSetWithTTLAsync,
      );
      sinon.restore();
    });

    it("normalizes an empty aggregation result with safe defaults", async function () {
      aggregateStub.resolves([{}]);

      const result = await rewireCreateUser.getStatsBreakdown(buildRequest());

      expect(result.success).to.be.true;
      expect(result.data.accountStatus).to.deep.equal({
        active: 0,
        inactive: 0,
      });
      expect(result.data.verificationStatus).to.deep.equal({
        verified: 0,
        unverified: 0,
      });
      expect(result.data.organizations).to.deep.equal([]);
      expect(result.data.loginActivity).to.deep.equal([]);
      expect(result.data.signupsOverTime).to.deep.equal([]);
      expect(result.data.topGroups).to.deep.equal([]);
      expect(result.data.roles).to.deep.equal([]);
      expect(result.data.geography).to.deep.equal([]);
      expect(result.data.verificationFunnel).to.deep.equal({
        byCohort: [],
        unverifiedAging: [],
      });
      expect(result.data.growth.newUsers).to.deep.equal({
        current: 0,
        previous: 0,
        percentChange: 0,
      });
    });

    it("maps account status, verification status, and login activity bucket labels", async function () {
      aggregateStub.resolves([
        {
          accountStatus: [
            { _id: true, count: 7 },
            { _id: false, count: 3 },
          ],
          verificationStatus: [
            { _id: true, count: 4 },
            { _id: false, count: 6 },
          ],
          loginActivity: [
            { _id: 0, count: 2 },
            { _id: 1, count: 5 },
            { _id: 6, count: 1 },
            { _id: 11, count: 0 },
            { _id: "21+", count: 3 },
          ],
        },
      ]);

      const result = await rewireCreateUser.getStatsBreakdown(buildRequest());

      expect(result.data.accountStatus).to.deep.equal({
        active: 7,
        inactive: 3,
      });
      expect(result.data.verificationStatus).to.deep.equal({
        verified: 4,
        unverified: 6,
      });
      expect(result.data.loginActivity).to.deep.equal([
        { range: "0", count: 2 },
        { range: "1-5", count: 5 },
        { range: "6-10", count: 1 },
        { range: "11-20", count: 0 },
        { range: "21+", count: 3 },
      ]);
    });

    it("maps resolved role/group/geography lookup rows and drops unresolved ones", async function () {
      aggregateStub.resolves([
        {
          topGroups: [
            { group: "airqo", count: 5 },
            { group: null, count: 1 },
          ],
          roles: [
            { role: "SUPER_ADMIN", count: 8 },
            { role: undefined, count: 2 },
          ],
          geography: [
            { _id: "Uganda", count: 9 },
            { _id: "Unspecified", count: 1 },
          ],
        },
      ]);

      const result = await rewireCreateUser.getStatsBreakdown(buildRequest());

      expect(result.data.topGroups).to.deep.equal([
        { group: "airqo", count: 5 },
      ]);
      expect(result.data.roles).to.deep.equal([
        { role: "SUPER_ADMIN", count: 8 },
      ]);
      expect(result.data.geography).to.deep.equal([
        { country: "Uganda", count: 9 },
        { country: "Unspecified", count: 1 },
      ]);
    });

    it("computes verification funnel cohort rates and unverified aging labels", async function () {
      aggregateStub.resolves([
        {
          verificationByCohort: [
            { _id: "2026-01", total: 10, verified: 5 },
            { _id: "2026-02", total: 0, verified: 0 },
          ],
          unverifiedAging: [
            { _id: 0, count: 2 },
            { _id: 8, count: 1 },
            { _id: 31, count: 4 },
            { _id: "90d+", count: 6 },
          ],
        },
      ]);

      const result = await rewireCreateUser.getStatsBreakdown(buildRequest());

      expect(result.data.verificationFunnel.byCohort).to.deep.equal([
        { period: "2026-01", total: 10, verified: 5, verificationRate: 50 },
        { period: "2026-02", total: 0, verified: 0, verificationRate: 0 },
      ]);
      expect(result.data.verificationFunnel.unverifiedAging).to.deep.equal([
        { range: "0-7d", count: 2 },
        { range: "8-30d", count: 1 },
        { range: "31-90d", count: 4 },
        { range: "90d+", count: 6 },
      ]);
    });

    it("computes growth percentChange, including the zero-previous-period case", async function () {
      aggregateStub.resolves([
        {
          newUsersLast30Days: [{ count: 15 }],
          newUsersPrevious30Days: [{ count: 10 }],
          activeUsersLast30Days: [{ count: 5 }],
          activeUsersPrevious30Days: [],
        },
      ]);

      const result = await rewireCreateUser.getStatsBreakdown(buildRequest());

      expect(result.data.growth.newUsers).to.deep.equal({
        current: 15,
        previous: 10,
        percentChange: 50,
      });
      expect(result.data.growth.activeUsers).to.deep.equal({
        current: 5,
        previous: 0,
        percentChange: 100,
      });
    });

    it("clamps out-of-range months/limit query params instead of erroring", async function () {
      aggregateStub.resolves([{}]);

      await rewireCreateUser.getStatsBreakdown(
        buildRequest({ months: "999", limit: "0" }),
      );

      const pipeline = aggregateStub.firstCall.args[0];
      const facet = pipeline[0].$facet;
      const organizationsLimitStage = facet.organizations.find(
        (stage) => stage.$limit,
      );
      expect(organizationsLimitStage.$limit).to.equal(1);
    });

    it("computeMonthRangeStart does not skip a month when the reference date overflows a shorter target month", function () {
      // Regression test: subtracting months before clamping to day 1 can
      // roll a 31st over into the following month (e.g. Mar 31 - 1 month
      // lands on Mar ~2-3, not Feb), silently dropping a month from range.
      const computeMonthRangeStart = rewireCreateUser.__get__(
        "computeMonthRangeStart",
      );
      const referenceDate = new Date(2026, 2, 31); // Mar 31, 2026

      const rangeStart = computeMonthRangeStart(referenceDate, 2);

      expect(rangeStart.getFullYear()).to.equal(2026);
      expect(rangeStart.getMonth()).to.equal(1); // February
      expect(rangeStart.getDate()).to.equal(1);
      expect(rangeStart.getHours()).to.equal(0);
    });

    it("should handle errors from UserModel.aggregate", async function () {
      const next = sinon.stub();
      aggregateStub.rejects(new Error("Aggregation failed"));

      await rewireCreateUser.getStatsBreakdown(buildRequest(), next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.message).to.equal("Internal Server Error");
    });
  });
  describe("list", function () {
    let origUserModel;
    let listStub;

    beforeEach(function () {
      listStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({ list: listStub }));
    });

    afterEach(function () {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should return a list of users", async function () {
      const request = {
        query: {
          tenant: "example_tenant",
          limit: 10,
          skip: 0,
        },
      };
      const sampleUserListData = [{ email: "a@example.com" }];

      sinon.stub(generateFilter, "users").returns({});
      listStub.resolves({
        success: true,
        message: "Users retrieved successfully",
        data: sampleUserListData,
      });

      const result = await rewireCreateUser.list(request);

      expect(result.success).to.be.true;
      expect(result.message).to.equal("Users retrieved successfully");
      expect(result.data).to.have.lengthOf(1);
      expect(result.data[0]).to.include({ email: "a@example.com" });
    });

    it("should handle errors from generateFilter.users function", async function () {
      const request = {
        query: {
          tenant: "example_tenant",
          limit: 10,
          skip: 0,
        },
      };

      sinon.stub(generateFilter, "users").returns({});
      listStub.resolves({
        success: false,
        message: "Invalid filter parameters",
        errors: { message: "Invalid filter parameters" },
      });

      const result = await rewireCreateUser.list(request);

      expect(result.success).to.be.false;
      expect(result.message).to.equal("Invalid filter parameters");
      expect(result.errors).to.deep.equal({
        message: "Invalid filter parameters",
      });
    });

    it("should handle errors from UserModel.list function", async function () {
      const request = {
        query: {
          tenant: "example_tenant",
          limit: 10,
          skip: 0,
        },
      };

      sinon.stub(generateFilter, "users").returns({});
      listStub.resolves({
        success: false,
        message: "Error fetching users",
        errors: { message: "Error fetching users" },
      });

      const result = await rewireCreateUser.list(request);

      expect(result.success).to.be.false;
      expect(result.message).to.equal("Error fetching users");
      expect(result.errors).to.deep.equal({
        message: "Error fetching users",
      });
    });
  });
  describe("update", function () {
    let origUserModel;
    let mockModel;
    let mockFactory;

    beforeEach(function () {
      mockModel = {
        findOne: sinon.stub(),
        modify: sinon.stub(),
      };
      mockFactory = sinon.stub().returns(mockModel);
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", mockFactory);
    });

    afterEach(function () {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should return error when body has no updatable fields", async function () {
      const request = {
        query: { tenant: "example_tenant" },
        body: {},
      };
      const result = await rewireCreateUser.update(request);
      expect(result.success).to.be.false;
      expect(result.message).to.equal("No updatable fields provided");
    });

    it("never saves roles, permissions or account state from the body", async function () {
      mockModel.findOne.returns({
        select: () => ({
          lean: () => Promise.resolve({ _id: "uid1", consent: {} }),
        }),
      });
      mockModel.modify.resolves({ success: true, message: "ok", data: {} });
      sinon.stub(generateFilter, "users").returns({ _id: "uid1" });

      const result = await rewireCreateUser.update({
        query: { tenant: "example_tenant" },
        body: {
          jobTitle: "Engineer",
          email: "new@example.com",
          group_roles: [{ group: "g", userType: "admin" }],
          "group_roles.0.userType": "admin",
          permissions: ["p"],
          verified: true,
          analyticsVersion: 2,
          subscriptionTier: "Premium",
          $set: { verified: true },
        },
      });

      expect(result.success).to.be.true;
      expect(mockModel.modify.firstCall.args[0].update).to.deep.equal({
        $set: { jobTitle: "Engineer" },
      });
    });

    it("rejects a body with only protected fields, without touching the database", async function () {
      const result = await rewireCreateUser.update({
        query: { tenant: "example_tenant" },
        body: { group_roles: [{ userType: "admin" }], verified: true },
      });
      expect(result.status).to.equal(httpStatus.BAD_REQUEST);
      expect(result.message).to.equal("No updatable fields provided");
      expect(mockModel.findOne.called).to.be.false;
      expect(mockModel.modify.called).to.be.false;
    });

    it("should update a user and return success when body has updatable fields", async function () {
      const request = {
        query: { tenant: "example_tenant" },
        body: { jobTitle: "Engineer" },
      };
      const fakeUser = { _id: "uid1", email: "u@example.com", consent: {} };
      const modifyResponse = {
        success: true,
        message: "User updated successfully",
        data: { jobTitle: "Engineer" },
      };
      mockModel.findOne.returns({
        select: () => ({ lean: () => Promise.resolve(fakeUser) }),
      });
      mockModel.modify.resolves(modifyResponse);
      sinon.stub(generateFilter, "users").returns({ _id: "uid1" });

      const result = await rewireCreateUser.update(request);

      expect(result.success).to.be.true;
      expect(result.message).to.equal("User updated successfully");
    });

    it("should return user not found when user does not exist", async function () {
      const request = {
        query: { tenant: "example_tenant" },
        body: { jobTitle: "Engineer" },
      };
      mockModel.findOne.returns({
        select: () => ({ lean: () => Promise.resolve(null) }),
      });
      sinon.stub(generateFilter, "users").returns({ _id: "uid1" });

      const result = await rewireCreateUser.update(request);

      expect(result.success).to.be.false;
      expect(result.message).to.equal("User not found");
    });

    it("should return modify error when modify fails", async function () {
      const request = {
        query: { tenant: "example_tenant" },
        body: { jobTitle: "Engineer" },
      };
      const fakeUser = { _id: "uid1", email: "u@example.com", consent: {} };
      const modifyError = {
        success: false,
        message: "Error updating user",
        errors: { message: "Error updating user" },
      };
      mockModel.findOne.returns({
        select: () => ({ lean: () => Promise.resolve(fakeUser) }),
      });
      mockModel.modify.resolves(modifyError);
      sinon.stub(generateFilter, "users").returns({ _id: "uid1" });

      const result = await rewireCreateUser.update(request);

      expect(result.success).to.be.false;
      expect(result.message).to.equal("Error updating user");
    });

    describe("production notification branch", function () {
      let envStub;
      let mailerUpdateStub;

      beforeEach(function () {
        envStub = sinon.stub(constants, "ENVIRONMENT").value(
          "PRODUCTION ENVIRONMENT",
        );
        mailerUpdateStub = sinon
          .stub(mailer, "update")
          .resolves({ success: true, message: "email sent" });
      });

      it("should call mailer.update when payload contains only a notifiable field (phoneNumber)", async function () {
        const request = {
          query: { tenant: "example_tenant" },
          body: { phoneNumber: 256700000000 },
        };
        const fakeUser = { _id: "uid1", email: "u@example.com", consent: {} };
        mockModel.findOne.returns({
          select: () => ({ lean: () => Promise.resolve(fakeUser) }),
        });
        mockModel.modify.resolves({
          success: true,
          message: "User updated successfully",
          data: { phoneNumber: 256700000000 },
        });
        sinon.stub(generateFilter, "users").returns({ _id: "uid1" });

        const result = await rewireCreateUser.update(request);

        expect(mailerUpdateStub.calledOnce).to.be.true;
        expect(result.success).to.be.true;
      });

      it("should not call mailer.update when payload has no notifiable fields", async function () {
        const request = {
          query: { tenant: "example_tenant" },
          body: { jobTitle: "Engineer" },
        };
        const fakeUser = { _id: "uid1", email: "u@example.com", consent: {} };
        mockModel.findOne.returns({
          select: () => ({ lean: () => Promise.resolve(fakeUser) }),
        });
        mockModel.modify.resolves({
          success: true,
          message: "User updated successfully",
          data: { jobTitle: "Engineer" },
        });
        sinon.stub(generateFilter, "users").returns({ _id: "uid1" });

        const result = await rewireCreateUser.update(request);

        expect(mailerUpdateStub.called).to.be.false;
        expect(result.success).to.be.true;
      });

      it("should not call mailer.update when the user has no email", async function () {
        const request = {
          query: { tenant: "example_tenant" },
          body: { phoneNumber: 256700000000 },
        };
        const fakeUser = { _id: "uid1", email: undefined, consent: {} };
        mockModel.findOne.returns({
          select: () => ({ lean: () => Promise.resolve(fakeUser) }),
        });
        mockModel.modify.resolves({
          success: true,
          message: "User updated successfully",
          data: { phoneNumber: 256700000000 },
        });
        sinon.stub(generateFilter, "users").returns({ _id: "uid1" });

        const result = await rewireCreateUser.update(request);

        expect(mailerUpdateStub.called).to.be.false;
        expect(result.success).to.be.true;
      });
    });
  });
  describe("lookUpFirebaseUser()", () => {
    let getAuthStub;

    beforeEach(() => {
      getAuthStub = sinon.stub(firebaseAuthModule, "getAuth");
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should fetch user data by phone number", async () => {
      getAuthStub.returns({
        getUsers: sinon.stub().resolves({
          users: [{ uid: "user1", email: "test1@example.com", phoneNumber: "+1234567890" }],
          notFound: [],
        }),
      });

      const request = { body: { phoneNumber: "+1234567890" } };
      const result = await createUser.lookUpFirebaseUser(request);

      expect(getAuthStub.calledOnce).to.be.true;
      expect(result).to.be.an("array");
      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.deep.equal({
        success: true,
        message: "Successfully fetched user data",
        status: httpStatus.OK,
        data: [],
        userRecord: { uid: "user1", email: "test1@example.com", phoneNumber: "+1234567890" },
      });
    });

    it("should fetch user data by email", async () => {
      getAuthStub.returns({
        getUsers: sinon.stub().resolves({
          users: [{ uid: "user2", email: "test2@example.com", phoneNumber: "+9876543210" }],
          notFound: [],
        }),
      });

      const request = { body: { email: "test2@example.com" } };
      const result = await createUser.lookUpFirebaseUser(request);

      expect(getAuthStub.calledOnce).to.be.true;
      expect(result).to.be.an("array");
      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.deep.equal({
        success: true,
        message: "Successfully fetched user data",
        status: httpStatus.OK,
        data: [],
        userRecord: { uid: "user2", email: "test2@example.com", phoneNumber: "+9876543210" },
      });
    });

    it("should fetch user data by both phone number and email", async () => {
      getAuthStub.returns({
        getUsers: sinon.stub().resolves({
          users: [
            { uid: "user1", email: "test1@example.com", phoneNumber: "+1234567890" },
            { uid: "user2", email: "test2@example.com", phoneNumber: "+9876543210" },
          ],
          notFound: [],
        }),
      });

      const request = { body: { phoneNumber: "+1234567890", email: "test2@example.com" } };
      const result = await createUser.lookUpFirebaseUser(request);

      expect(getAuthStub.calledOnce).to.be.true;
      expect(result).to.be.an("array");
      expect(result).to.have.lengthOf(2);
      expect(result[0]).to.deep.equal({
        success: true,
        message: "Successfully fetched user data",
        status: httpStatus.OK,
        data: [],
        userRecord: { uid: "user1", email: "test1@example.com", phoneNumber: "+1234567890" },
      });
      expect(result[1]).to.deep.equal({
        success: true,
        message: "Successfully fetched user data",
        status: httpStatus.OK,
        data: [],
        userRecord: { uid: "user2", email: "test2@example.com", phoneNumber: "+9876543210" },
      });
    });

    it("should handle internal server errors", async () => {
      getAuthStub.throws(new Error("Internal Server Error"));

      const request = { body: { phoneNumber: "+1234567890" } };
      const result = await createUser.lookUpFirebaseUser(request);

      expect(getAuthStub.calledOnce).to.be.true;
      expect(result).to.be.an("array");
      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.deep.equal({
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { message: "Internal Server Error" },
      });
    });

    it("should handle not found users", async () => {
      getAuthStub.returns({
        getUsers: sinon.stub().resolves({
          users: [],
          notFound: [{ phoneNumber: "+9876543210" }],
        }),
      });

      const request = { body: { phoneNumber: "+9876543210" } };
      const result = await createUser.lookUpFirebaseUser(request);

      expect(getAuthStub.calledOnce).to.be.true;
      expect(result).to.be.an("array");
      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.deep.equal({
        success: false,
        message: "Unable to find users corresponding to these identifiers",
        status: httpStatus.NOT_FOUND,
        data: { phoneNumber: "+9876543210" },
      });
    });
  });
  describe("generateSignInWithEmailLink()", () => {
    const sampleRequest = {
      body: {
        email: "test@example.com",
      },
      query: {
        purpose: "auth",
      },
    };
    let origGenerateNumericToken;
    let origUserModel;
    let existsStub;
    let modifyStub;
    let internalModule;

    beforeEach(() => {
      origGenerateNumericToken = rewireCreateUser.__get__(
        "generateNumericToken"
      );
      rewireCreateUser.__set__(
        "generateNumericToken",
        sinon.stub().returns("54321")
      );

      existsStub = sinon.stub().resolves(true);
      modifyStub = sinon.stub().resolves({ success: true });
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        exists: existsStub,
        modify: modifyStub,
      }));

      internalModule = rewireCreateUser.__get__("createUserModule");
      sinon.stub(internalModule, "generateResetToken").returns({
        success: true,
        data: "SAMPLECODE",
      });
    });

    afterEach(() => {
      rewireCreateUser.__set__(
        "generateNumericToken",
        origGenerateNumericToken
      );
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should generate the sign-in link with email correctly and send email for authentication", async () => {
      const authenticateEmailStub = sinon
        .stub(mailer, "authenticateEmail")
        .resolves({ success: true });

      const result = await rewireCreateUser.generateSignInWithEmailLink(
        sampleRequest
      );

      expect(result).to.deep.equal({
        success: true,
        message: "process successful, check your email for token",
        status: httpStatus.OK,
        data: {
          link: constants.SIGN_IN_LINK || "",
          token: "54321",
          email: "test@example.com",
          emailLinkCode: "",
        },
      });

      sinon.assert.calledOnce(existsStub);
      sinon.assert.calledOnce(modifyStub);
      sinon.assert.calledOnceWithMatch(authenticateEmailStub, {
        email: "test@example.com",
        token: "54321",
      });
    });

    it("should return a 400 error and not send an email when the account does not exist", async () => {
      existsStub.resolves(false);
      const authenticateEmailStub = sinon
        .stub(mailer, "authenticateEmail")
        .resolves({ success: true });
      const next = sinon.stub();

      await rewireCreateUser.generateSignInWithEmailLink(
        sampleRequest,
        next
      );

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
      sinon.assert.notCalled(modifyStub);
      sinon.assert.notCalled(authenticateEmailStub);
    });

    it("should handle errors and return an error response", async () => {
      existsStub.rejects(new Error("Some error"));
      const next = sinon.stub();

      await rewireCreateUser.generateSignInWithEmailLink(
        sampleRequest,
        next
      );

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
      expect(err.message).to.equal("Internal Server Error");
    });
  });
  describe("completeSignInWithEmailLink()", () => {
    const sampleRequest = {
      body: {
        email: "test@example.com",
        token: "SAMPLECODE",
      },
      query: {},
    };
    let origUserModel;
    let findOneAndUpdateStub;
    let internalModule;

    beforeEach(() => {
      findOneAndUpdateStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findOne: sinon.stub().resolves(null),
        findOneAndUpdate: findOneAndUpdateStub,
      }));
      internalModule = rewireCreateUser.__get__("createUserModule");
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should complete sign-in and return the enhanced login response when the token is valid", async () => {
      findOneAndUpdateStub.resolves({ _id: "u1", email: "test@example.com" });
      const loginStub = sinon
        .stub(internalModule, "loginWithEnhancedTokens")
        .resolves({
          success: true,
          status: httpStatus.OK,
          data: { _id: "u1", email: "test@example.com", token: "JWT abc" },
        });

      const result = await rewireCreateUser.completeSignInWithEmailLink(
        sampleRequest
      );

      expect(result).to.deep.equal({
        success: true,
        status: httpStatus.OK,
        data: { _id: "u1", email: "test@example.com", token: "JWT abc" },
      });
      sinon.assert.calledOnceWithMatch(
        loginStub,
        { body: { email: "test@example.com" } },
        sinon.match.any,
        { skipPasswordCheck: true }
      );
    });

    it("should call next with a 400 error when the token is invalid or expired", async () => {
      findOneAndUpdateStub.resolves(null);
      const next = sinon.stub();

      await rewireCreateUser.completeSignInWithEmailLink(
        sampleRequest,
        next
      );

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });
  });
  describe("delete()", () => {
    let origCascadeUserDeletion;
    let origUserModel;
    let cascadeStub;
    let removeStub;

    beforeEach(() => {
      cascadeStub = sinon.stub();
      removeStub = sinon.stub();
      origCascadeUserDeletion = rewireCreateUser.__get__(
        "cascadeUserDeletion"
      );
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("cascadeUserDeletion", cascadeStub);
      rewireCreateUser.__set__("UserModel", () => ({ remove: removeStub }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("cascadeUserDeletion", origCascadeUserDeletion);
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should delete a user and update corresponding roles and networks", async () => {
      const request = {
        query: {
          tenant: "sample-tenant",
        },
      };

      const generateFilterStub = sinon
        .stub(generateFilter, "users")
        .returns({ _id: "sample-user-id" });

      cascadeStub.resolves({
        success: true,
        message: "Successfully Cascaded the User deletion",
        status: httpStatus.OK,
      });

      removeStub.resolves({
        success: true,
        message: "User deleted successfully",
        status: httpStatus.OK,
      });

      const result = await rewireCreateUser.delete(request);

      expect(generateFilterStub.calledOnce).to.be.true;
      expect(cascadeStub.calledOnceWith({
        userId: "sample-user-id",
        tenant: "sample-tenant",
      })).to.be.true;
      expect(removeStub.calledOnce).to.be.true;
      expect(result.success).to.be.true;
      expect(result.message).to.equal("User deleted successfully");
      expect(result.status).to.equal(httpStatus.OK);
    });

    it("should handle error while updating roles and networks", async () => {
      const request = {
        query: {
          tenant: "sample-tenant",
        },
      };

      const generateFilterStub = sinon
        .stub(generateFilter, "users")
        .returns({ _id: "sample-user-id" });

      cascadeStub.resolves({
        success: false,
        message: "Internal Server Error",
        status: httpStatus.INTERNAL_SERVER_ERROR,
        errors: { message: "Role update error" },
      });

      const result = await rewireCreateUser.delete(request);

      expect(generateFilterStub.calledOnce).to.be.true;
      expect(cascadeStub.calledOnce).to.be.true;
      expect(removeStub.called).to.be.false;
      expect(result.success).to.be.false;
      expect(result.message).to.equal("Internal Server Error");
      expect(result.status).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
      expect(result.errors.message).to.equal("Role update error");
    });
  });
  describe("submitFeedback()", () => {
    let feedbackRegisterStub;
    let origFeedbackModel;

    beforeEach(() => {
      feedbackRegisterStub = sinon.stub().resolves({
        success: true,
        data: { _id: "fb123" },
      });
      // Inject a fake FeedbackModel into the rewired module so FeedbackModel(tenant).register
      // is properly intercepted — sinon cannot stub a bare exported function directly.
      origFeedbackModel = rewireCreateUser.__get__("FeedbackModel");
      rewireCreateUser.__set__("FeedbackModel", () => ({
        register: feedbackRegisterStub,
      }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("FeedbackModel", origFeedbackModel);
      sinon.restore();
    });

    it("should dispatch confirmation email to submitter on success", async () => {
      sinon.stub(mailer, "feedback").resolves({ success: true });
      const confirmStub = sinon
        .stub(mailer, "feedbackConfirmation")
        .resolves({ success: true });

      const request = {
        body: {
          email: "user@example.com",
          subject: "App bug",
          message: "The map crashes on load",
        },
        query: {},
        user: null,
      };

      await rewireCreateUser.submitFeedback(request, (err) => {
        throw err;
      });

      expect(confirmStub.calledOnce).to.be.true;
      expect(confirmStub.firstCall.args[0]).to.deep.include({
        email: "user@example.com",
        subject: "App bug",
      });
    });

    it("should return success even when confirmation email throws", async () => {
      sinon.stub(mailer, "feedback").resolves({ success: true });
      sinon
        .stub(mailer, "feedbackConfirmation")
        .rejects(new Error("SMTP timeout"));

      const request = {
        body: {
          email: "user@example.com",
          subject: "App bug",
          message: "The map crashes on load",
        },
        query: {},
        user: null,
      };

      const response = await rewireCreateUser.submitFeedback(request, (err) => {
        throw err;
      });

      expect(response.success).to.equal(true);
    });

    it("should return success even when confirmation email returns failure", async () => {
      sinon.stub(mailer, "feedback").resolves({ success: true });
      sinon
        .stub(mailer, "feedbackConfirmation")
        .resolves({ success: false, message: "Rate limited" });

      const request = {
        body: {
          email: "user@example.com",
          subject: "App bug",
          message: "The map crashes on load",
        },
        query: {},
        user: null,
      };

      const response = await rewireCreateUser.submitFeedback(request, (err) => {
        throw err;
      });

      expect(response.success).to.equal(true);
    });

    it("should skip the support and confirmation emails for short, highly rated general notes", async () => {
      const feedbackStub = sinon
        .stub(mailer, "feedback")
        .resolves({ success: true });
      const integrationsStub = sinon.stub().resolves();
      const origDispatchIntegrations = rewireCreateUser.__get__(
        "dispatchIntegrations",
      );
      rewireCreateUser.__set__("dispatchIntegrations", integrationsStub);
      const confirmStub = sinon
        .stub(mailer, "feedbackConfirmation")
        .resolves({ success: true });

      const request = {
        body: {
          email: "user@example.com",
          subject: "Nexus feedback - General",
          message: "Love the new dashboard",
          rating: 5,
          category: "general",
        },
        query: {},
        user: null,
      };

      try {
        const response = await rewireCreateUser.submitFeedback(
          request,
          (err) => {
            throw err;
          },
        );

        expect(response.success).to.equal(true);
        expect(feedbackRegisterStub.firstCall.args[0].actionable).to.equal(
          false,
        );
        expect(feedbackStub.called).to.be.false;
        expect(confirmStub.called).to.be.false;
        expect(integrationsStub.calledOnce).to.be.true;
      } finally {
        rewireCreateUser.__set__(
          "dispatchIntegrations",
          origDispatchIntegrations,
        );
      }
    });

    it("should skip the confirmation email when the submitter declines contact", async () => {
      sinon.stub(mailer, "feedback").resolves({ success: true });
      const confirmStub = sinon
        .stub(mailer, "feedbackConfirmation")
        .resolves({ success: true });

      const request = {
        body: {
          email: "user@example.com",
          subject: "App bug",
          message: "The map crashes on load",
          category: "bug",
          contact_consent: false,
        },
        query: {},
        user: null,
      };

      await rewireCreateUser.submitFeedback(request, (err) => {
        throw err;
      });

      expect(feedbackRegisterStub.firstCall.args[0].contact_consent).to.equal(
        false,
      );
      expect(confirmStub.called).to.be.false;
    });

    it("should keep low-rated general notes actionable", async () => {
      sinon.stub(mailer, "feedback").resolves({ success: true });
      const confirmStub = sinon
        .stub(mailer, "feedbackConfirmation")
        .resolves({ success: true });

      const request = {
        body: {
          email: "user@example.com",
          subject: "Nexus feedback - General",
          message: "Hard to find exports",
          rating: 2,
          category: "general",
        },
        query: {},
        user: null,
      };

      await rewireCreateUser.submitFeedback(request, (err) => {
        throw err;
      });

      expect(feedbackRegisterStub.firstCall.args[0].actionable).to.equal(true);
      expect(confirmStub.calledOnce).to.be.true;
    });

    describe("bare session ratings", () => {
      let feedbackStub;
      let confirmStub;
      let integrationsStub;
      let origDispatchIntegrations;

      const submit = (body) =>
        rewireCreateUser.submitFeedback(
          {
            body: {
              email: "user@example.com",
              category: "general",
              platform: "mobile",
              ...body,
            },
            query: {},
            user: null,
          },
          (err) => {
            throw err;
          },
        );

      beforeEach(() => {
        feedbackStub = sinon.stub(mailer, "feedback").resolves({ success: true });
        confirmStub = sinon
          .stub(mailer, "feedbackConfirmation")
          .resolves({ success: true });
        integrationsStub = sinon.stub().resolves();
        origDispatchIntegrations = rewireCreateUser.__get__(
          "dispatchIntegrations",
        );
        rewireCreateUser.__set__("dispatchIntegrations", integrationsStub);
      });

      afterEach(() => {
        rewireCreateUser.__set__(
          "dispatchIntegrations",
          origDispatchIntegrations,
        );
      });

      [1, 3, 5].forEach((rating) => {
        it(`should store a ${rating}-star rating without notifying anyone`, async () => {
          const response = await submit({
            subject: "Session Rating",
            message: `User rated their session experience: ${rating}/5 stars`,
            rating,
          });

          expect(response.success).to.equal(true);
          expect(feedbackRegisterStub.calledOnce).to.be.true;
          expect(feedbackRegisterStub.firstCall.args[0].rating).to.equal(rating);
          expect(feedbackRegisterStub.firstCall.args[0].actionable).to.equal(
            false,
          );
          expect(feedbackStub.called).to.be.false;
          expect(confirmStub.called).to.be.false;
          expect(integrationsStub.called).to.be.false;
        });
      });

      it("should still notify support when the message was written by a person", async () => {
        await submit({
          subject: "Session Rating",
          message: "The app logged me out twice today",
          rating: 1,
        });

        expect(feedbackRegisterStub.firstCall.args[0].actionable).to.equal(true);
        expect(feedbackStub.calledOnce).to.be.true;
        expect(integrationsStub.calledOnce).to.be.true;
      });

      it("should still notify support when only the message wording matches", async () => {
        await submit({
          subject: "App bug",
          message: "User rated their session experience: 1/5 stars",
          rating: 1,
        });

        expect(feedbackStub.calledOnce).to.be.true;
        expect(integrationsStub.calledOnce).to.be.true;
      });

      [
        ["the category is not general", { category: "bug" }],
        ["the platform is not mobile", { platform: "web" }],
        ["the star count differs from the rating", { rating: 2 }],
        ["no rating is submitted", { rating: undefined }],
        [
          "a screenshot is attached",
          { screenshot_url: "https://example.com/screenshot.png" },
        ],
      ].forEach(([scenario, overrides]) => {
        it(`should still notify support when ${scenario}`, async () => {
          await submit({
            subject: "Session Rating",
            message: "User rated their session experience: 1/5 stars",
            rating: 1,
            ...overrides,
          });

          expect(feedbackRegisterStub.firstCall.args[0].actionable).to.equal(
            true,
          );
          expect(feedbackStub.calledOnce).to.be.true;
          expect(integrationsStub.calledOnce).to.be.true;
        });
      });
    });

    describe("page_satisfaction", () => {
      let recordStub;
      let origPageSatisfactionModel;

      beforeEach(() => {
        recordStub = sinon.stub().resolves({ success: true });
        origPageSatisfactionModel = rewireCreateUser.__get__(
          "PageSatisfactionDailyModel",
        );
        const fakeModel = () => ({ record: recordStub });
        fakeModel.pageFromSubject = origPageSatisfactionModel.pageFromSubject;
        rewireCreateUser.__set__("PageSatisfactionDailyModel", fakeModel);
      });

      afterEach(() => {
        rewireCreateUser.__set__(
          "PageSatisfactionDailyModel",
          origPageSatisfactionModel,
        );
      });

      const request = {
        body: {
          email: "user@example.com",
          subject: "Page Satisfaction: CSIR International Convention Center",
          message: "The chart legend is unreadable",
          rating: 2,
          category: "page_satisfaction",
          app: "website",
        },
        query: {},
        user: null,
      };

      it("should email support and record counters without storing a Feedback item", async () => {
        const feedbackStub = sinon
          .stub(mailer, "feedback")
          .resolves({ success: true });
        const confirmStub = sinon
          .stub(mailer, "feedbackConfirmation")
          .resolves({ success: true });

        const response = await rewireCreateUser.submitFeedback(
          request,
          (err) => {
            throw err;
          },
        );

        expect(response.success).to.equal(true);
        expect(response.status).to.equal(httpStatus.CREATED);
        expect(response.data.stored).to.equal(false);
        expect(feedbackRegisterStub.called).to.be.false;
        expect(confirmStub.called).to.be.false;
        expect(feedbackStub.calledOnce).to.be.true;
        expect(feedbackStub.firstCall.args[0].message).to.include("Rating: 2/5");
        expect(recordStub.calledOnce).to.be.true;
        const recorded = recordStub.firstCall.args[0];
        expect(recorded).to.deep.include({
          page: "CSIR International Convention Center",
          app: "website",
          rating: 2,
          hasMessage: true,
        });
        expect(recorded).to.not.have.property("email");
      });

      it("should post short, highly rated comments to Slack without emailing support", async () => {
        const feedbackStub = sinon
          .stub(mailer, "feedback")
          .resolves({ success: true });
        const integrationsStub = sinon.stub().resolves();
        const origDispatchIntegrations = rewireCreateUser.__get__(
          "dispatchIntegrations",
        );
        rewireCreateUser.__set__("dispatchIntegrations", integrationsStub);

        try {
          const response = await rewireCreateUser.submitFeedback(
            {
              ...request,
              body: { ...request.body, message: "Loved it", rating: 5 },
            },
            (err) => {
              throw err;
            },
          );

          expect(response.success).to.equal(true);
          expect(feedbackStub.called).to.be.false;
          expect(integrationsStub.calledOnce).to.be.true;
          expect(integrationsStub.firstCall.args[0].message).to.equal(
            "Loved it",
          );
          expect(recordStub.firstCall.args[0].hasMessage).to.equal(true);
        } finally {
          rewireCreateUser.__set__(
            "dispatchIntegrations",
            origDispatchIntegrations,
          );
        }
      });

      it("should fail without emailing support when the counters cannot be written", async () => {
        recordStub.resolves({ success: false, message: "write conflict" });
        const feedbackStub = sinon
          .stub(mailer, "feedback")
          .resolves({ success: true });

        const response = await rewireCreateUser.submitFeedback(
          request,
          (err) => {
            throw err;
          },
        );

        expect(response.success).to.equal(false);
        expect(response.status).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
        expect(feedbackStub.called).to.be.false;
      });

      it("should only record counters for a bare click with no written detail", async () => {
        const feedbackStub = sinon
          .stub(mailer, "feedback")
          .resolves({ success: true });
        const integrationsStub = sinon.stub().resolves();
        const origDispatchIntegrations = rewireCreateUser.__get__(
          "dispatchIntegrations",
        );
        rewireCreateUser.__set__("dispatchIntegrations", integrationsStub);

        try {
          const response = await rewireCreateUser.submitFeedback(
            {
              ...request,
              body: {
                ...request.body,
                subject: "Login Experience",
                message: "Positive",
                app: "vertex",
              },
            },
            (err) => {
              throw err;
            },
          );

          expect(response.success).to.equal(true);
          expect(feedbackStub.called).to.be.false;
          expect(integrationsStub.called).to.be.false;
          expect(recordStub.firstCall.args[0].hasMessage).to.equal(false);
        } finally {
          rewireCreateUser.__set__(
            "dispatchIntegrations",
            origDispatchIntegrations,
          );
        }
      });

      it("should still succeed when the support email throws", async () => {
        sinon.stub(mailer, "feedback").rejects(new Error("SMTP timeout"));

        const response = await rewireCreateUser.submitFeedback(
          request,
          (err) => {
            throw err;
          },
        );

        expect(response.success).to.equal(true);
        expect(recordStub.calledOnce).to.be.true;
      });
    });
  });

  describe("getFeedbackStats()", () => {
    let origFeedbackModel;
    let origPageSatisfactionModel;
    let getStatsStub;
    let summarizeStub;

    beforeEach(() => {
      origFeedbackModel = rewireCreateUser.__get__("FeedbackModel");
      origPageSatisfactionModel = rewireCreateUser.__get__(
        "PageSatisfactionDailyModel",
      );
      getStatsStub = sinon.stub().resolves({
        overall: [{ total: 4, actionable: 3, replied: 1, open: 3 }],
        by_status: [
          { _id: "pending", count: 2 },
          { _id: "reviewed", count: 1 },
          { _id: "resolved", count: 1 },
        ],
        by_category: [{ _id: "bug", count: 4 }],
        by_app: [],
        by_platform: [],
        by_rating: [{ _id: 5, count: 2 }],
      });
      summarizeStub = sinon.stub().resolves({ submissions: 10 });
      rewireCreateUser.__set__("FeedbackModel", () => ({ getStats: getStatsStub }));
      rewireCreateUser.__set__("PageSatisfactionDailyModel", () => ({
        summarize: summarizeStub,
      }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("FeedbackModel", origFeedbackModel);
      rewireCreateUser.__set__(
        "PageSatisfactionDailyModel",
        origPageSatisfactionModel,
      );
      sinon.restore();
    });

    it("should return card counts with every status present", async () => {
      const response = await rewireCreateUser.getFeedbackStats(
        { query: {} },
        (err) => {
          throw err;
        },
      );

      expect(response.success).to.equal(true);
      const { feedback, page_satisfaction } = response.data;
      expect(feedback).to.deep.include({
        total: 4,
        actionable: 3,
        pending: 2,
        reviewed: 1,
        resolved: 1,
        archived: 0,
        resolution_rate: 25,
        reply_rate: 25,
      });
      expect(feedback.rating.distribution[5]).to.equal(2);
      expect(feedback.by_category).to.deep.equal([{ category: "bug", count: 4 }]);
      expect(page_satisfaction.submissions).to.equal(10);
    });

    it("should apply shared filters and treat a date-only endDate as the whole day", async () => {
      await rewireCreateUser.getFeedbackStats(
        {
          query: {
            app: "website",
            platform: "web",
            startDate: "2026-06-01",
            endDate: "2026-06-30",
          },
        },
        (err) => {
          throw err;
        },
      );

      const { match } = getStatsStub.firstCall.args[0];
      expect(match).to.deep.include({ app: "website", platform: "web" });
      expect(match.createdAt.$lte.toISOString()).to.equal(
        "2026-06-30T23:59:59.999Z",
      );
      expect(summarizeStub.firstCall.args[0].match.day).to.deep.equal({
        $gte: "2026-06-01",
        $lte: "2026-06-30",
      });
    });
  });

  describe("updateFeedbackStatus()", () => {
    let origFeedbackModel;

    const stubFeedback = (category, extra = {}) => {
      rewireCreateUser.__set__("FeedbackModel", () => ({
        findSingle: sinon.stub().resolves({
          success: true,
          data: {
            _id: "fb1",
            email: "user@example.com",
            subject: "Some subject",
            status: "reviewed",
            category,
            watchers: [],
            ...extra,
          },
        }),
        modify: sinon.stub().resolves({ success: true, data: {} }),
      }));
    };

    beforeEach(() => {
      origFeedbackModel = rewireCreateUser.__get__("FeedbackModel");
    });

    afterEach(() => {
      rewireCreateUser.__set__("FeedbackModel", origFeedbackModel);
      sinon.restore();
    });

    const request = {
      body: { status: "resolved" },
      query: {},
      params: { feedback_id: "fb1" },
    };

    it("should not email the submitter for page_satisfaction items", async () => {
      stubFeedback("page_satisfaction");
      const statusStub = sinon
        .stub(mailer, "feedbackStatusUpdate")
        .resolves({ success: true });

      const response = await rewireCreateUser.updateFeedbackStatus(
        request,
        (err) => {
          throw err;
        },
      );

      expect(response.success).to.equal(true);
      expect(statusStub.called).to.be.false;
    });

    it("should not email the submitter when an item is archived", async () => {
      stubFeedback("bug");
      const statusStub = sinon
        .stub(mailer, "feedbackStatusUpdate")
        .resolves({ success: true });

      await rewireCreateUser.updateFeedbackStatus(
        { ...request, body: { status: "archived" } },
        (err) => {
          throw err;
        },
      );

      expect(statusStub.called).to.be.false;
    });

    it("should not email the submitter for non-actionable items", async () => {
      stubFeedback("general", { actionable: false });
      const statusStub = sinon
        .stub(mailer, "feedbackStatusUpdate")
        .resolves({ success: true });

      await rewireCreateUser.updateFeedbackStatus(request, (err) => {
        throw err;
      });

      expect(statusStub.called).to.be.false;
    });

    it("should not email the submitter when they declined contact", async () => {
      stubFeedback("bug", { contact_consent: false });
      const statusStub = sinon
        .stub(mailer, "feedbackStatusUpdate")
        .resolves({ success: true });

      await rewireCreateUser.updateFeedbackStatus(request, (err) => {
        throw err;
      });

      expect(statusStub.called).to.be.false;
    });

    it("should refuse to reply when the submitter declined contact", async () => {
      const addReplyStub = sinon.stub().resolves({ success: true });
      rewireCreateUser.__set__("FeedbackModel", () => ({
        findSingle: sinon.stub().resolves({
          success: true,
          data: { _id: "fb1", email: "user@example.com", contact_consent: false },
        }),
        addReply: addReplyStub,
      }));
      const replyStub = sinon
        .stub(mailer, "feedbackAdminReply")
        .resolves({ success: true });

      const response = await rewireCreateUser.replyToFeedback(
        {
          body: { message: "Thanks" },
          query: {},
          params: { feedback_id: "fb1" },
          user: {},
        },
        (err) => {
          throw err;
        },
      );

      expect(response.success).to.equal(false);
      expect(response.status).to.equal(httpStatus.CONFLICT);
      expect(addReplyStub.called).to.be.false;
      expect(replyStub.called).to.be.false;
    });

    it("should email the submitter for other categories", async () => {
      stubFeedback("bug");
      const statusStub = sinon
        .stub(mailer, "feedbackStatusUpdate")
        .resolves({ success: true });

      await rewireCreateUser.updateFeedbackStatus(request, (err) => {
        throw err;
      });

      expect(statusStub.calledOnce).to.be.true;
    });
  });

  describe("create()", function () {
    // create() calls the module-level dbRateLimiter() before touching
    // UserModel, and dbRateLimiter writes to MongoDB via mongoose.
    // With no live DB connection in this test suite that write would hang
    // (or take up to mongoose's buffering timeout) before failing open, so
    // dbRateLimiter is stubbed directly via rewire in every test here.
    let origUserModel;
    let origDbRateLimiter;
    let findOneStub;
    let dbRateLimiterStub;

    beforeEach(function () {
      findOneStub = sinon
        .stub()
        .returns({ lean: () => Promise.resolve(null) });
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({ findOne: findOneStub }));

      dbRateLimiterStub = sinon
        .stub()
        .resolves({ allowed: true, remainingMs: 0 });
      origDbRateLimiter = rewireCreateUser.__get__("dbRateLimiter");
      rewireCreateUser.__set__("dbRateLimiter", dbRateLimiterStub);
    });

    afterEach(function () {
      rewireCreateUser.__set__("UserModel", origUserModel);
      rewireCreateUser.__set__("dbRateLimiter", origDbRateLimiter);
      sinon.restore();
    });

    it("should return a 400 error when email is missing", async function () {
      const request = { body: {}, query: {} };
      const next = sinon.stub();

      const result = await rewireCreateUser.create(request, next);

      expect(result.success).to.be.false;
      expect(result.message).to.equal("Email is required");
      expect(result.status).to.equal(httpStatus.BAD_REQUEST);
      sinon.assert.notCalled(dbRateLimiterStub);
    });

    it("should return a conflict response when a registration is already in progress", async function () {
      dbRateLimiterStub.resolves({ allowed: false, remainingMs: 5000 });
      const request = {
        body: { email: "jane@example.com", tenant: "sample-tenant" },
        query: {},
      };
      const next = sinon.stub();

      const result = await rewireCreateUser.create(request, next);

      expect(result.success).to.be.false;
      expect(result.status).to.equal(httpStatus.CONFLICT);
      expect(result.message).to.equal(
        "Registration already in progress for this email"
      );
      sinon.assert.notCalled(findOneStub);
    });

    it("should return a conflict response when a verified account already exists", async function () {
      findOneStub.returns({
        lean: () =>
          Promise.resolve({ email: "jane@example.com", verified: true }),
      });
      const request = {
        body: { email: "jane@example.com", tenant: "sample-tenant" },
        query: {},
      };
      const next = sinon.stub();

      const result = await rewireCreateUser.create(request, next);

      expect(result.success).to.be.false;
      expect(result.status).to.equal(httpStatus.CONFLICT);
      expect(result.data).to.include({
        accountExists: true,
        verified: true,
      });
    });
  });
  describe("register", () => {
    let origUserModel;
    let origDbRateLimiter;
    let findOneStub;
    let leanStub;
    let registerStub;
    let dbRateLimiterStub;

    beforeEach(() => {
      leanStub = sinon.stub().resolves(null);
      findOneStub = sinon.stub().returns({ lean: leanStub });
      registerStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findOne: findOneStub,
        register: registerStub,
      }));

      // register() awaits the module-level dbRateLimiter() before ever
      // touching UserModel. Without a live DB, the real implementation's
      // MongoDB write would hang/time out before failing open, so
      // it's stubbed directly here (same rationale as in the create() block).
      dbRateLimiterStub = sinon
        .stub()
        .resolves({ allowed: true, remainingMs: 0 });
      origDbRateLimiter = rewireCreateUser.__get__("dbRateLimiter");
      rewireCreateUser.__set__("dbRateLimiter", dbRateLimiterStub);
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      rewireCreateUser.__set__("dbRateLimiter", origDbRateLimiter);
      sinon.restore();
    });

    it("should register a new user and send user creation email", async () => {
      // Mock the request object with the required data
      const request = {
        body: {
          firstName: "John",
          lastName: "Doe",
          email: "test@example.com",
          organization: "Test Org",
          long_organization: "Long Test Org",
          privilege: "user",
          network_id: "your-network-id", // Replace with the actual network ID value
          // Include other required properties in the request object
        },
        query: {
          tenant: "your-tenant", // Replace with the actual tenant value
        },
        headers: { dnt: "1" },
      };

      // Stub the accessCodeGenerator.generate method to return a password
      sinon.stub(accessCodeGenerator, "generate").returns("test_password");

      // Stub the UserModel's register method to return a successful response
      registerStub.resolves({
        success: true,
        data: {
          _id: "user-id",
          _doc: {
            _id: "user-id", // Replace with the actual user ID value
            firstName: "John",
            lastName: "Doe",
            email: "test@example.com",
            // Include other user data you want to return in the response
          },
        },
      });

      // Stub the mailer.user method to return a successful response
      sinon.stub(mailer, "user").resolves({
        success: true,
        status: httpStatus.OK,
        // Include other data you want to include in the email response
      });

      // Call the register function with the mocked request
      const response = await rewireCreateUser.register(request);

      // Assert the response from the function
      expect(response).to.have.property("success", true);
      expect(response.data).to.have.property("user");
      expect(response.data.user).to.include({
        _id: "user-id",
        firstName: "John",
        lastName: "Doe",
        email: "test@example.com",
      });
    });

    // Add more test cases to cover other scenarios
    // For example, when the user registration fails, email sending fails, etc.
  });
  describe("forgotPassword", () => {
    let origUserModel;
    let existsStub;
    let modifyStub;
    let internalModule;

    beforeEach(() => {
      existsStub = sinon.stub();
      modifyStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        exists: existsStub,
        modify: modifyStub,
      }));
      // forgotPassword() calls createUserModule.generateResetToken()
      // internally (a reference to the module-scope createUserModule
      // object), not the copy of generateResetToken re-exported on
      // module.exports — so it must be stubbed on that internal object,
      // not on rewireCreateUser/createUser directly.
      internalModule = rewireCreateUser.__get__("createUserModule");
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should send a reset password email to the user", async () => {
      // Mock the request object with the required data
      const request = {
        body: {},
        query: {
          tenant: "your-tenant",
        },
      };
      const next = sinon.stub();

      // Stub the generateFilter.users method to return a successful response
      sinon.stub(generateFilter, "users").returns({
        email: "user@example.com",
      });

      // Stub the UserModel's exists method to return true (user exists)
      existsStub.resolves(true);

      // Stub the internal createUserModule.generateResetToken method to
      // return a token (see the note above on why rewireCreateUser itself
      // cannot be stubbed for this call).
      sinon.stub(internalModule, "generateResetToken").returns({
        success: true,
        data: "test_token",
      });

      // Stub the UserModel's modify method to return a successful response
      modifyStub.resolves({
        success: true,
        // Include other data you want to include in the modify response
      });

      // Stub the mailer.forgot method to return a successful response
      sinon.stub(mailer, "forgot").resolves({
        success: true,
        status: httpStatus.OK,
        // Include other data you want to include in the email response
      });

      // Call the forgotPassword function with the mocked request
      const response = await rewireCreateUser.forgotPassword(request, next);

      // Assert the response from the function
      expect(response).to.deep.equal({
        success: true,
        message:
          "If an account with that email exists, you will receive password reset instructions shortly.",
        status: httpStatus.OK,
      });
      sinon.assert.notCalled(next);
    });

    it("should return the same generic 200 response and not invoke modify or mailer when user does not exist", async () => {
      const request = {
        body: {},
        query: { tenant: "your-tenant" },
      };
      const next = sinon.spy();

      sinon.stub(generateFilter, "users").returns({ email: "unknown@example.com" });
      existsStub.resolves(false);
      sinon.stub(mailer, "forgot").resolves({});

      const response = await rewireCreateUser.forgotPassword(request, next);

      expect(response).to.deep.equal({
        success: true,
        message:
          "If an account with that email exists, you will receive password reset instructions shortly.",
        status: httpStatus.OK,
      });
      sinon.assert.notCalled(next);
      sinon.assert.notCalled(modifyStub);
      sinon.assert.notCalled(mailer.forgot);
    });

    // Add more test cases to cover other scenarios
    // For example, when generating the reset token fails, when modifying the user fails, etc.
  });
  describe("checkEmailExists", () => {
    let origUserModel;
    let findOneStub;
    let selectStub;
    let leanStub;

    beforeEach(() => {
      leanStub = sinon.stub();
      selectStub = sinon.stub().returns({ lean: leanStub });
      findOneStub = sinon.stub().returns({ select: selectStub });
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findOne: findOneStub,
      }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should return exists:false when no account matches the email", async () => {
      leanStub.resolves(null);

      const response = await rewireCreateUser.checkEmailExists({
        email: "unknown@example.com",
        tenant: "airqo",
      });

      expect(response.success).to.equal(true);
      expect(response.exists).to.equal(false);
      expect(response).to.not.have.property("authMethods");
      sinon.assert.calledWith(findOneStub, { email: "unknown@example.com" });
    });

    it("should normalize the email (lowercase + trim) before querying", async () => {
      leanStub.resolves(null);

      await rewireCreateUser.checkEmailExists({
        email: "  Known@Example.COM  ",
        tenant: "airqo",
      });

      sinon.assert.calledWith(findOneStub, { email: "known@example.com" });
    });

    it("should return exists:true with authMethods when an account matches", async () => {
      leanStub.resolves({
        _id: "user_id",
        password: "hashed",
        hasSetPassword: true,
        google_id: "google123",
      });

      const response = await rewireCreateUser.checkEmailExists({
        email: "known@example.com",
        tenant: "airqo",
      });

      expect(response.success).to.equal(true);
      expect(response.exists).to.equal(true);
      expect(response.authMethods.password).to.equal(true);
      expect(response.authMethods.google).to.equal(true);
      expect(response.authMethods.github).to.equal(false);
    });

    it("should throw an HttpError on a database failure", async () => {
      leanStub.rejects(new Error("connection lost"));

      try {
        await rewireCreateUser.checkEmailExists({
          email: "known@example.com",
          tenant: "airqo",
        });
        expect.fail("should have thrown");
      } catch (error) {
        expect(error.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
      }
    });
  });
  describe("updateForgottenPassword", () => {
    let origUserModel;
    let findOneAndUpdateStub;

    beforeEach(() => {
      findOneAndUpdateStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findOneAndUpdate: findOneAndUpdateStub,
      }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should update the user's password and send an email", async () => {
      const request = {
        body: {
          resetPasswordToken: "test_token",
          password: "newPass1",
        },
        query: { tenant: "your-tenant" },
      };
      const next = sinon.stub();

      sinon.stub(moment.tz, "guess").returns("UTC");

      const mockUser = {
        _id: "user_id",
        email: "user@example.com",
        firstName: "John",
        lastName: "Doe",
        toJSON: () => ({ _id: "user_id", email: "user@example.com" }),
      };

      findOneAndUpdateStub.resolves(mockUser);

      sinon.stub(mailer, "updateForgottenPassword").resolves({ success: true });

      const response = await rewireCreateUser.updateForgottenPassword(
        request,
        next
      );

      expect(response).to.have.property("success", true);
      expect(response).to.have.property("status", httpStatus.OK);
      sinon.assert.notCalled(next);
    });

    // Add more test cases to cover other scenarios
    // For example, when the reset password token is invalid, when modifying the user fails, when sending the email fails, etc.
  });
  describe("updateKnownPassword", () => {
    let origUserModel;
    let findByIdStub;
    let findByIdAndUpdateStub;

    beforeEach(() => {
      findByIdStub = sinon.stub();
      findByIdAndUpdateStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findById: findByIdStub,
        findByIdAndUpdate: findByIdAndUpdateStub,
      }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should update the user's password and send an email", async () => {
      const request = {
        query: { tenant: "your-tenant" },
        body: {
          password: "newPass1",
          old_password: "oldPass1",
        },
        user: { _id: "user_id" },
      };
      const next = sinon.stub();

      const mockUser = {
        _id: "user_id",
        email: "user@example.com",
        firstName: "John",
        lastName: "Doe",
        password: "hashed_password",
        authenticateUser: sinon.stub().resolves(true),
      };

      findByIdStub.resolves(mockUser);
      findByIdAndUpdateStub.resolves(mockUser);
      sinon.stub(mailer, "updateKnownPassword").resolves({ success: true });

      const response = await rewireCreateUser.updateKnownPassword(
        request,
        next
      );

      expect(response).to.have.property("success", true);
      sinon.assert.notCalled(next);
    });

    // Add more test cases to cover other scenarios
    // For example, when the old password doesn't match, when the user doesn't exist, when modifying the user fails, when sending the email fails, etc.
  });
  describe("generateResetToken", () => {
    it("should generate a reset token successfully", () => {
      // Call the generateResetToken function
      const response = generateResetToken();

      // Assert the response from the function
      expect(response).to.have.property("success", true);
      expect(response).to.have.property(
        "message",
        "token generated successfully"
      );
      expect(response).to.have.property("data").that.is.a("string");
    });

    it("should return a failure response if an error occurs", () => {
      // Stub crypto.randomBytes method to throw an error
      const error = new Error("Random bytes generation failed");
      sinon.stub(crypto, "randomBytes").throws(error);

      // Call the generateResetToken function
      const response = generateResetToken();

      // Assert the response from the function
      expect(response).to.have.property("success", false);
      expect(response).to.have.property("message", "Internal Server Error");
      expect(response).to.have.property("status", httpStatus.INTERNAL_SERVER_ERROR);
      expect(response.errors).to.deep.equal({ message: error.message });
    });
  });
  describe("isPasswordTokenValid", () => {
    let origUserModel;
    let listStub;

    beforeEach(() => {
      listStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({ list: listStub }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should return valid response if password reset link is valid", async () => {
      const tenant = "airqo";
      const filter = {
        resetPasswordToken: "valid_token",
        resetPasswordExpires: Date.now() + 3600000,
      };
      const responseFromListUser = {
        success: true,
        data: [{ _id: "user_id", email: "user@example.com" }],
      };

      // Stub UserModel.list method to return a valid user response
      listStub.resolves(responseFromListUser);

      // Call the isPasswordTokenValid function
      const response = await rewireCreateUser.isPasswordTokenValid({
        tenant,
        filter,
      });

      // Assert the response from the function
      expect(response).to.have.property("success", true);
      expect(response).to.have.property(
        "message",
        "password reset link is valid"
      );
      expect(response).to.have.property("status", httpStatus.OK);
      expect(response).to.have.property("data").that.is.an("object");
    });

    it("should return invalid response if password reset link is invalid or has expired", async () => {
      const tenant = "airqo";
      const filter = {
        resetPasswordToken: "invalid_token",
        resetPasswordExpires: Date.now() - 3600000,
      };
      const next = sinon.stub();

      listStub.resolves({ success: true, data: [] });

      await rewireCreateUser.isPasswordTokenValid({ tenant, filter }, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should return failure response if an error occurs during database interaction", async () => {
      const tenant = "airqo";
      const filter = {
        resetPasswordToken: "valid_token",
        resetPasswordExpires: Date.now() + 3600000,
      };
      const next = sinon.stub();
      const error = new Error("Database error");

      listStub.throws(error);

      await rewireCreateUser.isPasswordTokenValid({ tenant, filter }, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });
  describe("subscribeToNewsLetter", () => {
    afterEach(() => {
      sinon.restore();
    });

    it("should successfully subscribe email to the AirQo newsletter", async () => {
      const email = "user@example.com";
      const tags = ["tag1", "tag2"];

      // Stub the Mailchimp API calls to simulate successful subscription and update of tags
      sinon.stub(mailchimp.lists, "setListMember").resolves({ tags: [] });
      sinon.stub(mailchimp.lists, "updateListMemberTags").resolves(null);

      // Call the subscribeToNewsLetter function
      const response = await subscribeToNewsLetter({ body: { email, tags } });

      // Assert the response from the function
      expect(response).to.have.property("success", true);
      expect(response).to.have.property(
        "message",
        "successfully subscribed the email address to the AirQo newsletter"
      );
      expect(response).to.have.property("status", httpStatus.OK);
    });

    it("should return failure response if there is an error during subscription", async () => {
      const email = "user@example.com";
      const tags = ["tag1", "tag2"];
      const next = sinon.stub();

      sinon
        .stub(mailchimp.lists, "setListMember")
        .throws(new Error("Mailchimp subscription error"));

      await subscribeToNewsLetter({ body: { email, tags } }, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });

    it("should return failure response if there is an error during updating tags", async () => {
      const email = "user@example.com";
      const tags = ["tag1", "tag2"];
      const next = sinon.stub();

      sinon.stub(mailchimp.lists, "setListMember").resolves({ tags: [] });
      sinon
        .stub(mailchimp.lists, "updateListMemberTags")
        .throws(new Error("Mailchimp update tags error"));

      await subscribeToNewsLetter({ body: { email, tags } }, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });

    it("should send ADDRESS as a structured object when all components are provided", async () => {
      const setListMemberStub = sinon
        .stub(mailchimp.lists, "setListMember")
        .resolves({ tags: [] });
      sinon.stub(mailchimp.lists, "updateListMemberTags").resolves(null);

      await subscribeToNewsLetter({
        body: {
          email: "user@example.com",
          tags: ["tag1"],
          firstName: "Jane",
          lastName: "Doe",
          address: "123 Main St",
          city: "Kampala",
          state: "Central",
          zipCode: "00256",
        },
      });

      const callArgs = setListMemberStub.firstCall.args[2];
      expect(callArgs.merge_fields).to.have.property("ADDRESS").that.deep.equals({
        addr1: "123 Main St",
        city: "Kampala",
        state: "Central",
        zip: "00256",
      });
    });

    it("should omit ADDRESS from merge_fields when any address component is missing", async () => {
      const setListMemberStub = sinon
        .stub(mailchimp.lists, "setListMember")
        .resolves({ tags: [] });
      sinon.stub(mailchimp.lists, "updateListMemberTags").resolves(null);

      // city is absent — ADDRESS must be omitted
      await subscribeToNewsLetter({
        body: {
          email: "user@example.com",
          tags: ["tag1"],
          address: "123 Main St",
          state: "Central",
          zipCode: "00256",
        },
      });

      const callArgs = setListMemberStub.firstCall.args[2];
      expect(callArgs.merge_fields).to.not.have.property("ADDRESS");
    });
  });
  describe("deleteMobileUserData", () => {
    let origAdmin;

    beforeEach(() => {
      origAdmin = rewireCreateUser.__get__("admin");
    });

    afterEach(() => {
      rewireCreateUser.__set__("admin", origAdmin);
      sinon.restore();
    });

    // Skipped: requires a live Firestore instance — Firestore collection deletion
    // hangs in unit tests without proper Firebase emulator setup.

    it("should return failure response if the token is invalid", async () => {
      const userId = "user123";
      const token = "invalid-token";
      const next = sinon.stub();

      rewireCreateUser.__set__("admin", {
        auth: () => ({
          getUser: sinon
            .stub()
            .resolves({ metadata: { creationTime: "2023-07-01T12:34:56" } }),
        }),
      });

      await rewireCreateUser.deleteMobileUserData(
        { params: { userId, token } },
        next
      );

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should return failure response if there is an error during user deletion", async () => {
      const userId = "user123";
      const creationTime = "2023-07-01T12:34:56";
      const creationTimeDigits = creationTime.replace(/\D/g, "");
      const token = require("crypto")
        .createHash("sha256")
        .update(`${userId}+${creationTimeDigits}`)
        .digest("hex");
      const next = sinon.stub();

      rewireCreateUser.__set__("admin", {
        auth: () => ({
          getUser: sinon.stub().resolves({ metadata: { creationTime } }),
        }),
      });

      // The source calls firebaseAuth.getAuth().deleteUser — stub that path
      const firebaseAuthMod = require("firebase-admin/auth");
      sinon.stub(firebaseAuthMod, "getAuth").returns({
        deleteUser: sinon.stub().throws(new Error("Firebase Auth error")),
      });

      await rewireCreateUser.deleteMobileUserData(
        { params: { userId, token } },
        next
      );

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
    });
  });
  describe("createFirebaseUser()", () => {
    const firebaseAuth = require("firebase-admin/auth");
    let getAuthStub;
    let createUserStub;

    beforeEach(() => {
      createUserStub = sinon.stub().resolves({ uid: "user1" });
      getAuthStub = sinon.stub(firebaseAuth, "getAuth").returns({
        createUser: createUserStub,
      });
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should create user with email and password", async () => {
      const next = sinon.stub();
      const request = {
        body: {
          email: "test@example.com",
          password: "password123",
        },
      };

      const result = await createUser.createFirebaseUser(request, next);

      expect(getAuthStub.calledOnce).to.be.true;
      sinon.assert.notCalled(next);
      expect(result).to.be.an("array");
      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.deep.equal({
        success: true,
        message: "User created successfully",
        status: httpStatus.CREATED,
        data: { uid: "user1" },
      });
    });

    it("should create user with phone number", async () => {
      const next = sinon.stub();
      const request = {
        body: {
          phoneNumber: "+1234567890",
        },
      };

      const result = await createUser.createFirebaseUser(request, next);

      expect(getAuthStub.calledOnce).to.be.true;
      sinon.assert.notCalled(next);
      expect(result).to.be.an("array");
      expect(result).to.have.lengthOf(1);
      expect(result[0]).to.deep.equal({
        success: true,
        message: "User created successfully",
        status: httpStatus.CREATED,
        data: { uid: "user1" },
      });
    });

    it("should handle missing email and phoneNumber", async () => {
      const next = sinon.stub();
      const request = { body: {} };

      await createUser.createFirebaseUser(request, next);

      sinon.assert.calledOnce(next);
      expect(getAuthStub.called).to.be.false;
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should handle missing password when using email", async () => {
      const next = sinon.stub();
      const request = {
        body: { email: "test@example.com" },
      };

      await createUser.createFirebaseUser(request, next);

      sinon.assert.calledOnce(next);
      expect(getAuthStub.called).to.be.false;
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should handle internal server errors", async () => {
      const next = sinon.stub();
      const request = {
        body: {
          email: "test@example.com",
          password: "password123",
        },
      };

      getAuthStub.throws(new Error("Internal Server Error"));

      await createUser.createFirebaseUser(request, next);

      expect(getAuthStub.calledOnce).to.be.true;
      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });

    it("should handle email already exists error", async () => {
      const request = {
        body: {
          email: "test@example.com",
          password: "password123",
        },
      };

      const error = new Error("Email already exists");
      error.code = "auth/email-already-exists";
      getAuthStub.throws(error);
      const next = sinon.stub();

      await createUser.createFirebaseUser(request, next);

      expect(getAuthStub.calledOnce).to.be.true;
      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });
  });
  describe("loginWithFirebase()", () => {
    let internalModule;

    beforeEach(() => {
      internalModule = rewireCreateUser.__get__("createUserModule");
    });

    afterEach(() => {
      sinon.restore();
    });

    it("should successfully login with Firebase", async () => {
      const request = {
        query: { tenant: "tenant1" },
        body: {
          email: "test@test.com",
          phoneNumber: "01-3456789",
          password: "password",
        },
      };
      const firebaseUser = { uid: "uid1", email: "test@test.com" };

      sinon.stub(internalModule, "lookUpFirebaseUser").resolves([
        { success: true, userRecord: firebaseUser },
      ]);
      sinon
        .stub(internalModule, "setMobileUserCache")
        .resolves({ success: true });
      sinon.stub(mailer, "verifyMobileEmail").resolves({ success: true });

      const result = await rewireCreateUser.loginWithFirebase(request);

      expect(result.success).to.be.true;
      expect(result.message).to.equal(
        "An Email sent to your account, please verify"
      );
      expect(result.data).to.deep.equal(firebaseUser);
      sinon.assert.calledOnce(internalModule.lookUpFirebaseUser);
      sinon.assert.calledOnce(internalModule.setMobileUserCache);
      sinon.assert.calledOnce(mailer.verifyMobileEmail);
    });
  });
  describe("signUpWithFirebase()", () => {
    let origUserModel;
    let findOneStub;
    let createStub;
    let internalModule;

    beforeEach(() => {
      internalModule = rewireCreateUser.__get__("createUserModule");
      findOneStub = sinon.stub().resolves(null);
      createStub = sinon.stub().resolves({ _id: "user1" });
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findOne: findOneStub,
        create: createStub,
      }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should handle user already exists on Firebase", async () => {
      const request = {
        body: {
          email: "test@example.com",
          phoneNumber: "+1234567890",
        },
        query: {
          tenant: "tenant1",
        },
      };
      const next = sinon.stub();

      sinon.stub(internalModule, "lookUpFirebaseUser").resolves([
        { success: true, data: [{ foo: "bar" }] },
      ]);

      await rewireCreateUser.signUpWithFirebase(request, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });

    it("should create user on Firebase and locally", async () => {
      const request = {
        body: {
          email: "test@example.com",
          phoneNumber: "+1234567890",
          firstName: "John",
          lastName: "Doe",
          userName: "johndoe",
          password: "password123",
        },
        query: {
          tenant: "tenant1",
        },
      };
      const next = sinon.stub();

      sinon.stub(internalModule, "lookUpFirebaseUser").resolves([
        { success: true, data: [] },
      ]);
      sinon.stub(internalModule, "createFirebaseUser").resolves([
        { success: true },
      ]);

      const result = await rewireCreateUser.signUpWithFirebase(request, next);

      sinon.assert.notCalled(next);
      expect(result.success).to.be.true;
      expect(result.message).to.equal("User created successfully.");
      expect(result.status).to.equal(httpStatus.CREATED);
      expect(result.data).to.deep.equal({ _id: "user1" });
    });

    it("should handle internal server errors", async () => {
      const request = {
        body: {
          email: "test@example.com",
          phoneNumber: "+1234567890",
          firstName: "John",
          lastName: "Doe",
          userName: "johndoe",
          password: "password123",
        },
        query: {
          tenant: "tenant1",
        },
      };
      const next = sinon.stub();

      sinon.stub(internalModule, "lookUpFirebaseUser").resolves([
        { success: true, data: [] },
      ]);
      sinon
        .stub(internalModule, "createFirebaseUser")
        .throws(new Error("Internal Server Error"));

      await rewireCreateUser.signUpWithFirebase(request, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });
  describe("generateCacheID (Success case)", () => {
    it("should return the generated cache ID when both context and tenant are provided", () => {
      const request = {
        query: {
          tenant: "example-tenant",
        },
        context: "example-context",
      };

      const result = createUser.generateMobileUserCacheID(request);

      expect(result).to.equal("example-context_example-tenant");
    });
  });
  describe("generateCacheID (Error case)", () => {
    afterEach(() => {
      sinon.restore();
    });

    it("should handle the error case when either context or tenant is missing", () => {
      const request = {
        query: {
          tenant: "",
        },
        context: "",
      };

      // generateMobileUserCacheID calls undefined `next` when context/tenant missing → throws
      expect(() => createUser.generateMobileUserCacheID(request)).to.throw();
    });
  });
  describe("setMobileUserCache (Success case)", () => {
    let origRedisSetWithTTLAsync;

    beforeEach(() => {
      origRedisSetWithTTLAsync = rewireCreateUser.__get__(
        "redisSetWithTTLAsync"
      );
    });

    afterEach(() => {
      rewireCreateUser.__set__(
        "redisSetWithTTLAsync",
        origRedisSetWithTTLAsync
      );
      sinon.restore();
    });

    it("should set the cache in Redis with the correct data and cacheID", async () => {
      const testData = { key: "value" };
      const cacheID = "test-cache";
      const redisStub = sinon.stub().resolves("OK");
      rewireCreateUser.__set__("redisSetWithTTLAsync", redisStub);

      const result = await rewireCreateUser.setMobileUserCache({
        data: testData,
        cacheID,
      });

      expect(
        redisStub.calledOnceWith(cacheID, stringify(testData), 3600)
      ).to.be.true;
      expect(result).to.equal("OK");
    });
  });
  describe("setMobileUserCache (Error case)", () => {
    let origRedisSetWithTTLAsync;

    beforeEach(() => {
      origRedisSetWithTTLAsync = rewireCreateUser.__get__(
        "redisSetWithTTLAsync"
      );
    });

    afterEach(() => {
      rewireCreateUser.__set__(
        "redisSetWithTTLAsync",
        origRedisSetWithTTLAsync
      );
      sinon.restore();
    });

    it("should handle internal server errors and return the appropriate response", async () => {
      const testData = { key: "value" };
      const cacheID = "test-cache";
      const errorMessage = "Something went wrong";
      const next = sinon.stub();

      const redisStub = sinon.stub().rejects(new Error(errorMessage));
      rewireCreateUser.__set__("redisSetWithTTLAsync", redisStub);

      await rewireCreateUser.setMobileUserCache({ data: testData, cacheID }, next);

      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });
  describe("generateNumericToken", () => {
    it("should generate a numeric token of the specified length", () => {
      const length = 6;
      const expectedToken = "123456";

      // Stub the crypto.randomBytes method to return a predetermined buffer
      const randomBytesStub = sinon
        .stub(crypto, "randomBytes")
        .returns(Buffer.from([1, 2, 3, 4, 5, 6]));

      const token = createUser.generateNumericToken(length);

      expect(token).to.equal(expectedToken);
      expect(randomBytesStub.calledOnceWithExactly(3)).to.be.true;

      randomBytesStub.restore();
    });
  });
  describe("verifyFirebaseCustomToken() - cache hit", () => {
    let origCreateUserModule;
    let origUserModel;
    let mockInternalModule;

    beforeEach(() => {
      origCreateUserModule = rewireCreateUser.__get__("createUserModule");
      origUserModel = rewireCreateUser.__get__("UserModel");
    });

    afterEach(() => {
      rewireCreateUser.__set__("createUserModule", origCreateUserModule);
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should handle a cache hit scenario", async () => {
      const cacheID = "unique-cache-id";
      const request = {
        query: { tenant: "tenant-1" },
        body: { phoneNumber: "08033000000", token: "random-token" },
      };
      const cachedUser = {
        phoneNumber: "08033000000",
        token: "random-token",
        uid: "random-uid",
        email: "test@test.com",
      };
      const createStub = sinon.stub().resolves({ toAuthJSON: () => ({}) });
      const findOneStub = sinon.stub().returns({ exec: sinon.stub().resolves(null) });
      const deleteCachedStub = sinon.stub().resolves({ success: true });

      mockInternalModule = {
        generateMobileUserCacheID: sinon.stub().returns(cacheID),
        getMobileUserCache: sinon.stub().resolves(cachedUser),
        deleteCachedItem: deleteCachedStub,
      };
      rewireCreateUser.__set__("createUserModule", mockInternalModule);
      rewireCreateUser.__set__("UserModel", () => ({
        findOne: findOneStub,
        create: createStub,
      }));

      const next = sinon.stub();
      const result = await rewireCreateUser.verifyFirebaseCustomToken(
        request,
        next
      );

      expect(result).to.have.property("success", true);
      expect(result).to.have.property("message", "Successful login!");
      sinon.assert.calledOnce(createStub);
      sinon.assert.calledOnce(mockInternalModule.getMobileUserCache);
      sinon.assert.calledOnce(deleteCachedStub);
    });
  });
  describe("getMobileUserCache (Success case)", () => {
    let origRedisGetAsync;

    beforeEach(() => {
      origRedisGetAsync = rewireCreateUser.__get__("redisGetAsync");
    });

    afterEach(() => {
      rewireCreateUser.__set__("redisGetAsync", origRedisGetAsync);
      sinon.restore();
    });

    it("should return the cached data if it exists", async () => {
      const cacheID = "test-cache";
      const testData = { key: "value" };
      const next = sinon.stub();

      const redisStub = sinon.stub().resolves(stringify(testData));
      rewireCreateUser.__set__("redisGetAsync", redisStub);

      const result = await rewireCreateUser.getMobileUserCache(cacheID, next);

      expect(redisStub.calledOnceWith(cacheID)).to.be.true;
      expect(result).to.deep.equal(testData);
      sinon.assert.notCalled(next);
    });

    it("should call next with error if the cache is empty", async () => {
      const cacheID = "test-cache";
      const next = sinon.stub();

      const redisStub = sinon.stub().resolves(null);
      rewireCreateUser.__set__("redisGetAsync", redisStub);

      await rewireCreateUser.getMobileUserCache(cacheID, next);

      expect(redisStub.calledOnceWith(cacheID)).to.be.true;
      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.BAD_REQUEST);
    });
  });
  describe("getMobileUserCache (Error case)", () => {
    let origRedisGetAsync;

    beforeEach(() => {
      origRedisGetAsync = rewireCreateUser.__get__("redisGetAsync");
    });

    afterEach(() => {
      rewireCreateUser.__set__("redisGetAsync", origRedisGetAsync);
      sinon.restore();
    });

    it("should handle internal server errors and call next with error", async () => {
      const cacheID = "test-cache";
      const errorMessage = "Something went wrong";
      const next = sinon.stub();

      const redisStub = sinon.stub().rejects(new Error(errorMessage));
      rewireCreateUser.__set__("redisGetAsync", redisStub);

      await rewireCreateUser.getMobileUserCache(cacheID, next);

      expect(redisStub.calledOnceWith(cacheID)).to.be.true;
      sinon.assert.calledOnce(next);
      const err = next.firstCall.args[0];
      expect(err).to.be.instanceOf(Error);
      expect(err.statusCode).to.equal(httpStatus.INTERNAL_SERVER_ERROR);
    });
  });
  describe("verifyMobileEmail()", () => {
    afterEach(() => {
      sinon.restore();
    });

    it("should return failure when email or token is missing", async function () {
      const result = await createUser.verifyMobileEmail({ body: {}, query: {}, params: {} });

      expect(result).to.have.property("success", false);
      expect(result.message).to.equal("Email and verification code are required");
    });

    it("should return failure when token format is invalid", async function () {
      const result = await createUser.verifyMobileEmail({
        body: { email: "fake_email@mail.com", token: "fake_token" },
        query: {},
        params: {},
      });

      expect(result).to.have.property("success", false);
      expect(result.message).to.equal("Invalid verification code format");
    });

    it("should return failure when both email and token are missing", async function () {
      const result = await createUser.verifyMobileEmail({
        body: { email: "a@b.com" },
        query: {},
        params: {},
      });

      expect(result).to.have.property("success", false);
      expect(result.errors).to.have.property("token");
    });
  });
  describe("generateNumericToken()", () => {
    it("should generate a numeric token of the specified length", () => {
      const length = 6;
      const result = createUser.generateNumericToken(length);

      expect(result).to.be.a("string");
      expect(result).to.have.lengthOf(length);
      expect(result).to.match(/^\d+$/);
    });

    it("should generate a different token each time", () => {
      const length = 6;
      const result1 = createUser.generateNumericToken(length);
      const result2 = createUser.generateNumericToken(length);

      expect(result1).to.not.equal(result2);
    });
  });
  describe("deleteCachedItem (Success case)", () => {
    let origRedisDelAsync;

    beforeEach(() => {
      origRedisDelAsync = rewireCreateUser.__get__("redisDelAsync");
    });

    afterEach(() => {
      rewireCreateUser.__set__("redisDelAsync", origRedisDelAsync);
      sinon.restore();
    });

    it("should delete the cached item and return the success response", async () => {
      const cacheID = "test-cache";
      const numberOfDeletedKeys = 1;

      const redisStub = sinon.stub().resolves(numberOfDeletedKeys);
      rewireCreateUser.__set__("redisDelAsync", redisStub);

      const result = await rewireCreateUser.deleteCachedItem(cacheID);

      expect(redisStub.calledOnceWith(cacheID)).to.be.true;
      expect(result).to.deep.equal({
        success: true,
        data: { numberOfDeletedKeys },
        message: "successfully deleted the cached item",
        status: httpStatus.OK,
      });
    });
  });
  describe("deleteCachedItem (Error case)", () => {
    let origRedisDelAsync;

    beforeEach(() => {
      origRedisDelAsync = rewireCreateUser.__get__("redisDelAsync");
    });

    afterEach(() => {
      rewireCreateUser.__set__("redisDelAsync", origRedisDelAsync);
      sinon.restore();
    });

    it("should handle internal server errors and return the appropriate response", async () => {
      const cacheID = "test-cache";
      const errorMessage = "Something went wrong";

      const redisStub = sinon.stub().rejects(new Error(errorMessage));
      rewireCreateUser.__set__("redisDelAsync", redisStub);

      const result = await rewireCreateUser.deleteCachedItem(cacheID);

      expect(redisStub.calledOnceWith(cacheID)).to.be.true;
      expect(result).to.deep.equal({
        success: false,
        message: "Internal Server Error",
        errors: { message: errorMessage },
        status: httpStatus.INTERNAL_SERVER_ERROR,
      });
    });
  });
  describe("verifyFirebaseCustomToken", () => {
    let origCreateUserModule;
    let origUserModel;
    let mockInternalModule;
    let mockUserModel;
    let mockUserModelFactory;
    let nextStub;

    const baseRequest = {
      query: { tenant: "airqo" },
      body: { email: "test@example.com", token: "valid_token" },
    };

    beforeEach(() => {
      nextStub = sinon.stub();
      mockUserModel = {
        findOne: sinon.stub().returns({ exec: sinon.stub().resolves(null) }),
        updateOne: sinon.stub().resolves({ nModified: 1 }),
        create: sinon.stub().resolves({ toAuthJSON: () => ({ email: "test@example.com" }) }),
      };
      mockUserModelFactory = sinon.stub().returns(mockUserModel);
      mockInternalModule = {
        generateMobileUserCacheID: sinon.stub().returns("test@example.com_airqo"),
        getMobileUserCache: sinon.stub().resolves({
          email: "test@example.com",
          token: "valid_token",
          firstName: "John",
          lastName: "Doe",
        }),
        deleteCachedItem: sinon.stub().resolves({ success: true }),
      };
      origCreateUserModule = rewireCreateUser.__get__("createUserModule");
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("createUserModule", mockInternalModule);
      rewireCreateUser.__set__("UserModel", mockUserModelFactory);
    });

    afterEach(() => {
      rewireCreateUser.__set__("createUserModule", origCreateUserModule);
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should call next with error when cache returns no data", async () => {
      mockInternalModule.getMobileUserCache.resolves(null);

      await rewireCreateUser.verifyFirebaseCustomToken(baseRequest, nextStub);

      expect(nextStub.calledOnce).to.be.true;
    });

    it("should return cached failure response when cache returns success=false", async () => {
      const failureData = { success: false, message: "cache expired" };
      mockInternalModule.getMobileUserCache.resolves(failureData);

      const result = await rewireCreateUser.verifyFirebaseCustomToken(baseRequest, nextStub);

      expect(result).to.deep.equal(failureData);
    });

    it("should call next with error when token does not match", async () => {
      mockInternalModule.getMobileUserCache.resolves({
        email: "test@example.com",
        token: "different_token",
      });
      const request = {
        query: { tenant: "airqo" },
        body: { email: "test@example.com", token: "valid_token" },
      };

      await rewireCreateUser.verifyFirebaseCustomToken(request, nextStub);

      expect(nextStub.calledOnce).to.be.true;
    });

    it("should update existing user and delete cache on successful login", async () => {
      const existingUser = {
        _id: "existing_user_id",
        email: "test@example.com",
        toAuthJSON: () => ({ email: "test@example.com" }),
      };
      mockUserModel.findOne.returns({ exec: sinon.stub().resolves(existingUser) });

      const result = await rewireCreateUser.verifyFirebaseCustomToken(baseRequest, nextStub);

      expect(mockInternalModule.deleteCachedItem.calledOnce).to.be.true;
      expect(result).to.have.property("success", true);
      expect(result).to.have.property("message", "Successful login!");
    });

    it("should create new user and delete cache when user does not exist locally", async () => {
      mockUserModel.findOne.returns({ exec: sinon.stub().resolves(null) });

      const result = await rewireCreateUser.verifyFirebaseCustomToken(baseRequest, nextStub);

      expect(mockUserModel.create.calledOnce).to.be.true;
      expect(mockInternalModule.deleteCachedItem.calledOnce).to.be.true;
      expect(result).to.have.property("success", true);
    });

    it("should call next with error when internal cache operation fails", async () => {
      mockInternalModule.getMobileUserCache.rejects(new Error("Redis error"));

      await rewireCreateUser.verifyFirebaseCustomToken(baseRequest, nextStub);

      expect(nextStub.calledOnce).to.be.true;
    });

    it("should call next with error when delete cache fails after updating user", async () => {
      const existingUser = {
        _id: "existing_user_id",
        email: "test@example.com",
        toAuthJSON: () => ({ email: "test@example.com" }),
      };
      mockUserModel.findOne.returns({ exec: sinon.stub().resolves(existingUser) });
      mockInternalModule.deleteCachedItem.resolves({ success: false });

      await rewireCreateUser.verifyFirebaseCustomToken(baseRequest, nextStub);

      expect(nextStub.calledOnce).to.be.true;
    });

    it("should call next with error when email and phoneNumber are missing from firebase user", async () => {
      mockInternalModule.getMobileUserCache.resolves({
        token: "valid_token",
        firstName: "John",
      });

      await rewireCreateUser.verifyFirebaseCustomToken(baseRequest, nextStub);

      expect(nextStub.calledOnce).to.be.true;
    });
  });

  describe("syncAnalyticsAndMobile", () => {
    let origUserModel;
    let findOneStub;
    let registerStub;
    let modifyStub;
    let listStub;

    beforeEach(() => {
      findOneStub = sinon.stub();
      registerStub = sinon.stub();
      modifyStub = sinon.stub();
      listStub = sinon.stub();
      origUserModel = rewireCreateUser.__get__("UserModel");
      rewireCreateUser.__set__("UserModel", () => ({
        findOne: findOneStub,
        register: registerStub,
        modify: modifyStub,
        list: listStub,
      }));
    });

    afterEach(() => {
      rewireCreateUser.__set__("UserModel", origUserModel);
      sinon.restore();
    });

    it("should create a new user when the user does not exist locally", async () => {
      const request = {
        body: {
          email: "test@example.com",
          phoneNumber: "1234567890",
          firebase_uid: "firebase_uid",
          firstName: "John",
          lastName: "Doe",
        },
        query: { tenant: "test_tenant" },
      };
      const userData = {
        email: "test@example.com",
        phoneNumber: "1234567890",
        firebase_uid: "firebase_uid",
        firstName: "John",
        lastName: "Doe",
      };

      findOneStub.resolves(null);
      registerStub.resolves({ success: true, data: userData });
      sinon.stub(mailer, "user").resolves({ success: true });

      const result = await rewireCreateUser.syncAnalyticsAndMobile(request);

      expect(result).to.deep.equal({
        success: true,
        message: "User created successfully.",
        status: httpStatus.CREATED,
        user: userData,
        syncOperation: "Created",
      });
    });

    it("should update the user when the user exists locally", async () => {
      const request = {
        body: {
          email: "test@example.com",
          phoneNumber: "1234567890",
          firebase_uid: "firebase_uid",
          firstName: "John",
          lastName: "Doe",
        },
        query: { tenant: "test_tenant" },
      };
      const existingUser = {
        _id: "user_id",
        phoneNumber: "9876543210",
        firstName: "Alice",
        lastName: "Smith",
      };
      const updatedUserData = {
        email: "test@example.com",
        phoneNumber: "1234567890",
        firstName: "John",
        lastName: "Doe",
      };

      findOneStub.resolves(existingUser);
      modifyStub.resolves({ success: true });
      listStub.resolves({ success: true, data: updatedUserData });

      const result = await rewireCreateUser.syncAnalyticsAndMobile(request);

      expect(result.success).to.be.true;
      expect(result.syncOperation).to.equal("Updated");
      expect(result.user).to.deep.equal(updatedUserData);
    });
  });

  describe("_fixEmailCasingAllCollections", function () {
    it("checks every collection without errors", async function () {
      const fix = sinon
        .stub(createUser, "_fixEmailCasingForCollection")
        .resolves({ usersFixed: 0 });
      try {
        const summary = await createUser._fixEmailCasingAllCollections(
          "airqo",
          true,
        );

        expect(summary.details.map((d) => [d.collection, d.error])).to.deep.equal(
          [
            ["User", undefined],
            ["Inquiry", undefined],
          ],
        );
        expect(summary.collectionsProcessed).to.equal(2);
      } finally {
        fix.restore();
      }
    });
  });

  describe("_constructLoginUpdate", function () {
    const user = { verified: true, preferredTokenStrategy: null };

    it("sets lastActiveAt to a recent Date so the active-status-job does not immediately deactivate the user", function () {
      const before = Date.now();
      const result = createUser._constructLoginUpdate(user);
      const after = Date.now();

      expect(result.$set.lastActiveAt).to.be.an.instanceOf(Date);
      expect(result.$set.lastActiveAt.getTime()).to.be.within(before, after);
    });

    it("sets lastLogin and isActive on every login", function () {
      const before = Date.now();
      const result = createUser._constructLoginUpdate(user);
      const after = Date.now();

      expect(result.$set.lastLogin).to.be.an.instanceOf(Date);
      expect(result.$set.lastLogin.getTime()).to.be.within(before, after);
      expect(result.$set.isActive).to.equal(true);
      expect(result.$inc.loginCount).to.equal(1);
    });

    it("sets verified when autoVerify is true and user is not yet verified", function () {
      const unverifiedUser = { verified: false, preferredTokenStrategy: null };
      const result = createUser._constructLoginUpdate(unverifiedUser, null, {
        autoVerify: true,
      });
      expect(result.$set.verified).to.equal(true);
    });

    it("does not set verified when autoVerify is false", function () {
      const result = createUser._constructLoginUpdate(user, null, {
        autoVerify: false,
      });
      expect(result.$set.verified).to.be.undefined;
    });

    it("stamps hasSetPassword when stampHasSetPassword is true and flag not already set", function () {
      const legacy = { verified: true, preferredTokenStrategy: null, hasSetPassword: false };
      const result = createUser._constructLoginUpdate(legacy, null, {
        stampHasSetPassword: true,
      });
      expect(result.$set.hasSetPassword).to.equal(true);
    });

    it("does not stamp hasSetPassword when stampHasSetPassword is false (OAuth/JWT callers)", function () {
      const oauthUser = { verified: true, preferredTokenStrategy: null, hasSetPassword: false };
      const result = createUser._constructLoginUpdate(oauthUser, null, {
        stampHasSetPassword: false,
      });
      expect(result.$set.hasSetPassword).to.be.undefined;
    });

    it("does not stamp hasSetPassword when already true", function () {
      const alreadyStamped = { verified: true, preferredTokenStrategy: null, hasSetPassword: true };
      const result = createUser._constructLoginUpdate(alreadyStamped, null, {
        stampHasSetPassword: true,
      });
      expect(result.$set.hasSetPassword).to.be.undefined;
    });
  });
});

// ── buildAuthMethods ─────────────────────────────────────────────────────────

describe("buildAuthMethods()", () => {
  const { buildAuthMethods } = require("@utils/user.util");

  it("returns password:true for an email/password-only account with hasSetPassword:true", () => {
    const user = { password: "hashed", hasSetPassword: true };
    const result = buildAuthMethods(user);
    expect(result.password).to.equal(true);
    expect(result.google).to.equal(false);
  });

  it("returns password:false for an OAuth-only account with system-generated password", () => {
    const user = {
      password: "generated-random-hash",
      hasSetPassword: false,
      google_id: "google-123",
    };
    const result = buildAuthMethods(user);
    expect(result.password).to.equal(false);
    expect(result.google).to.equal(true);
  });

  it("returns password:true for an OAuth account that later used setPassword", () => {
    const user = {
      password: "user-chosen-hash",
      hasSetPassword: true,
      google_id: "google-123",
      github_id: "gh-456",
    };
    const result = buildAuthMethods(user);
    expect(result.password).to.equal(true);
    expect(result.google).to.equal(true);
    expect(result.github).to.equal(true);
  });

  it("backward-compat: returns password:true for legacy email/password account with no OAuth and no hasSetPassword flag", () => {
    const user = { password: "legacy-hash", hasSetPassword: false };
    const result = buildAuthMethods(user);
    expect(result.password).to.equal(true);
  });

  it("returns all provider flags correctly", () => {
    const user = {
      hasSetPassword: true,
      password: "h",
      google_id: "g",
      github_id: "gh",
      linkedin_id: "li",
      microsoft_id: "ms",
      twitter_id: "tw",
      facebook_id: "fb",
      apple_id: "ap",
    };
    const result = buildAuthMethods(user);
    expect(result).to.deep.equal({
      password: true,
      google: true,
      github: true,
      linkedin: true,
      microsoft: true,
      twitter: true,
      facebook: true,
      apple: true,
    });
  });
});

// ---------------------------------------------------------------------------
// computeUserOnboardingChecklist logic
// ---------------------------------------------------------------------------
describe("computeUserOnboardingChecklist (personal onboarding checklist logic)", () => {
  const computeUserOnboardingChecklist = rewireCreateUser.__get__(
    "computeUserOnboardingChecklist",
  );

  const { expect } = require("chai");

  it("adds add-device when user has at least one device", () => {
    const user = {
      devices: ["d1"],
      cohorts: [],
      onboarding_checklist: { is_dismissed: false, completed_steps: [] },
    };
    const result = computeUserOnboardingChecklist(user);
    expect(result.completed_steps).to.include("add-device");
    expect(result.completed_steps).to.not.include("assign-cohort");
  });

  it("adds assign-cohort when user has at least one cohort", () => {
    const user = {
      devices: [],
      cohorts: ["c1"],
      onboarding_checklist: { is_dismissed: false, completed_steps: [] },
    };
    const result = computeUserOnboardingChecklist(user);
    expect(result.completed_steps).to.include("assign-cohort");
    expect(result.completed_steps).to.not.include("add-device");
  });

  it("adds both dynamic steps when user has devices and cohorts", () => {
    const user = {
      devices: ["d1"],
      cohorts: ["c1"],
      onboarding_checklist: { is_dismissed: false, completed_steps: ["set-visibility"] },
    };
    const result = computeUserOnboardingChecklist(user);
    expect(result.completed_steps).to.include("add-device");
    expect(result.completed_steps).to.include("assign-cohort");
    expect(result.completed_steps).to.include("set-visibility");
  });

  it("deduplicates dynamic steps already present in stored completed_steps", () => {
    const user = {
      devices: ["d1"],
      cohorts: ["c1"],
      onboarding_checklist: {
        is_dismissed: false,
        completed_steps: ["add-device", "assign-cohort"],
      },
    };
    const result = computeUserOnboardingChecklist(user);
    expect(result.completed_steps.filter((s) => s === "add-device")).to.have.length(1);
    expect(result.completed_steps.filter((s) => s === "assign-cohort")).to.have.length(1);
  });

  it("defaults gracefully for legacy users without onboarding_checklist field", () => {
    const user = { devices: ["d1"], cohorts: [], onboarding_checklist: undefined };
    const result = computeUserOnboardingChecklist(user);
    expect(result.is_dismissed).to.equal(false);
    expect(result.completed_steps).to.include("add-device");
  });

  it("preserves is_dismissed: true from stored state", () => {
    const user = {
      devices: [],
      cohorts: [],
      onboarding_checklist: { is_dismissed: true, completed_steps: [] },
    };
    expect(computeUserOnboardingChecklist(user).is_dismissed).to.equal(true);
  });

  it("accepts arbitrary step_id strings without restriction", () => {
    const user = {
      devices: [],
      cohorts: [],
      onboarding_checklist: {
        is_dismissed: false,
        completed_steps: ["download-desktop-app", "invite-team"],
      },
    };
    const result = computeUserOnboardingChecklist(user);
    expect(result.completed_steps).to.include("download-desktop-app");
    expect(result.completed_steps).to.include("invite-team");
  });
});

describe("_getEnhancedProfile", () => {
  let userModelStub;
  let findByIdStub;
  let createUserModuleRef;
  let getUserContextPermissionsStub;

  beforeEach(() => {
    createUserModuleRef = rewireCreateUser.__get__("createUserModule");
    getUserContextPermissionsStub = sinon
      .stub(createUserModuleRef, "getUserContextPermissions")
      .resolves({
        success: true,
        data: {
          permissions: {
            allPermissions: ["VIEW_DASHBOARD"],
            groupMemberships: [],
            isSuperAdmin: false,
          },
        },
      });

    findByIdStub = sinon.stub();
    userModelStub = sinon.stub().returns({ findById: findByIdStub });
    rewireCreateUser.__set__("UserModel", userModelStub);
  });

  afterEach(() => {
    getUserContextPermissionsStub.restore();
    rewireCreateUser.__set__("UserModel", UserModel);
  });

  it("strips legacy network_roles data left over on the raw user document", async () => {
    findByIdStub.returns({
      select: sinon.stub().returns({
        lean: sinon.stub().resolves({
          _id: "u1",
          email: "u1@example.com",
          group_roles: [],
          network_roles: [{ network: "legacyNetworkId", role: "legacyRoleId" }],
          networks: ["legacyNetworkId"],
          my_networks: ["legacyNetworkId"],
        }),
      }),
    });

    const _getEnhancedProfile = rewireCreateUser.__get__(
      "createUserModule",
    )._getEnhancedProfile;
    const result = await _getEnhancedProfile(
      { userId: "u1", tenant: "airqo" },
      sinon.stub(),
    );

    expect(result.success).to.equal(true);
    expect(result.data).to.not.have.property("network_roles");
    expect(result.data).to.not.have.property("networks");
    expect(result.data).to.not.have.property("my_networks");
  });
});

describe("setPassword — owner notification and audit", () => {
  let util, origUserModel, origMailer, findOneAndUpdate, exists, passwordSet;
  const userId = new ObjectId();
  const makeRequest = () => ({
    body: { password: "NewPass123", confirmPassword: "NewPass123" },
    query: { tenant: "airqo" },
    user: { _id: userId },
  });

  beforeEach(() => {
    util = rewire("@utils/user.util");
    origUserModel = util.__get__("UserModel");
    origMailer = util.__get__("mailer");
    findOneAndUpdate = sinon.stub();
    exists = sinon.stub().returns({ lean: () => Promise.resolve(true) });
    passwordSet = sinon.stub().resolves({ success: true });
    util.__set__("UserModel", () => ({ findOneAndUpdate, exists }));
    util.__set__("mailer", { passwordSet });
  });

  afterEach(() => {
    util.__set__("UserModel", origUserModel);
    util.__set__("mailer", origMailer);
    sinon.restore();
  });

  it("emails the owner after a first password is set", async () => {
    findOneAndUpdate.resolves({ email: "owner@example.com", firstName: "Ada", lastName: "L" });
    const next = sinon.spy();
    const result = await util.setPassword(makeRequest(), next);
    expect(result).to.include({ success: true, status: httpStatus.OK });
    sinon.assert.notCalled(next);
    sinon.assert.calledOnceWithExactly(passwordSet, {
      email: "owner@example.com",
      firstName: "Ada",
      lastName: "L",
    });
    // Scoped to the authenticated user and only when no password exists.
    const [filter] = findOneAndUpdate.firstCall.args;
    expect(filter).to.deep.equal({ _id: userId, hasSetPassword: { $ne: true } });
  });

  it("does not email when a password already exists", async () => {
    findOneAndUpdate.resolves(null);
    const next = sinon.spy();
    await util.setPassword(makeRequest(), next);
    sinon.assert.calledOnce(next);
    expect(next.firstCall.args[0].message).to.equal("Password already set");
    sinon.assert.notCalled(passwordSet);
  });

  it("still succeeds when the notification email fails", async () => {
    findOneAndUpdate.resolves({ email: "owner@example.com" });
    passwordSet.rejects(new Error("smtp down"));
    const next = sinon.spy();
    const result = await util.setPassword(makeRequest(), next);
    expect(result).to.include({ success: true });
    sinon.assert.notCalled(next);
  });
});

describe("exchangeOAuthCode", () => {
  let util, origModel, consume;

  beforeEach(() => {
    util = rewire("@utils/user.util");
    origModel = util.__get__("OAuthCodeModel");
    consume = sinon.stub();
    util.__set__("OAuthCodeModel", () => ({ consume }));
  });

  afterEach(() => {
    util.__set__("OAuthCodeModel", origModel);
    sinon.restore();
  });

  it("returns the token for a valid code", async () => {
    consume.resolves({ success: true, token: "jwt-123" });
    const next = sinon.spy();
    const result = await util.exchangeOAuthCode(
      { body: { code: "abc", code_verifier: "v" }, query: {} },
      next,
    );
    expect(result).to.include({ success: true, token: "jwt-123", status: httpStatus.OK });
    sinon.assert.calledWith(consume, { code: "abc", codeVerifier: "v" });
    sinon.assert.notCalled(next);
  });

  it("returns 400 for an invalid, expired or reused code", async () => {
    consume.resolves({ success: false, reason: "invalid_code" });
    const next = sinon.spy();
    const result = await util.exchangeOAuthCode({ body: { code: "abc" }, query: {} }, next);
    expect(result).to.equal(undefined);
    sinon.assert.calledOnce(next);
    expect(next.firstCall.args[0].statusCode).to.equal(httpStatus.BAD_REQUEST);
  });
});
