#!/usr/bin/env node
/**
 * Generates docs/openapi.json (OpenAPI 3.0.3) from device-registry's real
 * Express routes and their express-validator chains, so the spec always
 * matches what the service actually accepts.
 *
 *   npm run openapi:generate   -> writes docs/openapi.json
 *   npm run openapi:check      -> exits 1 if docs/openapi.json is out of date
 *
 * How it works:
 *  - Reads the mount table in routes/v2/index.js and loads each route module.
 *  - Walks each router's stack; for every route it reads the express-validator
 *    chains attached to it (location, field, optional, validators, messages).
 *  - oneOf() and pagination() don't expose their details at runtime, so they
 *    are wrapped *inside this process only* before the routes load. Application
 *    code is never modified.
 *  - readings/signals build their validators per request (checkValidation()),
 *    so those wrappers alone are run once against a tagged dummy request that
 *    makes every chain record itself instead of validating. Controllers are
 *    never invoked.
 *  - Whole-request custom rules (e.g. "at least one of cohort_id or
 *    device_id") are run against an empty request; the errors they raise
 *    become the operation description.
 *  - Success responses (status codes and JSON envelope keys) are read from
 *    controller and util source by scripts/openapi-responses.js; data keys
 *    that name a Mongoose model reference a schema built from that model.
 *  - docs/openapi.overrides.json patches what code can't express (e.g. the
 *    CSV upload option of POST /soft/bulk). It is merged in last.
 *  - scripts/openapi-examples.js then gives every JSON request body without an
 *    example a made-up one.
 *
 * Safety: the process points MongoDB at a closed local port and exits as soon
 * as the file is written. Loading the routes schedules cron jobs, and nothing
 * here should ever touch a real database.
 */

// --- isolate from any real database before anything loads ------------------
const CLOSED_PORT_URI = "mongodb://127.0.0.1:1/openapi-generator";
process.env.MONGO_URI = CLOSED_PORT_URI;
process.env.COMMAND_MONGO_URI = CLOSED_PORT_URI;
process.env.QUERY_MONGO_URI = CLOSED_PORT_URI;
// Same for Redis: with no host configured the client never connects (CI and
// developer machines may have real Redis settings in their environment).
process.env.REDIS_SERVER = "";
process.env.REDIS_HOST = "";
// The spec describes production. Pinning this keeps output identical whatever
// NODE_ENV the caller has (development-only routes such as /health/debug/jobs
// are therefore never included).
process.env.NODE_ENV = "production";

const path = require("path");
const fs = require("fs");
const { addRequestExamples } = require("./openapi-examples");

const SERVICE_ROOT = path.resolve(__dirname, "..");
process.chdir(SERVICE_ROOT);
// Resolve @-aliases from this service's package.json explicitly (not from
// wherever node_modules lives), so symlinked or hoisted installs still load
// this checkout's routes.
require("module-alias")(SERVICE_ROOT);

const OUTPUT = path.join(SERVICE_ROOT, "docs", "openapi.json");
const OVERRIDES = path.join(SERVICE_ROOT, "docs", "openapi.overrides.json");
const BASE_PATH = "/api/v2/devices";
const SERVICE_NAME = "device-registry";
const CHECK_MODE = process.argv.includes("--check");

// Fields that must never appear in generated docs (tenant is optional and
// always defaults to "airqo").
const HIDDEN_FIELDS = new Set(["tenant"]);
// Decoy routes that exist only to catch scanners.
const EXCLUDED_ROUTE_MODULES = new Set(["@routes/v2/honeypot.routes"]);

// --- tag closure-based validators (this process only) ------------------------
// In express-validator 6, exists/isArray/isObject/isString are anonymous custom
// validators whose options live in closures. Tag the stack item each one adds
// so the generator can recognise it (and read isArray's min/max).
const { ValidatorsImpl } = require("express-validator/src/chain/validators-impl");
for (const kind of ["exists", "isArray", "isObject", "isString"]) {
  const original = ValidatorsImpl.prototype[kind];
  ValidatorsImpl.prototype[kind] = function taggedValidator(options, ...rest) {
    const chain = original.call(this, options, ...rest);
    if (this.lastValidator) {
      this.lastValidator.__openapiKind = kind;
      this.lastValidator.__openapiOptions = options || {};
    }
    return chain;
  };
}

// --- probe hook for lazily-built validators (this process only) -------------
// readings/signals routes use checkValidation("map"), which looks up and
// builds the validation chains per request, so they never appear on the route
// stack. A request tagged with PROBE makes every chain record its builder and
// skip validation entirely; see probeLazyValidator().
const PROBE = Symbol("openapiProbe");
const { ContextRunnerImpl } = require("express-validator/src/chain/context-runner-impl");
const originalRun = ContextRunnerImpl.prototype.run;
ContextRunnerImpl.prototype.run = function probedRun(req, ...rest) {
  const builder = this.builderOrContext;
  if (req && req[PROBE] && builder && typeof builder.build === "function") {
    req[PROBE].push({ builder });
    return Promise.resolve({ context: builder.build() });
  }
  return originalRun.call(this, req, ...rest);
};

// --- make oneOf() and pagination() inspectable (this process only) ----------
// express-validator re-exports oneOf through a read-only getter that reads
// from this module, so the wrapper has to go on the source module.
const oneOfModule = require("express-validator/src/middlewares/one-of");
const originalOneOf = oneOfModule.oneOf;
oneOfModule.oneOf = function patchedOneOf(chains, ...rest) {
  const middleware = originalOneOf.call(this, chains, ...rest);
  const wrapped = function oneOfMiddleware(req, res, next) {
    if (req && req[PROBE]) {
      req[PROBE].push({ oneOf: chains });
      return next();
    }
    return middleware(req, res, next);
  };
  wrapped.run = middleware.run;
  wrapped.__openapiOneOf = chains;
  return wrapped;
};
if (require("express-validator").oneOf !== oneOfModule.oneOf) {
  throw new Error("Could not wrap express-validator oneOf; generator needs updating.");
}

const paginationPath = require.resolve(
  path.join(SERVICE_ROOT, "validators/common/pagination.validators")
);
const originalPagination = require(paginationPath);
require.cache[paginationPath].exports = function patchedPagination(
  defaultLimit = 30,
  maxLimit = 80
) {
  const middleware = originalPagination(defaultLimit, maxLimit);
  middleware.__openapiPagination = { defaultLimit, maxLimit };
  return middleware;
};

// Some route modules resolve a query DB handle at load time; that only needs
// the connection object to exist, never an open connection.
try {
  require("@config/database").connectToMongoDB();
} catch (_) {
  /* not needed for every module */
}

// --- helpers -----------------------------------------------------------------
const MONGO_ID = { type: "string", pattern: "^[0-9a-fA-F]{24}$" };

// Locale-independent ordering, so every machine and CI produce the same file.
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

// Coordinates are validated with shared regexes rather than isFloat, so map
// those exact patterns to their numeric meaning. Values may still be sent as
// strings (as the API accepts today); the description says so.
const appConstants = require("@config/constants");
const COORDINATE_PATTERNS = [
  [appConstants.LATITUDE_REGEX, { minimum: -90, maximum: 90 }],
  [appConstants.LONGITUDE_REGEX, { minimum: -180, maximum: 180 }],
]
  .filter(([re]) => re instanceof RegExp)
  .map(([re, range]) => [re.source, range]);

// Messages that only say a value is missing or empty describe presence, which
// `required` already conveys, so they make poor field descriptions.
// Bare "Invalid <field> [format|value]" messages add nothing beyond the type.
const BARE_INVALID_MESSAGE = /^invalid(\s+[\w-]+){1,2}(\s+(format|value))?\.?$/i;
const PRESENCE_MESSAGE = /^missing\b|\b(is|are)\s+missing\b|\bcannot\s+be\s+empty\b|\b(should|must)\s+not\s+be\s+empty\b|\bis\s+required\b|\b(must|should)\s+be\s+provided\b/i;


function toOpenApiPath(expressPath) {
  return expressPath
    .replace(/\/+/g, "/")
    .replace(/:([A-Za-z0-9_]+)\?/g, "{$1}")
    .replace(/:([A-Za-z0-9_]+)/g, "{$1}")
    .replace(/(.)\/$/, "$1");
}

// These take the API token in the address; the gateway refuses the
// Authorization header on them.
const QUERY_TOKEN_PATHS = /^\/api\/v2\/devices\/(events|measurements|readings)(\/|$)/;
// A certificate is checked from its public link, and a guest session starts
// before there is any account.
const NO_TOKEN_PATHS = new Set([
  `${BASE_PATH}/learn/certificates/verify/{verification_code}`,
  `${BASE_PATH}/learn/sessions/anonymous`,
]);

/**
 * Stated on every operation, not left to the spec-wide default: Apidog keeps
 * that default as a setting of the whole project, which several services
 * share, so its endpoints would offer nowhere to enter a token.
 */
const securityFor = (fullPath) => {
  if (NO_TOKEN_PATHS.has(fullPath)) return [];
  return QUERY_TOKEN_PATHS.test(fullPath) ? [{ ApiToken: [] }] : [{ JWT: [] }];
};

function humanize(name) {
  if (!name) return undefined;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

// Choice lists read from environment variables (e.g. RECALL_TYPES) differ per
// deployment and may be empty where the generator runs, so they are never
// published as enums.
const ENV_LISTS = new Set(
  Object.values(require("@config/definitions/envs")).filter(Array.isArray)
);

function validatorName(item) {
  return item.__openapiKind || (item.validator && item.validator.name) || "";
}

const isStandardValidation = (item) =>
  Boolean(item && item.constructor && item.constructor.name === "StandardValidation");

/** `.not().exists()`: the field must not be sent at all. */
const isForbidden = (context) =>
  context.stack.some((item) => item.__openapiKind === "exists" && item.negated);

/**
 * A field is required only when its chain is not optional AND something in it
 * rejects a missing value: exists(), a type check, or a standard validator
 * (which sees a missing value as ""). A chain made only of custom functions
 * (e.g. "site_id is needed for static deployments") may accept a missing
 * value, so it is not marked required.
 */
function isRequired(context) {
  if (context.optional !== false) return false;
  // .if(...) makes the whole chain conditional (e.g. "devices is required
  // when no CSV file is uploaded"), so it is never unconditionally required.
  if (context.stack.some((item) => item && item.constructor && /Condition$/.test(item.constructor.name))) {
    return false;
  }
  return context.stack.some(
    (item) =>
      (["exists", "isArray", "isObject", "isString"].includes(item.__openapiKind) &&
        !item.negated) ||
      isStandardValidation(item)
  );
}

/** For custom-only chains: what a request without the field is told. */
function missingValueRule(context) {
  if (isRequired(context) || context.optional !== false) return null;
  const req = { query: {}, body: {}, params: {}, headers: {} };
  for (const item of context.stack) {
    if (item.negated || !item.constructor || item.constructor.name !== "CustomValidation") continue;
    if (item.__openapiKind) continue;
    try {
      const result = item.validator(undefined, {
        req,
        location: context.locations[0],
        path: context.fields[0],
      });
      if (result && typeof result.then === "function") result.catch(() => {});
    } catch (error) {
      if (error && error.constructor === Error && error.message) return error.message;
    }
  }
  return null;
}

/** Infers a JSON schema fragment for a single field from its chain. */
function schemaFromContext(context) {
  const schema = {};
  for (const item of context.stack) {
    const name = validatorName(item);
    const opts = (item.options && item.options[0]) || undefined;
    if (item.negated) continue;
    switch (name) {
      case "isInt":
        schema.type = "integer";
        if (opts && opts.min !== undefined) schema.minimum = opts.min;
        if (opts && opts.max !== undefined) schema.maximum = opts.max;
        break;
      case "isFloat":
      case "isDecimal":
      case "isNumeric":
        schema.type = schema.type || "number";
        if (opts && opts.min !== undefined) schema.minimum = opts.min;
        if (opts && opts.max !== undefined) schema.maximum = opts.max;
        break;
      case "isBoolean":
        schema.type = "boolean";
        break;
      case "isArray": {
        schema.type = "array";
        const o = item.__openapiOptions || {};
        if (typeof o.min === "number") schema.minItems = o.min;
        if (typeof o.max === "number") schema.maxItems = o.max;
        break;
      }
      case "isString":
        schema.type = schema.type || "string";
        break;
      case "isMongoId":
        Object.assign(schema, MONGO_ID);
        break;
      case "isISO8601":
      case "isRFC3339":
        schema.type = "string";
        schema.format = "date-time";
        break;
      case "isDate":
        schema.type = "string";
        schema.format = "date";
        break;
      case "isEmail":
        schema.type = "string";
        schema.format = "email";
        break;
      case "isURL":
        schema.type = "string";
        schema.format = "uri";
        break;
      case "isUUID":
        schema.type = "string";
        schema.format = "uuid";
        break;
      case "isIn": {
        const choices = item.options && item.options[0];
        if (!Array.isArray(choices)) break;
        if (ENV_LISTS.has(choices) || choices.length === 0) {
          schema.__deploymentChoices = true;
        } else {
          schema.enum = [...new Set(choices.map(String))];
        }
        break;
      }
      case "isLength":
        if (opts && opts.min !== undefined) schema.minLength = opts.min;
        if (opts && opts.max !== undefined) schema.maxLength = opts.max;
        break;
      case "isObject":
        schema.type = "object";
        break;
      case "matches": {
        const re = item.options && item.options[0];
        const source = re instanceof RegExp ? re.source : typeof re === "string" ? re : null;
        const coordinate = source && COORDINATE_PATTERNS.find(([s]) => s === source);
        if (coordinate) {
          schema.type = "number";
          Object.assign(schema, coordinate[1]);
          schema.__coordinate = true;
        }
        break;
      }
      default:
        break;
    }
  }
  // Fall back to message wording for custom validators, but only when the
  // message is about this field itself ("the groups should be an array"), so
  // wording about nested fields inside it can't mislabel the parent.
  if (!schema.type) {
    const fieldName = String(context.fields[0] || "")
      .split(".")
      .pop()
      .replace(/[^A-Za-z0-9_]/g, "");
    const text = context.stack
      .map((s) => (typeof s.message === "string" ? s.message : ""))
      .join(" | ")
      .toLowerCase();
    const about = (pattern) =>
      fieldName &&
      new RegExp(`\\b${fieldName.toLowerCase()}\\b[^|]{0,25}\\b(should|must)\\s+be\\s+(an?\\s+)?(valid\\s+)?${pattern}`).test(text);
    if (about("(array|list)")) schema.type = "array";
    else if (about("object")) schema.type = "object";
    else if (about("integer")) schema.type = "integer";
    else if (about("(number|numeric)")) schema.type = "number";
    else if (about("boolean")) schema.type = "boolean";
  }
  if (schema.enum && !schema.type) schema.type = "string";
  if (!schema.type && !schema.$ref) schema.type = "string";
  const messages = context.stack
    .map((s) => (typeof s.message === "string" ? s.message : null))
    .filter(Boolean);
  if (
    (context.optional && context.optional.nullable) ||
    messages.some((m) => /\bor\s+null\b/i.test(m))
  ) {
    schema.nullable = true;
  }
  const description = messages.filter(
    (m) => !PRESENCE_MESSAGE.test(m) && !BARE_INVALID_MESSAGE.test(m)
  )[0];
  const notes = [];
  // Messages on deployment-configured choices often embed the configured list,
  // which would make the spec depend on the generating machine's environment.
  if (description && !schema.__deploymentChoices) notes.push(description);
  const condition = missingValueRule(context);
  if (condition && condition !== description) notes.push(condition);
  if (schema.__coordinate) {
    delete schema.__coordinate;
    notes.push("Decimal degrees; numeric strings are also accepted.");
  }
  if (schema.__deploymentChoices) {
    delete schema.__deploymentChoices;
    notes.push("Allowed values are configured per deployment.");
  }
  if (notes.length) schema.description = notes.join(". ").replace(/\.\.\s/g, ". ");
  return schema;
}

/**
 * Chains on a whole location (e.g. query().custom(...)) express cross-field
 * rules such as "at least one of cohort_id or device_id is required". Each
 * custom check is run once against an empty request; a rule an empty request
 * breaks is a requirement worth documenting. Only plain Error messages count,
 * so incidental TypeErrors from probing are ignored.
 */
function wholeRequestRules(context, filled) {
  const rules = [];
  const requests = [
    { query: {}, body: {}, params: {}, headers: {} },
    // Every documented field present: reveals "not both" rules such as
    // "You cannot provide both cohort_id and device_id".
    { query: { ...filled.query }, body: { ...filled.body }, params: {}, headers: {} },
  ];
  for (const item of context.stack) {
    if (item.negated || !item.constructor || item.constructor.name !== "CustomValidation") continue;
    if (item.__openapiKind) continue;
    for (const req of requests) {
      try {
        const result = item.validator(undefined, { req, location: context.locations[0], path: "" });
        if (result && typeof result.then === "function") result.catch(() => {});
      } catch (error) {
        if (error && error.constructor === Error && error.message) rules.push(error.message);
      }
    }
  }
  return rules;
}

/** Collects {location, field, required, schema} entries from a route's handlers. */
function collectFields(handlers) {
  const fields = [];
  let pagination = null;

  const rules = [];
  let bodyRoot = null; // set when the whole body must itself be an array
  const wholeContexts = [];

  const fromChain = (chainFn, oneOfGroup) => {
    const context = chainFn.builder.build();
    if (context.fields.every((f) => f === "")) {
      wholeContexts.push(context);
      if (context.locations.includes("body")) {
        const arrayCheck = context.stack.find(
          (item) => item.__openapiKind === "isArray" && !item.negated
        );
        if (arrayCheck) {
          const o = arrayCheck.__openapiOptions || {};
          bodyRoot = { type: "array" };
          if (typeof o.min === "number") bodyRoot.minItems = o.min;
          if (typeof o.max === "number") bodyRoot.maxItems = o.max;
        }
      }
      return;
    }
    // Fields the API refuses (.not().exists()) are left out of the docs.
    if (isForbidden(context)) return;
    const required = isRequired(context) && !oneOfGroup;
    for (const field of context.fields) {
      for (const location of context.locations) {
        fields.push({
          location,
          field,
          required,
          schema: schemaFromContext(context),
          oneOfGroup,
        });
      }
    }
  };

  for (const fn of handlers.flatMap((h) => (lazyValidators.get(h) || [h]))) {
    if (!fn) continue;
    if (fn.builder) fromChain(fn);
    else if (fn.__openapiOneOf) {
      // oneOf passes when any one chain passes. If every chain is optional the
      // group never forces anything, so its fields are just optional filters;
      // only a group of required chains means "provide at least one of".
      const flat = (fn.__openapiOneOf || [])
        .flat(Infinity)
        .filter((chain) => chain && chain.builder);
      const contexts = flat.map((chain) => chain.builder.build());
      const atLeastOne = contexts.length > 1 && contexts.every((c) => isRequired(c));
      const group = atLeastOne ? contexts.flatMap((c) => c.fields) : null;
      const start = fields.length;
      for (const chain of flat) fromChain(chain, group || undefined);
      if (!atLeastOne) {
        // fromChain marks non-grouped chains as required; inside oneOf no
        // single chain is ever mandatory.
        fields.slice(start).forEach((f) => (f.required = false));
      }
    } else if (fn.__openapiPagination) pagination = fn.__openapiPagination;
  }
  const filled = { query: {}, body: {} };
  for (const f of fields) {
    const top = String(f.field).split(/[.[]/)[0];
    if (top && top !== "*" && filled[f.location]) filled[f.location][top] = "x";
  }
  for (const context of wholeContexts) rules.push(...wholeRequestRules(context, filled));
  return { fields, pagination, rules: [...new Set(rules)], bodyRoot };
}

/**
 * Builds a JSON schema from dotted/wildcard body field names. `bodyRoot` is
 * set when the whole body must be an array (body().isArray()); `*.field`
 * names then describe its items.
 */
function buildBodySchema(bodyFields, bodyRoot) {
  const root = { type: "object", properties: {} };
  const requiredBy = new Map(); // schema node -> Set of required child names
  const groups = new Map(); // "a, b" -> [a, b]  (provide at least one of)
  const addRequired = (node, name) => {
    if (!requiredBy.has(node)) requiredBy.set(node, new Set());
    requiredBy.get(node).add(name);
  };

  for (const { field, required, schema, oneOfGroup } of bodyFields) {
    if (!field || HIDDEN_FIELDS.has(field)) continue;
    if (field === "*" && !bodyRoot) continue;
    if (oneOfGroup) {
      const visible = [...new Set(oneOfGroup)].filter((f) => !HIDDEN_FIELDS.has(f));
      groups.set(visible.join(", "), visible);
    }
    const parts = field
      .replace(/\[(\d+|\*)\]/g, ".$1")
      .split(".")
      .filter(Boolean);
    let node = root;
    parts.forEach((part, i) => {
      const last = i === parts.length - 1;
      if (part === "*" || /^\d+$/.test(part)) {
        node.type = "array";
        node.items = node.items || { type: "object", properties: {} };
        if (last) {
          const merged = { ...node.items, ...schema };
          if (node.items.properties && Object.keys(node.items.properties).length) {
            merged.properties = node.items.properties;
            merged.type = "object";
          }
          node.items = merged;
        }
        node = node.items;
        return;
      }
      node.type = node.type === "array" ? "array" : node.type || "object";
      if (node.type === "array") {
        node.items = node.items || { type: "object", properties: {} };
        node = node.items;
      }
      node.properties = node.properties || {};
      if (last) {
        const existing = node.properties[part] || {};
        const merged = { ...existing, ...schema };
        if (existing.properties && Object.keys(existing.properties).length) {
          merged.properties = existing.properties;
          if (merged.type !== "array") merged.type = "object";
        }
        if (existing.items && merged.type === "array") merged.items = existing.items;
        node.properties[part] = merged;
        if (required) addRequired(node, part);
      } else {
        node.properties[part] = node.properties[part] || {
          type: "object",
          properties: {},
        };
      }
      node = last ? node : node.properties[part];
    });
  }

  // A field that has sub-fields is an object (or an array of objects), even
  // when its own validators said nothing about its type.
  const tidy = (node) => {
    if (!node || typeof node !== "object") return;
    const hasProps = node.properties && Object.keys(node.properties).length > 0;
    if (hasProps && node.type !== "object") {
      if (node.type === "array") {
        node.items = { type: "object", ...(node.items || {}), properties: node.properties };
        node.items.type = "object";
      } else {
        node.type = "object";
      }
    }
    if (node.type !== "object" || !hasProps) delete node.properties;
    if (node.type !== "object") delete node.required;
    const req = requiredBy.get(node);
    if (req && node.type === "object") node.required = [...req].sort();
    Object.values(node.properties || {}).forEach(tidy);
    if (node.items) tidy(node.items);
  };
  const rootReq = requiredBy.get(root);
  tidy(root);

  let result = root;
  if (bodyRoot) {
    result = { ...bodyRoot, items: root.type === "array" ? root.items || {} : {} };
  } else if (root.type !== "object") {
    result = root; // body("*.x") without a declared array root
  }

  if (result.type === "object") {
    if (rootReq) result.required = [...rootReq].sort();
    // "Provide at least one of" groups on top-level fields become anyOf, so
    // tools enforce them; both fields may still be sent together.
    const alternatives = [...groups.values()]
      .filter((fields) => fields.length > 1 && fields.every((f) => /^[\w-]+$/.test(f)))
      .sort((x, y) => byCodePoint(x.join(), y.join()))
      .map((fields) => ({ anyOf: fields.map((f) => ({ required: [f] })) }));
    if (alternatives.length === 1) Object.assign(result, alternatives[0]);
    if (alternatives.length > 1) result.allOf = alternatives;
    if (groups.size) {
      result.description = [...groups.keys()]
        .sort()
        .map((g) => `Provide at least one of: ${g}.`)
        .join(" ");
    }
  }

  const hasContent =
    result.type === "array" ||
    (result.properties && Object.keys(result.properties).length > 0);
  return hasContent ? result : null;
}

function camelTag(tag) {
  return tag.replace(/[-_\s]+([a-z0-9])/gi, (_, c) => c.toUpperCase());
}

function operationIdFor(handlers, method, fullPath, used, tag) {
  const ignore = new Set([
    "validate",
    "headers",
    "bound dispatch",
    "middleware",
    "patchedOneOf",
  ]);
  const named = handlers
    .filter((fn) => fn && !fn.builder && !fn.__openapiOneOf && !fn.__openapiPagination)
    .map((fn) => fn.name)
    .filter((n) => n && !ignore.has(n) && !/^bound /.test(n));
  const controller = named[named.length - 1];
  let base = controller
    ? `${camelTag(tag)}${controller.charAt(0).toUpperCase()}${controller.slice(1)}`
    : `${method}_${fullPath.replace(/[{}]/g, "").replace(/[^A-Za-z0-9]+/g, "_")}`;
  base = base.replace(/^_+|_+$/g, "");
  let id = base;
  let n = 2;
  while (used.has(id)) id = `${base}_${n++}`;
  used.add(id);
  return { id, controllerName: named[named.length - 1] };
}

// --- build the spec ----------------------------------------------------------
function loadMountTable() {
  const source = fs.readFileSync(
    path.join(SERVICE_ROOT, "routes/v2/index.js"),
    "utf8"
  );
  const entries = [];
  const re = /\{\s*path:\s*"([^"]*)",\s*route:\s*"([^"]+)",\s*name:\s*"([^"]+)"/g;
  let m;
  while ((m = re.exec(source))) entries.push({ path: m[1], route: m[2], name: m[3] });
  return entries;
}

// Resolved chains for each lazy checkValidation() wrapper, filled by
// probeAllLazyValidators() before the spec is built.
const lazyValidators = new Map();

const isLazyValidatorWrapper = (fn) =>
  typeof fn === "function" &&
  !fn.builder &&
  !fn.__openapiOneOf &&
  /\bvalidationMethod\b/.test(Function.prototype.toString.call(fn));

/**
 * Runs one checkValidation() wrapper against a PROBE-tagged dummy request and
 * returns what it would validate, as chain-like {builder} objects and oneOf
 * groups. Only these wrappers are ever invoked; controllers never are.
 */
function probeLazyValidator(fn, where) {
  const recorded = [];
  const req = { [PROBE]: recorded, query: {}, body: {}, params: {}, headers: {} };
  const res = { status: () => res, json: () => res, send: () => res };
  const warn = console.warn;
  console.warn = () => {};
  return new Promise((resolve, reject) => {
    const fail = (why) => reject(new Error(`Could not read validators for ${where}: ${why}`));
    const timer = setTimeout(() => fail("validation never completed"), 2000);
    res.status = () => {
      clearTimeout(timer);
      fail("validation responded instead of passing the probe");
      return res;
    };
    try {
      fn(req, res, (error) => {
        clearTimeout(timer);
        if (error) return fail(error.message || String(error));
        if (!recorded.length) return fail("no validation rules were captured");
        resolve(recorded);
      });
    } catch (error) {
      clearTimeout(timer);
      fail(error.message);
    }
  })
    .finally(() => {
      console.warn = warn;
    })
    .then((items) =>
      items.map((item) =>
        item.oneOf
          ? { __openapiOneOf: item.oneOf }
          : { builder: item.builder }
      )
    );
}

async function probeAllLazyValidators(routers) {
  for (const { route, router } of routers) {
    for (const layer of (router.stack || []).filter((l) => l.route)) {
      for (const h of layer.route.stack) {
        if (isLazyValidatorWrapper(h.handle) && !lazyValidators.has(h.handle)) {
          const where = `${(h.method || "all").toUpperCase()} ${route} ${layer.route.path}`;
          lazyValidators.set(h.handle, await probeLazyValidator(h.handle, where));
        }
      }
    }
  }
}

/**
 * readings/signals end each route with `(req, res, next) =>
 * eventController[controller](req, res, next)`, so the controller is chosen
 * from a closure. To find it, every loaded controller export is briefly
 * replaced with a recorder, the dispatcher is called once, and the recorded
 * original is returned. Only dispatchers of that exact shape are called.
 */
function resolveDispatcher(fn) {
  if (typeof fn !== "function") return fn;
  const source = Function.prototype.toString.call(fn);
  if (!/\w+Controller\s*\[\s*\w+\s*\]\s*\(/.test(source)) return fn;
  const dir = path.join(SERVICE_ROOT, "controllers") + path.sep;
  const restore = [];
  let recorded = null;
  for (const file of Object.keys(require.cache).filter((f) => f.startsWith(dir))) {
    const exp = require.cache[file].exports;
    if (!exp || typeof exp !== "object") continue;
    for (const key of Object.keys(exp)) {
      const original = exp[key];
      if (typeof original !== "function") continue;
      const desc = Object.getOwnPropertyDescriptor(exp, key);
      if (!desc || !desc.writable) continue;
      exp[key] = () => {
        recorded = original;
      };
      restore.push(() => (exp[key] = original));
    }
  }
  try {
    fn({ query: {}, body: {}, params: {}, headers: {} }, {}, () => {});
  } catch (_) {
    /* not resolvable: documented without response details */
  } finally {
    restore.forEach((r) => r());
  }
  return recorded || fn;
}

function buildSpec(analyzer) {
  const pkg = require(path.join(SERVICE_ROOT, "package.json"));
  const spec = {
    openapi: "3.0.3",
    info: {
      title: "AirQo Device Registry API",
      version: pkg.version || "1.0.0",
      description:
        "Generated from the service's routes and request validators by " +
        "`npm run openapi:generate`. Do not edit by hand. Request parameters " +
        "and bodies reflect what the API validates. Success responses are " +
        "read from the controllers; their data fields follow the stored " +
        "models, so list and summary endpoints may return a subset. Describes the production configuration: development-only " +
        "routes are excluded, and choice lists configured per deployment are " +
        "documented without fixed values.",
    },
    servers: [{ url: "https://api.airqo.net" }, { url: "https://staging-api.airqo.net" }],
    security: [{ JWT: [] }],
    components: {
      securitySchemes: {
        JWT: {
          type: "apiKey",
          in: "header",
          name: "Authorization",
          description: "Send as `Authorization: JWT <token>`.",
        },
        ApiToken: {
          type: "apiKey",
          in: "query",
          name: "token",
          description:
            "The API token of one of your clients, sent as `?token=<token>`. " +
            "Used by the events, measurements and readings endpoints.",
        },
      },
      responses: {
        Success: { description: "Successful response." },
        BadRequest: {
          description: "The request failed validation.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
        ServerError: {
          description: "Internal server error.",
          content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } },
        },
      },
      schemas: {
        Error: {
          type: "object",
          properties: {
            success: { type: "boolean", enum: [false] },
            message: { type: "string" },
            errors: { type: "object" },
          },
        },
      },
    },
    tags: [],
    paths: {},
  };

  const usedIds = new Set();
  const stats = { operations: 0, withParams: 0, withResponses: 0, skippedModules: [] };
  const tags = new Set();

  for (const entry of loadMountTable()) {
    if (EXCLUDED_ROUTE_MODULES.has(entry.route)) continue;
    let router;
    try {
      router = require(entry.route);
    } catch (error) {
      stats.skippedModules.push(`${entry.route}: ${error.message.split("\n")[0]}`);
      continue;
    }
    const layers = (router.stack || []).filter((l) => l.route);
    for (const layer of layers) {
      const routePaths = Array.isArray(layer.route.path)
        ? layer.route.path
        : [layer.route.path];
      for (const routePath of routePaths) {
        if (typeof routePath !== "string") continue;
        const fullPath = toOpenApiPath(`${BASE_PATH}${entry.path}${routePath}`);
        for (const method of Object.keys(layer.route.methods)) {
          if (method === "_all") continue;
          // router.route("/x").get(...).post(...) shares one stack; keep only
          // this method's handlers (and any registered for every method).
          const handlers = layer.route.stack
            .filter((h) => !h.method || h.method === method)
            .map((h) => h.handle);
          const { fields, pagination, rules, bodyRoot } = collectFields(handlers);
          const { id, controllerName } = operationIdFor(
            handlers,
            method,
            fullPath,
            usedIds,
            entry.name
          );
          const parameters = [];
          const seen = new Set();

          for (const p of [...fullPath.matchAll(/\{([^}]+)\}/g)].map((x) => x[1])) {
            const info = fields.find((f) => f.location === "params" && f.field === p);
            parameters.push({
              name: p,
              in: "path",
              required: true,
              schema: info ? info.schema : { type: "string" },
            });
            seen.add(`path:${p}`);
          }
          for (const f of fields.filter((x) => x.location === "query")) {
            if (!f.field || HIDDEN_FIELDS.has(f.field) || f.field.includes("*")) continue;
            if (seen.has(`query:${f.field}`)) continue;
            seen.add(`query:${f.field}`);
            parameters.push({
              name: f.field,
              in: "query",
              required: Boolean(f.required),
              schema: f.schema,
              ...(f.oneOfGroup
                ? {
                    description: `${f.schema.description ? f.schema.description + " " : ""}(provide at least one of: ${[...new Set(f.oneOfGroup)].join(", ")})`,
                  }
                : {}),
            });
          }
          if (pagination && method === "get") {
            // pagination() never rejects: it fills defaults and caps limit.
            const capNote = `Defaults to ${pagination.defaultLimit}; values above ${pagination.maxLimit} are capped at ${pagination.maxLimit}.`;
            for (const [name, schema, note] of [
              ["limit", { type: "integer", default: pagination.defaultLimit }, capNote],
              ["skip", { type: "integer", default: 0 }, null],
            ]) {
              const existing = parameters.find((x) => x.in === "query" && x.name === name);
              if (existing) {
                existing.schema = { ...existing.schema, default: schema.default };
                if (note) {
                  existing.schema.description = existing.schema.description
                    ? `${existing.schema.description}. ${note}`.replace(/\.\.\s/g, ". ")
                    : note;
                }
              } else {
                parameters.push({
                  name,
                  in: "query",
                  required: false,
                  schema: note ? { ...schema, description: note } : schema,
                });
                seen.add(`query:${name}`);
              }
            }
          }

          const operation = {
            tags: [entry.name],
            // Apidog's folder for the endpoint on import. Led by the service
            // name, because services share tag names within one project.
            "x-apidog-folder": `${SERVICE_NAME}/${entry.name}`,
            summary: controllerName
              ? `${humanize(entry.name)}: ${humanize(controllerName).toLowerCase()}`
              : `${method.toUpperCase()} ${fullPath}`,
            operationId: id,
            security: securityFor(fullPath),
            ...(rules.length ? { description: rules.join(" ") } : {}),
            ...(parameters.length ? { parameters } : {}),
            responses: {
              ...(analyzer.responsesFor(resolveDispatcher(handlers[handlers.length - 1])) || {
                200: { $ref: "#/components/responses/Success" },
              }),
              400: { $ref: "#/components/responses/BadRequest" },
              500: { $ref: "#/components/responses/ServerError" },
            },
          };
          const bodySchema = ["post", "put", "patch", "delete"].includes(method)
            ? buildBodySchema(fields.filter((f) => f.location === "body"), bodyRoot)
            : null;
          if (bodySchema) {
            operation.requestBody = {
              required: Boolean(
                bodySchema.type === "array" ||
                  (bodySchema.required && bodySchema.required.length) ||
                  bodySchema.anyOf ||
                  bodySchema.allOf
              ),
              content: { "application/json": { schema: bodySchema } },
            };
          }
          if (parameters.length || bodySchema) stats.withParams++;
          if (Object.keys(operation.responses).some((c) => /^2/.test(c) && operation.responses[c].content)) {
            stats.withResponses++;
          }

          spec.paths[fullPath] = spec.paths[fullPath] || {};
          if (!spec.paths[fullPath][method]) {
            spec.paths[fullPath][method] = operation;
            stats.operations++;
            tags.add(entry.name);
          }
        }
      }
    }
  }

  // OpenAPI 3.0 requires `items` on every array. Where the validators only
  // check "is an array" and say nothing about its elements, allow any value.
  const ensureArrayItems = (node) => {
    if (!node || typeof node !== "object") return;
    if (node.type === "array" && !node.items) node.items = {};
    Object.values(node).forEach(ensureArrayItems);
  };
  ensureArrayItems(spec.paths);

  Object.assign(spec.components.schemas, analyzer.componentSchemas());
  ensureArrayItems(spec.components.schemas);
  applyOverrides(spec);
  addRequestExamples(spec);

  spec.tags = [...tags].sort().map((name) => ({ name }));
  spec.paths = Object.fromEntries(
    Object.keys(spec.paths)
      .sort()
      .map((p) => [p, spec.paths[p]])
  );
  return { spec, stats };
}

/**
 * docs/openapi.overrides.json: { "<METHOD> <full path>": { ...operation patch } }.
 * Objects merge deeply, other values replace, and null removes a key. An override for an
 * operation that no longer exists fails generation so it can't go stale.
 */
function applyOverrides(spec) {
  if (!fs.existsSync(OVERRIDES)) return;
  const overrides = JSON.parse(fs.readFileSync(OVERRIDES, "utf8"));
  const merge = (target, patch) => {
    for (const [key, value] of Object.entries(patch)) {
      // Never let an override key reach an object's prototype.
      if (key === "__proto__" || key === "constructor" || key === "prototype") continue;
      if (value === null) {
        delete target[key];
      } else if (value && typeof value === "object" && !Array.isArray(value) &&
          target[key] && typeof target[key] === "object" && !Array.isArray(target[key])) {
        merge(target[key], value);
      } else {
        target[key] = value;
      }
    }
  };
  for (const [key, patch] of Object.entries(overrides)) {
    if (key.startsWith("$")) continue; // "$comment" and similar
    const [method, ...rest] = key.split(" ");
    const op = spec.paths[rest.join(" ")] && spec.paths[rest.join(" ")][method.toLowerCase()];
    if (!op) throw new Error(`openapi.overrides.json: no operation "${key}"`);
    merge(op, patch);
  }
}

// --- run ---------------------------------------------------------------------
async function main() {
  // Load route modules once (buildSpec re-requires them from cache, and
  // records any that fail) so lazy validators can be probed first.
  const routers = [];
  for (const entry of loadMountTable()) {
    if (EXCLUDED_ROUTE_MODULES.has(entry.route)) continue;
    try {
      routers.push({ route: entry.route, router: require(entry.route) });
    } catch (_) {
      /* reported by buildSpec */
    }
  }
  await probeAllLazyValidators(routers);

  const { createResponseAnalyzer } = require("./openapi-responses");
  const analyzer = createResponseAnalyzer({ serviceRoot: SERVICE_ROOT, envLists: ENV_LISTS });
  const { spec, stats } = buildSpec(analyzer);
  const output = JSON.stringify(spec, null, 2) + "\n";

  if (stats.skippedModules.length) {
    console.error("Route modules that could not be loaded:");
    stats.skippedModules.forEach((s) => console.error(`  - ${s}`));
    process.exit(1);
  }

  if (CHECK_MODE) {
    const current = fs.existsSync(OUTPUT) ? fs.readFileSync(OUTPUT, "utf8") : "";
    if (current !== output) {
      console.error(
        "docs/openapi.json is out of date. Run `npm run openapi:generate` and commit the result."
      );
      process.exit(1);
    }
    console.log(`docs/openapi.json is up to date (${stats.operations} operations).`);
    process.exit(0);
  }

  fs.writeFileSync(OUTPUT, output);
  console.log(
    `Wrote docs/openapi.json: ${stats.operations} operations, ` +
      `${Object.keys(spec.paths).length} paths, ${stats.withParams} with documented parameters or body, ` +
      `${stats.withResponses} with documented success responses.`
  );
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
