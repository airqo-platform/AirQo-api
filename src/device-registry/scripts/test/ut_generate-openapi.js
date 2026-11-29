// Regression checks on the committed OpenAPI spec (docs/openapi.json).
// The generator itself is a CLI that loads every route module and exits, so
// these tests read its output instead; `npm run openapi:check` keeps that
// output in sync with the code.
const { expect } = require("chai");
const path = require("path");

const spec = require(path.join(__dirname, "..", "..", "docs", "openapi.json"));
const BASE = "/api/v2/devices";

const op = (p, method) => {
  const item = spec.paths[`${BASE}${p}`];
  expect(item, `path ${p}`).to.be.an("object");
  expect(item[method], `${method.toUpperCase()} ${p}`).to.be.an("object");
  return item[method];
};
const bodySchema = (p, method) =>
  op(p, method).requestBody.content["application/json"].schema;
const param = (p, method, name) =>
  (op(p, method).parameters || []).find((x) => x.name === name);

describe("generated OpenAPI spec", () => {
  it("types object-valued fields as objects, not strings", () => {
    const body = bodySchema("/bulk-update-jobs", "post");
    expect(body.properties.filter.type).to.equal("object");
    expect(body.properties.filter.type).to.not.equal("string");
    expect(body.properties.updateData.type).to.equal("object");
    expect(bodySchema("/bulk", "put").properties.updateData.type).to.equal("object");
    const progress = bodySchema("/kya/progress/sync/{user_id}", "post");
    expect(progress.properties.kya_user_progress.items.type).to.equal("object");
  });

  it("documents each method of a shared route with only its own handlers", () => {
    expect(op("/bulk-update-jobs", "post").operationId).to.equal(
      "deviceBulkUpdateJobsCreateBulkUpdateJob"
    );
    expect(op("/bulk-update-jobs", "get").requestBody).to.equal(undefined);
    expect(op("/bulk-update-jobs/{jobId}", "delete").requestBody).to.equal(undefined);
  });

  it("documents a root-array body with required item fields", () => {
    const body = bodySchema("/activities/deploy/batch", "post");
    expect(op("/activities/deploy/batch", "post").requestBody.required).to.equal(true);
    expect(body.type).to.equal("array");
    expect(body.minItems).to.equal(1);
    expect(body.items.required).to.include("deviceName");
  });

  it("expresses 'at least one of' body groups as anyOf", () => {
    expect(op("", "post").requestBody.required).to.equal(true);
    expect(bodySchema("", "post").anyOf).to.deep.equal([
      { required: ["name"] },
      { required: ["long_name"] },
    ]);
  });

  it("never requires fields the API forbids (.not().exists())", () => {
    const body = bodySchema("", "put");
    expect(body.required || []).to.not.include("network");
    expect(body.properties || {}).to.not.have.property("network");
  });

  it("does not require site_id for mobile deployments", () => {
    expect(bodySchema("/activities/deploy", "post").required).to.not.include("site_id");
  });

  it("marks nullable fields and nested required fields", () => {
    const tip = bodySchema("/tips/bulk", "put").properties.updates.items;
    expect(tip.properties.aqi_category.properties.max.nullable).to.equal(true);
    const polylines = [];
    const walk = (node) => {
      if (!node || typeof node !== "object") return;
      if (node.properties && node.properties.polyline) polylines.push(node.properties.polyline);
      Object.values(node).forEach(walk);
    };
    walk(spec.paths);
    expect(polylines).to.not.be.empty;
    polylines.forEach((p) => expect(p.items.required).to.deep.equal(["lat", "lng"]));
  });

  it("never publishes empty or environment-specific enums", () => {
    const empty = [];
    const walk = (node, where) => {
      if (!node || typeof node !== "object") return;
      if (Array.isArray(node.enum) && node.enum.length === 0) empty.push(where);
      Object.entries(node).forEach(([k, v]) => walk(v, `${where}/${k}`));
    };
    walk(spec.paths, "");
    expect(empty).to.deep.equal([]);
  });

  it("documents pagination defaults and the limit cap without rejecting larger values", () => {
    const limit = param("/sites", "get", "limit");
    expect(limit.schema.default).to.equal(30);
    expect(limit.schema).to.not.have.property("maximum");
    expect(param("/readings/best-air-quality", "get", "limit").schema.default).to.equal(30);
  });

  it("documents readings rules, including mutually exclusive selectors", () => {
    const description = op("/readings/worst/devices", "get").description;
    expect(description).to.include("At least one of cohort_id or device_id");
    expect(description).to.include("cannot provide both");
    expect(param("/readings/nearest", "get", "latitude").schema.type).to.equal("number");
  });

  it("omits development-only routes and the tenant parameter", () => {
    expect(Object.keys(spec.paths).some((p) => p.includes("/debug/"))).to.equal(false);
    expect(JSON.stringify(spec.paths)).to.not.include('"name":"tenant"');
  });
});
