require("module-alias/register");
const chai = require("chai");
const proxyquire = require("proxyquire");
const httpStatus = require("http-status");

const { expect } = chai;

const lean = (value) => ({ lean: async () => value });

const SITES = [
  {
    _id: "site-nbo-1",
    name: "Westlands",
    city: "Nairobi",
    country: "Kenya",
    approximate_latitude: -1.26,
    approximate_longitude: 36.8,
    isOnline: true,
    network: "airqo",
  },
  {
    _id: "site-nbo-2",
    name: "Kibera",
    city: "Nairobi",
    country: "Kenya",
    approximate_latitude: -1.32,
    approximate_longitude: 36.78,
    isOnline: false,
    network: "airqo",
  },
  {
    _id: "site-ksm-1",
    name: "Kisumu Central",
    city: "Kisumu",
    country: "Kenya",
    approximate_latitude: -0.1,
    approximate_longitude: 34.75,
    isOnline: true,
    network: "airqo",
  },
  {
    _id: "site-bjl-1",
    name: "Banjul",
    city: "Banjul",
    country: "The Gambia",
    approximate_latitude: 13.45,
    approximate_longitude: -16.58,
    isOnline: true,
    network: "airqo",
  },
];

// In-memory stand-in for the ComputedCache collection, keyed by cache key.
function fakeCache({ failing = false } = {}) {
  const docs = new Map();
  const guard = () => {
    if (failing) throw new Error("cache down");
  };
  const Model = () => ({
    findOne: ({ key }) => ({
      lean: async () => {
        guard();
        return docs.get(key) || null;
      },
    }),
    findOneAndUpdate: async ({ key }, { $set }) => {
      guard();
      docs.set(key, { key, ...$set });
    },
    deleteOne: async ({ key }) => {
      guard();
      docs.delete(key);
    },
  });
  Model["@noCallThru"] = true;
  return { Model, docs };
}

function loadUtil({
  siteById = null,
  registerResult,
  hasActiveDevice = true,
  sites = SITES,
  cache = fakeCache(),
  onCompute = () => {},
  registryFinds = [],
  registryRemovals = [],
  registryHardDeletes = [],
  registryById = null,
  enrichmentDocs = [],
  standaloneDocs = [],
  categoryBySite = {},
  operatorBySite = {},
  // Extra per-site aggregate fields, e.g. { publicData, pollutants }
  feedBySite = {},
  // When set, aggregate returns just this device (monitor detail lookups).
  detailDevice = null,
} = {}) {
  const DeviceModel = () => ({
    aggregate: async () => {
      await onCompute();
      if (detailDevice) return [detailDevice];
      return sites.map((s) => ({
        _id: s._id,
        category: categoryBySite[s._id] || "lowcost",
        ...(operatorBySite[s._id] && { operator: operatorBySite[s._id] }),
        ...(feedBySite[s._id] || {}),
      }));
    },
    exists: async () => (hasActiveDevice ? { _id: "device-1" } : null),
  });
  DeviceModel["@noCallThru"] = true;

  const SiteModel = () => ({
    find: () => lean(sites),
    findById: () => lean(siteById),
  });
  SiteModel["@noCallThru"] = true;

  const RegistryModel = () => ({
    find: (filter) => {
      registryFinds.push(filter);
      return lean(filter.site_id ? enrichmentDocs : standaloneDocs);
    },
    findById: () => lean(registryById),
    register: async () => registerResult,
    removeById: async (...args) => {
      registryHardDeletes.push(args);
      return { success: true, status: httpStatus.OK };
    },
    softDeleteById: async (registryId, options) => {
      registryRemovals.push({ registryId, options });
      return { success: true, status: httpStatus.OK };
    },
  });
  RegistryModel.MONITOR_TYPES = ["Reference", "LCS", "Inactive"];
  RegistryModel.MONITOR_STATUSES = ["active", "inactive"];
  RegistryModel["@noCallThru"] = true;

  const emptyModel = () => ({ find: () => lean([]), aggregate: async () => [] });
  emptyModel["@noCallThru"] = true;

  return proxyquire("@utils/network-coverage.util", {
    "@models/Device": DeviceModel,
    "@models/Site": SiteModel,
    "@models/NetworkCoverageRegistry": RegistryModel,
    "@models/Grid": emptyModel,
    "@models/SdgCity": emptyModel,
    "@models/CityPopulationRegistry": emptyModel,
    "@models/ComputedCache": cache.Model,
  });
}

describe("networkCoverageUtil", () => {
  describe("list", () => {
    it("returns city-level matches for a city search", async () => {
      const util = loadUtil();
      const result = await util.list({
        query: { tenant: "airqo", search: "nairobi" },
      });

      expect(result.success).to.be.true;
      expect(result.data.meta.totalMonitors).to.equal(2);
      expect(result.data.cityMatches).to.have.lengthOf(1);
      const [match] = result.data.cityMatches;
      expect(match).to.include({
        city: "Nairobi",
        country: "Kenya",
        countryId: "kenya",
        iso2: "KE",
        total: 2,
        active: 1,
        inactive: 1,
      });
      expect(match.center.latitude).to.be.closeTo(-1.29, 1e-9);
      expect(match.center.longitude).to.be.closeTo(36.79, 1e-9);
    });

    it("does not list cities that matched only through their country", async () => {
      const util = loadUtil();
      const result = await util.list({
        query: { tenant: "airqo", search: "kenya" },
      });

      expect(result.data.meta.totalMonitors).to.equal(3);
      expect(result.data.cityMatches).to.deep.equal([]);
    });

    it("groups a city across differently cased country names", async () => {
      const util = loadUtil({
        sites: [...SITES, { ...SITES[0], _id: "site-nbo-3", country: "KENYA" }],
      });
      const result = await util.list({
        query: { tenant: "airqo", search: "nairobi" },
      });

      expect(result.data.cityMatches).to.have.lengthOf(1);
      expect(result.data.cityMatches[0].total).to.equal(3);
    });

    it("omits cityMatches when no search is supplied", async () => {
      const util = loadUtil();
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(result.data.cityMatches).to.be.undefined;
    });

    it("matches ISO2 codes exactly", async () => {
      const util = loadUtil();
      const result = await util.list({ query: { tenant: "airqo", search: "GM" } });

      expect(result.data.meta.totalMonitors).to.equal(1);
      expect(result.data.countries[0]).to.include({
        country: "The Gambia",
        iso2: "GM",
      });
    });
  });

  describe("unset values and manufacturer", () => {
    const UPDATED_AT = new Date("2026-12-05T08:00:00Z");
    const REPORTED_AT = new Date("2026-11-30T10:00:00Z");
    const sites = [
      { ...SITES[0], updatedAt: UPDATED_AT, lastActive: REPORTED_AT },
      { ...SITES[1], updatedAt: UPDATED_AT },
      { ...SITES[3], network: "airgradient", updatedAt: UPDATED_AT },
    ];
    const standalone = {
      _id: "reg-ext-1",
      name: "External",
      country: "Kenya",
      city: "Nakuru",
      network: "iqair",
    };
    const allMonitors = (result) =>
      result.data.countries.flatMap((c) => c.monitors);
    const byId = (result, id) => allMonitors(result).find((m) => m.id === id);

    it("keeps today's stand-in values when unsetAsNull is omitted", async () => {
      const util = loadUtil({ sites, standaloneDocs: [standalone] });
      const result = await util.list({ query: { tenant: "airqo" } });

      const reported = byId(result, "site-nbo-1");
      const silent = byId(result, "site-nbo-2");
      const external = byId(result, "reg-ext-1");
      expect(reported.lastActive).to.equal(REPORTED_AT.toISOString());
      expect(silent.lastActive).to.equal(UPDATED_AT.toISOString());
      expect(silent.publicData).to.equal("No");
      expect(external.lastActive).to.equal("");
      expect(external.publicData).to.equal("No");
      allMonitors(result).forEach((m) => expect(m).to.not.have.property("_unset"));
    });

    it("returns null for unset publicData and lastActive with unsetAsNull=true", async () => {
      const util = loadUtil({
        sites,
        standaloneDocs: [{ ...standalone, publicData: "Yes" }],
      });
      const result = await util.list({
        query: { tenant: "airqo", unsetAsNull: "true" },
      });

      const reported = byId(result, "site-nbo-1");
      const silent = byId(result, "site-nbo-2");
      const external = byId(result, "reg-ext-1");
      expect(reported.lastActive).to.equal(REPORTED_AT.toISOString());
      expect(reported.publicData).to.equal(null);
      expect(silent.lastActive).to.equal(null);
      expect(external.lastActive).to.equal(null);
      expect(external.publicData).to.equal("Yes");
      allMonitors(result).forEach((m) => expect(m).to.not.have.property("_unset"));
    });

    it("keeps registry values for site entries with unsetAsNull=true", async () => {
      const util = loadUtil({
        sites,
        enrichmentDocs: [{ site_id: "site-nbo-2", publicData: "No" }],
      });
      const result = await util.list({
        query: { tenant: "airqo", unsetAsNull: "true" },
      });

      expect(byId(result, "site-nbo-2").publicData).to.equal("No");
    });

    it("serves either shape from the same cached list", async () => {
      const cache = fakeCache();
      const util = loadUtil({ sites, cache });

      const legacy = await util.list({ query: { tenant: "airqo" } });
      const nulls = await util.list({
        query: { tenant: "airqo", unsetAsNull: "true" },
      });

      expect(byId(legacy, "site-nbo-2").lastActive).to.equal(
        UPDATED_AT.toISOString()
      );
      expect(byId(nulls, "site-nbo-2").lastActive).to.equal(null);
    });

    it("applies unsetAsNull to country monitors and the CSV export", async () => {
      const util = loadUtil({ sites });
      const country = await util.getCountryMonitors({
        query: { tenant: "airqo", unsetAsNull: "true" },
        params: { countryId: "kenya" },
      });
      const silent = country.data.monitors.find((m) => m.id === "site-nbo-2");
      expect(silent.lastActive).to.equal(null);
      expect(silent).to.not.have.property("_unset");

      const legacyCsv = await util.exportCsv({ query: { tenant: "airqo" } });
      const nullCsv = await util.exportCsv({
        query: { tenant: "airqo", unsetAsNull: "true" },
      });
      const kibera = (csv) =>
        csv.data.split("\n").find((line) => line.includes("Kibera"));
      expect(kibera(legacyCsv)).to.include(UPDATED_AT.toISOString());
      expect(kibera(nullCsv)).to.match(/,""$/);
    });

    it("applies unsetAsNull to monitor detail", async () => {
      const util = loadUtil({ siteById: sites[1] });
      const legacy = await util.getMonitor({
        query: { tenant: "airqo" },
        params: { monitorId: "site-nbo-2" },
      });
      const nulls = await util.getMonitor({
        query: { tenant: "airqo", unsetAsNull: "true" },
        params: { monitorId: "site-nbo-2" },
      });

      expect(legacy.data.lastActive).to.equal(UPDATED_AT.toISOString());
      expect(legacy.data.publicData).to.equal("No");
      expect(legacy.data).to.not.have.property("_unset");
      expect(nulls.data.lastActive).to.equal(null);
      expect(nulls.data.publicData).to.equal(null);
    });

    it("applies unsetAsNull to a standalone monitor detail", async () => {
      const util = loadUtil({ registryById: standalone });
      const result = await util.getMonitor({
        query: { tenant: "airqo", unsetAsNull: "true" },
        params: { monitorId: "reg-ext-1" },
      });

      expect(result.data.lastActive).to.equal(null);
      expect(result.data.publicData).to.equal(null);
      expect(result.data).to.not.have.property("_unset");
    });

    it("fills an empty manufacturer from the network", async () => {
      const util = loadUtil({
        sites,
        standaloneDocs: [standalone],
        categoryBySite: { "site-nbo-1": "bam" },
        enrichmentDocs: [
          { site_id: "site-nbo-2", network: "", manufacturer: "Custom" },
        ],
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").manufacturer).to.equal("AirGradient");
      expect(byId(result, "reg-ext-1").manufacturer).to.equal("IQAir");
      // A registry value always wins
      expect(byId(result, "site-nbo-2").manufacturer).to.equal("Custom");
      // An AirQo site with a reference monitor is not assumed to be AirQo-made
      expect(byId(result, "site-nbo-1").manufacturer).to.equal("");
    });

    it("infers AirQo only for low-cost devices on the AirQo network", async () => {
      const util = loadUtil({ sites: [SITES[2]] });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-ksm-1").manufacturer).to.equal("AirQo");
    });

    it("leaves manufacturer empty for an unknown network", async () => {
      const util = loadUtil({
        sites: [{ ...SITES[2], network: "kcca" }],
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-ksm-1").manufacturer).to.equal("");
    });

    it("treats a device without a category as low-cost in monitor detail", async () => {
      const util = loadUtil({
        siteById: SITES[2],
        detailDevice: { _id: "device-1" },
      });
      const result = await util.getMonitor({
        query: { tenant: "airqo" },
        params: { monitorId: "site-ksm-1" },
      });

      expect(result.data.manufacturer).to.equal("AirQo");
      expect(result.data.type).to.equal("LCS");
    });

    it("ignores inherited object names as networks", async () => {
      const util = loadUtil({
        sites: [
          { ...SITES[2], network: "constructor" },
          { ...SITES[3], network: "__proto__" },
        ],
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-ksm-1").manufacturer).to.equal("");
      expect(byId(result, "site-bjl-1").manufacturer).to.equal("");
    });
  });

  describe("operator", () => {
    const sites = [
      { ...SITES[3], network: "airgradient", data_provider: "AIRGRADIENT" },
      { ...SITES[2], data_provider: "AirQo" },
    ];
    const byId = (result, id) =>
      result.data.countries
        .flatMap((c) => c.monitors)
        .find((m) => m.id === id);

    it("uses the operator named by the vendor feed over the data provider", async () => {
      const util = loadUtil({
        sites,
        operatorBySite: { "site-bjl-1": "kaikai.dev" },
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").operator).to.equal("kaikai.dev");
      // Organisation is unchanged
      expect(byId(result, "site-bjl-1").organisation).to.equal("AIRGRADIENT");
    });

    it("keeps the data provider when no feed operator is known", async () => {
      const util = loadUtil({ sites });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").operator).to.equal("AIRGRADIENT");
      expect(byId(result, "site-ksm-1").operator).to.equal("AirQo");
    });

    it("lets a registry operator win over the feed operator", async () => {
      const util = loadUtil({
        sites,
        operatorBySite: { "site-bjl-1": "kaikai.dev" },
        enrichmentDocs: [{ site_id: "site-bjl-1", operator: "kaikai" }],
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").operator).to.equal("kaikai");
    });

    it("uses the feed operator in monitor detail", async () => {
      const util = loadUtil({
        siteById: sites[0],
        detailDevice: { _id: "site-bjl-1", category: "lowcost", operator: "kaikai.dev" },
      });
      const result = await util.getMonitor({
        query: { tenant: "airqo" },
        params: { monitorId: "site-bjl-1" },
      });

      expect(result.data.operator).to.equal("kaikai.dev");
    });
  });

  describe("public data and pollutants from vendor feeds", () => {
    const sites = [
      { ...SITES[3], network: "airgradient" },
      { ...SITES[2] },
    ];
    const byId = (result, id) =>
      result.data.countries
        .flatMap((c) => c.monitors)
        .find((m) => m.id === id);

    it("marks a site public when a device is on the vendor's public feed", async () => {
      const util = loadUtil({
        sites,
        feedBySite: { "site-bjl-1": { publicData: true } },
      });
      const legacy = await util.list({ query: { tenant: "airqo" } });
      const nulls = await util.list({
        query: { tenant: "airqo", unsetAsNull: "true" },
      });

      expect(byId(legacy, "site-bjl-1").publicData).to.equal("Yes");
      expect(byId(nulls, "site-bjl-1").publicData).to.equal("Yes");
      // No feed information: unchanged behaviour
      expect(byId(legacy, "site-ksm-1").publicData).to.equal("No");
      expect(byId(nulls, "site-ksm-1").publicData).to.equal(null);
    });

    it("keeps a private-share feed unset", async () => {
      const util = loadUtil({
        sites,
        feedBySite: { "site-bjl-1": { publicData: false } },
      });
      const result = await util.list({
        query: { tenant: "airqo", unsetAsNull: "true" },
      });

      expect(byId(result, "site-bjl-1").publicData).to.equal(null);
    });

    it("lets a registry publicData win over the feed", async () => {
      const util = loadUtil({
        sites,
        feedBySite: { "site-bjl-1": { publicData: true } },
        enrichmentDocs: [{ site_id: "site-bjl-1", publicData: "No" }],
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").publicData).to.equal("No");
    });

    it("lists the pollutants the site's device feeds report, without repeats", async () => {
      const util = loadUtil({
        sites,
        feedBySite: {
          "site-bjl-1": {
            pollutants: [["PM2.5", "PM10"], null, ["PM2.5", "CO2"]],
          },
        },
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").pollutants).to.deep.equal([
        "PM2.5",
        "PM10",
        "CO2",
      ]);
      expect(byId(result, "site-ksm-1").pollutants).to.deep.equal([]);
    });

    it("prefers a non-empty registry pollutant list", async () => {
      const util = loadUtil({
        sites,
        feedBySite: { "site-bjl-1": { pollutants: [["PM2.5"]] } },
        enrichmentDocs: [{ site_id: "site-bjl-1", pollutants: ["PM2.5", "NO2"] }],
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").pollutants).to.deep.equal([
        "PM2.5",
        "NO2",
      ]);
    });

    it("falls back to the feed when the registry list is empty", async () => {
      const util = loadUtil({
        sites,
        feedBySite: { "site-bjl-1": { pollutants: [["PM2.5"]] } },
        enrichmentDocs: [{ site_id: "site-bjl-1", pollutants: [] }],
      });
      const result = await util.list({ query: { tenant: "airqo" } });

      expect(byId(result, "site-bjl-1").pollutants).to.deep.equal(["PM2.5"]);
    });

    it("uses feed public data and pollutants in monitor detail", async () => {
      const util = loadUtil({
        siteById: sites[0],
        detailDevice: {
          _id: "site-bjl-1",
          category: "lowcost",
          publicData: true,
          pollutants: [["PM1", "PM2.5"]],
        },
      });
      const result = await util.getMonitor({
        query: { tenant: "airqo" },
        params: { monitorId: "site-bjl-1" },
      });

      expect(result.data.publicData).to.equal("Yes");
      expect(result.data.pollutants).to.deep.equal(["PM1", "PM2.5"]);
    });
  });

  describe("monitor cache", () => {
    const query = { query: { tenant: "airqo" } };

    it("serves repeat reads from the cache without recomputing", async () => {
      let computes = 0;
      const util = loadUtil({ onCompute: () => computes++ });

      const first = await util.list(query);
      const second = await util.list(query);

      expect(computes).to.equal(1);
      expect(second.data.meta.totalMonitors).to.equal(
        first.data.meta.totalMonitors
      );
    });

    it("recomputes once the cached entry has expired", async () => {
      let computes = 0;
      const cache = fakeCache();
      const util = loadUtil({ cache, onCompute: () => computes++ });

      await util.list(query);
      cache.docs.get("network_coverage_monitors_v2").expiresAt = new Date(0);
      await util.list(query);

      expect(computes).to.equal(2);
    });

    it("recomputes after a registry write", async () => {
      let computes = 0;
      const util = loadUtil({
        onCompute: () => computes++,
        registerResult: {
          success: true,
          status: httpStatus.CREATED,
          data: { _id: "reg-1", country: "Uganda", iso2: "" },
        },
      });

      await util.list(query);
      await util.upsertRegistry({ ...query, body: { name: "x" } });
      await util.list(query);

      expect(computes).to.equal(2);
    });

    it("recomputes after a registry delete", async () => {
      let computes = 0;
      const util = loadUtil({ onCompute: () => computes++ });

      await util.list(query);
      await util.deleteRegistry({ ...query, params: { registryId: "reg-1" } });
      await util.list(query);

      expect(computes).to.equal(2);
    });

    it("does not store a result computed before a later invalidation", async () => {
      const cache = fakeCache();
      const util = loadUtil({
        cache,
        // The write lands while this computation is still running.
        onCompute: () =>
          cache.docs.set("network_coverage_monitors_invalidated", {
            computedAt: new Date(Date.now() + 1000),
          }),
      });

      await util.list(query);

      expect(cache.docs.has("network_coverage_monitors_v2")).to.be.false;
    });

    it("keeps a newer computation when an invalidated one settles", async () => {
      const flush = async () => {
        for (let i = 0; i < 10; i++) {
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      const gates = [];
      const util = loadUtil({
        onCompute: () => new Promise((resolve) => gates.push(resolve)),
      });

      const first = util.list(query);
      await flush();
      await util.deleteRegistry({ ...query, params: { registryId: "reg-1" } });
      const second = util.list(query);
      await flush();
      expect(gates).to.have.lengthOf(2);

      gates[0]();
      await first;

      // Must join the second computation rather than start a third.
      const third = util.list(query);
      await flush();
      expect(gates).to.have.lengthOf(2);

      gates[1]();
      await Promise.all([second, third]);
    });

    it("still answers when the cache is unavailable", async () => {
      const util = loadUtil({ cache: fakeCache({ failing: true }) });
      const result = await util.list(query);

      expect(result.success).to.be.true;
      expect(result.data.meta.totalMonitors).to.equal(4);
    });
  });

  describe("soft delete", () => {
    const query = { query: { tenant: "airqo" } };

    it("excludes deleted entries when building the monitor list", async () => {
      const registryFinds = [];
      const util = loadUtil({ registryFinds });

      await util.list(query);

      expect(registryFinds).to.have.lengthOf(2);
      registryFinds.forEach((filter) => {
        expect(filter.deletedAt).to.equal(null);
      });
    });

    it("does not return a deleted standalone entry from monitor detail", async () => {
      const util = loadUtil({
        registryById: {
          _id: "reg-1",
          name: "Trial",
          deletedAt: new Date(),
        },
      });
      const result = await util.getMonitor({
        ...query,
        params: { monitorId: "reg-1" },
      });

      expect(result.status).to.equal(httpStatus.NOT_FOUND);
    });

    it("records who deleted the entry", async () => {
      const registryRemovals = [];
      const util = loadUtil({ registryRemovals });

      await util.softDeleteRegistry({
        ...query,
        params: { registryId: "reg-1" },
        identity: { userId: "user-1", groups: [] },
      });

      expect(registryRemovals).to.deep.equal([
        { registryId: "reg-1", options: { deletedBy: "user-1" } },
      ]);
    });

    it("still deletes when no user id was forwarded", async () => {
      const registryRemovals = [];
      const util = loadUtil({ registryRemovals });

      const result = await util.softDeleteRegistry({
        ...query,
        params: { registryId: "reg-1" },
      });

      expect(result.success).to.be.true;
      expect(registryRemovals[0].options.deletedBy).to.equal(null);
    });

    it("recomputes the monitor list after a soft delete", async () => {
      let computes = 0;
      const util = loadUtil({ onCompute: () => computes++ });

      await util.list(query);
      await util.softDeleteRegistry({
        ...query,
        params: { registryId: "reg-1" },
      });
      await util.list(query);

      expect(computes).to.equal(2);
    });

    it("keeps the original delete endpoint as a hard delete", async () => {
      const registryHardDeletes = [];
      const registryRemovals = [];
      const util = loadUtil({ registryHardDeletes, registryRemovals });

      await util.deleteRegistry({
        ...query,
        params: { registryId: "reg-1" },
      });

      expect(registryHardDeletes).to.deep.equal([["reg-1"]]);
      expect(registryRemovals).to.deep.equal([]);
    });

    it("leaves deletion fields out of the registration response", async () => {
      const util = loadUtil({
        registerResult: {
          success: true,
          status: httpStatus.CREATED,
          data: {
            _id: "reg-1",
            country: "Uganda",
            iso2: "",
            deletedAt: null,
            deletedBy: null,
          },
        },
      });
      const result = await util.upsertRegistry({
        ...query,
        body: { name: "x", country: "Uganda" },
      });

      expect(result.data).to.not.have.any.keys("deletedAt", "deletedBy");
    });
  });

  describe("upsertRegistry", () => {
    it("returns monitorId, countryId and iso2 for a standalone entry", async () => {
      const util = loadUtil({
        registerResult: {
          success: true,
          status: httpStatus.CREATED,
          message: "Registry record created successfully",
          data: { _id: "reg-1", name: "US Embassy", country: "Uganda", iso2: "" },
        },
      });
      const result = await util.upsertRegistry({
        query: { tenant: "airqo" },
        body: { name: "US Embassy", country: "Uganda" },
      });

      expect(result.status).to.equal(httpStatus.CREATED);
      expect(result.data).to.include({
        _id: "reg-1",
        monitorId: "reg-1",
        countryId: "uganda",
        iso2: "UG",
        availability: "available",
      });
    });

    it("uses the Site id and country for a site enrichment entry", async () => {
      const util = loadUtil({
        siteById: { _id: "site-nbo-1", country: "Kenya" },
        registerResult: {
          success: true,
          status: httpStatus.OK,
          data: { _id: "reg-2", site_id: "site-nbo-1", country: "", iso2: "" },
        },
      });
      const result = await util.upsertRegistry({
        query: { tenant: "airqo" },
        body: { site_id: "site-nbo-1" },
      });

      expect(result.data).to.include({
        monitorId: "site-nbo-1",
        countryId: "kenya",
        iso2: "KE",
        availability: "available",
      });
    });

    it("reports pending availability when the site has no active device", async () => {
      const util = loadUtil({
        hasActiveDevice: false,
        siteById: { _id: "site-nbo-1", country: "Kenya" },
        registerResult: {
          success: true,
          status: httpStatus.OK,
          data: { _id: "reg-3", site_id: "site-nbo-1", country: "", iso2: "" },
        },
      });
      const result = await util.upsertRegistry({
        query: { tenant: "airqo" },
        body: { site_id: "site-nbo-1" },
      });

      expect(result.data).to.include({
        monitorId: "site-nbo-1",
        availability: "pending",
      });
    });

    it("passes failures through unchanged", async () => {
      const failure = {
        success: false,
        status: httpStatus.BAD_REQUEST,
        message: "Invalid registry data",
        errors: { message: "bad latitude" },
      };
      const util = loadUtil({ registerResult: failure });
      const result = await util.upsertRegistry({
        query: { tenant: "airqo" },
        body: { name: "x" },
      });

      expect(result).to.deep.equal(failure);
    });

    it("returns 404 when the linked site does not exist", async () => {
      const util = loadUtil({ siteById: null });
      const result = await util.upsertRegistry({
        query: { tenant: "airqo" },
        body: { site_id: "missing" },
      });

      expect(result.status).to.equal(httpStatus.NOT_FOUND);
    });
  });
});
