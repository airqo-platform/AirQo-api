require("module-alias/register");
const { expect } = require("chai");
const sinon = require("sinon");
const proxyquire = require("proxyquire").noCallThru();

// The upstream log call is deliberately not awaited by the function under test.
const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("feed.util fetchExternalDeviceData error alerting", () => {
  let axiosGet;
  let logger;
  let shouldAllowLog;
  let cooldowns;
  let createFeed;
  let throwOnConstruct;

  const device = {
    _id: "device-1",
    serial_number: "serial-1",
    network: "iqair",
    api_code: "https://vendor.example.com/v2/serial-1",
  };
  const adapter = {
    api_code_is_full_url: true,
    api_base_url: "https://vendor.example.com",
    auth_type: "none",
  };
  const vendorError = (status) =>
    Object.assign(new Error(`Request failed with status code ${status}`), {
      response: { status },
    });

  beforeEach(() => {
    axiosGet = sinon.stub();
    logger = { error: sinon.stub(), warn: sinon.stub(), info: sinon.stub() };
    shouldAllowLog = sinon.stub().resolves(true);
    cooldowns = [];
    throwOnConstruct = false;
    createFeed = proxyquire("@utils/feed.util", {
      axios: { get: axiosGet },
      log4js: { getLogger: () => logger },
      "@config/redis": {},
      "@utils/device.util": {},
      "@utils/network.util": { getNetworkAdapter: sinon.stub() },
      "@utils/common": {
        generateDateFormatWithoutHrs: () => "",
        isDate: () => false,
        LogThrottleManager: function(minutes) {
          if (throwOnConstruct) throw new Error("no database");
          cooldowns.push(minutes);
          this.shouldAllowLog = shouldAllowLog;
        },
      },
    });
  });

  afterEach(() => sinon.restore());

  [401, 403, 429].forEach((status) => {
    it(`alerts on the first ${status}, keyed by status and device for a day`, async () => {
      axiosGet.rejects(vendorError(status));
      const result = await createFeed.fetchExternalDeviceData({ device, adapter });
      await flush();

      sinon.assert.calledOnceWithExactly(
        shouldAllowLog,
        `EXTERNAL_FEED_${status}:device-1`
      );
      expect(cooldowns).to.deep.equal([24 * 60]);
      sinon.assert.calledOnce(logger.error);
      sinon.assert.notCalled(logger.warn);
      expect(result).to.deep.equal({
        success: false,
        message: `Upstream API error for network "iqair": Request failed with status code ${status}`,
        reason: "upstream_api_error",
        status,
      });
    });
  });

  it("logs repeats at warn and returns the same result", async () => {
    shouldAllowLog.resolves(false);
    axiosGet.rejects(vendorError(403));
    const result = await createFeed.fetchExternalDeviceData({ device, adapter });
    await flush();

    sinon.assert.notCalled(logger.error);
    sinon.assert.calledOnce(logger.warn);
    expect(result.status).to.equal(403);
    expect(result.reason).to.equal("upstream_api_error");
  });

  it("still alerts when the throttle is unavailable", async () => {
    throwOnConstruct = true;
    axiosGet.rejects(vendorError(403));
    await createFeed.fetchExternalDeviceData({ device, adapter });
    await flush();
    sinon.assert.calledOnce(logger.error);
  });

  it("does not wait for the throttle before responding", async () => {
    shouldAllowLog.returns(new Promise(() => {}));
    axiosGet.rejects(vendorError(403));
    const result = await createFeed.fetchExternalDeviceData({ device, adapter });
    expect(result.status).to.equal(403);
  });

  it("identifies a device without an _id by its serial number", async () => {
    axiosGet.rejects(vendorError(403));
    await createFeed.fetchExternalDeviceData({
      device: { ...device, _id: undefined },
      adapter,
    });
    await flush();
    sinon.assert.calledWith(shouldAllowLog, "EXTERNAL_FEED_403:serial-1");
  });

  it("leaves 404 and 5xx at warn without using the throttle", async () => {
    for (const status of [404, 500]) {
      axiosGet.rejects(vendorError(status));
      await createFeed.fetchExternalDeviceData({ device, adapter });
    }
    await flush();
    sinon.assert.notCalled(shouldAllowLog);
    sinon.assert.notCalled(logger.error);
    sinon.assert.calledTwice(logger.warn);
  });

  it("leaves no-response failures at error without using the throttle", async () => {
    axiosGet.rejects(Object.assign(new Error("refused"), { code: "ECONNREFUSED" }));
    await createFeed.fetchExternalDeviceData({ device, adapter });
    await flush();
    sinon.assert.notCalled(shouldAllowLog);
    sinon.assert.calledOnce(logger.error);
  });
});

describe("feed.util extractFeedOperator", () => {
  const { extractFeedOperator } = require("@utils/feed.util");
  const { NETWORK_ADAPTERS } = require("@config/definitions/networks");
  const adapter = { operator_field: "publicContributorName" };

  it("reads AirGradient's publicContributorName with the static adapter", () => {
    const response = { locationId: 168386, publicContributorName: "kaikai.dev" };
    expect(extractFeedOperator(response, NETWORK_ADAPTERS.airgradient)).to.equal(
      "kaikai.dev"
    );
  });

  it("trims the name and reads the first element of an array response", () => {
    expect(
      extractFeedOperator([{ publicContributorName: "  kaikai.dev " }], adapter)
    ).to.equal("kaikai.dev");
  });

  it("returns null when the field is null, blank or not a string", () => {
    expect(extractFeedOperator({ publicContributorName: null }, adapter)).to.be.null;
    expect(extractFeedOperator({ publicContributorName: "  " }, adapter)).to.be.null;
    expect(extractFeedOperator({ publicContributorName: 42 }, adapter)).to.be.null;
    expect(extractFeedOperator({}, adapter)).to.be.null;
  });

  it("returns null when the adapter names no operator field", () => {
    const response = { publicContributorName: "kaikai.dev" };
    expect(extractFeedOperator(response, {})).to.be.null;
    expect(extractFeedOperator(response, null)).to.be.null;
  });

  it("returns null for an empty or non-object response", () => {
    expect(extractFeedOperator(null, adapter)).to.be.null;
    expect(extractFeedOperator([], adapter)).to.be.null;
    expect(extractFeedOperator("text", adapter)).to.be.null;
  });
});

describe("feed.util isPublicFeed", () => {
  const { isPublicFeed } = require("@utils/feed.util");
  const { NETWORK_ADAPTERS } = require("@config/definitions/networks");
  const ag = NETWORK_ADAPTERS.airgradient;

  it("is true for an AirGradient world-path device", () => {
    const device = {
      api_code:
        "https://api.airgradient.com/public/api/v1/world/locations/168386/measures/current",
    };
    expect(isPublicFeed(device, ag)).to.equal(true);
  });

  it("is false for an AirGradient private-share device", () => {
    const device = {
      api_code:
        "https://api.airgradient.com/public/api/v1/locations/168386/measures/current",
    };
    expect(isPublicFeed(device, ag)).to.equal(false);
  });

  it("is false when the device has no api_code", () => {
    expect(isPublicFeed({}, ag)).to.equal(false);
  });

  it("is null for networks without a public feed path", () => {
    expect(isPublicFeed({ api_code: "x/world/locations/1" }, {})).to.be.null;
    expect(isPublicFeed({ api_code: "x" }, null)).to.be.null;
  });
});

describe("feed.util extractFeedPollutants", () => {
  const { extractFeedPollutants } = require("@utils/feed.util");
  const { NETWORK_ADAPTERS } = require("@config/definitions/networks");
  const ag = NETWORK_ADAPTERS.airgradient;

  it("lists the pollutants in AirGradient's sample response", () => {
    const response = {
      pm01: 11.7,
      pm02: 25.7,
      pm10: 27.3,
      pm003Count: 828,
      rco2: 426,
      tvoc: 120.6,
      noxIndex: 1,
      publicContributorName: "kaikai.dev",
    };
    expect(extractFeedPollutants(response, ag)).to.deep.equal([
      "PM1",
      "PM2.5",
      "PM10",
      "CO2",
      "TVOC",
    ]);
  });

  it("skips fields that are missing, null, blank or not numeric", () => {
    const response = { pm02: 7, pm10: null, rco2: "", tvoc: "n/a", pm01: true };
    expect(extractFeedPollutants(response, ag)).to.deep.equal(["PM2.5"]);
  });

  it("skips whitespace-only strings and non-scalar values", () => {
    const response = { pm01: "   ", pm02: [5], pm10: [], rco2: { v: 1 }, tvoc: NaN };
    expect(extractFeedPollutants(response, ag)).to.deep.equal([]);
  });

  it("keeps a zero reading", () => {
    expect(extractFeedPollutants({ pm02: 0, pm10: "0" }, ag)).to.deep.equal([
      "PM2.5",
      "PM10",
    ]);
  });

  it("accepts numeric strings and array responses", () => {
    expect(extractFeedPollutants([{ pm02: "7.0" }], ag)).to.deep.equal([
      "PM2.5",
    ]);
  });

  it("returns an empty list without pollutant_fields or data", () => {
    expect(extractFeedPollutants({ pm02: 7 }, {})).to.deep.equal([]);
    expect(extractFeedPollutants(null, ag)).to.deep.equal([]);
  });
});
