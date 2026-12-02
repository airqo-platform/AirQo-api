require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const mongoose = require("mongoose");
const path = require("path");
const proxyquire = require("proxyquire");

const DAY_MS = 24 * 60 * 60 * 1000;

describe("LogThrottle retention", () => {
  let Model;
  let ttlIndexes;

  before(() => {
    const LogThrottleModel = proxyquire(path.resolve(__dirname, "../LogThrottle"), {
      "@config/database": {
        getModelByTenant: (_tenant, name, schema) =>
          mongoose.models[name] || mongoose.model(name, schema),
      },
    });
    Model = LogThrottleModel("airqo");
    ttlIndexes = Model.schema
      .indexes()
      .filter(([, options]) => options.expireAfterSeconds !== undefined);
  });

  afterEach(() => sinon.restore());

  // Applies MongoDB's TTL rule: a record expires once any TTL-indexed date is
  // older than that index's expireAfterSeconds.
  const isExpired = (record, now) =>
    ttlIndexes.some(([key, { expireAfterSeconds }]) => {
      const date = record[Object.keys(key)[0]];
      return now - date.getTime() > expireAfterSeconds * 1000;
    });

  it("has one TTL index, on the latest claim", () => {
    expect(ttlIndexes).to.have.length(1);
    expect(ttlIndexes[0][0]).to.deep.equal({ last_run_at: 1 });
    // Must not reuse the legacy index name, which would conflict on deploy.
    expect(ttlIndexes[0][1].name).to.not.equal("log_throttle_ttl_idx");
  });

  it("keeps an old record with a recent claim until the claim-based period ends", async () => {
    const retentionMs = ttlIndexes[0][1].expireAfterSeconds * 1000;
    const record = {
      createdAt: new Date(Date.now() - 2 * retentionMs),
      last_run_at: new Date(Date.now() - 2 * DAY_MS),
    };
    sinon
      .stub(Model, "create")
      .rejects(Object.assign(new Error("duplicate"), { code: 11000 }));
    sinon.stub(Model, "findOneAndUpdate").callsFake(async (filter, update) => {
      if (!(record.last_run_at < filter.last_run_at.$lt)) return null;
      return Object.assign(record, update.$set);
    });
    const LogThrottleManager = proxyquire("@utils/common/log-throttle-manager.util", {
      "@models/LogThrottle": () => Model,
    });

    const throttle = new LogThrottleManager(24 * 60);
    expect(await throttle.shouldAllowLog("EXTERNAL_FEED_403:device-1")).to.equal(true);

    const claimedAt = record.last_run_at.getTime();
    expect(isExpired(record, claimedAt + DAY_MS)).to.equal(false);
    expect(isExpired(record, claimedAt + retentionMs - 1)).to.equal(false);
    expect(isExpired(record, claimedAt + retentionMs + 1)).to.equal(true);
    expect(await throttle.shouldAllowLog("EXTERNAL_FEED_403:device-1")).to.equal(false);
  });
});

describe("dropLegacyLogThrottleTtlIndex", () => {
  let collection;
  let logger;
  let drop;
  const current = {
    name: "log_throttle_last_run_ttl_idx",
    key: { last_run_at: 1 },
    expireAfterSeconds: 2592000,
  };
  const legacy = {
    name: "log_throttle_ttl_idx",
    key: { createdAt: 1 },
    expireAfterSeconds: 2592000,
  };

  beforeEach(() => {
    collection = { indexes: sinon.stub(), dropIndex: sinon.stub().resolves() };
    logger = { info: sinon.stub(), error: sinon.stub() };
    const stub = (value) => Object.assign(value, { "@noCallThru": true });
    drop = proxyquire("@bin/jobs/run-migrations", {
      log4js: { getLogger: () => logger },
      "@models/Site": stub(() => ({})),
      "@models/LogThrottle": stub(() => ({ init: async () => {}, collection })),
      "@migrations/network-status-indexes": stub({}),
      "@migrations/device-uptime-index-fix": stub({}),
      "@migrations/site-location-geospatial-index": stub({}),
    }).dropLegacyLogThrottleTtlIndex;
  });

  it("drops only the createdAt TTL index", async () => {
    collection.indexes.resolves([{ name: "_id_", key: { _id: 1 } }, current, legacy]);
    await drop();
    sinon.assert.calledOnceWithExactly(collection.dropIndex, legacy.name);
  });

  it("does nothing once it is gone", async () => {
    collection.indexes.resolves([{ name: "_id_", key: { _id: 1 } }, current]);
    await drop();
    sinon.assert.notCalled(collection.dropIndex);
  });

  it("ignores another replica dropping it first", async () => {
    collection.indexes.resolves([current, legacy]);
    collection.dropIndex.rejects(Object.assign(new Error("gone"), { code: 27 }));
    await drop();
    sinon.assert.notCalled(logger.error);
  });
});
