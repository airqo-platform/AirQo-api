"""python3 -m unittest discover -s .github/scripts"""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace

from flask_openapi import build


def one_site():
    """
    Get one site.

    Query params:
        page: Optional.
    """


def add_site():
    pass


def rule(path, view, *methods):
    methods = {*methods, "OPTIONS", *(["HEAD"] if "GET" in methods else [])}
    return SimpleNamespace(rule=path, endpoint=view, methods=methods)


# Stands in for a Flask app, so that the tests need no installed packages.
APP = SimpleNamespace(
    url_map=SimpleNamespace(
        iter_rules=lambda: [
            rule("/static/<path:filename>", "static", "GET"),
            rule("/api/v2/spatial/sites", "sites.add_site", "POST"),
            rule("/api/v2/spatial/sites/<id>", "sites.one_site", "GET"),
            rule("/api/v2/spatial/<int:year>/<string(length=2):country>", "sites.one_site", "GET"),
        ]
    ),
    view_functions={"sites.one_site": one_site, "sites.add_site": add_site},
)


class FlaskOpenapiTest(unittest.TestCase):
    def setUp(self):
        self.paths = build(APP, "Spatial")["paths"]

    def test_lists_the_routes_without_static_files_and_automatic_methods(self):
        found = {(path, method) for path, item in self.paths.items() for method in item}
        self.assertEqual(
            found,
            {
                ("/api/v2/spatial/sites", "post"),
                ("/api/v2/spatial/sites/{id}", "get"),
                ("/api/v2/spatial/{year}/{country}", "get"),
            },
        )

    def test_describes_path_parameters(self):
        parameters = self.paths["/api/v2/spatial/{year}/{country}"]["get"]["parameters"]
        self.assertEqual([p["name"] for p in parameters], ["year", "country"])
        self.assertEqual(
            [p["schema"]["type"] for p in parameters], ["integer", "string"]
        )
        self.assertTrue(all(p["required"] and p["in"] == "path" for p in parameters))
        self.assertNotIn("parameters", self.paths["/api/v2/spatial/sites"]["post"])

    def test_takes_the_text_from_the_docstring_or_the_name(self):
        one = self.paths["/api/v2/spatial/sites/{id}"]["get"]
        self.assertEqual(one["summary"], "Get one site")
        self.assertEqual(one["description"], "Query params:\n    page: Optional.")
        self.assertEqual(self.paths["/api/v2/spatial/sites"]["post"]["summary"], "Add site")

    def test_gives_each_endpoint_its_own_operation_id(self):
        rules = [rule(path, "sites.one_site", "GET") for path in ("/a-b", "/a_b", "/a_b")]
        app = SimpleNamespace(
            url_map=SimpleNamespace(iter_rules=lambda: rules),
            view_functions=APP.view_functions,
        )
        paths = build(app, "Spatial")["paths"]
        ids = {path: item["get"]["operationId"] for path, item in paths.items()}
        self.assertEqual(ids, {"/a-b": "get_a_b", "/a_b": "get_a_b_2"})

    def test_command_loads_the_app_from_the_current_folder(self):
        with tempfile.TemporaryDirectory() as folder:
            with open(os.path.join(folder, "app.py"), "w", encoding="utf-8") as file:
                file.write(
                    "from types import SimpleNamespace as N\n"
                    "rule = N(rule='/a', endpoint='a', methods={'GET'})\n"
                    "web = N(url_map=N(iter_rules=lambda: [rule]), view_functions={'a': len})\n"
                )
            output = os.path.join(folder, "raw.json")
            script = os.path.join(os.path.dirname(__file__), "flask_openapi.py")
            subprocess.run(
                [sys.executable, os.path.abspath(script), "app:web"],
                cwd=folder,
                env={**os.environ, "OPENAPI_RAW": output},
                check=True,
            )
            with open(output, encoding="utf-8") as file:
                self.assertEqual(list(json.load(file)["paths"]), ["/a"])


if __name__ == "__main__":
    unittest.main()
