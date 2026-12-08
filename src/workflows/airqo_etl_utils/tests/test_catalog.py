import ast
from pathlib import Path

import pytest

from airqo_etl_utils.catalog import PIPELINES
from airqo_etl_utils.destinations import EVENTS_ENDPOINT

WORKFLOWS = Path(__file__).parent.parent.parent
SEND = "send_to_destination"
# The shared send functions of the data utilities, which a task calls with its target.
SEND_TO_BIGQUERY = "DataUtils.send_to_bigquery"
SEND_TO_API = "DataUtils.send_to_api"
SEND_TO_API_ON_REQUEST = "DataUtils.send_to_api_on_request"
SEND_TO_MESSAGE_BROKER = "DataUtils.send_to_message_broker"
SEND_DEVICES_TO_MESSAGE_BROKER = "DataUtils.send_devices_to_message_broker"
SEND_FUNCTIONS = (
    SEND,
    SEND_TO_BIGQUERY,
    SEND_TO_API,
    SEND_TO_API_ON_REQUEST,
    SEND_TO_MESSAGE_BROKER,
    SEND_DEVICES_TO_MESSAGE_BROKER,
)
SENDING_MODULE = "airqo_etl_utils/datautils/sending.py"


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


def _keyword(call: ast.Call, name: str) -> ast.AST:
    return next(keyword.value for keyword in call.keywords if keyword.arg == name)


def _target_of(call: ast.Call, function: ast.FunctionDef, lookup: dict) -> tuple:
    """Give the destination and the target of one send call inside a task."""
    sender = ast.unparse(call.func)
    if sender == SEND_TO_BIGQUERY:
        return "bigquery", _looked_up_setting(call, lookup)
    if sender in (SEND_TO_API, SEND_TO_API_ON_REQUEST):
        return "airqo_api", EVENTS_ENDPOINT
    if sender in (SEND_TO_MESSAGE_BROKER, SEND_DEVICES_TO_MESSAGE_BROKER):
        return "kafka", _last_name(_keyword(call, "topic"))

    destination = _last_name(call.args[0]).lower()
    name = _last_name(_keyword(call, "target"))
    if name == "table":
        formatting = next(
            node.value
            for node in ast.walk(function)
            if isinstance(node, ast.Assign)
            and "format_data_for_bigquery" in ast.unparse(node.value)
        )
        name = _looked_up_setting(formatting, lookup)
    elif name == "EVENTS_ENDPOINT":
        name = EVENTS_ENDPOINT
    return destination, name


def _send_calls(function: ast.FunctionDef) -> list:
    """Give the send calls in the body of a function, without the calls of the functions that it holds."""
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
        and ast.unparse(node.func) in SEND_FUNCTIONS
        and id(node) not in inner
    ]


def _functions(module: str) -> list:
    tree = ast.parse((WORKFLOWS / module).read_text())
    return [node for node in ast.walk(tree) if isinstance(node, ast.FunctionDef)]


def _targets_in_code(module: str, lookup: dict) -> set:
    """Give each destination and target that the tasks of one file send to."""
    return {
        _target_of(call, function, lookup)
        for function in _functions(module)
        for call in _send_calls(function)
    }


def _files_that_send() -> set:
    files = [
        *(WORKFLOWS / "dags").glob("*.py"),
        *(WORKFLOWS / "airqo_etl_utils").glob("*.py"),
        *(WORKFLOWS / "airqo_etl_utils" / "datautils").glob("*.py"),
    ]
    sending = set()
    for file in files:
        module = str(file.relative_to(WORKFLOWS))
        if module != SENDING_MODULE and any(
            _send_calls(function) for function in _functions(module)
        ):
            sending.add(module)
    return sending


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


def test_each_shared_send_function_is_one_that_the_catalog_test_reads():
    """Fails when the data utilities gain a send function that the catalog test leaves unread, so that its targets escape the catalog."""
    shared = {
        f"DataUtils.{function.name}"
        for function in _functions(SENDING_MODULE)
        if _send_calls(function)
    }

    assert shared == set(SEND_FUNCTIONS) - {SEND}
