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

const path = require("path");
const fs = require("fs");

const SERVICE_ROOT = path.resolve(__dirname, "..");
process.chdir(SERVICE_ROOT);
require("module-alias/register");

const OUTPUT = path.join(SERVICE_ROOT, "docs", "openapi.json");
const BASE_PATH = "/api/v2/devices";
const CHECK_MODE = process.argv.includes("--check");

// Fields that must never appear in generated docs (tenant is optional and
// always defaults to "airqo").
const HIDDEN_FIELDS = new Set(["tenant"]);
// Decoy routes that exist only to catch scanners.
const EXCLUDED_ROUTE_MODULES = new Set(["@routes/v2/honeypot.routes"]);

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

function humanize(name) {
  if (!name) return undefined;
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function validatorName(item) {
  return (item.validator && item.validator.name) || "";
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
      case "isArray":
        schema.type = "array";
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
      case "isIn":
        if (Array.isArray(opts)) schema.enum = [...new Set(opts.map(String))];
        break;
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
  const description = context.stack
    .map((s) => (typeof s.message === "string" ? s.message : null))
    .filter((m) => m && !PRESENCE_MESSAGE.test(m) && !BARE_INVALID_MESSAGE.test(m))[0];
  const notes = [];
  if (description) notes.push(description);
  if (schema.__coordinate) {
    delete schema.__coordinate;
    notes.push("Decimal degrees; numeric strings are also accepted.");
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
function wholeRequestRules(context) {
  const rules = [];
  const req = { query: {}, body: {}, params: {}, headers: {} };
  for (const item of context.stack) {
    if (item.negated || !item.constructor || item.constructor.name !== "CustomValidation") continue;
    try {
      const result = item.validator(undefined, { req, location: context.locations[0], path: "" });
      if (result && typeof result.then === "function") result.catch(() => {});
    } catch (error) {
      if (error && error.constructor === Error && error.message) rules.push(error.message);
    }
  }
  return rules;
}

/** Collects {location, field, required, schema} entries from a route's handlers. */
function collectFields(handlers) {
  const fields = [];
  let pagination = null;

  const rules = [];

  const fromChain = (chainFn, oneOfGroup) => {
    const context = chainFn.builder.build();
    if (context.fields.every((f) => f === "")) {
      rules.push(...wholeRequestRules(context));
      return;
    }
    const required = context.optional === false && !oneOfGroup;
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
      const atLeastOne = contexts.length > 1 && contexts.every((c) => c.optional === false);
      const group = atLeastOne ? contexts.flatMap((c) => c.fields) : null;
      for (const chain of flat) fromChain(chain, group || undefined);
      if (!atLeastOne) {
        // fromChain marks non-grouped chains as required when optional===false;
        // inside oneOf no single chain is ever mandatory.
        fields.slice(-contexts.reduce((n, c) => n + c.fields.length * c.locations.length, 0))
          .forEach((f) => (f.required = false));
      }
    } else if (fn.__openapiPagination) pagination = fn.__openapiPagination;
  }
  return { fields, pagination, rules: [...new Set(rules)] };
}

/** Builds a JSON schema object from dotted/wildcard body field names. */
function buildBodySchema(bodyFields) {
  const root = { type: "object", properties: {} };
  const requiredTop = new Set();
  const oneOfNotes = new Set();

  for (const { field, required, schema, oneOfGroup } of bodyFields) {
    if (!field || field === "*" || HIDDEN_FIELDS.has(field)) continue;
    if (oneOfGroup) {
      oneOfNotes.add(
        [...new Set(oneOfGroup)].filter((f) => !HIDDEN_FIELDS.has(f)).join(", ")
      );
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
          if (merged.type !== "object") delete merged.properties;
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
        if (existing.properties && merged.type === "object")
          merged.properties = existing.properties;
        if (existing.items && merged.type === "array")
          merged.items = existing.items;
        node.properties[part] = merged;
      } else {
        node.properties[part] = node.properties[part] || {
          type: "object",
          properties: {},
        };
      }
      if (i === 0 && last && required) requiredTop.add(part);
      node = last ? node : node.properties[part];
    });
  }
  if (requiredTop.size) root.required = [...requiredTop].sort();
  if (oneOfNotes.size) {
    root.description = [...oneOfNotes]
      .map((g) => `Provide at least one of: ${g}.`)
      .join(" ");
  }
  return Object.keys(root.properties).length ? root : null;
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
function probeLazyValidator(fn) {
  const recorded = [];
  const req = { [PROBE]: recorded, query: {}, body: {}, params: {}, headers: {} };
  const res = { status: () => res, json: () => res, send: () => res };
  const warn = console.warn;
  console.warn = () => {};
  return new Promise((resolve) => {
    const done = () => resolve(recorded);
    const timer = setTimeout(done, 2000);
    try {
      fn(req, res, () => {
        clearTimeout(timer);
        done();
      });
    } catch (_) {
      clearTimeout(timer);
      done();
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
  for (const router of routers) {
    for (const layer of (router.stack || []).filter((l) => l.route)) {
      for (const { handle } of layer.route.stack) {
        if (isLazyValidatorWrapper(handle) && !lazyValidators.has(handle)) {
          lazyValidators.set(handle, await probeLazyValidator(handle));
        }
      }
    }
  }
}

function buildSpec() {
  const pkg = require(path.join(SERVICE_ROOT, "package.json"));
  const spec = {
    openapi: "3.0.3",
    info: {
      title: "AirQo Device Registry API",
      version: pkg.version || "1.0.0",
      description:
        "Generated from the service's routes and request validators by " +
        "`npm run openapi:generate`. Do not edit by hand. Request parameters " +
        "and bodies reflect what the API validates; response bodies are not " +
        "described.",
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
      },
      responses: {
        Success: { description: "Successful response." },
        BadRequest: { description: "The request failed validation." },
        ServerError: { description: "Internal server error." },
      },
    },
    tags: [],
    paths: {},
  };

  const usedIds = new Set();
  const stats = { operations: 0, withParams: 0, skippedModules: [] };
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
        const handlers = layer.route.stack.map((h) => h.handle);
        const { fields, pagination, rules } = collectFields(handlers);

        for (const method of Object.keys(layer.route.methods)) {
          if (method === "_all") continue;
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
            for (const [name, schema] of [
              ["limit", { type: "integer", minimum: 1, maximum: pagination.maxLimit, default: pagination.defaultLimit }],
              ["skip", { type: "integer", minimum: 0, default: 0 }],
            ]) {
              if (!seen.has(`query:${name}`)) {
                parameters.push({ name, in: "query", required: false, schema });
                seen.add(`query:${name}`);
              }
            }
          }

          const operation = {
            tags: [entry.name],
            summary: controllerName
              ? `${humanize(entry.name)}: ${humanize(controllerName).toLowerCase()}`
              : `${method.toUpperCase()} ${fullPath}`,
            operationId: id,
            ...(rules.length ? { description: rules.join(" ") } : {}),
            ...(parameters.length ? { parameters } : {}),
            responses: {
              200: { $ref: "#/components/responses/Success" },
              400: { $ref: "#/components/responses/BadRequest" },
              500: { $ref: "#/components/responses/ServerError" },
            },
          };
          const bodySchema = ["post", "put", "patch", "delete"].includes(method)
            ? buildBodySchema(fields.filter((f) => f.location === "body"))
            : null;
          if (bodySchema) {
            operation.requestBody = {
              required: Boolean(bodySchema.required && bodySchema.required.length),
              content: { "application/json": { schema: bodySchema } },
            };
          }
          if (parameters.length || bodySchema) stats.withParams++;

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

  spec.tags = [...tags].sort().map((name) => ({ name }));
  spec.paths = Object.fromEntries(
    Object.keys(spec.paths)
      .sort()
      .map((p) => [p, spec.paths[p]])
  );
  return { spec, stats };
}

// --- run ---------------------------------------------------------------------
async function main() {
  // Load route modules once (buildSpec re-requires them from cache, and
  // records any that fail) so lazy validators can be probed first.
  const routers = [];
  for (const entry of loadMountTable()) {
    if (EXCLUDED_ROUTE_MODULES.has(entry.route)) continue;
    try {
      routers.push(require(entry.route));
    } catch (_) {
      /* reported by buildSpec */
    }
  }
  await probeAllLazyValidators(routers);

  const { spec, stats } = buildSpec();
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
      `${Object.keys(spec.paths).length} paths, ${stats.withParams} with documented parameters or body.`
  );
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
