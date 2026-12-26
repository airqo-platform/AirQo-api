require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire");
const constants = require("@config/constants");
const { createGate } = require("@config/slack-alert-gate");

describe("check-network-status-job critical alerts", () => {
  let environment, job, checks, lookup, notTransmitting, posts, gate, handled;

  beforeEach(() => {
    environment = constants.ENVIRONMENT;
    constants.ENVIRONMENT = "PRODUCTION ENVIRONMENT";
    checks = [];
    posts = [];
    handled = Promise.resolve();
    lookup = async (filter) => {
      expect(filter.status).to.equal("OK");
      return [...checks].reverse().find((c) => c.status === "OK" && c.total_deployed_devices > 0) || null;
    };
    // A pod that remembers what it posted, with no database.
    gate = createGate({
      post: (e) => posts.push(e.data[0]),
      getModel: () => { throw new Error("no database"); },
    });
    const context = {};
    const logger = {
      info() {}, warn() {},
      addContext: (k, v) => { context[k] = v; },
      removeContext: (k) => { delete context[k]; },
      error: (text) => {
        handled = gate.handle({ data: [text], level: "ERROR", categoryName: "network", context: { ...context } });
      },
    };
    job = proxyquire("@bin/jobs/check-network-status-job", {
      log4js: { getLogger: () => logger },
      "node-cron": { schedule: () => ({ stop() {} }) },
      "@utils/common": { getSchedule: (s) => s, LogThrottleManager: class {} },
      "@utils/device.util": {
        getDeviceCountSummary: async () => ({
          success: true,
          data: { total_monitors: 100, operational: 1, transmitting: 1, data_available: 1, not_transmitting: notTransmitting },
        }),
        getDeviceCountSummaryByNetwork: async () => ({ success: true, data: [] }),
        getDeviceCountSummaryByCohort: async () => ({ success: true, data: [] }),
      },
      "@utils/network-status.util": {
        createAlert: async ({ alertData }) => {
          checks.push({ ...alertData, _id: checks.length });
          return { success: true };
        },
      },
      "@models/NetworkStatusAlert": () => ({
        findOne: (filter) => {
          const chain = { sort: () => chain, select: () => chain, lean: () => lookup(filter) };
          return chain;
        },
      }),
    });
  });
  afterEach(() => {
    constants.ENVIRONMENT = environment;
    delete global.cronJobs[job.MAIN_JOB_NAME];
    sinon.restore();
  });

  const run = async (percentages) => {
    for (notTransmitting of percentages) {
      await job.checkNetworkStatus();
      await handled;
    }
  };

  it("posts once per outage, and again when a new one starts", async () => {
    await run([10, 55, 60, 70, 20, 52, 58]);
    expect(posts).to.have.length(2);
    expect(posts[0]).to.include("55.00%");
    expect(posts[1]).to.include("52.00%");
  });

  it("doesn't start a new outage while hovering around the critical limit", async () => {
    await run([10, 51, 48, 51, 40, 53]);
    expect(posts).to.have.length(1);
  });

  it("still alerts when the last OK check can't be looked up", async () => {
    lookup = async () => { throw new Error("db"); };
    await run([55, 60]);
    expect(posts).to.have.length(1);
  });
});
