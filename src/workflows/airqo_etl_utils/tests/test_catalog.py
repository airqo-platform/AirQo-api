import ast
from pathlib import Path

import pytest

from airqo_etl_utils.catalog import PIPELINES
from airqo_etl_utils.destinations import EVENTS_ENDPOINT

WORKFLOWS = Path(__file__).parent.parent.parent
SEND = "send_to_destination"


def _last_name(node: ast.AST) -> str:
    """Give the last name of an expression such as ``Config.DEVICES_TOPIC`` or ``DataType.RAW``."""
    return ast.unparse(node).split(".")[-1]


def _table_lookup() -> dict:
    """Give the setting behind each combination of the table lookup, read from ``configuration.DataSource`` in the code."""
    config = ast.parse((WORKFLOWS / "airqo_etl_utils" / "config.py").read_text())
    lookup = next(
        node.value
        for node in ast.walk(config)
        if isinstance(node, ast.Assign)
        and getattr(node.targets[0], "id", None) == "DataSource"
    )
    settings = {}
    for datatype, groups in zip(lookup.keys, lookup.values):
        for group, leaves in zip(groups.keys, groups.values):
            for leaf, setting in zip(leaves.keys, leaves.values):
                key = (_last_name(datatype), _last_name(group), _last_name(leaf))
                settings[key] = _last_name(setting)
    return settings


def _looked_up_setting(function: ast.FunctionDef, lookup: dict) -> str:
    """Give the setting of the table that the formatting step of a task looks up, by the rule of ``DataUtils._get_table``."""
    call = next(
        node.value
        for node in ast.walk(function)
        if isinstance(node, ast.Assign)
        and "format_data_for_bigquery" in ast.unparse(node.value)
    )
    names = [_last_name(argument) for argument in call.args[1:]]
    named = {keyword.arg: _last_name(keyword.value) for keyword in call.keywords}
    datatype, category, frequency = names[0], names[1], names[2]
    if datatype == "EXTRAS":
        network = named.get("device_network") or names[3]
        extra_type = named.get("extra_type") or names[4]
        return lookup[(datatype, network, extra_type)]
    return lookup[(datatype, category, frequency)]


def _targets_in_code(module: str, lookup: dict) -> set:
    """Give each destination and target that the tasks of one file send to."""
    tree = ast.parse((WORKFLOWS / module).read_text())
    targets = set()
    functions = [
        node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)
    ]
    for function in functions:
        inner = {
            id(node)
            for nested in ast.walk(function)
            if isinstance(nested, ast.FunctionDef) and nested is not function
            for node in ast.walk(nested)
        }
        for node in ast.walk(function):
            if (
                isinstance(node, ast.Call)
                and getattr(node.func, "id", None) == SEND
                and id(node) not in inner
            ):
                destination = _last_name(node.args[0]).lower()
                target = next(
                    keyword.value for keyword in node.keywords if keyword.arg == "target"
                )
                name = _last_name(target)
                if name == "table":
                    name = _looked_up_setting(function, lookup)
                elif name == "EVENTS_ENDPOINT":
                    name = EVENTS_ENDPOINT
                targets.add((destination, name))
    return targets


def _files_that_send() -> set:
    files = [
        *(WORKFLOWS / "dags").glob("*.py"),
        *(WORKFLOWS / "airqo_etl_utils").glob("*.py"),
        *(WORKFLOWS / "airqo_etl_utils" / "datautils").glob("*.py"),
    ]
    return {
        str(file.relative_to(WORKFLOWS))
        for file in files
        if f"{SEND}(" in file.read_text()
    }


@pytest.mark.parametrize("name", sorted(PIPELINES))
def test_pipeline_entry_lists_the_targets_that_its_tasks_send_to(name):
    """Fails when a task sends to a target that its catalog entry leaves out, or when the entry lists a target that no task sends to."""
    entry = PIPELINES[name]
    lookup = _table_lookup()

    in_code = set()
    for module in entry.modules:
        in_code |= _targets_in_code(module, lookup)

    in_catalog = {
        (destination.type, destination.target)
        for destination in entry.destinations
        if not destination.direct
    }
    assert in_code == in_catalog


def test_every_file_that_sends_to_a_destination_belongs_to_one_pipeline():
    """Fails when a file sends to a destination and no catalog entry names the file, or when two entries name it."""
    named = [module for entry in PIPELINES.values() for module in entry.modules]

    assert sorted(named) == sorted(_files_that_send())
