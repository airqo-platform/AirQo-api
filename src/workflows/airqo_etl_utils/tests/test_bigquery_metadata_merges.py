from unittest.mock import MagicMock, patch

import pytest
from google.api_core import exceptions as google_api_exceptions

from airqo_etl_utils.bigquery_api import BigQueryApi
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


def test_metadata_task_fails_when_its_merge_fails(writes):
    """Fails when a metadata task ends as a success although its merge failed, which leaves the old rows in the table unseen."""
    BigQueryApi.update_meta_data.side_effect = google_api_exceptions.ServiceUnavailable(
        "unavailable"
    )

    with pytest.raises(google_api_exceptions.GoogleAPIError):
        _task("meta_data.py", AIRQLOUDS_WORKFLOW, "load_devices")(
            writes.tables[INPUT]
        )
