import re
from unittest.mock import MagicMock, patch

import pandas as pd
import pytest
from google.api_core import exceptions as google_api_exceptions

from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import MetaDataType
from airqo_etl_utils.schemas import tables
from airqo_etl_utils.meta_data_utils import MetaDataUtils
from airqo_etl_utils.tests.conftest import INPUT, PREPARED
from airqo_etl_utils.tests.test_bigquery_write_calls import _task

AIRQLOUDS_WORKFLOW = "Update-BigQuery-Sites-AirQlouds-And-Devices"
GRIDS_WORKFLOW = "Update-BigQuery-Sites-Grids-And-Devices"

# Each row names a task, its preparation step, the table that it hands over, and the merge that it asks for.
MERGE_TASKS = [
    (AIRQLOUDS_WORKFLOW, "load_airqlouds", None, INPUT, "update_meta_data", "setting:BIGQUERY_AIRQLOUDS_TABLE", "AIRQLOUDS"),
    (AIRQLOUDS_WORKFLOW, "load_sites", None, INPUT, "update_meta_data", "setting:BIGQUERY_SITES_SITES_TABLE", "SITES"),
    (AIRQLOUDS_WORKFLOW, "load_sites_meta_data", None, INPUT, "update_sites_meta_data", "setting:BIGQUERY_SITES_META_DATA_TABLE", None),
    (AIRQLOUDS_WORKFLOW, "load_devices", None, INPUT, "update_meta_data", "setting:BIGQUERY_DEVICES_DEVICES_TABLE", "DEVICES"),
    (GRIDS_WORKFLOW, "load_grids", None, INPUT, "update_meta_data", "setting:BIGQUERY_GRIDS_TABLE", "GRIDS"),
    (GRIDS_WORKFLOW, "load_cohorts", None, INPUT, "update_meta_data", "setting:BIGQUERY_COHORTS_TABLE", "COHORTS"),
    (GRIDS_WORKFLOW, "update_grid_sites_table", "merge_grids_and_sites", PREPARED, "update_grids_sites_table", "setting:BIGQUERY_GRIDS_SITES_TABLE", None),
    (GRIDS_WORKFLOW, "update_cohort_devices_table", "merge_cohorts_and_devices", PREPARED, "update_cohorts_devices_table", "setting:BIGQUERY_COHORTS_DEVICES_TABLE", None),
    (GRIDS_WORKFLOW, "load_sites", None, INPUT, "update_meta_data", "setting:BIGQUERY_SITES_SITES_TABLE", "SITES"),
    (GRIDS_WORKFLOW, "load_sites_meta_data", None, INPUT, "update_sites_meta_data", "setting:BIGQUERY_SITES_META_DATA_TABLE", None),
    (GRIDS_WORKFLOW, "load_devices", None, INPUT, "update_meta_data", "setting:BIGQUERY_DEVICES_DEVICES_TABLE", "DEVICES"),
]


@pytest.mark.parametrize(
    "dag_id, task_id, preparation, handed_over, function, table, component",
    MERGE_TASKS,
)
def test_metadata_task_merges_its_table_into_its_bigquery_table(
    writes, dag_id, task_id, preparation, handed_over, function, table, component
):
    """Fails when a metadata task reaches another merge function, names another BigQuery table or another kind of metadata, makes a call that the merge function rejects, hands over another table of data, or asks for more than one merge."""
    prepared = MagicMock(return_value=writes.tables[PREPARED])

    with patch.object(MetaDataUtils, preparation or "merge_grids_and_sites", prepared):
        _task("meta_data.py", dag_id, task_id)(writes.tables[INPUT])

    assert writes.merged == [(function, table, component, handed_over)]
    assert writes.asked == []


AIRQLOUDS_SITES_TABLE = "setting:BIGQUERY_AIRQLOUDS_SITES_TABLE"
BASELINE_TABLE = "project.metadata.device_computed_metadata"


def _airqlouds() -> pd.DataFrame:
    """Give one AirQloud with two sites in the shape that the AirQlouds extraction returns."""
    return pd.DataFrame(
        {"id": ["airqloud_02"], "network": ["airqo"], "sites": ["site_02,site_03"]}
    )


def _held_airqloud_site() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "network": ["airqo"],
            "airqloud_id": ["airqloud_01"],
            "site_id": ["site_01"],
            "last_updated": pd.to_datetime(["2026-06-30T00:00:00Z"]),
        }
    )


def test_airqlouds_sites_task_overwrites_its_table_with_the_held_and_the_new_rows(
    client_writes,
):
    """Fails when the AirQlouds-sites task reads or overwrites another table, appends in place of an overwrite, or loses the rows that the table held."""
    client_writes.existing = _held_airqloud_site()

    _task("meta_data.py", AIRQLOUDS_WORKFLOW, "update_airqloud_sites_table")(
        _airqlouds()
    )

    assert [write[:2] for write in client_writes.asked] == [
        ("SELECT", AIRQLOUDS_SITES_TABLE),
        ("OVERWRITE", AIRQLOUDS_SITES_TABLE),
    ]
    (loaded,) = client_writes.loaded
    assert sorted(loaded["site_id"]) == ["site_01", "site_02", "site_03"]


def test_airqlouds_sites_task_fails_before_the_overwrite_when_its_read_fails(
    client_writes,
):
    """Fails when the AirQlouds-sites task overwrites its table after a failed read, which deletes the rows that the table held."""
    client_writes.query_error = google_api_exceptions.ServiceUnavailable("unavailable")

    with pytest.raises(google_api_exceptions.GoogleAPIError):
        _task("meta_data.py", AIRQLOUDS_WORKFLOW, "update_airqloud_sites_table")(
            _airqlouds()
        )

    assert client_writes.loaded == []


def test_metadata_task_fails_before_the_overwrite_when_its_read_fails(client_writes):
    """Fails when a metadata merge overwrites its table after a failed read of the held rows, which deletes them."""
    client_writes.query_error = google_api_exceptions.ServiceUnavailable("unavailable")

    with pytest.raises(google_api_exceptions.GoogleAPIError):
        _task("meta_data.py", AIRQLOUDS_WORKFLOW, "load_devices")(
            client_writes.tables[INPUT]
        )

    assert client_writes.loaded == []


def test_metadata_task_fails_before_the_overwrite_when_it_has_no_rows(client_writes):
    """Fails when a metadata merge without new rows and without held rows overwrites its table, which empties the table."""
    without_rows = client_writes.tables[INPUT].iloc[0:0].copy()

    with pytest.raises(ValueError):
        _task("meta_data.py", AIRQLOUDS_WORKFLOW, "load_devices")(without_rows)

    assert client_writes.loaded == []


def test_baseline_flag_update_marks_the_runs_of_its_data(client_writes):
    """Fails when the baseline workflow updates another table, marks other runs than the runs of its data, or sets other columns."""
    client_writes.rows_changed = 2
    update = _task(
        "meta_data.py",
        "AirQo-devices-computed-store-device-baseline-weekly",
        "update_computed_data_table",
    )

    with patch.dict(
        configuration.MetaDataStore[MetaDataType.DATAQUALITYCHECKS],
        {MetaDataType.DEVICES: BASELINE_TABLE},
    ), patch.dict(
        configuration.TABLE_MODELS,
        {BASELINE_TABLE: tables.DeviceComputedMetadataTable},
    ):
        update(pd.DataFrame({"reference_data_id": ["run_01", "run_02"]}))

    assert [write[:2] for write in client_writes.asked] == [("UPDATE", BASELINE_TABLE)]
    (statement,) = client_writes.statements
    (runs,) = [
        name
        for name, value in client_writes.parameters.items()
        if value == ["run_01", "run_02"]
    ]
    assigned, condition = re.search(
        r"SET (.*) WHERE (.*)", " ".join(statement.split())
    ).groups()
    assignments = dict(part.split(" = @") for part in assigned.split(", "))
    assert set(assignments) == {"auto_baseline_computed", "last_updated"}
    assert client_writes.parameters[assignments["auto_baseline_computed"]] is True
    # The update is limited to the rows whose run is among the runs of the data.
    assert condition == f"run_id IN UNNEST(@{runs})"
    assert client_writes.loaded == []
