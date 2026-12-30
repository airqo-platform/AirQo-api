"""python3 -m unittest discover -s .github/scripts"""

import copy
import json
import os
import subprocess
import sys
import tempfile
import unittest

from prepare_openapi import PrepareError, prepare

REF = "#/components/schemas/"
CONFIG = {"base_paths": ["/api/v2/beacon", "/api/v2/beacon/public"]}


def body(schema, **extra):
    return {"requestBody": {"content": {"application/json": {"schema": schema, **extra}}}}


SPEC = {
    "openapi": "3.1.0",
    "security": [{"Old": []}],
    "paths": {
        "/health": {"get": {}},
        "/api/v2/beaconing": {"get": {}},
        "/api/v2/beacon/": {"get": {}},
        "/api/v2/beacon/{id}": {"get": {}},
        "/api/v2/beacon/devices/{id}": {
            "parameters": [{"name": "id", "in": "path"}],
            "get": {},
            "post": body({"$ref": REF + "Device"}),
        },
        "/api/v2/beacon/public/raw-data": {"post": body({"$ref": REF + "Range"})},
    },
    "components": {
        "securitySchemes": {"Old": {}},
        "schemas": {
            "Network": {"type": "string", "enum": ["airqo", "iqair"]},
            "Range": {
                "type": "object",
                "required": ["startDate", "endDate"],
                "properties": {
                    "startDate": {"type": "string", "format": "date-time"},
                    "endDate": {"type": "string", "format": "date-time"},
                    "sites": {"type": "array", "items": {"type": "string"}},
                },
            },
            "Device": {
                "type": "object",
                "required": ["network", "site_id", "count", "tags", "parent"],
                "properties": {
                    "network": {"$ref": REF + "Network"},
                    "site_id": {"anyOf": [{"type": "string"}, {"type": "null"}]},
                    "count": {"type": "integer", "minimum": 5},
                    "tags": {"type": "array", "items": {"type": "string"}, "minItems": 2},
                    "parent": {"$ref": REF + "Device"},
                    "optional": {"type": "string"},
                },
            },
        },
    },
}


def run(config=None, spec=SPEC, service="beacon-api"):
    return prepare(copy.deepcopy(spec), service, {**CONFIG, **(config or {})})


def sample(spec, path):
    content = spec["paths"][path]["post"]["requestBody"]["content"]
    return content["application/json"]["example"]


class PrepareTest(unittest.TestCase):
    def test_keeps_only_the_endpoints_under_a_base_path(self):
        self.assertEqual(
            sorted(run()["paths"]),
            [
                "/api/v2/beacon/",
                "/api/v2/beacon/devices/{id}",
                "/api/v2/beacon/public/raw-data",
                "/api/v2/beacon/{id}",
            ],
        )

    def test_gives_every_endpoint_a_folder_of_its_service(self):
        paths = run({"folders": {"raw-data": "downloads"}})["paths"]
        folders = {
            path: {op["x-apidog-folder"] for m, op in item.items() if m != "parameters"}
            for path, item in paths.items()
        }
        self.assertEqual(
            folders,
            {
                "/api/v2/beacon/": {"beacon-api/general"},
                "/api/v2/beacon/{id}": {"beacon-api/general"},
                "/api/v2/beacon/devices/{id}": {"beacon-api/devices"},
                "/api/v2/beacon/public/raw-data": {"beacon-api/downloads"},
            },
        )

    def test_puts_the_service_name_in_front_of_schemas_and_references(self):
        spec = run()
        self.assertEqual(
            sorted(spec["components"]["schemas"]),
            ["BeaconApiDevice", "BeaconApiNetwork", "BeaconApiRange"],
        )
        text = json.dumps(spec)
        self.assertIn(REF + "BeaconApiNetwork", text)
        self.assertNotIn(REF + "Network", text)

    def test_states_how_to_sign_in_on_every_endpoint(self):
        spec = run()
        self.assertNotIn("security", spec)
        self.assertEqual(sorted(spec["components"]["securitySchemes"]), ["ApiToken", "JWT"])
        self.assertEqual(
            spec["paths"]["/api/v2/beacon/{id}"]["get"]["security"],
            [{"JWT": []}, {"ApiToken": []}],
        )

    def test_makes_a_sample_from_the_required_fields(self):
        value = sample(run(), "/api/v2/beacon/devices/{id}")
        self.assertEqual(list(value), ["network", "site_id", "count", "tags", "parent"])
        self.assertEqual(value["network"], "airqo")
        self.assertEqual(value["site_id"], "64a1f0c2e4b0a1b2c3d4e5f6")
        self.assertEqual(value["count"], 5)
        self.assertEqual(len(value["tags"]), 2)
        dates = sample(run(), "/api/v2/beacon/public/raw-data")
        self.assertLess(dates["startDate"], dates["endDate"])

    def test_adds_the_fields_of_the_config_by_schema_and_by_endpoint(self):
        path = "/api/v2/beacon/public/raw-data"
        spec = run({"examples": {"Range": {"sites": ["a"]}, f"POST {path}": {"page": 1}}})
        self.assertEqual(
            list(sample(spec, path)), ["startDate", "endDate", "sites", "page"]
        )

    def test_keeps_the_sample_of_the_service(self):
        spec = copy.deepcopy(SPEC)
        path = "/api/v2/beacon/devices/{id}"
        spec["paths"][path]["post"] = body({"$ref": REF + "Device"}, example={"own": 1})
        self.assertEqual(sample(run(spec=spec), path), {"own": 1})

    def test_explains_what_is_wrong_with_the_config(self):
        for config, message in [
            ({"base_paths": []}, "base_paths"),
            ({"base_paths": ["/api/v9"]}, "No endpoint starts with"),
            ({"folder": {}}, "Unknown settings: folder"),
            ({"examples": {"Gone": {}}}, "no JSON request body uses: Gone"),
        ]:
            with self.assertRaisesRegex(PrepareError, message):
                run(config)

    def test_command_writes_the_file_or_fails(self):
        script = os.path.join(os.path.dirname(__file__), "prepare_openapi.py")
        with tempfile.TemporaryDirectory() as folder:
            files = [os.path.join(folder, n) for n in ("raw", "out", "config")]
            for file, content in ((files[0], SPEC), (files[2], CONFIG)):
                with open(file, "w", encoding="utf-8") as handle:
                    json.dump(content, handle)
            command = [sys.executable, script, "beacon-api", *files[:2], "--config"]
            done = subprocess.run([*command, files[2]], capture_output=True, text=True)
            self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
            self.assertIn("| beacon-api/devices | 2 |", done.stdout)
            with open(files[1], encoding="utf-8") as handle:
                self.assertEqual(len(json.load(handle)["paths"]), 4)
            missing = subprocess.run(
                [*command, files[2] + "x"], capture_output=True, text=True
            )
            self.assertEqual(missing.returncode, 1)
            self.assertIn("::error::beacon-api", missing.stdout)


if __name__ == "__main__":
    unittest.main()
