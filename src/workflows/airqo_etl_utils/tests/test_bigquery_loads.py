from unittest.mock import MagicMock, patch

import pandas as pd
import pytest
from google.api_core import exceptions as google_api_exceptions

from airqo_etl_utils import bigquery_api
from airqo_etl_utils.config import configuration
from airqo_etl_utils.purple_air_utils import PurpleDataUtils
from airqo_etl_utils.storage import BigQueryAdapter
from airqo_etl_utils.storage.registry import _STORAGE_REGISTRY, register_storage
from airqo_etl_utils.tests.test_events_posts import _dag_bag

RAW_TABLE = "project.raw_data.device_measurements"

COLUMNS_WITHOUT_A_READING = [
    "no2",
    "atmospheric_pressure",
    "temperature",
    "humidity",
    "tvoc",
    "co2",
    "hcho",
    "intaketemperature",
    "intakehumidity",
    "wind_speed",
    "altitude",
    "satellites",
    "hdop",
    "battery",
]

NASA_WORKFLOWS = ["Nasa-Historical-Raw-Data", "Nasa-Realtime-Raw-Data"]


def _purpleair_readings() -> pd.DataFrame:
    """Give two readings of one NASA device in the shape that the PurpleAir extraction and its processing build."""
    extracted = pd.DataFrame(
        {
            "time_stamp": ["2026-07-01T00:00:00Z", "2026-07-01T00:02:00Z"],
            "humidity": [45, 46],
            "humidity_a": [44, 45],
            "humidity_b": [46, 47],
            "temperature": [78, 79],
            "temperature_a": [77, 78],
            "temperature_b": [79, 80],
            "pressure": [884.5123456, 884.6123456],
            "pressure_a": [884.4, 884.5],
            "pressure_b": [884.6, 884.7],
            "pm1.0_atm": [5.5123456, 6.5123456],
            "pm1.0_atm_a": [5.0, 6.0],
            "pm1.0_atm_b": [6.0, 7.0],
            "pm2.5_atm": [10.5123456, 11.5123456],
            "pm2.5_atm_a": [10.0, 11.0],
            "pm2.5_atm_b": [11.0, 12.0],
            "pm10.0_atm": [20.5123456, 21.5123456],
            "pm10.0_atm_a": [20.0, 21.0],
            "pm10.0_atm_b": [21.0, 22.0],
            "voc": [1.5123456, 1.6123456],
            "voc_a": [1.4, 1.5],
            "voc_b": [1.6, 1.7],
            "device_number": [67890, 67890],
            "device_id": ["nasa_02", "nasa_02"],
            "latitude": [0.3476112, 0.3476112],
            "longitude": [32.5825201, 32.5825201],
        }
    )
    return PurpleDataUtils.process_data(extracted)


@pytest.fixture
def bigquery_client():
    """Give the BigQuery client of the storage adapter as a stand-in, with the raw table under its own name."""
    client = MagicMock()
    with patch.object(
        configuration, "BIGQUERY_RAW_EVENTS_TABLE", RAW_TABLE
    ), patch.dict(
        configuration.SCHEMA_FILE_MAPPING, {RAW_TABLE: "raw_measurements.json"}
    ), patch.object(
        bigquery_api.bigquery, "Client", return_value=client
    ):
        register_storage(
            "bigquery",
            BigQueryAdapter(
                client=client, schema_mapping=configuration.SCHEMA_FILE_MAPPING
            ),
        )
        yield client
        _STORAGE_REGISTRY.clear()


def _send_to_bigquery(dag_id: str):
    return (
        _dag_bag("nasa_measurements.py")
        .dags[dag_id]
        .get_task("send_to_bigquery")
        .python_callable
    )


@pytest.mark.parametrize("dag_id", NASA_WORKFLOWS)
def test_nasa_workflow_appends_its_readings_to_the_raw_table(bigquery_client, dag_id):
    """Fails when a NASA workflow loads another table, another write mode, or other columns, types or values than the raw table takes."""
    _send_to_bigquery(dag_id)(_purpleair_readings())

    bigquery_client.load_table_from_dataframe.assert_called_once()
    loaded, table = bigquery_client.load_table_from_dataframe.call_args.args
    job_config = bigquery_client.load_table_from_dataframe.call_args.kwargs[
        "job_config"
    ]
    assert table == RAW_TABLE
    assert job_config.to_api_repr() == {"load": {"writeDisposition": "WRITE_APPEND"}}

    expected = pd.DataFrame(
        {
            "tenant": [None, None],
            "network": ["nasa", "nasa"],
            "device_category": [None, None],
            "timestamp": pd.to_datetime(
                ["2026-07-01T00:00:00Z", "2026-07-01T00:02:00Z"]
            ),
            "site_id": [None, None],
            "device_number": [67890, 67890],
            "device_id": ["nasa_02", "nasa_02"],
            "latitude": [0.3476112, 0.3476112],
            "longitude": [32.5825201, 32.5825201],
            "pm2_5": [10.5123456, 11.5123456],
            "s1_pm2_5": [10.0, 11.0],
            "s2_pm2_5": [11.0, 12.0],
            "pm10": [20.5123456, 21.5123456],
            "s1_pm10": [20.0, 21.0],
            "s2_pm10": [21.0, 22.0],
            "pm1": [5.5123456, 6.5123456],
            "s1_pm1": [5.0, 6.0],
            "s2_pm1": [6.0, 7.0],
            "pressure": [884.5123456, 884.6123456],
            "s1_pressure": [884.4, 884.5],
            "s2_pressure": [884.6, 884.7],
            "voc": [1.5123456, 1.6123456],
            "s1_voc": [1.4, 1.5],
            "s2_voc": [1.6, 1.7],
            "device_temperature": [78, 79],
            "device_humidity": [45, 46],
            **{column: [float("nan")] * 2 for column in COLUMNS_WITHOUT_A_READING},
        }
    )
    # The load job matches columns by name, so the order of the columns is free.
    pd.testing.assert_frame_equal(
        loaded, expected, check_like=True, check_exact=True
    )


@pytest.mark.parametrize("dag_id", NASA_WORKFLOWS)
def test_nasa_workflow_without_readings_loads_nothing(bigquery_client, dag_id):
    """Fails when a NASA run without readings fails its task or starts a load."""
    _send_to_bigquery(dag_id)(PurpleDataUtils.process_data(pd.DataFrame()))

    bigquery_client.load_table_from_dataframe.assert_not_called()


@pytest.mark.parametrize("dag_id", NASA_WORKFLOWS)
def test_nasa_workflow_fails_its_task_when_the_load_fails(bigquery_client, dag_id):
    """Fails when a failed load to the raw table leaves the NASA task a success, or when the load is attempted a second time."""
    bigquery_client.load_table_from_dataframe.side_effect = (
        google_api_exceptions.ServiceUnavailable("unavailable")
    )

    with pytest.raises(google_api_exceptions.GoogleAPIError):
        _send_to_bigquery(dag_id)(_purpleair_readings())
    bigquery_client.load_table_from_dataframe.assert_called_once()
