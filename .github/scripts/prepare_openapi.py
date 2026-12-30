#!/usr/bin/env python3
"""
Prepares the OpenAPI spec that a service's framework generates for the import
into the shared Apidog project. Used by .github/workflows/python-openapi.yml.

    prepare_openapi.py <service> <generated spec> <output> [--config <file>]

Many services share one Apidog project, so this:
 - keeps only the endpoints that the API gateway serves (`base_paths`);
 - gives every endpoint a folder, <service>/<feature>. The feature is the first
   part of the path after the base path, unless `folders` renames it;
 - puts the service's name in front of its schema names, because the import
   replaces schemas by name and services use the same ones ("Network");
 - states on each endpoint how to sign in, since Apidog ignores a spec-wide rule;
 - adds a made-up sample to every JSON request body that has none.

The config, src/<service>/openapi.config.json:
    base_paths  required, e.g. ["/api/v2/analytics"]
    folders     optional, {"<first part of the path>": "<feature>"}
    examples    optional, {"<schema name>" or "POST <path>": <fields>}. The fields
                are added to the generated sample, for rules it can't know about,
                such as "exactly one of sites and devices"

Standard library only, so that it runs without installing anything.
"""

import argparse
import json
import re
import sys

METHODS = ("get", "put", "post", "delete", "options", "head", "patch", "trace")
SCHEMA_REF = "#/components/schemas/"
SERVERS = [{"url": "https://api.airqo.net"}, {"url": "https://staging-api.airqo.net"}]
SECURITY_SCHEMES = {
    "JWT": {
        "type": "apiKey",
        "in": "header",
        "name": "Authorization",
        "description": "Send as `Authorization: JWT <token>`.",
    },
    "ApiToken": {
        "type": "apiKey",
        "in": "query",
        "name": "token",
        "description": "The API token of one of your clients, sent as `?token=<token>`.",
    },
}

# Samples are made up: no value may come from a real account, device or site.
OPTIONAL_FIELDS_SHOWN = 3
SAMPLE_ID = "64a1f0c2e4b0a1b2c3d4e5f6"
SAMPLE_BY_NAME = {
    "latitude": 0.34762,
    "longitude": 32.58253,
    "network": "airqo",
    "country": "Uganda",
    "city": "Kampala",
}
SAMPLE_BY_FORMAT = {
    "email": "jane.doe@example.com",
    "uri": "https://example.com",
    "uuid": "123e4567-e89b-42d3-a456-426614174000",
}


class PrepareError(Exception):
    """A problem that the service's maintainer has to fix."""


def operations(spec):
    """Yields (path, method, operation) for every endpoint."""
    for path, item in spec.get("paths", {}).items():
        for method in METHODS:
            if method in item:
                yield path, method, item[method]


def base_of(path, base_paths):
    """The longest base path that contains this path, or None."""
    matches = [b for b in base_paths if path == b or path.startswith(b + "/")]
    return max(matches, key=len, default=None)


def feature_of(path, base, folders):
    first = path[len(base) :].strip("/").split("/")[0]
    if not first or first.startswith("{"):
        first = "general"
    return folders.get(first, first)


def prefix_schemas(spec, service):
    """Renames every schema to <Service><Name>, and all references to it."""
    prefix = "".join(word.capitalize() for word in re.split(r"[-_]", service))
    schemas = spec.get("components", {}).get("schemas", {})
    renamed = {
        name: name if name.startswith(prefix) else prefix + name for name in schemas
    }
    if len(set(renamed.values())) != len(renamed):
        raise PrepareError(f"Two schemas have the same name after adding {prefix}.")

    def new_ref(value):
        if isinstance(value, str) and value.startswith(SCHEMA_REF):
            name = value[len(SCHEMA_REF) :]
            return SCHEMA_REF + renamed.get(name, name)
        return value

    def walk(node):
        if isinstance(node, list):
            for item in node:
                walk(item)
        elif isinstance(node, dict):
            if isinstance(node.get("$ref"), str):
                node["$ref"] = new_ref(node["$ref"])
            mapping = node.get("discriminator")
            if isinstance(mapping, dict) and isinstance(mapping.get("mapping"), dict):
                mapping["mapping"] = {
                    key: new_ref(value) for key, value in mapping["mapping"].items()
                }
            for value in node.values():
                walk(value)

    walk(spec)
    if schemas:
        spec["components"]["schemas"] = {
            renamed[name]: schema for name, schema in schemas.items()
        }
    return renamed


class Sampler:
    """Makes the smallest request body worth sending."""

    def __init__(self, schemas):
        self.schemas = schemas

    def resolve(self, schema):
        """Follows references, and picks the first usable of several options."""
        for _ in range(20):
            if "$ref" in schema:
                target = self.schemas.get(schema["$ref"].rsplit("/", 1)[-1], {})
                rest = {key: value for key, value in schema.items() if key != "$ref"}
                schema = {**target, **rest}
                continue
            options = schema.get("anyOf") or schema.get("oneOf")
            if options and "properties" not in schema:
                option = next((o for o in options if o.get("type") != "null"), {})
                rest = {k: v for k, v in schema.items() if k not in ("anyOf", "oneOf")}
                schema = {**rest, **option}
                continue
            if schema.get("allOf"):
                merged = {k: v for k, v in schema.items() if k != "allOf"}
                for part in schema["allOf"]:
                    part = self.resolve(part)
                    both = {**merged, **part}
                    both["properties"] = {
                        **merged.get("properties", {}),
                        **part.get("properties", {}),
                    }
                    both["required"] = [
                        *merged.get("required", []),
                        *part.get("required", []),
                    ]
                    merged = both
                if not merged["properties"]:
                    del merged["properties"]
                return merged
            return schema
        return {}

    def value(self, name, schema, depth=0):
        schema = self.resolve(schema)
        if schema.get("examples"):
            return schema["examples"][0]
        for key in ("example", "const", "default"):
            if schema.get(key) is not None:
                return schema[key]
        if schema.get("enum"):
            return schema["enum"][0]
        kind = schema.get("type")
        if isinstance(kind, list):
            kind = next((k for k in kind if k != "null"), None)
        if kind == "object" or "properties" in schema:
            return self.object(schema, depth)
        if kind == "array":
            singular = re.sub(r"ies$", "y", name)
            singular = re.sub(r"s$", "", singular)
            item = self.value(singular, schema.get("items") or {}, depth + 1)
            return [item] * max(1, schema.get("minItems", 1))
        if kind == "boolean":
            return False
        if kind in ("integer", "number"):
            if name in SAMPLE_BY_NAME:
                return SAMPLE_BY_NAME[name]
            low = schema.get("minimum", schema.get("exclusiveMinimum", 0) + 1)
            return min(max(1, low), schema.get("maximum", max(1, low)))
        return self.string(name, schema)

    def object(self, schema, depth):
        properties = schema.get("properties", {})
        names = [n for n in properties if n in schema.get("required", [])]
        if not names and depth == 0:
            names = list(properties)[:OPTIONAL_FIELDS_SHOWN]
        if depth > 5:
            return {}
        return {name: self.value(name, properties[name], depth + 1) for name in names}

    @staticmethod
    def string(name, schema):
        kind = schema.get("format", "")
        if kind in SAMPLE_BY_FORMAT:
            return SAMPLE_BY_FORMAT[kind]
        if kind.startswith("date") or re.search(r"(^|_)date($|_)|Date(Time)?$", name):
            date = "2026-01-31" if re.match(r"(end|to)", name, re.I) else "2026-01-01"
            return date if kind == "date" else f"{date}T00:00:00Z"
        if name in SAMPLE_BY_NAME:
            return SAMPLE_BY_NAME[name]
        if re.search(r"(^|_)id$|Id$", name):
            return SAMPLE_ID
        if re.search(r"email", name, re.I):
            return SAMPLE_BY_FORMAT["email"]
        if re.search(r"(url|website|link|image)$", name, re.I):
            return SAMPLE_BY_FORMAT["uri"]
        words = re.sub(r"([a-z])([A-Z])", r"\1 \2", name).replace("_", " ").lower()
        text = f"example {words}".strip().ljust(schema.get("minLength", 0), "x")
        return text[: schema.get("maxLength")]


def json_body(operation):
    return operation.get("requestBody", {}).get("content", {}).get("application/json")


def add_samples(spec, examples, renamed):
    """Adds a sample to every JSON body, except where the service has its own."""
    unused = set(examples)
    sampler = Sampler(spec.get("components", {}).get("schemas", {}))
    original = {new: old for old, new in renamed.items()}
    for path, method, operation in operations(spec):
        body = json_body(operation)
        if not body or not body.get("schema"):
            continue
        schema_name = body["schema"].get("$ref", "").rsplit("/", 1)[-1]
        if "example" not in body and not body.get("examples"):
            body["example"] = sampler.value("", body["schema"])
        for key in (original.get(schema_name), f"{method.upper()} {path}"):
            if key not in examples:
                continue
            unused.discard(key)
            body.pop("examples", None)
            sample, fields = body.get("example"), examples[key]
            both = isinstance(sample, dict) and isinstance(fields, dict)
            body["example"] = {**sample, **fields} if both else fields
    if unused:
        raise PrepareError(
            "openapi.config.json has examples that no JSON request body uses: "
            + ", ".join(sorted(unused))
        )


def prepare(spec, service, config):
    base_paths = [base.rstrip("/") for base in config.get("base_paths", [])]
    unknown = set(config) - {"base_paths", "folders", "examples"}
    if unknown:
        raise PrepareError(f"Unknown settings: {', '.join(sorted(unknown))}")
    if not base_paths:
        raise PrepareError("openapi.config.json needs base_paths.")

    spec["paths"] = {
        path: item
        for path, item in spec.get("paths", {}).items()
        if base_of(path, base_paths)
    }
    if not any(operations(spec)):
        raise PrepareError(f"No endpoint starts with {' or '.join(base_paths)}.")

    renamed = prefix_schemas(spec, service)
    for path, _, operation in operations(spec):
        feature = feature_of(
            path, base_of(path, base_paths), config.get("folders", {})
        )
        operation["x-apidog-folder"] = f"{service}/{feature}"
        operation["security"] = [{name: []} for name in SECURITY_SCHEMES]
    add_samples(spec, config.get("examples", {}), renamed)

    spec["servers"] = SERVERS
    spec.pop("security", None)
    spec.setdefault("components", {})["securitySchemes"] = SECURITY_SCHEMES
    return spec


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("service")
    parser.add_argument("source")
    parser.add_argument("output")
    parser.add_argument("--config")
    args = parser.parse_args()
    config_path = args.config or f"src/{args.service}/openapi.config.json"
    try:
        with open(config_path, encoding="utf-8") as file:
            config = json.load(file)
        with open(args.source, encoding="utf-8") as file:
            spec = prepare(json.load(file), args.service, config)
    except (OSError, ValueError, PrepareError) as error:
        print(f"::error::{args.service}: {error}")
        return 1
    with open(args.output, "w", encoding="utf-8") as file:
        json.dump(spec, file, indent=2, ensure_ascii=False)

    folders = {}
    for _, _, operation in operations(spec):
        folder = operation["x-apidog-folder"]
        folders[folder] = folders.get(folder, 0) + 1
    print(f"| {args.service} folder | Endpoints |\n|---|---|")
    for folder, count in sorted(folders.items()):
        print(f"| {folder} | {count} |")
    return 0


if __name__ == "__main__":
    sys.exit(main())
