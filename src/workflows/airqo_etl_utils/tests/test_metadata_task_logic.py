from unittest.mock import patch

import pandas as pd
import pytest

from airqo_etl_utils.bigquery_api import BigQueryApi
from airqo_etl_utils.config import configuration
from airqo_etl_utils.storage import GCSFileStorage
from airqo_etl_utils.tests.test_events_posts import _dag_bag

BUCKET = "airflow-xcom-bucket"

STORE_TASKS = [
    ("AirQo-devices-to-temp-store-pipeline", "store_devices", "devices.csv"),
    ("AirQo-sites-to-temp-store-pipeline", "store_sites", "sites.csv"),
]


def _task(dag_id: str, task_id: str):
    return _dag_bag("meta_data.py").dags[dag_id].get_task(task_id).python_callable


@pytest.fixture
def storage():
    """Give the upload to cloud storage as a stand-in, with the bucket setting under its own name."""
    with patch.object(GCSFileStorage, "__init__", return_value=None), patch.object(
        GCSFileStorage, "upload_dataframe"
    ) as upload, patch.object(configuration, "AIRFLOW_XCOM_BUCKET", BUCKET):
        yield upload


@pytest.mark.parametrize("dag_id, task_id, file_name", STORE_TASKS)
def test_store_task_uploads_its_records_as_one_file(storage, dag_id, task_id, file_name):
    """Fails when a store task uploads its records to another bucket, under another file name or in another format."""
    records = pd.DataFrame({"id": ["a", "b"]})

    _task(dag_id, task_id)(records)

    assert storage.call_args.args == (BUCKET, records)
    assert storage.call_args.kwargs == {"destination_file": file_name, "format": "csv"}


@pytest.mark.parametrize("dag_id, task_id, file_name", STORE_TASKS)
def test_store_task_uploads_nothing_for_a_run_without_records(
    storage, dag_id, task_id, file_name
):
    """Fails when a store task replaces the stored file with an empty one for a run without records."""
    _task(dag_id, task_id)(pd.DataFrame())

    storage.assert_not_called()


def test_baseline_flag_update_runs_nothing_for_a_run_without_baselines():
    """Fails when the baseline workflow sends an update to BigQuery although the run computed no baseline."""
    update = _task(
        "AirQo-devices-computed-store-device-baseline-weekly",
        "update_computed_data_table",
    )
    with patch("airqo_etl_utils.bigquery_api.bigquery.Client"), patch.object(
        BigQueryApi, "batch_update_records"
    ) as batch_update:
        update(pd.DataFrame())

    batch_update.assert_not_called()
