// Regression checks on the committed OpenAPI spec (docs/openapi.json).
// The generator itself is a CLI that loads every route module and exits, so
// these tests read its output instead; `npm run openapi:check` and the
// "OpenAPI spec (auth-service)" CI job keep that output in sync with the code.
const { expect } = require("chai");
const path = require("path");

const spec = require(path.join(__dirname, "..", "..", "docs", "openapi.json"));
const { fits } = require("../openapi-examples");

// "v2" -> /api/v2/users, "v3" -> /api/v3/users
const fullPath = (version, p) => `/api/${version}/users${p}`.replace(/\/$/, "");
const op = (version, p, method) => {
  const item = spec.paths[fullPath(version, p)];
  expect(item, `path ${version} ${p}`).to.be.an("object");
  expect(item[method], `${method.toUpperCase()} ${version} ${p}`).to.be.an("object");
  return item[method];
};
const success = (version, p, method, code) =>
  op(version, p, method).responses[code].content["application/json"].schema;

describe("generated OpenAPI spec (auth-service)", () => {
  it("documents both API versions with distinct operation IDs", () => {
    expect(op("v2", "/groups", "post").operationId).to.equal("groupsCreate");
    expect(op("v3", "/groups", "post").operationId).to.equal("v3GroupsCreate");
  });

  it("documents request bodies with their required fields", () => {
    const body = op("v2", "/register", "post").requestBody.content["application/json"].schema;
    expect(body.required).to.include.members(["email", "password", "firstName", "lastName"]);
  });

  it("documents login's flat user response, including the token it returns", () => {
    expect(success("v2", "/loginUser", "post", 200).properties).to.include.keys("_id", "email", "token");
  });

  it("uses the status the util layer sets (201 on registration)", () => {
    expect(op("v2", "/register", "post").responses).to.have.property("201");
  });

  it("references model schemas for list data", () => {
    expect(success("v2", "/", "get", 200).properties.users).to.deep.equal({
      type: "array",
      items: { $ref: "#/components/schemas/User" },
    });
  });

  it("reads responses guarded by `if (result.success)` without a success flag", () => {
    expect(success("v2", "/tokens", "get", 200).properties).to.have.property("tokens");
  });

  describe("sample request bodies", () => {
    const samples = Object.entries(spec.paths).flatMap(([p, item]) =>
      Object.entries(item)
        .filter(([, o]) => o.requestBody && o.requestBody.content["application/json"])
        .map(([method, o]) => ({
          key: `${method.toUpperCase()} ${p}`,
          ...o.requestBody.content["application/json"],
        }))
    );

    it("gives every JSON request body a sample that meets its own schema", () => {
      const bad = samples.filter((s) => s.example === undefined || !fits(s.schema, s.example));
      expect(bad.map((s) => s.key), "Set a better `example` in docs/openapi.overrides.json").to.deep.equal([]);
    });

    it("rejects a sample that breaks its field's format", () => {
      const { schema } = op("v2", "/check-email", "post").requestBody.content["application/json"];
      expect(fits(schema, { email: "jane.doe@example.com" })).to.equal(true);
      expect(fits(schema, { email: "not-an-email" })).to.equal(false);
      expect(fits({ type: "string", format: "uri" }, "example.com")).to.equal(false);
      const dateTime = { type: "string", format: "date-time" };
      expect(fits(dateTime, "2028-02-29T23:59:59+03:00")).to.equal(true);
      ["tomorrow", "2026-01-99T00:00:00.000Z", "2026-02-30T00:00:00.000Z"].forEach((value) =>
        expect(fits(dateTime, value), value).to.equal(false)
      );
    });

    it("only uses made-up email addresses", () => {
      const emails = JSON.stringify(samples.map((s) => s.example)).match(/[\w.+-]+@[\w.-]+/g);
      expect(emails.filter((e) => !e.endsWith("@example.com"))).to.deep.equal([]);
    });

    it("keeps maintenance samples to a dry run", () => {
      const maintenance = samples.filter(({ schema }) => schema.properties && ("dry_run" in schema.properties || "dryRun" in schema.properties));
      expect(maintenance).to.not.be.empty;
      for (const { key, example } of maintenance) {
        expect(String("dry_run" in example ? example.dry_run : example.dryRun), key).to.equal("true");
        expect(example.confirm_production, key).to.not.equal("true");
      }
    });
  });

  it("asks for a token on every operation except signing in and up", () => {
    const PUBLIC = [
      "/login",
      "/login-enhanced",
      "/login-legacy-compatible",
      "/login-with-details",
      "/loginUser",
      "/register",
      "/registerUser",
      "/forgotPassword",
      "/reset-password-request",
      "/reset-password/{token}",
      "/register/{org_slug}",
      "/emailLogin",
      "/emailAuth/{purpose}",
      "/completeEmailLogin",
      "/verify/{user_id}/{token}",
      "/verify-email/{token}",
      "/firebase/login",
      "/firebase/signup",
      "/firebase/verify",
      "/auth/google",
      "/auth/google/callback",
      "/auth/{provider}",
      "/auth/callback/{provider}",
      "/auth/token-exchange",
    ];
    for (const [p, item] of Object.entries(spec.paths)) {
      const expected = PUBLIC.includes(p.replace(/^\/api\/v\d+\/users/, "")) ? [] : [{ JWT: [] }];
      for (const [method, operation] of Object.entries(item)) {
        expect(operation.security, `${method.toUpperCase()} ${p}`).to.deep.equal(expected);
      }
    }
  });

  it("asks for no token when signing in by email", () => {
    for (const version of ["v2", "v3"]) {
      for (const p of ["/emailLogin", "/completeEmailLogin"]) {
        expect(op(version, p, "post").security, `${version} ${p}`).to.deep.equal([]);
      }
    }
  });

  it("points callers of the deprecated login address to its replacement", () => {
    for (const version of ["v2", "v3"]) {
      const old = op(version, "/loginUser", "post");
      const current = op(version, "/login", "post");
      expect(old.deprecated).to.equal(true);
      expect(old.description).to.match(new RegExp(`/api/${version}/users/login(?![\\w/-])`));
      expect(old.requestBody).to.deep.equal(current.requestBody);
      expect(old.responses).to.deep.equal(current.responses);
      expect(current).to.not.have.property("deprecated");
    }
  });

  it("never documents the tenant parameter or field", () => {
    expect(JSON.stringify(spec)).to.not.match(/"name":"tenant"|"tenant":\{/);
  });

  it("never documents honeypot routes or internal endpoints", () => {
    const text = JSON.stringify(spec);
    expect(text).to.not.match(/honeypot/i);
    for (const decoy of ["/tokens/export-all", "/tokens/dump", "/tokens/internal/all-tokens"]) {
      expect(spec.paths).to.not.have.property(fullPath("v2", decoy));
    }
  });

  it("never documents credentials or security internals in model schemas", () => {
    const text = JSON.stringify(spec.components.schemas);
    for (const field of ["password", "knownDevices", "fingerprint", "resetPasswordToken"]) {
      expect(text).to.not.include(`"${field}"`);
    }
    expect(spec.components.schemas).to.not.have.property("FlaggedToken");
    expect(spec.components.schemas).to.not.have.property("AccessToken");
  });

  it("documents JWT auth as `Authorization: JWT <token>`", () => {
    expect(spec.components.securitySchemes.JWT.description).to.include("JWT <token>");
  });

  // Guards against new endpoints shipping without usable docs. The lists
  // below are the existing gaps (2026-11-29); they may only shrink. A new
  // endpoint that lands here needs either code the generator can read
  // (validators, a `{ success: true, ... }` response) or an entry in
  // docs/openapi.overrides.json.
  describe("documentation coverage guard", () => {
    const KNOWN_WITHOUT_SUCCESS_RESPONSE = [
      "GET v2/admin/token-analytics",
      "GET v2/auth/callback/{provider}",
      "GET v2/auth/google",
      "GET v2/auth/google/callback",
      "GET v2/auth/{provider}",
      "DELETE v2/comparisons/{comparison_id}",
      "GET v2/debug/permissions/{userId}",
      "POST v2/feedback",
      "GET v2/groups/{grp_id}/permissions",
      "GET v2/logout",
      "POST v2/maintenances/analytics",
      "PUT v2/maintenances/analytics",
      "GET v2/maintenances/analytics",
      "DELETE v2/maintenances/analytics",
      "POST v2/maintenances/mobile",
      "PUT v2/maintenances/mobile",
      "GET v2/maintenances/mobile",
      "DELETE v2/maintenances/mobile",
      "POST v2/maintenances/website",
      "PUT v2/maintenances/website",
      "GET v2/maintenances/website",
      "DELETE v2/maintenances/website",
      "GET v2/preferences/theme/effective/{user_id}",
      "GET v2/preferences/theme/organization/group/{group_id}",
      "PUT v2/preferences/theme/organization/group/{group_id}",
      "GET v2/preferences/theme/user/{user_id}",
      "PUT v2/preferences/theme/user/{user_id}",
      "GET v2/preferences/theme/user/{user_id}/group",
      "PUT v2/preferences/theme/user/{user_id}/group",
      "GET v2/preferences/theme/user/{user_id}/group/{group_id}",
      "PUT v2/preferences/theme/user/{user_id}/group/{group_id}",
      "DELETE v2/privacy/location-data",
      "GET v2/research/behavioral-interventions/aggregate",
      "POST v2/roles/bulk-operations",
      "POST v2/setPassword",
      "PUT v2/setPassword",
      "GET v2/tokens/{token}/verify",
      "PATCH v2/transactions/change-tier",
      "GET v2/transactions/subscription-status",
      "POST v2/verify",
      "GET v3/admin/token-analytics",
      "GET v3/auth/google/callback",
      "GET v3/debug/permissions/{userId}",
      "POST v3/feedback",
      "GET v3/groups/{grp_id}/permissions",
      "POST v3/guest/token",
      "GET v3/logout",
      "POST v3/verify",
    ];
    const KNOWN_WRITES_WITHOUT_INPUT = [
      // Action endpoint: the user id in the path is its only input.
      "POST v2/admin/users/{user_id}/sessions/revoke",
      "POST v2/billing/invoices/{invoiceId}/convert",
      "PATCH v2/campaigns/{id}/toggle-status",
      "PATCH v2/clients/{client_id}/secret",
      "POST v2/delete/confirm/{token}",
      "POST v2/feedback",
      "POST v2/groups/removeUniqueConstraints",
      "PUT v2/groups/{groupSlug}/settings",
      "PUT v2/groups/{grp_id}/assign-user/{user_id}",
      "PUT v2/groups/{grp_id}/set-manager/{user_id}",
      "POST v2/guest",
      "PUT v2/guests/{id}",
      "PATCH v2/notifications/read-all",
      "PATCH v2/notifications/{notification_id}/read",
      "POST v2/preferences/charts/{chartId}/copy",
      "POST v2/preferences/selected-sites",
      "PUT v2/preferences/selected-sites/{site_id}",
      "PUT v2/privacy/location-preferences",
      "POST v2/requests/groups/{grp_id}",
      "POST v2/requests/{request_id}/cancel",
      "PUT v2/roles/{role_id}/user/{user_id}",
      "PUT v2/roles/{role_id}/user/{user_id}/enhanced",
      "POST v2/scope-rules/seed-defaults",
      "POST v2/scopes/initialize",
      "PATCH v2/selfies/{id}",
      "PUT v2/setPassword",
      "POST v2/token/refresh",
      "PUT v2/tokens/{token}/regenerate",
      "POST v2/transactions/cancel-subscription",
      "POST v2/transactions/disable-auto-renew",
      "POST v2/transactions/enable-auto-renew",
      "POST v2/transactions/renew-subscription",
      "POST v2/transactions/webhook",
      "PATCH v2/transactions/{id}/update",
      "POST v2/verify",
      "POST v3/feedback",
      "POST v3/groups/join-links/{token}/redeem",
      "POST v3/groups/removeUniqueConstraints",
      "PUT v3/groups/{groupSlug}/settings",
      "PUT v3/groups/{grp_id}/assign-user/{user_id}",
      "PUT v3/groups/{grp_id}/set-manager/{user_id}",
      "POST v3/guest",
      "POST v3/guest/token",
      "POST v3/verify",
    ];

    const operations = Object.entries(spec.paths).flatMap(([p, item]) =>
      Object.entries(item).map(([method, operation]) => ({
        key: `${method.toUpperCase()} ${p.replace(/^\/api\/(v[23])\/users/, "$1")}`,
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
});
