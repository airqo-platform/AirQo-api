#!/usr/bin/env python3
"""
Writes the OpenAPI spec of a Flask service, which Flask can't do itself. Used as
the `generate` command of .github/workflows/python-openapi.yml:

    python ../../.github/scripts/flask_openapi.py app:app

Run it in the folder that holds the app. It takes the endpoints and their path
parameters from the app's routes, and the text from the docstrings of the views.
Flask doesn't know the query parameters and request bodies: describe those under
`operations` in openapi.config.json (see prepare_openapi.py).

Needs only what the service itself needs.
"""

import argparse
import importlib
import inspect
import json
import os
import re
import sys

SKIPPED_METHODS = {"HEAD", "OPTIONS"}
SCHEMAS = {
    "int": {"type": "integer"},
    "float": {"type": "number"},
    "uuid": {"type": "string", "format": "uuid"},
}
# <name>, <int:name> or <string(length=2):name>
VARIABLE = re.compile(r"<(?:(\w+)(?:\([^)]*\))?:)?(\w+)>")


def describe(view, endpoint):
    """The first paragraph of the docstring is the summary, the rest the text."""
    summary, _, description = (inspect.getdoc(view) or "").partition("\n\n")
    if not summary:
        summary = endpoint.rsplit(".", 1)[-1].replace("_", " ").capitalize()
    texts = {"summary": " ".join(summary.split()).rstrip(".")}
    if description.strip():
        texts["description"] = description.strip()
    return texts


def build(app, title):
    paths = {}
    used_ids = set()
    for rule in sorted(app.url_map.iter_rules(), key=lambda r: r.rule):
        if rule.endpoint == "static" or rule.endpoint.endswith(".static"):
            continue
        path = VARIABLE.sub(r"{\2}", rule.rule)
        parameters = [
            {
                "name": name,
                "in": "path",
                "required": True,
                "schema": dict(SCHEMAS.get(kind, {"type": "string"})),
            }
            for kind, name in VARIABLE.findall(rule.rule)
        ]
        for method in sorted(rule.methods - SKIPPED_METHODS):
            # Flask uses the first of two equal routes.
            if method.lower() in paths.get(path, {}):
                continue
            words = re.sub(r"\W+", "_", path).strip("_")
            base = operation_id = f"{method.lower()}_{words}"
            number = 2
            while operation_id in used_ids:  # Such as /a-b and /a_b.
                operation_id = f"{base}_{number}"
                number += 1
            used_ids.add(operation_id)
            operation = {
                **describe(app.view_functions[rule.endpoint], rule.endpoint),
                "operationId": operation_id,
                "responses": {"200": {"description": "Successful response"}},
            }
            if parameters:
                operation["parameters"] = parameters
            paths.setdefault(path, {})[method.lower()] = operation
    return {
        "openapi": "3.1.0",
        "info": {"title": title, "version": "1.0.0"},
        "paths": paths,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument("app", help="<module>:<variable>, such as app:app")
    parser.add_argument("--title", default="AirQo API")
    args = parser.parse_args()
    module, _, variable = args.app.partition(":")
    # As when the service runs: its own folder, not the folder of this script.
    sys.path[0] = os.getcwd()
    app = getattr(importlib.import_module(module), variable or "app")
    with open(os.environ["OPENAPI_RAW"], "w", encoding="utf-8") as file:
        json.dump(build(app, args.title), file, indent=2)


if __name__ == "__main__":
    main()
