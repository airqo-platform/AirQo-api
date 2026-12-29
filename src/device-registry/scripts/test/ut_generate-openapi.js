// Regression checks on the committed OpenAPI spec (docs/openapi.json).
// The generator itself is a CLI that loads every route module and exits, so
// these tests read its output instead; `npm run openapi:check` keeps that
// output in sync with the code.
const { expect } = require("chai");
const path = require("path");
const { fits } = require("../openapi-examples");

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

  describe("responses", () => {
    const success = (p, method, code) =>
      op(p, method).responses[code].content["application/json"].schema;

    it("documents the success envelope and the model behind list data", () => {
      const body = success("/sites", "get", 200);
      expect(body.properties.success.type).to.equal("boolean");
      expect(body.properties.sites).to.deep.equal({
        type: "array",
        items: { $ref: "#/components/schemas/Site" },
      });
      expect(spec.components.schemas.Site.properties).to.have.property("name");
    });

    it("uses the status the util layer sets, not the controller's fallback", () => {
      expect(Object.keys(op("/bulk-update-jobs", "post").responses)).to.include("201");
      expect(op("/bulk-update-jobs", "post").responses).to.not.have.property("200");
    });

    it("documents 207 for bulk import with per-row results", () => {
      expect(success("/soft/bulk", "post", 207).properties).to.have.property("results");
    });

    it("follows shared helpers, including util references passed as arguments", () => {
      const body = success("/activities/deploy", "post", 200);
      expect(body.properties.createdActivity.$ref).to.equal("#/components/schemas/Activity");
      expect(body.properties.updatedDevice.$ref).to.equal("#/components/schemas/Device");
    });

    it("never documents a body on 204 responses", () => {
      for (const item of Object.values(spec.paths)) {
        for (const operation of Object.values(item)) {
          if (operation.responses["204"]) {
            expect(operation.responses["204"]).to.not.have.property("content");
          }
        }
      }
    });

    it("documents error responses with the shared error shape", () => {
      expect(spec.components.responses.BadRequest.content["application/json"].schema.$ref).to.equal(
        "#/components/schemas/Error"
      );
    });

    it("never documents credential-like stored fields", () => {
      const text = JSON.stringify(spec.components.schemas);
      for (const field of ["readKey", "writeKey", "claim_token"]) {
        expect(text).to.not.include(`"${field}"`);
      }
    });
  });

  describe("overrides", () => {
    it("adds the CSV upload option to bulk import, keeping JSON", () => {
      const content = op("/soft/bulk", "post").requestBody.content;
      expect(content).to.have.all.keys("application/json", "multipart/form-data");
      expect(content["multipart/form-data"].schema.properties.file.format).to.equal("binary");
    });

    it("documents the CSV export and the unimplemented PDF export", () => {
      expect(op("/network-coverage/export.csv", "get").responses[200].content).to.have.property(
        "text/csv"
      );
      const pdf = op("/network-coverage/export.pdf", "get").responses;
      expect(pdf).to.have.property("501");
      expect(pdf).to.not.have.property("200");
    });
  });

  // Guards against new endpoints shipping without usable docs. The lists
  // below are the existing gaps (2026-11-29); they may only shrink. A new
  // endpoint that lands here needs either code the generator can read
  // (validators, a `{ success: true, ... }` response) or an entry in
  // docs/openapi.overrides.json.
  describe("documentation coverage guard", () => {
    const KNOWN_WITHOUT_SUCCESS_RESPONSE = [
      "PUT /activities/bulk",
      "POST /activities/bulk",
      "GET /by/nearest-coordinates",
      "POST /events",
      "POST /events/transform",
      "GET /feeds/recent/{ch_id}",
      "GET /feeds/transform/recent",
      "GET /health",
      "GET /health/ready",
      "POST /migrate-for-claiming",
      "GET /my-impact",
      "GET /network-coverage/export.pdf",
      "POST /prepare-bulk-for-shipping",
      "GET /shipping-batches",
      "GET /shipping-status",
      "POST /switch-organization/{organization_id}",
      "GET /uptime/health",
      "GET /user-organizations",
    ];
    const KNOWN_WRITES_WITHOUT_INPUT = [
      "POST /bulk-update-jobs/{jobId}/trigger",
      "PUT /cohorts/networks/{net_id}",
      "PUT /cohorts/{cohort_id}/assign-device/{device_id}",
      "POST /fix-metadata-conflicts",
      "PUT /grids/refresh/{grid_id}",
      "POST /grids/upload-shapefile",
      "PUT /kya/lessons/{lesson_id}/assign-task/{task_id}",
      "PATCH /network-coverage/registry/{registryId}/soft-delete",
      "PUT /networks/{net_id}",
      "POST /tips/migrate-taglines",
    ];

    const operations = Object.entries(spec.paths).flatMap(([p, item]) =>
      Object.entries(item).map(([method, operation]) => ({
        key: `${method.toUpperCase()} ${p.replace(BASE, "") || "/"}`,
        method,
        operation,
      }))
    );
    const hasSuccessResponse = ({ operation }) =>
      Object.entries(operation.responses).some(
        ([code, r]) => /^2/.test(code) && (r.content || code === "204")
      );
    const hasInput = ({ operation }) =>
      Boolean(operation.requestBody) ||
      (operation.parameters || []).some((p) => p.in !== "path");

    const hint =
      "Give the endpoint code the generator can read (validators; a " +
      "`{ success: true, ... }` JSON response) or describe it in " +
      "docs/openapi.overrides.json, then run `npm run openapi:generate`.";

    it("documents a success response for every endpoint not on the known-gaps list", () => {
      const missing = operations
        .filter((o) => !hasSuccessResponse(o))
        .map((o) => o.key)
        .filter((k) => !KNOWN_WITHOUT_SUCCESS_RESPONSE.includes(k));
      expect(missing, `Undocumented success responses. ${hint}`).to.deep.equal([]);
    });

    it("documents the input of every write endpoint not on the known-gaps list", () => {
      const missing = operations
        .filter((o) => ["post", "put", "patch"].includes(o.method) && !hasInput(o))
        .map((o) => o.key)
        .filter((k) => !KNOWN_WRITES_WITHOUT_INPUT.includes(k));
      expect(missing, `Write endpoints with no documented input. ${hint}`).to.deep.equal([]);
    });

    it("keeps the known-gaps lists current (remove entries once documented or deleted)", () => {
      const byKey = new Map(operations.map((o) => [o.key, o]));
      const stale = [
        ...KNOWN_WITHOUT_SUCCESS_RESPONSE.filter((k) => !byKey.has(k) || hasSuccessResponse(byKey.get(k))),
        ...KNOWN_WRITES_WITHOUT_INPUT.filter((k) => !byKey.has(k) || hasInput(byKey.get(k))),
      ];
      expect(stale, "These known gaps are now documented or gone; remove them from the lists").to.deep.equal([]);
    });
  });

  it("omits development-only routes and the tenant parameter", () => {
    expect(Object.keys(spec.paths).some((p) => p.includes("/debug/"))).to.equal(false);
    expect(JSON.stringify(spec.paths)).to.not.include('"name":"tenant"');
  });

  describe("request body samples", () => {
    const operations = Object.entries(spec.paths).flatMap(([p, item]) =>
      Object.entries(item).map(([method, operation]) => ({
        key: `${method.toUpperCase()} ${p}`,
        operation,
      }))
    );
    const samples = operations
      .filter(({ operation }) => operation.requestBody && operation.requestBody.content["application/json"])
      .map(({ key, operation }) => ({ key, ...operation.requestBody.content["application/json"] }));
    const sample = (key) => samples.find((s) => s.key === `${key.split(" ")[0]} ${BASE}${key.split(" ")[1]}`).example;

    it("gives every JSON body a sample that meets its own schema", () => {
      expect(samples.length).to.be.greaterThan(100);
      const bad = samples.filter((s) => s.example === undefined || !fits(s.schema, s.example));
      expect(bad.map((s) => s.key), "Set a better `example` in docs/openapi.overrides.json").to.deep.equal([]);
    });

    it("notices a sample that breaks its schema", () => {
      const { schema, example } = samples.find((s) => s.key === `PUT ${BASE}/aqi-ranges`);
      expect(fits(schema, { ...example, ranges: "example ranges" })).to.equal(false);
      expect(fits(schema, { ranges: example.ranges })).to.equal(false);
      const dateTime = { type: "string", format: "date-time" };
      ["2026-01-01T00:00:00.000Z", "2028-02-29T23:59:59+03:00"].forEach((value) =>
        expect(fits(dateTime, value), value).to.equal(true)
      );
      ["yesterday", "2026-01-99T00:00:00.000Z", "2026-02-30T00:00:00.000Z", "2026-01-01T25:00:00.000Z"].forEach(
        (value) => expect(fits(dateTime, value), value).to.equal(false)
      );
    });

    it("uses made-up email addresses only", () => {
      const emails = JSON.stringify(samples.map((s) => s.example)).match(/[\w.+-]+@[\w.-]+/g);
      expect(emails.filter((e) => !e.endsWith("@example.com"))).to.deep.equal([]);
    });

    it("never starts real maintenance work or makes something public", () => {
      samples.forEach(({ key, schema, example }) => {
        const properties = (schema && schema.properties) || {};
        ["dry_run", "dryRun"].forEach((name) => {
          if (properties[name]) expect(example[name], `${key} ${name}`).to.equal(true);
        });
        ["visibility", "published", "refresh_all", "generate_tokens"].forEach((name) =>
          expect(example, key).to.not.have.property(name)
        );
      });
    });

    it("sends dates that have passed, as readings and activities can't be in the future", () => {
      const dates = JSON.stringify(samples.map((s) => s.example)).match(/\d{4}-\d{2}-\d{2}T/g);
      expect(dates).to.not.be.empty;
      expect(dates.filter((d) => d >= "2026-02")).to.deep.equal([]);
    });

    it("closes every polygon ring", () => {
      [sample("POST /grids").shape, sample("PUT /grids/{grid_id}/shape").shape, sample("POST /locations").location].forEach(
        ({ coordinates: [ring] }) => {
          expect(ring.length).to.be.at.least(4);
          expect(ring[0]).to.deep.equal(ring[ring.length - 1]);
        }
      );
    });

    // Apidog ignores the spec-wide default, so each endpoint states its own.
    it("states how to send the token on every operation", () => {
      const withoutToken = [`GET ${BASE}/learn/certificates/verify/{verification_code}`, `POST ${BASE}/learn/sessions/anonymous`];
      operations.forEach(({ key, operation }) => {
        const inAddress = /^\w+ \/api\/v2\/devices\/(events|measurements|readings)(\/|$)/.test(key);
        const expected = withoutToken.includes(key) ? [] : [inAddress ? { ApiToken: [] } : { JWT: [] }];
        expect(operation.security, key).to.deep.equal(expected);
      });
      withoutToken.forEach((key) => expect(operations.map((o) => o.key)).to.include(key));
      expect(spec.components.securitySchemes.ApiToken).to.include({ in: "query", name: "token" });
    });
  });
});
