import ast
from pathlib import Path

import pytest

from airqo_etl_utils.catalog import PIPELINES
from airqo_etl_utils.destinations import EVENTS_ENDPOINT

WORKFLOWS = Path(__file__).parent.parent.parent
SEND = "send_to_destination"
# A task calls the shared send functions of these modules with its target, through the class that each module holds.
SENDING_MODULES = {
    "airqo_etl_utils/datautils/sending.py": "DataUtils",
    "airqo_etl_utils/meta_data_utils.py": "MetaDataUtils",
}


def _last_name(node: ast.AST) -> str:
    """Give the last name of an expression such as ``Config.DEVICES_TOPIC`` or ``DataType.RAW``."""
    return ast.unparse(node).split(".")[-1]


def _functions(module: str) -> list:
    tree = ast.parse((WORKFLOWS / module).read_text())
    return [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)]


def _calls(function: ast.FunctionDef, senders: set) -> list:
    """Give the calls of ``senders`` in the body of a function, without the calls of the functions that it holds."""
    inner = {
        id(node)
        for nested in ast.walk(function)
        if isinstance(nested, ast.FunctionDef) and nested is not function
        for node in ast.walk(nested)
    }
    return [
        node
        for node in ast.walk(function)
        if isinstance(node, ast.Call)
        and ast.unparse(node.func) in senders
        and id(node) not in inner
    ]


def _keyword(call: ast.Call, name: str) -> ast.AST:
    return next(keyword.value for keyword in call.keywords if keyword.arg == name)


def _shared_sends() -> dict:
    """Give, for each shared send function, the destination and the target that its own body sends to.

    The target is ``table`` for the table that the formatting step looks up, ``EVENTS_ENDPOINT`` for the events endpoint, or the name of the parameter that carries the target.
    """
    functions = {
        f"{holder}.{function.name}": function
        for module, holder in SENDING_MODULES.items()
        for function in _functions(module)
    }
    shared = {}
    for name, function in functions.items():
        for call in _calls(function, {SEND}):
            shared[name] = (
                _last_name(call.args[0]).lower(),
                _last_name(_keyword(call, "target")),
            )
    for name, function in functions.items():
        for call in _calls(function, set(shared)):
            shared.setdefault(name, shared[ast.unparse(call.func)])
    return shared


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


def _looked_up_setting(call: ast.Call, lookup: dict) -> str:
    """Give the setting of the table that a call with a kind of data, a category and a frequency looks up, by the rule of ``DataUtils._get_table``."""
    names = [_last_name(argument) for argument in call.args[1:]]
    named = {keyword.arg: _last_name(keyword.value) for keyword in call.keywords}
    datatype, category, frequency = names[0], names[1], names[2]
    if datatype == "EXTRAS":
        network = named.get("device_network") or names[3]
        extra_type = named.get("extra_type") or names[4]
        return lookup[(datatype, network, extra_type)]
    return lookup[(datatype, category, frequency)]


def _target_of(
    call: ast.Call, function: ast.FunctionDef, lookup: dict, shared: dict
) -> tuple:
    """Give the destination and the target of one send call inside a task."""
    sender = ast.unparse(call.func)
    if sender in shared:
        destination, target = shared[sender]
        formatting = call
    else:
        destination = _last_name(call.args[0]).lower()
        target = _last_name(_keyword(call, "target"))
        formatting = next(
            (
                node.value
                for node in ast.walk(function)
                if isinstance(node, ast.Assign)
                and "format_data_for_bigquery" in ast.unparse(node.value)
            ),
            None,
        )

    if target == "table":
        return destination, _looked_up_setting(formatting, lookup)
    if target == "EVENTS_ENDPOINT":
        return destination, EVENTS_ENDPOINT
    if sender in shared:
        return destination, _last_name(_keyword(call, target))
    return destination, target


def _targets_in_code(module: str, lookup: dict, shared: dict) -> set:
    """Give each destination and target that the tasks of one file send to."""
    senders = {SEND, *shared}
    return {
        _target_of(call, function, lookup, shared)
        for function in _functions(module)
        for call in _calls(function, senders)
    }


def _files_that_send(shared: dict) -> set:
    # The destinations package defines the send function, and the tests call it with stand-ins.
    files = [
        file
        for folder in ("dags", "airqo_etl_utils")
        for file in (WORKFLOWS / folder).rglob("*.py")
        if not {"tests", "destinations"} & set(file.relative_to(WORKFLOWS).parts)
    ]
    senders = {SEND, *shared}
    sending = set()
    for file in files:
        module = str(file.relative_to(WORKFLOWS))
        if module not in SENDING_MODULES and any(
            _calls(function, senders) for function in _functions(module)
        ):
            sending.add(module)
    return sending


@pytest.mark.parametrize("name", sorted(PIPELINES))
def test_pipeline_entry_lists_the_targets_that_its_tasks_send_to(name):
    """Fails when a task sends to a target that its catalog entry leaves out, or when the entry lists a target that no task sends to."""
    entry = PIPELINES[name]
    lookup = _table_lookup()
    shared = _shared_sends()

    in_code = set()
    for module in entry.modules:
        in_code |= _targets_in_code(module, lookup, shared)

    in_catalog = {
        (destination.type, destination.target)
        for destination in entry.destinations
        if not destination.direct
    }
    assert in_code == in_catalog


def test_every_file_that_sends_to_a_destination_belongs_to_one_pipeline():
    """Fails when a file sends to a destination and no catalog entry names the file, or when two entries name it."""
    named = [module for entry in PIPELINES.values() for module in entry.modules]

    assert sorted(named) == sorted(_files_that_send(_shared_sends()))
