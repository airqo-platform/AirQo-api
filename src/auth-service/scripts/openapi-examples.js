/**
 * Sample request bodies for the generated OpenAPI spec, so API clients open an
 * endpoint with a body that is ready to edit. Everything here is made up: no
 * value may come from a real account, device or environment.
 *
 * A sample is the smallest body worth sending: the required fields plus, for a
 * "provide at least one of" rule, its first alternative. When nothing is
 * required it shows the first few fields only, because sending every field
 * unchanged would overwrite more of a record than the reader meant to.
 *
 * docs/openapi.overrides.json can set `example` where a better one is needed;
 * it always wins over the generated one.
 */
const OPTIONAL_FIELDS_SHOWN = 3;
const SAMPLE_ID = "64a1f0c2e4b0a1b2c3d4e5f6";

// By field name, tried in order. A value that breaks the field's own schema is
// skipped, so one name can list a value per meaning.
const BY_NAME = {
  email: ["jane.doe@example.com"],
  userName: ["jane.doe@example.com"],
  password: ["ChangeMe123#"],
  old_password: ["OldPassword123#"],
  confirmPassword: ["ChangeMe123#"],
  firstName: ["Jane"],
  lastName: ["Doe"],
  fullName: ["Jane Doe"],
  displayName: ["Jane D."],
  contact_name: ["Jane Doe"],
  contact_email: ["jane.doe@example.com"],
  phoneNumber: ["+256700000000"],
  phone: ["+256700000000"],
  country: ["Uganda"],
  city: ["Kampala"],
  address: ["Plot 1, Example Road, Kampala"],
  location: ["Kampala"],
  organization: ["airqo"],
  long_organization: ["AirQo"],
  organization_name: ["Example Organisation"],
  organization_slug: ["example-organisation"],
  slug: ["example-organisation"],
  grp_title: ["Example Group"],
  grp_description: ["A group used as an example"],
  name: ["Example name"],
  title: ["Example title"],
  description: ["A short description of this item"],
  subject: ["Example subject"],
  message: ["This is an example message"],
  content: ["This is example content"],
  note: ["Example note"],
  notes: ["Example notes"],
  reason: ["Requested by the account owner"],
  use_case: ["Air quality research"],
  category: ["general"],
  latitude: [0.3476],
  longitude: [32.5825],
  currency: ["USD"],
  default_currency: ["USD"],
  amount: [100],
  unit_price: [100],
  quantity: [1],
  rating: [5],
  timezone: ["Africa/Kampala"],
  grp_timezone: ["Africa/Kampala"],
  token: ["example-token", 12345],
  captchaToken: ["example-captcha-token"],
  resetPasswordToken: ["example-reset-token"],
  ip_address: ["192.0.2.10"],
  ip_addresses: [["192.0.2.10"]],
  cidr_ranges: [["192.0.2.0/24"]],
  permissions: [["DEVICE_VIEW"]],
  permission: ["DEVICE_VIEW"],
  scopes: [["read:recent_measurements"]],
  scope: ["read:recent_measurements"],
  interests: [["health"]],
  tags: [["example"]],
  firebase_uid: ["example-firebase-uid"],
  firebase_user_id: ["example-firebase-uid"],
  place_id: ["example-place-id"],
  status: ["pending"],
  domain: ["example.com"],
  email_domain: ["example.com"],
  path: ["/example"],
  sent_at: ["2026-01-01"],
  paid_at: ["2026-01-01"],
  // Sent unchanged, a sample must not do real maintenance work.
  dry_run: [true, "true"],
  dryRun: [true, "true"],
  confirm_production: ["false"],
  force: [false],
};
// Shown even when optional, because leaving them out could change real data.
const ALWAYS_SHOWN = ["dry_run", "dryRun"];
const BY_FORMAT = {
  email: "jane.doe@example.com",
  uri: "https://example.com",
  uuid: "123e4567-e89b-42d3-a456-426614174000",
};

/** An ISO 8601 date and time that exists: Date alone turns 30 February into 2 March. */
function isDateTime(value) {
  const parts = /^(\d{4}-\d{2}-\d{2})T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.exec(value);
  if (!parts || Number.isNaN(Date.parse(value))) return false;
  const day = new Date(`${parts[1]}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(parts[1]);
}

const FORMATS = {
  email: /^[^\s@]+@[^\s@]+\.[^\s@]+$/,
  uri: /^https?:\/\/\S+$/,
  "date-time": { test: isDateTime },
};

const isObject = (v) => Boolean(v) && typeof v === "object" && !Array.isArray(v);
const typeMatches = (type, value) =>
  ({
    string: typeof value === "string",
    number: typeof value === "number",
    integer: Number.isInteger(value),
    boolean: typeof value === "boolean",
    array: Array.isArray(value),
    object: isObject(value),
  })[type] !== false;

/** Whether a value meets the parts of JSON Schema that this spec uses. */
function fits(schema, value) {
  if (!schema || schema.$ref) return true;
  if (value === null) return schema.nullable === true;
  if (!typeMatches(schema.type, value)) return false;
  if (schema.enum && !schema.enum.includes(value)) return false;
  if (typeof value === "string") {
    return (
      value.length >= (schema.minLength || 0) &&
      value.length <= (schema.maxLength === undefined ? Infinity : schema.maxLength) &&
      (!schema.pattern || new RegExp(schema.pattern).test(value)) &&
      (!FORMATS[schema.format] || FORMATS[schema.format].test(value))
    );
  }
  if (typeof value === "number") {
    return (
      value >= (schema.minimum === undefined ? -Infinity : schema.minimum) &&
      value <= (schema.maximum === undefined ? Infinity : schema.maximum)
    );
  }
  if (Array.isArray(value)) {
    return (
      value.length >= (schema.minItems || 0) &&
      value.length <= (schema.maxItems === undefined ? Infinity : schema.maxItems) &&
      value.every((item) => fits(schema.items, item))
    );
  }
  if (isObject(value)) {
    const meets = (rule) => (rule.required || []).every((name) => name in value);
    return (
      meets(schema) &&
      (!schema.anyOf || schema.anyOf.some(meets)) &&
      (schema.allOf || []).every((all) => (all.anyOf || []).some(meets)) &&
      Object.entries(value).every(([name, v]) => fits((schema.properties || {})[name], v))
    );
  }
  return true;
}

function sampleString(name, schema) {
  if (schema.pattern) return SAMPLE_ID;
  if (BY_FORMAT[schema.format]) return BY_FORMAT[schema.format];
  const isDate = /^date/.test(schema.format) || /date|(_at|At)$/i.test(name);
  if (isDate) {
    // Ranges must end after they start.
    const date = /^(end|due|expir)|revert/i.test(name) ? "2030-01-31" : "2030-01-01";
    return schema.format === "date-time" ? `${date}T00:00:00.000Z` : date;
  }
  if (/(_|^)ids?$|Id$/.test(name)) return SAMPLE_ID;
  if (/email/i.test(name)) return BY_FORMAT.email;
  if (/(url|website|link|image|picture)$/i.test(name)) return BY_FORMAT.uri;
  if (/colou?r$/i.test(name)) return "#145FFF";
  const words = name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
  return `example ${words}`
    .trim()
    .padEnd(schema.minLength || 0, "x")
    .slice(0, schema.maxLength);
}

/** A made-up value for one field. */
function sampleValue(name, schema) {
  if (schema.enum) return schema.enum[0];
  const known = (BY_NAME[name] || []).find((value) => fits(schema, value));
  if (known !== undefined) return known;
  switch (schema.type) {
    case "boolean":
      return true;
    case "integer":
    case "number":
      return Math.min(Math.max(1, schema.minimum === undefined ? 1 : schema.minimum),
        schema.maximum === undefined ? Infinity : schema.maximum);
    case "array": {
      const items = schema.items || {};
      const singular = name.replace(/ies$/, "y").replace(/s$/, "");
      const item = items.type ? sampleValue(singular, items) : sampleString(singular, {});
      return Array.from({ length: Math.max(1, schema.minItems || 1) }, () => item);
    }
    case "object":
      return sampleObject(schema);
    default:
      return sampleString(name, schema);
  }
}

function sampleObject(schema) {
  const properties = schema.properties || {};
  const names = new Set(schema.required || []);
  for (const rule of [schema, ...(schema.allOf || [])]) {
    const alternatives = (rule.anyOf || []).map((option) => option.required || []);
    if (alternatives.length && !alternatives.some((a) => a.every((n) => names.has(n)))) {
      alternatives[0].forEach((n) => names.add(n));
    }
  }
  if (names.size === 0) {
    Object.keys(properties).slice(0, OPTIONAL_FIELDS_SHOWN).forEach((n) => names.add(n));
  }
  ALWAYS_SHOWN.filter((n) => properties[n]).forEach((n) => names.add(n));
  // In the order the endpoint declares them.
  return Object.fromEntries(
    Object.keys(properties)
      .filter((name) => names.has(name))
      .map((name) => [name, sampleValue(name, properties[name])])
  );
}

/** Adds a sample to every documented JSON request body that has none. */
function addRequestExamples(spec) {
  for (const operations of Object.values(spec.paths)) {
    for (const operation of Object.values(operations)) {
      const body = operation.requestBody && operation.requestBody.content["application/json"];
      if (!body || !body.schema || "example" in body || body.examples) continue;
      body.example = sampleValue("", body.schema);
    }
  }
}

module.exports = { addRequestExamples, fits };
