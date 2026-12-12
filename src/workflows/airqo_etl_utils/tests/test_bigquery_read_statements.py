import hashlib
import re
from unittest.mock import patch

import pytest
from google.api_core import exceptions as google_api_exceptions

from airqo_etl_utils.airqo_utils import AirQoDataUtils
from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import (
    DataType,
    DeviceCategory,
    DeviceNetwork,
    Frequency,
    MetaDataType,
)
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.date import DateUtils
from airqo_etl_utils import ml_utils
from airqo_etl_utils.ml_utils import ForecastModelTrainer
from airqo_etl_utils.schemas import tables
from airqo_etl_utils.tests.test_bigquery_write_calls import _task
from airqo_etl_utils.tests.test_events_posts import _dag_bag
from airqo_etl_utils.tests.test_task_windows import RUN_TIME, Clock

RUN = RUN_TIME
# Each time range has its own length, so a read that takes the length of another read sends another start date.
SCOPES = {
    "HOURLY_FORECAST_PREDICTION_JOB_SCOPE": "1",
    "DAILY_FORECAST_PREDICTION_JOB_SCOPE": "2",
    "HOURLY_FORECAST_TRAINING_JOB_SCOPE": "3",
    "DAILY_FORECAST_TRAINING_JOB_SCOPE": "4",
    "SATELLITE_TRAINING_SCOPE": "5",
    "SITE_FORECAST_TRAINING_JOB_SCOPE_MONTHS": "6",
}
START, END = "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"
HOURLY_TABLE = "project.averaged_data.hourly_device_measurements"
RAW_TABLE = "project.raw_data.device_measurements"
BASELINE_TABLE = "project.metadata.device_computed_metadata"


def _only_workflow_task(dag_file: str, task_id: str):
    (dag,) = _dag_bag(dag_file).dags.values()
    return dag.get_task(task_id).python_callable


def _extract(datatype, frequency, **kwargs):
    return DataUtils.extract_data_from_bigquery(
        datatype,
        start_date_time=START,
        end_date_time=END,
        frequency=frequency,
        device_category=DeviceCategory.GENERAL,
        **kwargs,
    )


# Each read is called as its workflow calls it, with the arguments that the workflow passes.
READS = {
    "hourly forecast, prediction": lambda: _task(
        "forecast_prediction_jobs.py",
        "AirQo-forecasting-job",
        "get_historical_data_for_hourly_forecasts",
    )(),
    "daily forecast, prediction": lambda: _task(
        "forecast_prediction_jobs.py",
        "AirQo-forecasting-job",
        "get_historical_data_for_daily_forecasts",
    )(),
    "hourly forecast, training": lambda: _task(
        "forecast_training_jobs.py",
        "AirQo-forecast-models-training-job",
        "fetch_training_data_for_hourly_forecast_model",
    )(),
    "daily forecast, training": lambda: _task(
        "forecast_training_jobs.py",
        "AirQo-forecast-models-training-job",
        "fetch_training_data_for_daily_forecast_model",
    )(),
    "satellite readings, training": lambda: _only_workflow_task(
        "satellite_training.py", "fetch_historical_satellite_data"
    )(),
    "ground monitors, satellite training": lambda: _only_workflow_task(
        "satellite_training.py", "fetch_historical_ground_monitor_data"
    )(),
    "raw readings, fault detection": lambda: _only_workflow_task(
        "fault_detection_job.py", "fetch_raw_data"
    )(),
    "site daily forecast, prediction": lambda: (
        ForecastModelTrainer.fetch_site_daily_prediction_data_for_run(RUN)
    ),
    "site hourly forecast, prediction": lambda: (
        ForecastModelTrainer.fetch_site_hourly_prediction_data_for_run(RUN)
    ),
    "site forecast, training": ForecastModelTrainer.fetch_site_forecast_training_data,
    "measurements of a time range": lambda: _extract(DataType.AVERAGED, Frequency.HOURLY),
    "measurements averaged by the query": lambda: _extract(
        DataType.RAW, Frequency.RAW, dynamic_query=True
    ),
    "measurements of one network and of named devices": lambda: _extract(
        DataType.AVERAGED,
        Frequency.HOURLY,
        device_network=DeviceNetwork.AIRQO,
        data_filter={"device_id": ["aq_g5_01"]},
    ),
    "raw measurements for the hourly resampling": lambda: (
        AirQoDataUtils.extract_data_from_bigquery(
            DataType.RAW, START, END, Frequency.HOURLY
        )
    ),
    "hourly measurements without a calibrated value": lambda: (
        AirQoDataUtils.extract_uncalibrated_data(START, END)
    ),
    "device hours without calibrated data": lambda: (
        AirQoDataUtils.extract_devices_missing_calibrated_data(RUN)
    ),
    "most recent computed metadata of each device": lambda: (
        DataUtils.extract_most_recent_metadata_record(
            MetaDataType.DEVICES,
            "device_id",
            "next_offset_date",
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5", "pm10"]},
        )
    ),
}

# The fingerprint of the query that each read sends, and the outcome of the read when the query fails.
EXPECTED = {
    "hourly forecast, prediction": ("22ceb7d6ca8e9969", "returns no rows", "returns no rows"),
    "daily forecast, prediction": ("76cbe5ff8bcc5d4b", "returns no rows", "returns no rows"),
    "hourly forecast, training": ("f49f6b17ad484ac7", "returns no rows", "returns no rows"),
    "daily forecast, training": ("e3bd5eaf7c48273c", "returns no rows", "returns no rows"),
    "satellite readings, training": ("912968fae7d00017", "returns no rows", "returns no rows"),
    "ground monitors, satellite training": ("aab2e216db36332f", "returns no rows", "returns no rows"),
    "raw readings, fault detection": ("898be9fabc654ee0", "raises Exception", "raises Exception"),
    "site daily forecast, prediction": ("3693197fbeeca435", "returns no rows", "returns no rows"),
    "site hourly forecast, prediction": ("c2376f3beeefe751", "raises ValueError", "raises ValueError"),
    "site forecast, training": ("ea590683c6057b9a", "raises ValueError", "raises ServiceUnavailable"),
    "measurements of a time range": ("09af99b1e62665be", "returns no rows", "returns no rows"),
    "measurements averaged by the query": ("a62c0e4d8bc01c93", "returns no rows", "returns no rows"),
    "measurements of one network and of named devices": ("140d0bc19b8ef2e8", "returns no rows", "returns no rows"),
    "raw measurements for the hourly resampling": ("08007f488221f71c", "returns no rows", "returns no rows"),
    "hourly measurements without a calibrated value": ("ff20e33c6d5780ec", "returns no rows", "returns no rows"),
    "device hours without calibrated data": ("1a143c75d1d87019", "returns no rows", "returns no rows"),
    "most recent computed metadata of each device": ("5bce531947a96d77", "returns no rows", "raises ServiceUnavailable"),
}


# A listed column is a name, or one function of a name with its own name.
LISTED_COLUMN = r"(?:[\w.]+\([^()]*\) AS \w+|[\w.]+)"


def _in_order(columns: re.Match) -> str:
    """Give a list that holds a function of a column in order of the alphabet, and every other list as it is."""
    if "(" not in columns.group():
        return columns.group()
    return ", ".join(sorted(re.findall(LISTED_COLUMN, columns.group())))


def _normalized(statement: str) -> str:
    """Give a query without its comment lines, with each run of white space as one space, and with the two lists that the code builds from a set in order of the alphabet: the averaged columns, and the plain columns between SELECT and FROM."""
    lines = [
        line for line in statement.splitlines() if not line.strip().startswith("--")
    ]
    averaged_in_order = re.sub(
        rf"{LISTED_COLUMN}(?:\s*,\s*{LISTED_COLUMN})+",
        _in_order,
        " ".join(" ".join(lines).split()),
    )
    return re.sub(
        r"(?<=SELECT )\w+(?:, \w+)+(?= FROM)",
        lambda columns: ", ".join(sorted(columns.group().split(", "))),
        averaged_in_order,
    )


def _fingerprint(statement: str) -> str:
    return hashlib.sha256(_normalized(statement).encode()).hexdigest()[:16]


def _outcome(read) -> str:
    try:
        result = read()
    except Exception as error:
        return f"raises {type(error).__name__}"
    return "returns no rows" if result is None or len(result) == 0 else "returns rows"


@pytest.fixture
def reads(client_writes):
    """Give the tables of the reads their own names, each time range its own length and the clock a fixed time, on the client stand-in of the storage adapter."""
    date_before = DateUtils.date_before

    def date_before_the_run(current_date, *scope, **named_scope):
        return date_before(RUN, *scope, **named_scope)

    with patch.object(
        DateUtils, "date_before", side_effect=date_before_the_run
    ), patch.object(ml_utils, "datetime", Clock), patch.multiple(
        configuration, **SCOPES
    ), patch.dict(
        configuration.DataSource[DataType.AVERAGED][DeviceCategory.GENERAL],
        {Frequency.HOURLY: HOURLY_TABLE},
    ), patch.dict(
        configuration.DataSource[DataType.RAW][DeviceCategory.GENERAL],
        {Frequency.RAW: RAW_TABLE},
    ), patch.dict(
        configuration.MetaDataStore[MetaDataType.DATAQUALITYCHECKS],
        {MetaDataType.DEVICES: BASELINE_TABLE},
    ), patch.dict(
        configuration.TABLE_MODELS,
        {
            HOURLY_TABLE: tables.MeasurementsTable,
            RAW_TABLE: tables.RawMeasurementsTable,
            BASELINE_TABLE: tables.DeviceComputedMetadataTable,
        },
    ):
        yield client_writes


@pytest.mark.parametrize("name", READS)
def test_read_sends_its_query_and_keeps_its_outcome_on_a_failed_query(reads, name):
    """Fails when a read sends another query to BigQuery for the arguments of its workflow, sends more than one query, or ends in another way when the query fails."""
    without_rows = _outcome(READS[name])
    (statement,) = reads.statements
    reads.query_error = google_api_exceptions.ServiceUnavailable("unavailable")
    on_failure = _outcome(READS[name])

    assert (_fingerprint(statement), without_rows, on_failure) == EXPECTED[name], (
        _normalized(statement)
    )
