from unittest.mock import patch

import pandas as pd
import pytest
from google.api_core import exceptions as google_api_exceptions

from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import DataType, DeviceCategory, Frequency
from airqo_etl_utils.tests.test_events_posts import _dag_bag

CONSOLIDATED_TABLE = "project.consolidated_data.hourly_device_measurements"

TEXT_COLUMNS = {
    "tenant": "airqo",
    "network": "airqo",
    "site_id": "site_01",
    "site_name": "Makerere",
    "site_description": "Makerere University",
    "device_id": "aq_g5_01",
    "device_category": "lowcost",
    "country": "Uganda",
    "region": "Central",
    "district": "Kampala",
    "city": "Kampala",
    "county": "Kawempe",
    "sub_county": "Kawempe",
    "parish": "Makerere",
}

NUMBER_COLUMNS = [
    "site_latitude",
    "site_longitude",
    "site_altitude",
    "device_latitude",
    "device_longitude",
    "device_battery",
    "device_altitude",
    "device_temperature",
    "device_humidity",
    "pm2_5",
    "s1_pm2_5",
    "s2_pm2_5",
    "pm2_5_raw_value",
    "pm2_5_calibrated_value",
    "pm10",
    "s1_pm10",
    "s2_pm10",
    "pm10_raw_value",
    "pm10_calibrated_value",
    "no2",
    "no2_raw_value",
    "no2_calibrated_value",
    "pm1",
    "pm1_raw_value",
    "pm1_calibrated_value",
    "temperature",
    "humidity",
    "wind_speed",
    "atmospheric_pressure",
    "radiation",
    "vapor_pressure",
    "wind_gusts",
    "precipitation",
    "wind_direction",
    "satellites",
    "hdop",
    "site_bearing_to_kampala_center",
    "site_distance_to_kampala_center",
    "site_landform_90",
    "site_landform_270",
    "site_aspect",
    "site_distance_to_nearest_tertiary_road",
    "site_distance_to_nearest_primary_road",
    "site_distance_to_nearest_road",
    "site_distance_to_nearest_residential_road",
    "site_distance_to_nearest_secondary_road",
    "site_distance_to_nearest_unclassified_road",
]

# The merge of a run gives these columns only when its sources hold them.
COLUMNS_THAT_THE_MERGE_LACKS = [
    "tenant",
    "site_description",
    "county",
    "site_landform_90",
    "site_bearing_to_kampala_center",
]

APPEND_WORKFLOWS = ["Consolidated-Data-ETL", "Historical-Consolidated-Data-ETL"]
RELOAD_WORKFLOWS = [
    "Cleanup-Consolidated-Data",
    "Historical-Cleanup-Consolidated-Data",
]

DELETE_STATEMENT = (
    f"DELETE FROM `{CONSOLIDATED_TABLE}` WHERE timestamp between "
    "'2026-07-01T00:00:00Z' and '2026-07-01T01:00:00Z'"
)


def _consolidated_rows() -> pd.DataFrame:
    """Give two hourly rows of one device with every column of the consolidated table."""
    rows = {
        "timestamp": pd.to_datetime(["2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"]),
        "device_number": [1575539, 1575539],
    }
    rows.update({column: [value, value] for column, value in TEXT_COLUMNS.items()})
    rows.update(
        {
            column: [1.1234567 + index / 100, 1.6234567 + index / 100]
            for index, column in enumerate(NUMBER_COLUMNS)
        }
    )
    return pd.DataFrame(rows)


@pytest.fixture
def consolidated_table(bigquery_client):
    """Give the consolidated table its own name in the settings that the workflows read."""
    with patch.object(
        configuration, "BIGQUERY_ANALYTICS_TABLE", CONSOLIDATED_TABLE
    ), patch.dict(
        configuration.SCHEMA_FILE_MAPPING, {CONSOLIDATED_TABLE: "data_warehouse.json"}
    ), patch.dict(
        configuration.DataSource[DataType.CONSOLIDATED][DeviceCategory.GENERAL],
        {Frequency.HOURLY: CONSOLIDATED_TABLE},
    ):
        yield bigquery_client


def _load_task(dag_id: str):
    return _dag_bag("data_warehouse.py").dags[dag_id].get_task("load").python_callable


def _statements(client) -> list:
    """Give each statement that the client ran, with every run of white space as one space."""
    return [" ".join(call.kwargs["query"].split()) for call in client.query.call_args_list]


@pytest.mark.parametrize("dag_id", APPEND_WORKFLOWS)
def test_consolidated_workflow_appends_the_merged_rows(consolidated_table, dag_id):
    """Fails when a consolidated data workflow loads another table, other load settings, or other columns, types or values."""
    merged = _consolidated_rows().drop(columns=COLUMNS_THAT_THE_MERGE_LACKS)

    _load_task(dag_id)(merged)

    consolidated_table.query.assert_not_called()
    consolidated_table.load_table_from_dataframe.assert_called_once()
    loaded, table = consolidated_table.load_table_from_dataframe.call_args.args
    job_config = consolidated_table.load_table_from_dataframe.call_args.kwargs[
        "job_config"
    ]
    assert table == CONSOLIDATED_TABLE
    assert job_config.to_api_repr() == {"load": {"writeDisposition": "WRITE_APPEND"}}
    expected = _consolidated_rows().assign(
        tenant=None,
        site_description=None,
        county=None,
        site_landform_90=float("nan"),
        site_bearing_to_kampala_center=float("nan"),
    )
    pd.testing.assert_frame_equal(
        loaded, expected, check_like=True, check_exact=True
    )


@pytest.mark.parametrize("dag_id", RELOAD_WORKFLOWS)
def test_cleanup_workflow_deletes_the_time_range_and_then_appends_the_rows(
    consolidated_table, dag_id
):
    """Fails when a cleanup workflow deletes another time range or table, loads before it deletes, or loads other rows."""
    _load_task(dag_id)(_consolidated_rows())

    assert _statements(consolidated_table) == [DELETE_STATEMENT]
    writes = [
        call[0]
        for call in consolidated_table.mock_calls
        if call[0] in ("query", "load_table_from_dataframe")
    ]
    assert writes == ["query", "load_table_from_dataframe"]
    loaded, table = consolidated_table.load_table_from_dataframe.call_args.args
    job_config = consolidated_table.load_table_from_dataframe.call_args.kwargs[
        "job_config"
    ]
    assert table == CONSOLIDATED_TABLE
    assert job_config.to_api_repr() == {"load": {"writeDisposition": "WRITE_APPEND"}}
    pd.testing.assert_frame_equal(
        loaded, _consolidated_rows(), check_like=True, check_exact=True
    )


@pytest.mark.parametrize("dag_id", RELOAD_WORKFLOWS)
def test_cleanup_workflow_starts_no_load_when_the_delete_fails(
    consolidated_table, dag_id
):
    """Fails when a cleanup workflow appends rows although its delete failed, which stores the rows twice."""
    consolidated_table.query.side_effect = google_api_exceptions.ServiceUnavailable(
        "unavailable"
    )

    with pytest.raises(google_api_exceptions.GoogleAPIError):
        _load_task(dag_id)(_consolidated_rows())

    consolidated_table.load_table_from_dataframe.assert_not_called()


@pytest.mark.parametrize("dag_id", RELOAD_WORKFLOWS)
def test_cleanup_workflow_without_rows_sends_the_same_statement_and_no_load(
    consolidated_table, dag_id
):
    """Fails when a cleanup run without rows sends another delete statement than the current one, or starts a load."""
    _load_task(dag_id)(_consolidated_rows().iloc[0:0])

    assert _statements(consolidated_table) == [
        f"DELETE FROM `{CONSOLIDATED_TABLE}` WHERE timestamp between 'None' and 'None'"
    ]
    consolidated_table.load_table_from_dataframe.assert_not_called()
