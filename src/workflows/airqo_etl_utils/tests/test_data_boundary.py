import ast
from pathlib import Path

WORKFLOWS = Path(__file__).parent.parent.parent

# The test looks for an import of one of these libraries, each of which reaches an outside system.
CLIENT_LIBRARIES = (
    "smtplib",
    "airflow.providers.slack",
    "google.cloud",
    "google.oauth2",
    "googleapiclient",
    "pymongo",
    "confluent_kafka",
    "requests",
    "urllib3",
    "tweepy",
    "firebase_admin",
    "mlflow",
    "great_expectations",
    "boto3",
    "azure",
    "cdsapi",
    "ee",
)
# The adapters use these modules of the package to reach an outside system.
SHARED_CLIENT_MODULES = ("data_api", "http_client", "message_broker_utils", "bigquery_api")
# The configuration builds these clients when it loads.
CONFIGURATION_CLIENTS = ("db", "client", "twitter_client", "twitter_auth")
ADAPTER_PACKAGES = {"sources", "storage", "tests"}

# The owner keeps these reads and writes outside the adapters.
KNOWN_EXCEPTIONS = {
    # Each shared client module holds the client of its own library.
    "airqo_etl_utils/config.py": {"pymongo", "tweepy", "urllib3"},
    "airqo_etl_utils/data_api.py": {"module:http_client", "urllib3"},
    "airqo_etl_utils/http_client.py": {"requests", "urllib3"},
    "airqo_etl_utils/message_broker_utils.py": {"confluent_kafka"},
    "airqo_etl_utils/utils/auth/headers.py": {"urllib3"},
    # The metadata operations of the AirQo API get their place in a later change.
    "airqo_etl_utils/airqo_utils.py": {"module:data_api"},
    "airqo_etl_utils/datautils/metadata.py": {"module:data_api"},
    "airqo_etl_utils/meta_data_utils.py": {"module:data_api"},
    "airqo_etl_utils/weather_data_utils.py": {"module:data_api"},
    # Great Expectations opens its own connection and stores its own results.
    "airqo_etl_utils/airqo_gx_metrics.py": {"great_expectations"},
    "airqo_etl_utils/airqo_gx_utils.py": {"google.cloud", "great_expectations"},
    # Twitter, Firebase, mail, Slack and the model tracking have no adapter.
    "airqo_etl_utils/airqo_tweets_utils.py": {"config:twitter_client", "module:data_api"},
    "airqo_etl_utils/app_notification_utils.py": {
        "firebase_admin",
        "module:data_api",
        "smtplib",
    },
    "airqo_etl_utils/workflows_custom_utils.py": {"airflow.providers.slack"},
    "airqo_etl_utils/ml_utils.py": {"mlflow"},
    "airqo_etl_utils/utils/machine_learning/mlflow_tracker.py": {"mlflow"},
}

# The move of each read and write behind an adapter removes its entry from this list.
WAITING_FOR_AN_ADAPTER = {
    "airqo_etl_utils/airqo_utils.py": {"module:bigquery_api"},
    "airqo_etl_utils/bigquery_api.py": {"google.cloud"},
    "airqo_etl_utils/data_warehouse_utils.py": {"module:bigquery_api"},
    "airqo_etl_utils/datautils/extract.py": {"module:bigquery_api"},
    "airqo_etl_utils/datautils/formatting.py": {
        "confluent_kafka",
        "module:bigquery_api",
        "module:message_broker_utils",
    },
    "airqo_etl_utils/datautils/metadata.py": {"module:bigquery_api"},
    "airqo_etl_utils/destinations/airqo_api_destination.py": {"module:data_api"},
    "airqo_etl_utils/destinations/kafka_destination.py": {"module:message_broker_utils"},
    "airqo_etl_utils/meta_data_utils.py": {"module:bigquery_api"},
    "airqo_etl_utils/ml_utils.py": {"config:db", "module:bigquery_api", "pymongo"},
    "airqo_etl_utils/purple_air_utils.py": {"module:bigquery_api"},
    "dags/data_summary.py": {"module:bigquery_api"},
    "dags/fault_detection_job.py": {"module:bigquery_api"},
    "dags/forecast_prediction_jobs.py": {"module:bigquery_api"},
    "dags/forecast_training_jobs.py": {"module:bigquery_api"},
    "dags/satellite_training.py": {"module:bigquery_api"},
}


def _client_imports(file: Path) -> set:
    """Give the client libraries, the shared client modules and the configuration clients that a module imports or names for the lazy loader, at any depth of its code."""
    found = set()
    for node in ast.walk(ast.parse(file.read_text())):
        if isinstance(node, ast.Import):
            modules, names, inside_package = [alias.name for alias in node.names], [], False
        elif isinstance(node, ast.ImportFrom):
            modules, names = [node.module or ""], [alias.name for alias in node.names]
            inside_package = node.level > 0
        elif isinstance(node, ast.Call) and getattr(node.func, "id", "") == "LazyAttr":
            # The lazy loader imports the module that a workflow file names as text.
            modules, names = [node.args[0].value], [node.args[1].value]
            inside_package = False
        else:
            continue
        for module in modules:
            inside = inside_package or module.startswith("airqo_etl_utils")
            found.update(
                library
                for library in CLIENT_LIBRARIES
                if module == library or module.startswith(library + ".")
            )
            last = module.split(".")[-1]
            if inside and last in SHARED_CLIENT_MODULES:
                found.add(f"module:{last}")
            if inside and last in ("", "airqo_etl_utils"):
                found.update(
                    f"module:{name}" for name in names if name in SHARED_CLIENT_MODULES
                )
            if inside and last == "config":
                found.update(
                    f"config:{name}" for name in names if name in CONFIGURATION_CLIENTS
                )
    return found


def _modules_outside_the_adapters() -> dict:
    files = [
        *(WORKFLOWS / "airqo_etl_utils").rglob("*.py"),
        *(WORKFLOWS / "dags").rglob("*.py"),
    ]
    found = {}
    for file in files:
        parts = file.relative_to(WORKFLOWS).parts
        if ADAPTER_PACKAGES & set(parts) or file.name == "example_usage.py":
            continue
        imports = _client_imports(file)
        if imports:
            found["/".join(parts)] = imports
    return found


def _allowed() -> dict:
    allowed = {module: set(imports) for module, imports in KNOWN_EXCEPTIONS.items()}
    for module, imports in WAITING_FOR_AN_ADAPTER.items():
        allowed.setdefault(module, set()).update(imports)
    return allowed


def test_only_the_adapters_and_the_listed_modules_reach_an_outside_system():
    """Fails when a module outside the source and storage adapters gains an import of a client library, of a shared client module or of a client of the configuration, or when a listed import is gone and its entry stays in the list."""
    assert _modules_outside_the_adapters() == _allowed()
