require("module-alias/register");
const sinon = require("sinon");
const { expect } = require("chai");
const {
  updateRawOnlineStatus,
  runOnOneReplica,
  STATUSES_FOR_PRIMARY_UPDATE,
} = require("@bin/jobs/update-raw-online-status-job");
const constants = require("@config/constants");
const DeviceModel = require("@models/Device");
const DeviceUptimeModel = require("@models/DeviceUptime");
const SiteModel = require("@models/Site");
const createDeviceUtil = require("@utils/device.util");
const createFeedUtil = require("@utils/feed.util");
const { LogThrottleManager } = require("@utils/common");

// Global hook: create the query DB connection object so DeviceModel("airqo")
// can resolve a model to stub. No real queries ever execute — every
// DB-touching method used below (bulkWrite, find, estimatedDocumentCount) is
// stubbed in beforeEach — and getQueryTenantDB() only needs the connection
// object to exist, not to be open. So this deliberately does not wait for the
// connection to open: in CI there is no reachable MongoDB, the connection
// never opens or errors, and waiting would time out the whole suite.
before(function() {
  const { connectToMongoDB } = require("@config/database");
  try {
    connectToMongoDB();
  } catch (_) {
    // Connection setup failures are irrelevant here; all DB calls are stubbed.
  }
});

describe("updateRawOnlineStatusJob", () => {
  let deviceModelStub;
  let decryptKeyStub;
  let fetchThingspeakDataStub;

  beforeEach(() => {
    // Stub external dependencies
    deviceModelStub = sinon.stub(DeviceModel("airqo"), "bulkWrite");
    decryptKeyStub = sinon.stub(createDeviceUtil, "decryptKey");
    fetchThingspeakDataStub = sinon.stub(createFeedUtil, "fetchThingspeakData");
    sinon.stub(DeviceModel("airqo"), "estimatedDocumentCount").resolves(1);
    // updateRawOnlineStatus now also flushes best-effort DeviceUptime
    // samples (see flushUptimeSamples) — stub it so tests never issue a
    // real insertMany, matching the pattern for every other model call above.
    sinon.stub(DeviceUptimeModel("airqo"), "insertMany").resolves([]);
    // The end-of-run stale-site cleanup queries active site ids and then
    // clears stale sites — stub both so tests never read or write a real DB.
    sinon.stub(DeviceModel("airqo"), "distinct").resolves([]);
    sinon.stub(SiteModel("airqo"), "updateMany").resolves({ modifiedCount: 0 });
  });

  afterEach(() => {
    sinon.restore();
  });

  describe("runOnOneReplica", () => {
    let claimStub;
    let findStub;

    beforeEach(() => {
      claimStub = sinon.stub(LogThrottleManager.prototype, "shouldAllowLog");
      // A failing query ends the run early; being called proves the job ran.
      findStub = sinon
        .stub(DeviceModel("airqo"), "find")
        .throws(new Error("stop here"));
    });

    it("runs the job when this replica claims the run", async () => {
      claimStub.resolves(true);
      await runOnOneReplica();
      sinon.assert.calledOnce(claimStub);
      sinon.assert.calledOnce(findStub);
    });

    it("skips the job when another replica has claimed the run", async () => {
      claimStub.resolves(false);
      await runOnOneReplica();
      sinon.assert.notCalled(findStub);
    });

    it("runs the job when the claim cannot be checked", async () => {
      claimStub.rejects(new Error("database down"));
      await runOnOneReplica();
      sinon.assert.calledOnce(findStub);
    });

    it("does not claim the run while shutting down", async () => {
      global.isShuttingDown = true;
      try {
        await runOnOneReplica();
      } finally {
        delete global.isShuttingDown;
      }
      sinon.assert.notCalled(claimStub);
      sinon.assert.notCalled(findStub);
    });
  });

  describe("STATUSES_FOR_PRIMARY_UPDATE constant", () => {
    it("should include all valid statuses except 'deployed'", () => {
      const expectedStatuses = [
        "recalled",
        "ready",
        "undeployed",
        "decommissioned",
        "assembly",
        "testing",
        "not deployed",
      ];

      expect(STATUSES_FOR_PRIMARY_UPDATE).to.have.members(expectedStatuses);
      expect(STATUSES_FOR_PRIMARY_UPDATE).to.not.include("deployed");
      expect(STATUSES_FOR_PRIMARY_UPDATE.length).to.equal(
        constants.VALID_DEVICE_STATUSES.length - 1
      );
    });
  });

  describe("processIndividualDevice logic", () => {
    const mockDevice = (status, overrides = {}) => ({
      _id: "mock_id",
      name: "mock_device",
      device_number: 12345,
      // processDeviceBatch's deviceNumbers lookup only includes devices with
      // network === "airqo" (ThingSpeak channels are AirQo-only) — without
      // this the mock device never matches deviceDetailsMap and falls through
      // to the no-readkey fallback branch (always rawOnlineStatus: false).
      network: "airqo",
      status,
      rawOnlineStatus: false,
      onlineStatusAccuracy: {},
      ...overrides,
    });

    beforeEach(() => {
      decryptKeyStub.resolves({ success: true, data: "decrypted_key" });
      fetchThingspeakDataStub.resolves({
        feeds: [{ created_at: new Date().toISOString() }],
      });
    });

    it("should update primary 'isOnline' for a 'ready' device", async () => {
      const device = mockDevice("ready");
      const cursor = {
        [Symbol.asyncIterator]: async function*() {
          yield device;
        },
        close: sinon.stub(),
      };
      const findStub = sinon.stub(DeviceModel("airqo"), "find");

      // Specific call for device details
      findStub.withArgs({ device_number: { $in: [12345] } }).returns({
        select: () => ({
          lean: () =>
            Promise.resolve([{ device_number: 12345, readKey: "testKey" }]),
        }),
      });

      // Default call for the cursor
      const setOptionsStub = sinon.stub().returns({ cursor: () => cursor });
      findStub.returns({
        select: () => ({
          lean: () => ({
            batchSize: () => ({ setOptions: setOptionsStub }),
          }),
        }),
      });

      await updateRawOnlineStatus();

      expect(setOptionsStub.calledOnceWith({ noCursorTimeout: true })).to.be
        .true;
      expect(deviceModelStub.calledOnce).to.be.true;
      const bulkWriteArgs = deviceModelStub.firstCall.args[0];
      const updateOperation = bulkWriteArgs[0].updateOne.update;
      expect(updateOperation.$set).to.have.property("isOnline", true);
    });

    it("should NOT update primary 'isOnline' for a 'deployed' device", async () => {
      const device = mockDevice("deployed");
      const cursor = {
        [Symbol.asyncIterator]: async function*() {
          yield device;
        },
        close: sinon.stub(),
      };
      const findStub = sinon.stub(DeviceModel("airqo"), "find");

      // Specific call for device details
      findStub.withArgs({ device_number: { $in: [12345] } }).returns({
        select: () => ({
          lean: () =>
            Promise.resolve([{ device_number: 12345, readKey: "testKey" }]),
        }),
      });

      // Default call for the cursor
      findStub.returns({
        select: () => ({
          lean: () => ({
            batchSize: () => ({ setOptions: () => ({ cursor: () => cursor }) }),
          }),
        }),
      });

      await updateRawOnlineStatus();

      expect(deviceModelStub.calledOnce).to.be.true;
      const bulkWriteArgs = deviceModelStub.firstCall.args[0];
      const updateOperation = bulkWriteArgs[0].updateOne.update;
      expect(updateOperation.$set).to.not.have.property("isOnline");
      expect(updateOperation.$set).to.have.property("rawOnlineStatus", true);
    });

    it("should update primary 'isOnline' for a mobile device, regardless of status", async () => {
      const device = mockDevice("deployed", { mobility: true });
      const cursor = {
        [Symbol.asyncIterator]: async function*() {
          yield device;
        },
        close: sinon.stub(),
      };
      const findStub = sinon.stub(DeviceModel("airqo"), "find");

      // Specific call for device details
      findStub.withArgs({ device_number: { $in: [12345] } }).returns({
        select: () => ({
          lean: () =>
            Promise.resolve([{ device_number: 12345, readKey: "testKey" }]),
        }),
      });

      // Default call for the cursor
      findStub.returns({
        select: () => ({
          lean: () => ({
            batchSize: () => ({ setOptions: () => ({ cursor: () => cursor }) }),
          }),
        }),
      });

      await updateRawOnlineStatus();

      expect(deviceModelStub.calledOnce).to.be.true;
      const bulkWriteArgs = deviceModelStub.firstCall.args[0];
      const updateOperation = bulkWriteArgs[0].updateOne.update;
      expect(updateOperation.$set).to.have.property("isOnline", true);
    });

    it("should flag channelStatus 'not_found' when ThingSpeak returns 404", async () => {
      const device = mockDevice("ready");
      const cursor = {
        [Symbol.asyncIterator]: async function*() {
          yield device;
        },
        close: sinon.stub(),
      };
      const findStub = sinon.stub(DeviceModel("airqo"), "find");

      findStub.withArgs({ device_number: { $in: [12345] } }).returns({
        select: () => ({
          lean: () =>
            Promise.resolve([{ device_number: 12345, readKey: "testKey" }]),
        }),
      });
      findStub.returns({
        select: () => ({
          lean: () => ({
            batchSize: () => ({ setOptions: () => ({ cursor: () => cursor }) }),
          }),
        }),
      });

      const notFoundError = new Error("Request failed with status code 404");
      notFoundError.response = { status: 404 };
      fetchThingspeakDataStub.rejects(notFoundError);

      await updateRawOnlineStatus();

      expect(deviceModelStub.calledOnce).to.be.true;
      const bulkWriteArgs = deviceModelStub.firstCall.args[0];
      const updateOperation = bulkWriteArgs[0].updateOne.update;
      expect(updateOperation.$set).to.have.property(
        "channelStatus",
        "not_found"
      );
      expect(updateOperation.$set).to.have.property("channelStatusCheckedAt");
    });

    it("should skip the ThingSpeak call while channelStatus 'not_found' is within its cooldown", async () => {
      const device = mockDevice("ready", {
        channelStatus: "not_found",
        channelStatusCheckedAt: new Date(),
      });
      const cursor = {
        [Symbol.asyncIterator]: async function*() {
          yield device;
        },
        close: sinon.stub(),
      };
      const findStub = sinon.stub(DeviceModel("airqo"), "find");

      findStub.withArgs({ device_number: { $in: [12345] } }).returns({
        select: () => ({
          lean: () =>
            Promise.resolve([{ device_number: 12345, readKey: "testKey" }]),
        }),
      });
      findStub.returns({
        select: () => ({
          lean: () => ({
            batchSize: () => ({ setOptions: () => ({ cursor: () => cursor }) }),
          }),
        }),
      });

      await updateRawOnlineStatus();

      expect(fetchThingspeakDataStub.called).to.be.false;
      expect(deviceModelStub.calledOnce).to.be.true;
      const bulkWriteArgs = deviceModelStub.firstCall.args[0];
      const updateOperation = bulkWriteArgs[0].updateOne.update;
      expect(updateOperation.$set).to.not.have.property("channelStatus");
    });

    it("should not poll ThingSpeak for a decommissioned device that shares a device_number with an active one", async () => {
      const activeDevice = mockDevice("ready", { _id: "active_id", name: "active_device" });
      const decommissionedDevice = mockDevice("decommissioned", {
        _id: "decommissioned_id",
        name: "decommissioned_device",
      });
      const cursor = {
        [Symbol.asyncIterator]: async function*() {
          yield activeDevice;
          yield decommissionedDevice;
        },
        close: sinon.stub(),
      };
      const findStub = sinon.stub(DeviceModel("airqo"), "find");

      // Simulates the real (unfiltered-by-status) query: it resolves a
      // readKey for device_number 12345 because the active device shares it.
      findStub.withArgs({ device_number: { $in: [12345] } }).returns({
        select: () => ({
          lean: () =>
            Promise.resolve([{ device_number: 12345, readKey: "testKey" }]),
        }),
      });
      findStub.returns({
        select: () => ({
          lean: () => ({
            batchSize: () => ({ setOptions: () => ({ cursor: () => cursor }) }),
          }),
        }),
      });

      await updateRawOnlineStatus();

      // Only the active device should ever reach the ThingSpeak fetch.
      expect(fetchThingspeakDataStub.calledOnce).to.be.true;
      expect(deviceModelStub.calledOnce).to.be.true;
      const bulkWriteArgs = deviceModelStub.firstCall.args[0];
      // processIndividualDevice returns null for the decommissioned device,
      // so only one bulk op (the active device's) should be written.
      expect(bulkWriteArgs.length).to.equal(1);
      expect(bulkWriteArgs[0].updateOne.filter._id).to.equal("active_id");
    });
  });

  describe("feed operator from external feeds", () => {
    const NetworkModel = require("@models/Network");
    let fetchExternalStub;

    const airgradientDevice = () => ({
      _id: "ag_id",
      name: "ag_device",
      network: "airgradient",
      api_code:
        "https://api.airgradient.com/public/api/v1/world/locations/168386/measures/current",
      status: "deployed",
      rawOnlineStatus: false,
      onlineStatusAccuracy: {},
    });

    const runWith = async (device) => {
      const cursor = {
        [Symbol.asyncIterator]: async function*() {
          yield device;
        },
        close: sinon.stub(),
      };
      sinon.stub(DeviceModel("airqo"), "find").returns({
        select: () => ({
          lean: () => ({
            batchSize: () => ({ setOptions: () => ({ cursor: () => cursor }) }),
          }),
        }),
      });
      await updateRawOnlineStatus();
      return deviceModelStub.firstCall.args[0][0].updateOne.update.$set;
    };

    beforeEach(() => {
      // No adapter override in the DB, so the static AirGradient config applies.
      sinon.stub(NetworkModel("airqo"), "findOne").returns({
        select: () => ({ lean: () => Promise.resolve(null) }),
      });
      fetchExternalStub = sinon.stub(createFeedUtil, "fetchExternalDeviceData");
    });

    it("saves AirGradient's publicContributorName as feed_operator", async () => {
      fetchExternalStub.resolves({
        success: true,
        data: {
          locationId: 168386,
          timestamp: new Date().toISOString(),
          publicContributorName: "kaikai.dev",
        },
      });

      const $set = await runWith(airgradientDevice());

      expect($set).to.have.property("feed_operator", "kaikai.dev");
      expect($set).to.have.property("rawOnlineStatus", true);
    });

    it("saves public data and pollutants for a world-path device", async () => {
      fetchExternalStub.resolves({
        success: true,
        data: {
          timestamp: new Date().toISOString(),
          pm02: 7.0,
          pm10: 7.3,
          rco2: null,
        },
      });

      const $set = await runWith(airgradientDevice());

      expect($set).to.have.property("feed_public_data", true);
      expect($set.feed_pollutants).to.deep.equal(["PM2.5", "PM10"]);
    });

    it("marks a private-share device as not public and skips empty pollutants", async () => {
      fetchExternalStub.resolves({
        success: true,
        data: { timestamp: new Date().toISOString() },
      });

      const $set = await runWith({
        ...airgradientDevice(),
        api_code:
          "https://api.airgradient.com/public/api/v1/locations/1/measures/current",
      });

      expect($set).to.have.property("feed_public_data", false);
      expect($set).to.not.have.property("feed_pollutants");
    });

    it("leaves feed_operator alone when the feed names no operator", async () => {
      fetchExternalStub.resolves({
        success: true,
        data: {
          timestamp: new Date().toISOString(),
          publicContributorName: null,
        },
      });

      const $set = await runWith(airgradientDevice());

      expect($set).to.not.have.property("feed_operator");
    });
  });
});
