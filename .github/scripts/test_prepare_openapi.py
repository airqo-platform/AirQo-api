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

    def test_offers_only_the_api_token_where_a_login_token_is_refused(self):
        paths = run({"token_only": ["/api/v2/beacon/devices"]})["paths"]
        item = paths["/api/v2/beacon/devices/{id}"]
        self.assertEqual(item["get"]["security"], [{"ApiToken": []}])
        self.assertEqual(item["post"]["security"], [{"ApiToken": []}])
        self.assertEqual(len(paths["/api/v2/beacon/{id}"]["get"]["security"]), 2)

    def test_asks_for_a_login_token_where_the_service_reads_the_header(self):
        spec = copy.deepcopy(SPEC)
        header = {"name": "authorization", "in": "header", "required": True}
        limit = {"name": "limit", "in": "query"}
        paths = spec["paths"]
        paths["/api/v2/beacon/{id}"]["get"]["parameters"] = [header, limit]
        paths["/api/v2/beacon/devices/{id}"]["parameters"].append(header)
        paths["/api/v2/beacon/"]["get"]["parameters"] = [{**header, "required": False}]
        paths = prepare(spec, "beacon-api", copy.deepcopy(CONFIG))["paths"]
        one, device = paths["/api/v2/beacon/{id}"], paths["/api/v2/beacon/devices/{id}"]
        self.assertEqual(one["get"]["parameters"], [limit])
        self.assertEqual(device["parameters"], [{"name": "id", "in": "path"}])
        for operation in (one["get"], device["get"], device["post"]):
            self.assertEqual(operation["security"], [{"JWT": []}])
        optional = paths["/api/v2/beacon/"]["get"]
        self.assertEqual(optional["parameters"], [])
        self.assertEqual(optional["security"], [{"JWT": []}, {"ApiToken": []}])

    def test_accepts_the_root_as_base_path(self):
        self.assertEqual(len(run({"base_paths": ["/"]})["paths"]), len(SPEC["paths"]))

    def test_renames_schemas_in_discriminators_and_nested_references(self):
        spec = copy.deepcopy(SPEC)
        spec["components"]["schemas"]["Any"] = {
            "discriminator": {
                "propertyName": "kind",
                "mapping": {"a": "Device", "b": REF + "Range", "c": "other.json"},
            },
            "properties": {"tags": {"$ref": REF + "Device/properties/tags"}},
        }
        schema = run(spec=spec)["components"]["schemas"]["BeaconApiAny"]
        self.assertEqual(
            schema["discriminator"]["mapping"],
            {"a": "BeaconApiDevice", "b": REF + "BeaconApiRange", "c": "other.json"},
        )
        self.assertEqual(
            schema["properties"]["tags"]["$ref"],
            REF + "BeaconApiDevice/properties/tags",
        )

    def test_samples_shared_request_bodies_separately(self):
        spec = copy.deepcopy(SPEC)
        spec["components"]["requestBodies"] = {
            "Shared": body({"$ref": REF + "Range"})["requestBody"]
        }
        paths = ["/api/v2/beacon/a", "/api/v2/beacon/b"]
        for path in paths:
            shared = {"$ref": "#/components/requestBodies/Shared"}
            spec["paths"][path] = {"post": {"requestBody": shared}}
        spec = run({"examples": {f"POST {paths[0]}": {"page": 1}}}, spec)
        self.assertEqual(list(sample(spec, paths[0])), ["startDate", "endDate", "page"])
        self.assertEqual(list(sample(spec, paths[1])), ["startDate", "endDate"])

    def test_stops_at_a_list_that_contains_itself(self):
        spec = copy.deepcopy(SPEC)
        spec["components"]["schemas"]["Tree"] = {
            "type": "array",
            "items": {"$ref": REF + "Tree"},
        }
        path = "/api/v2/beacon/tree"
        spec["paths"][path] = {"post": body({"$ref": REF + "Tree"})}
        self.assertIsInstance(sample(run(spec=spec), path), list)

    def test_adds_the_fields_of_the_config_to_named_examples(self):
        spec = copy.deepcopy(SPEC)
        path = "/api/v2/beacon/public/raw-data"
        named = {"day": {"summary": "A day", "value": {"own": 1}}}
        spec["paths"][path]["post"] = body({"$ref": REF + "Range"}, examples=named)
        content = run({"examples": {"Range": {"sites": ["a"]}}}, spec)["paths"][path]
        content = content["post"]["requestBody"]["content"]["application/json"]
        self.assertNotIn("example", content)
        self.assertEqual(
            content["examples"]["day"],
            {"summary": "A day", "value": {"own": 1, "sites": ["a"]}},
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

    def test_adds_what_the_config_says_about_an_endpoint(self):
        spec = copy.deepcopy(SPEC)
        path = "/api/v2/beacon/{id}"
        identifier = {"name": "id", "in": "path", "required": True}
        page = {"name": "page", "in": "query"}
        spec["paths"][path]["get"] = {
            "summary": "Generated",
            "parameters": [identifier, {**page, "description": "Generated"}],
            "responses": {"200": {"description": "Successful"}},
        }
        extra = {
            "summary": "Written",
            "parameters": [{**page, "description": "Written"}],
            "responses": {"404": {"description": "Not found"}},
        }
        sent = {"type": "object", "properties": {"name": {"type": "string"}}}
        config = {
            **copy.deepcopy(CONFIG),
            "operations": {f"GET {path}": extra, "GET /api/v2/beacon/": body(sent)},
        }
        paths = prepare(spec, "beacon-api", config)["paths"]
        result = paths[path]["get"]
        self.assertEqual(result["summary"], "Written")
        self.assertEqual(
            result["parameters"], [identifier, {**page, "description": "Written"}]
        )
        self.assertEqual(set(result["responses"]), {"200", "404"})
        added = paths["/api/v2/beacon/"]["get"]["requestBody"]["content"]
        self.assertEqual(
            added["application/json"]["example"], {"name": "example name"}
        )

    def test_keeps_other_shared_parameters(self):
        spec = copy.deepcopy(SPEC)
        ref = "#/components/parameters/"
        spec["components"]["parameters"] = {
            "Limit": {"name": "limit", "in": "query"},
            "Offset": {"name": "offset", "in": "query"},
        }
        limit, offset = {"$ref": ref + "Limit"}, {"$ref": ref + "Offset"}
        written = {"name": "limit", "in": "query", "description": "Written"}
        path = "/api/v2/beacon/{id}"
        for extra, expected in [
            ([offset], [limit, offset]),
            ([written], [written]),
        ]:
            changed = copy.deepcopy(spec)
            changed["paths"][path]["get"]["parameters"] = [limit]
            config = {
                **copy.deepcopy(CONFIG),
                "operations": {f"GET {path}": {"parameters": extra}},
            }
            result = prepare(changed, "beacon-api", config)["paths"][path]["get"]
            self.assertEqual(result["parameters"], expected)

    def test_adds_to_a_field_that_is_called_parameters(self):
        spec = copy.deepcopy(SPEC)
        path = "/api/v2/beacon/devices/{id}"

        def sent(field):
            return body({"type": "object", "properties": {"parameters": field}})

        spec["paths"][path]["post"] = sent({"type": "object"})
        extra = sent({"description": "Written"})
        config = {**copy.deepcopy(CONFIG), "operations": {f"POST {path}": extra}}
        post = prepare(spec, "beacon-api", config)["paths"][path]["post"]
        schema = post["requestBody"]["content"]["application/json"]["schema"]
        self.assertEqual(
            schema["properties"]["parameters"],
            {"type": "object", "description": "Written"},
        )

    def test_explains_what_is_wrong_with_the_config(self):
        for config, message in [
            ({"base_paths": []}, "base_paths"),
            ({"base_paths": ["/api/v9"]}, "No endpoint starts with"),
            ({"folder": {}}, "Unknown settings: folder"),
            ({"examples": {"Gone": {}}}, "no JSON request body uses: Gone"),
            ({"token_only": ["/api/v2/beacon/gone"]}, "unknown paths: .*/gone"),
            ({"operations": {"GET /gone": {}}}, "unknown endpoints: GET /gone"),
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
