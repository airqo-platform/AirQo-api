/**
 * Response documentation for generate-openapi.js.
 *
 * Reads controller source (never runs it) to find what each route returns on
 * success: the JSON envelope keys (`{ success, message, meta, sites }`) and the
 * HTTP status. When the status comes from the util layer
 * (`res.status(result.status || httpStatus.OK)`), the util method's own
 * success returns are read too, so e.g. a 201 from a create util is found.
 *
 * Data keys that name a Mongoose model (`sites`, `created_photo`) reference a
 * schema built from that model's definition; anything else is left untyped.
 */
const fs = require("fs");
const path = require("path");
const httpStatus = require("http-status");

const espree = require("espree"); // devDependency

const MONGO_ID = { type: "string", pattern: "^[0-9a-fA-F]{24}$" };

// Locale-independent ordering, so every machine and CI produce the same file.
const byCodePoint = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Credential-like stored fields are never documented, even where an endpoint
// returns them (encrypted), so the docs don't advertise them.
// auth-service also hides login-security internals (known devices and their
// fingerprints) and `tenant`, which is never documented.
const SENSITIVE_FIELD = /^(readKey|writeKey|knownDevices|tenant)$|token|secret|password|auth_key|fingerprint/i;

// Security models (token flags, IP/ASN blocklists, request logs) are never
// described: their fields would reveal detection mechanisms such as the
// honeypot. Responses that return them stay untyped.
const SECURITY_MODEL = /Token|Blacklist|Blocked|Compromised|IPRequestLog|IPPrefix|RateLimit/;

const ENVELOPE_TYPES = {
  success: { type: "boolean" },
  message: { type: "string" },
  meta: { type: "object" },
  errors: { type: "object" },
  isCache: { type: "boolean" },
};

function createResponseAnalyzer({ serviceRoot, envLists }) {
  const parsed = new Map(); // file -> { source, ast, byText, topLevel }

  // --- parsing helpers --------------------------------------------------------
  const isFn = (n) =>
    n &&
    (n.type === "FunctionExpression" ||
      n.type === "ArrowFunctionExpression" ||
      n.type === "FunctionDeclaration");

  function walk(node, visit) {
    if (!node || typeof node.type !== "string") return;
    if (visit(node) === false) return;
    for (const key of Object.keys(node)) {
      if (key === "parent") continue;
      const value = node[key];
      if (Array.isArray(value)) value.forEach((v) => v && typeof v.type === "string" && walk(v, visit));
      else if (value && typeof value.type === "string") walk(value, visit);
    }
  }

  /** walk() that also passes the chain of ancestor nodes to `visit`. */
  function walkWithAncestors(node, visit, ancestors = []) {
    if (!node || typeof node.type !== "string") return;
    if (visit(node, ancestors) === false) return;
    const next = [...ancestors, node];
    for (const key of Object.keys(node)) {
      const value = node[key];
      if (Array.isArray(value)) value.forEach((v) => v && typeof v.type === "string" && walkWithAncestors(v, visit, next));
      else if (value && typeof value.type === "string") walkWithAncestors(value, visit, next);
    }
  }

  /** `x.success` / `x.success === true` -> true; `!x.success` / `=== false` -> false. */
  function successTest(test) {
    const isSuccessMember = (n) =>
      n && n.type === "MemberExpression" && (n.property.name || n.property.value) === "success";
    if (isSuccessMember(test)) return true;
    if (test.type === "UnaryExpression" && test.operator === "!" && isSuccessMember(test.argument)) return false;
    if (test.type === "BinaryExpression" && /^[!=]==?$/.test(test.operator)) {
      const [m, lit] = isSuccessMember(test.left) ? [test.left, test.right] : [test.right, test.left];
      if (isSuccessMember(m) && lit.type === "Literal" && typeof lit.value === "boolean") {
        return test.operator.startsWith("=") ? lit.value : !lit.value;
      }
    }
    return null;
  }

  /** Which side of an enclosing `if (result.success)` check `node` is on. */
  function successSide(node, ancestors) {
    const chain = [...ancestors, node];
    for (let i = chain.length - 2; i >= 0; i--) {
      const a = chain[i];
      if (a.type !== "IfStatement" && a.type !== "ConditionalExpression") continue;
      const positive = successTest(a.test);
      if (positive === null) continue;
      const child = chain[i + 1];
      if (child === a.consequent) return positive ? "success" : "failure";
      if (child === a.alternate) return positive ? "failure" : "success";
    }
    return null;
  }

  /** True when `node` sits on the failure side of an `if (result.success)` check. */
  function inFailureBranch(node, ancestors) {
    const chain = [...ancestors, node];
    for (let i = 0; i < chain.length - 1; i++) {
      const a = chain[i];
      if (a.type !== "IfStatement" && a.type !== "ConditionalExpression") continue;
      const positive = successTest(a.test);
      if (positive === null) continue;
      const child = chain[i + 1];
      const inConsequent = child === a.consequent;
      const inAlternate = child === a.alternate;
      if ((positive && inAlternate) || (!positive && inConsequent)) return true;
    }
    return false;
  }

  function parseFile(file) {
    if (parsed.has(file)) return parsed.get(file);
    let entry = null;
    try {
      const source = fs.readFileSync(file, "utf8");
      const ast = espree.parse(source, { ecmaVersion: 2021, range: true });
      const byText = new Map(); // exact function source -> node
      const topLevel = new Map(); // name -> function node (file scope)
      const properties = new Map(); // object key -> function node (first wins)
      const requires = new Map(); // identifier -> required module path
      walk(ast, (n) => {
        if (n.type === "Property" && isFn(n.value)) {
          const name = n.key.name || n.key.value;
          if (!properties.has(name)) properties.set(name, n.value);
          byText.set(source.slice(n.value.range[0], n.value.range[1]), n.value);
          if (n.method) byText.set(source.slice(n.range[0], n.range[1]), n.value);
        } else if (isFn(n)) {
          byText.set(source.slice(n.range[0], n.range[1]), n);
        }
      });
      for (const stmt of ast.body) {
        if (stmt.type === "FunctionDeclaration" && stmt.id) topLevel.set(stmt.id.name, stmt);
        if (stmt.type === "VariableDeclaration") {
          for (const d of stmt.declarations) {
            if (d.id.type !== "Identifier" || !d.init) continue;
            if (isFn(d.init)) topLevel.set(d.id.name, d.init);
            if (
              d.init.type === "CallExpression" &&
              d.init.callee.name === "require" &&
              d.init.arguments[0] &&
              typeof d.init.arguments[0].value === "string"
            ) {
              requires.set(d.id.name, d.init.arguments[0].value);
            }
          }
        }
      }
      entry = { file, source, ast, byText, topLevel, properties, requires };
    } catch (_) {
      entry = null;
    }
    parsed.set(file, entry);
    return entry;
  }

  const controllerFiles = () => {
    const dir = path.join(serviceRoot, "controllers");
    return fs
      .readdirSync(dir)
      .filter((f) => f.endsWith(".js"))
      .map((f) => path.join(dir, f));
  };

  function resolveModule(request) {
    try {
      return require.resolve(request, { paths: [serviceRoot] });
    } catch (_) {
      return null;
    }
  }

  /** Finds the controller function node for a route's final handler. */
  function locate(fn) {
    const text = Function.prototype.toString.call(fn);
    for (const file of controllerFiles()) {
      const entry = parseFile(file);
      if (entry && entry.byText.has(text)) return { entry, node: entry.byText.get(text) };
    }
    return null;
  }

  // --- status expressions -----------------------------------------------------
  /** Variable declarations visible in a function body, by name. */
  function declarations(fnNode) {
    const decls = new Map();
    walk(fnNode.body, (n) => {
      if (n.type === "VariableDeclarator" && n.id.type === "Identifier" && n.init) {
        if (!decls.has(n.id.name)) decls.set(n.id.name, n.init);
      }
      if (n.type === "AssignmentExpression" && n.left.type === "Identifier") {
        if (!decls.has(n.left.name)) decls.set(n.left.name, n.right);
      }
    });
    return decls;
  }

  const unwrapAwait = (n) => (n && n.type === "AwaitExpression" ? n.argument : n);

  /**
   * Status expression -> { codes, fallback, utilish, fromUtil }.
   *  - codes: statuses set directly (201, httpStatus.CREATED)
   *  - utilish: the status comes from a util result (`result.status`)
   *  - fromUtil: the util calls that produced that result, when resolvable
   *  - fallback: codes used only when the util sets no status
   *    (`result.status || httpStatus.OK`)
   */
  function statusOf(expr, ctx, seen = new Set()) {
    const out = { codes: new Set(), fallback: new Set(), utilish: false, fromUtil: [] };
    const add = (o) => {
      o.codes.forEach((c) => out.codes.add(c));
      o.fallback.forEach((c) => out.fallback.add(c));
      out.utilish = out.utilish || o.utilish;
      out.fromUtil.push(...o.fromUtil);
    };
    const pair = (first, second) => {
      const a = statusOf(first, ctx, seen);
      const b = statusOf(second, ctx, seen);
      if (a.utilish && !b.utilish) {
        add({ ...a, codes: a.codes, fallback: new Set([...a.fallback, ...b.codes, ...b.fallback]) });
      } else if (b.utilish && !a.utilish) {
        add({ ...b, codes: b.codes, fallback: new Set([...b.fallback, ...a.codes, ...a.fallback]) });
      } else {
        add(a);
        add(b);
      }
    };
    if (!expr) return out;
    switch (expr.type) {
      case "Literal":
        if (typeof expr.value === "number") out.codes.add(expr.value);
        break;
      case "MemberExpression": {
        const obj = expr.object;
        const prop = expr.property.name || expr.property.value;
        if (obj.type === "Identifier" && /^httpStatus$/i.test(obj.name)) {
          if (typeof httpStatus[prop] === "number") out.codes.add(httpStatus[prop]);
        } else if (prop === "status" && obj.type === "Identifier") {
          out.utilish = true;
          const call = utilCall(ctx.decls.get(obj.name), ctx);
          if (call) out.fromUtil.push(call);
        }
        break;
      }
      case "Identifier":
        if (!seen.has(expr.name) && ctx.decls.has(expr.name)) {
          seen.add(expr.name);
          add(statusOf(ctx.decls.get(expr.name), ctx, seen));
        }
        break;
      case "ConditionalExpression":
        pair(expr.consequent, expr.alternate);
        break;
      case "LogicalExpression":
        pair(expr.left, expr.right);
        break;
      case "BinaryExpression": // result.status !== undefined ? ... (test side)
        break;
      default:
        break;
    }
    return out;
  }

  /** `someUtil.method(...)` where someUtil is required from a local module. */
  function utilCall(expr, ctx) {
    let call = unwrapAwait(expr);
    // A helper parameter bound to a util reference at the call site:
    // handleDeployment(req, res, next, createActivityUtil.deploy)
    if (call && call.type === "CallExpression" && call.callee.type === "Identifier" && ctx.params) {
      const bound = ctx.params.get(call.callee.name);
      if (bound && bound.node.type === "MemberExpression") {
        return utilRef(bound.node, bound.ctx);
      }
    }
    if (!call || call.type !== "CallExpression" || call.callee.type !== "MemberExpression") return null;
    return utilRef(call.callee, ctx);
  }

  /** `someUtil.method` -> { entry, method } when someUtil is a local module. */
  function utilRef(member, ctx) {
    const objName = member.object.name;
    const method = member.property.name;
    const request = objName && ctx.entry.requires.get(objName);
    if (!request || !method) return null;
    const file = resolveModule(request);
    if (!file || file.includes(`${path.sep}node_modules${path.sep}`)) return null;
    const entry = parseFile(file);
    return entry ? { entry, method } : null;
  }

  /** Success statuses a util method returns (`{ success: true, status }`). */
  function utilStatuses({ entry, method }, depth = 0) {
    const fnNode = entry.properties.get(method) || entry.topLevel.get(method);
    if (!fnNode) return { codes: new Set(), withoutStatus: true };
    const ctx = { entry, decls: declarations(fnNode) };
    const codes = new Set();
    const keys = new Set();
    let withoutStatus = false;
    walk(fnNode.body, (n) => {
      if (n !== fnNode.body && isFn(n)) return false; // skip nested callbacks
      if (n.type !== "ReturnStatement" || !n.argument) return;
      // return await createActivity._deployStatic(request, next): same-file
      // delegation, followed a few levels.
      const delegated = unwrapAwait(n.argument);
      if (
        depth < 3 &&
        delegated.type === "CallExpression" &&
        delegated.callee.type === "MemberExpression" &&
        !delegated.callee.computed &&
        (delegated.callee.object.type === "ThisExpression" ||
          (delegated.callee.object.type === "Identifier" &&
            !entry.requires.has(delegated.callee.object.name)))
      ) {
        const name = delegated.callee.property.name;
        if (name !== method && (entry.properties.has(name) || entry.topLevel.has(name))) {
          const inner = utilStatuses({ entry, method: name }, depth + 1);
          inner.codes.forEach((c) => codes.add(c));
          inner.keys.forEach((k) => keys.add(k));
          if (inner.withoutStatus && inner.codes.size === 0) withoutStatus = true;
        }
        return;
      }
      if (n.argument.type !== "ObjectExpression") return;
      const props = n.argument.properties.filter((p) => p.type === "Property");
      const success = props.find((p) => (p.key.name || p.key.value) === "success");
      if (!success || success.value.type !== "Literal" || success.value.value !== true) return;
      props.forEach((p) => keys.add(p.key.name || p.key.value));
      const status = props.find((p) => (p.key.name || p.key.value) === "status");
      if (!status) {
        withoutStatus = true;
        return;
      }
      statusOf(status.value, ctx).codes.forEach((c) => codes.add(c));
    });
    // `status` sets the HTTP status; callers that echo the whole object add it back.
    keys.delete("status");
    return { codes, keys, withoutStatus: withoutStatus || codes.size === 0 };
  }

  /** Final 2xx codes for a status spec. */
  function finalCodes(spec) {
    const is2xx = (c) => c >= 200 && c < 300;
    const codes = new Set([...spec.codes].filter(is2xx));
    if (spec.utilish) {
      let useFallback = spec.fromUtil.length === 0;
      for (const call of spec.fromUtil) {
        const u = utilStatuses(call);
        u.codes.forEach((c) => is2xx(c) && codes.add(c));
        if (u.withoutStatus) useFallback = true;
      }
      if (useFallback) {
        const fallback = [...spec.fallback].filter(is2xx);
        (fallback.length ? fallback : [200]).forEach((c) => codes.add(c));
      }
    }
    if (!codes.size) codes.add(200);
    return codes;
  }

  // --- response discovery -----------------------------------------------------
  /**
   * Returns [{ codes:Set, keys:[name], dataKeys:[name] }] for the success
   * responses of a controller function (following same-file helpers once).
   */
  function successResponses(entry, fnNode, depth = 0, params = null) {
    const ctx = { entry, decls: declarations(fnNode), params };
    const found = [];
    walkWithAncestors(fnNode.body, (n, ancestors) => {
      if (n.type !== "CallExpression") return;
      const callee = n.callee;
      // Calls on the failure side of `if (result.success)` are error paths.
      if (inFailureBranch(n, ancestors)) return;

      // res.status(X).json({ success: true, ... })  /  res.json({...})
      if (callee.type === "MemberExpression" && callee.property.name === "json" && n.arguments[0]) {
        // .json({...}) or .json(response) where `const response = {...}`
        // (plus any later `response.extra = ...` assignments).
        let objectNode = n.arguments[0];
        let extraKeys = [];
        if (objectNode.type === "Identifier") {
          const name = objectNode.name;
          objectNode = ctx.decls.get(name);
          // `let result = {}` reassigned later (e.g. per switch case): combine
          // every object literal assigned to it.
          const literals = [];
          if (objectNode && objectNode.type === "ObjectExpression") literals.push(objectNode);
          walk(fnNode.body, (m) => {
            if (
              m.type === "AssignmentExpression" &&
              m.left.type === "Identifier" &&
              m.left.name === name &&
              m.right.type === "ObjectExpression"
            ) {
              literals.push(m.right);
            }
          });
          if (literals.length > 1) {
            objectNode = {
              type: "ObjectExpression",
              properties: literals.flatMap((l) => l.properties),
            };
          }
          walk(fnNode.body, (m) => {
            if (
              m.type === "AssignmentExpression" &&
              m.left.type === "MemberExpression" &&
              m.left.object.type === "Identifier" &&
              m.left.object.name === name &&
              !m.left.computed
            ) {
              extraKeys.push(m.left.property.name);
            }
          });
        }
        if (objectNode && objectNode.type !== "ObjectExpression") {
          // res.json(result) where result = await someUtil.method(...): the
          // util's own success object is sent as-is.
          const call = utilCall(objectNode, ctx);
          if (!call) return;
          const u = utilStatuses(call);
          if (!u.keys.size) return;
          const target = callee.object;
          let spec = { codes: new Set([200]), fallback: new Set(), utilish: false, fromUtil: [] };
          if (target.type === "CallExpression" && target.callee.property && target.callee.property.name === "status") {
            spec = statusOf(target.arguments[0], ctx);
          }
          const sent = new Set(u.keys);
          sent.add("status"); // the whole object, status included, is echoed
          found.push({ codes: finalCodes(spec), keys: [...sent] });
          return;
        }
        if (!objectNode) return;
        const props = objectNode.properties.filter((p) => p.type === "Property" && !p.computed);
        const success = props.find((p) => (p.key.name || p.key.value) === "success");
        const keys = [...props.map((p) => p.key.name || p.key.value), ...extraKeys].filter(Boolean);
        let spec = { codes: new Set([200]), fallback: new Set(), utilish: false, fromUtil: [] };
        const target = callee.object;
        if (
          target.type === "CallExpression" &&
          target.callee.type === "MemberExpression" &&
          target.callee.property.name === "status"
        ) {
          spec = statusOf(target.arguments[0], ctx);
        }
        if (!keys.length) return; // nothing known about the body
        if (success) {
          if (!props.some((p) => (p.key.name || p.key.value) === "success" &&
              p.value.type === "Literal" && p.value.value === true)) return;
        } else {
          // No `success` flag (e.g. login's flat user object): it is a success
          // response if its status is a literal 2xx, or if it sits inside the
          // success branch of an `if (result.success)` check.
          const literal2xx =
            !spec.utilish && spec.codes.size > 0 && [...spec.codes].every((c) => c >= 200 && c < 300);
          if (!literal2xx && successSide(n, ancestors) !== "success") return;
        }
        found.push({ codes: finalCodes(spec), keys });
        return;
      }

      // handleResponse({ res, result, key: "sites" }) — shared helper shape:
      // { success, message, [meta], [key]: data } with result.status || 200.
      if (callee.type === "Identifier" && /^(handleResponse|sendResponse)$/.test(callee.name)) {
        const arg = n.arguments.find((a) => a.type === "ObjectExpression");
        let key = "data";
        let resultNode = null;
        if (arg) {
          const prop = (name) =>
            arg.properties.find((p) => p.type === "Property" && (p.key.name || p.key.value) === name);
          const keyProp = prop("key");
          if (keyProp && keyProp.value.type === "Literal") key = keyProp.value.value;
          resultNode = prop("result") && prop("result").value;
        } else if (n.arguments.length >= 2) {
          // sendResponse(res, result, "monitor")
          resultNode = n.arguments[1];
          if (n.arguments[2] && n.arguments[2].type === "Literal") key = n.arguments[2].value;
        } else {
          return;
        }
        const resultProp = resultNode ? { value: resultNode } : null;
        const spec = { codes: new Set(), fallback: new Set([200]), utilish: true, fromUtil: [] };
        if (resultProp && resultProp.value.type === "Identifier") {
          const call = utilCall(ctx.decls.get(resultProp.value.name), ctx);
          if (call) spec.fromUtil.push(call);
        }
        found.push({ codes: finalCodes(spec), keys: ["success", "message", "meta", key] });
        return;
      }

      // Same-file helper (listSitesByStatus(req, res, ...)): follow once.
      if (depth < 1 && callee.type === "Identifier" && entry.topLevel.has(callee.name)) {
        const helper = entry.topLevel.get(callee.name);
        if (helper !== fnNode) {
          const params = new Map();
          helper.params.forEach((p, i) => {
            if (p.type === "Identifier" && n.arguments[i]) params.set(p.name, { node: n.arguments[i], ctx });
          });
          found.push(...successResponses(entry, helper, depth + 1, params));
        }
      }
    });
    return found;
  }

  // --- model schemas ----------------------------------------------------------
  const modelNames = fs
    .readdirSync(path.join(serviceRoot, "models"))
    .filter((f) => f.endsWith(".js"))
    .map((f) => f.replace(/\.js$/, ""));
  const modelSchemas = new Map(); // name -> JSON schema | null

  const envValueSets = [...envLists]
    .filter((list) => list.length)
    .map((list) => JSON.stringify([...list].map(String).sort()));

  function pathSchema(st, depth) {
    const desc = {};
    switch (st.instance) {
      case "String":
        desc.type = "string";
        if (Array.isArray(st.enumValues) && st.enumValues.length) {
          const values = [...new Set(st.enumValues.filter((v) => v !== null).map(String))];
          const key = JSON.stringify([...values].sort());
          // Enums fed from deployment config are not published.
          if (values.length && !envValueSets.includes(key)) desc.enum = values;
        }
        break;
      case "Number":
      case "Decimal128":
        desc.type = "number";
        break;
      case "Date":
        desc.type = "string";
        desc.format = "date-time";
        break;
      case "Boolean":
        desc.type = "boolean";
        break;
      case "ObjectID":
      case "ObjectId":
        Object.assign(desc, MONGO_ID);
        break;
      case "Array": {
        desc.type = "array";
        if (st.schema && depth < 3) desc.items = mongooseToJson(st.schema, depth + 1);
        else if (st.caster && st.caster.instance) desc.items = pathSchema(st.caster, depth + 1);
        else desc.items = {};
        break;
      }
      case "Embedded":
      case "SubdocumentPath":
        Object.assign(desc, depth < 3 ? mongooseToJson(st.schema, depth + 1) : { type: "object" });
        break;
      default:
        desc.type = "object"; // Mixed, Map and anything unusual
        break;
    }
    return desc;
  }

  function mongooseToJson(schema, depth = 0) {
    const root = { type: "object", properties: {} };
    const paths = Object.keys(schema.paths).sort();
    for (const p of paths) {
      const st = schema.paths[p];
      if (p === "__v" || (st.options && st.options.select === false)) continue;
      const parts = p.split(".");
      if (parts.some((part) => SENSITIVE_FIELD.test(part))) continue;
      let node = root;
      parts.forEach((part, i) => {
        if (i === parts.length - 1) {
          node.properties[part] = pathSchema(st, depth);
        } else {
          node.properties[part] = node.properties[part] || { type: "object", properties: {} };
          node = node.properties[part];
          if (!node.properties) node.properties = {};
        }
      });
    }
    return root;
  }

  function modelSchema(name) {
    if (modelSchemas.has(name)) return modelSchemas.get(name);
    if (SECURITY_MODEL.test(name)) {
      modelSchemas.set(name, null);
      return null;
    }
    let schema = null;
    try {
      const exported = require(path.join(serviceRoot, "models", name));
      const model = typeof exported === "function" ? exported("airqo") : null;
      if (model && model.schema && model.schema.paths) {
        schema = mongooseToJson(model.schema);
        schema.description =
          `Fields stored for a ${humanizeModel(name)}. List and summary endpoints may ` +
          "return a subset of these, and some add computed fields.";
      }
    } catch (_) {
      schema = null;
    }
    modelSchemas.set(name, schema);
    return schema;
  }

  const humanizeModel = (name) =>
    name.replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();

  /** `sites` -> {model:"Site", many:true}; `created_photo` -> Photo. */
  function modelForKey(key) {
    const base = String(key)
      .replace(/^(created|updated|deleted|removed|new|recalled|deployed)_?/i, "")
      .replace(/_/g, "")
      .toLowerCase();
    const candidates = [
      { name: base, many: false },
      { name: base.replace(/ies$/, "y"), many: true },
      { name: base.replace(/s$/, ""), many: true },
    ];
    for (const c of candidates) {
      if (!c.name) continue;
      const model = modelNames.find((m) => m.toLowerCase() === c.name);
      if (model && (c.many ? c.name !== base : true)) return { model, many: c.many };
    }
    return null;
  }

  // --- public API -------------------------------------------------------------
  /**
   * Responses for one route handler, as an OpenAPI `responses` fragment for
   * the success codes, plus the component schemas they reference.
   */
  function responsesFor(handler) {
    const located = locate(handler);
    if (!located) return null;
    const found = successResponses(located.entry, located.node);
    if (!found.length) return null;

    const byCode = new Map(); // code -> Map(key -> schema)
    for (const r of found) {
      for (const code of r.codes) {
        if (!byCode.has(code)) byCode.set(code, new Map());
        const props = byCode.get(code);
        for (const key of r.keys) {
          if (props.has(key)) continue;
          if (ENVELOPE_TYPES[key]) {
            props.set(key, ENVELOPE_TYPES[key]);
            continue;
          }
          const mapped = modelForKey(key);
          if (mapped && modelSchema(mapped.model)) {
            const ref = { $ref: `#/components/schemas/${mapped.model}` };
            props.set(key, mapped.many ? { type: "array", items: ref } : ref);
          } else {
            props.set(key, {});
          }
        }
      }
    }
    const responses = {};
    for (const code of [...byCode.keys()].sort()) {
      const props = Object.fromEntries(
        [...byCode.get(code).entries()].sort(([a], [b]) => byCodePoint(a, b))
      );
      if (code === 204) {
        responses[code] = { description: "No Content." }; // a 204 has no body
        continue;
      }
      responses[code] = {
        description: httpStatus[code] ? `${httpStatus[code]}.` : "Success.",
        content: {
          "application/json": {
            schema: { type: "object", properties: props },
          },
        },
      };
    }
    return responses;
  }

  /** Component schemas for every model referenced so far. */
  function componentSchemas() {
    return Object.fromEntries(
      [...modelSchemas.entries()]
        .filter(([, s]) => s)
        .sort(([a], [b]) => byCodePoint(a, b))
    );
  }

  return { responsesFor, componentSchemas };
}

module.exports = { createResponseAnalyzer };
