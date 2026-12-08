from datetime import datetime, timezone
from unittest.mock import patch

import pandas as pd
import pytest

from airqo_etl_utils.bigquery_api import BigQueryApi
from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import DataType, DeviceCategory
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.tests.test_events_posts import _dag_bag
from airqo_etl_utils.weather_data_utils import WeatherDataUtils

RUN_TIME = datetime(2026, 7, 1, 10, 30, tzinfo=timezone.utc)


class Clock(datetime):
    """Give 1 July 2026, 10:30 as the current time, so that a task that reads the clock gets a fixed time."""

    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 7, 1, 10, 30, tzinfo=tz)

    @classmethod
    def today(cls):
        return datetime(2026, 7, 1, 10, 30)


def _task(dag_file: str, dag_id: str, task_id: str):
    return _dag_bag(dag_file).dags[dag_id].get_task(task_id).python_callable


def test_weather_extraction_requests_the_previous_hour():
    """Fails when the weather workflow requests the station data of another time frame than the hour before its run."""
    with patch.object(WeatherDataUtils, "query_raw_data_from_tahmo") as query:
        _task("weather_measurements.py", "Weather-Measurements", "extract")(
            logical_date=RUN_TIME
        )

    assert query.call_args.kwargs == {
        "start_date_time": "2026-07-01T09:00:00Z",
        "end_date_time": "2026-07-01T09:59:59Z",
    }


def test_mobile_extraction_requests_the_hour_that_held_the_time_5_minutes_before_the_run():
    """Fails when the mobile workflow requests another time frame than the whole hour of the time 5 minutes before its run."""
    extract = _task(
        "airqo_mobile_measurements.py",
        "AirQo-Raw-Data-Low-Cost-Measurements-Mobile",
        "extract_raw_data",
    )
    with patch.object(DataUtils, "extract_devices_data") as extract_devices:
        extract(logical_date=datetime(2026, 7, 1, 10, 3, tzinfo=timezone.utc))

    assert extract_devices.call_args.kwargs == {
        "start_date_time": "2026-07-01T09:00:00Z",
        "end_date_time": "2026-07-01T09:59:59Z",
        "device_category": DeviceCategory.MOBILE,
        "date_frequency": "1H",
    }


def test_mobile_cleaning_returns_an_empty_table_for_a_run_without_readings():
    """Fails when the mobile workflow cleans a table without rows, which the cleaning step is not built for."""
    clean = _task(
        "airqo_mobile_measurements.py",
        "AirQo-Raw-Data-Low-Cost-Measurements-Mobile",
        "clean_data_raw_data",
    )
    with patch.object(DataUtils, "clean_low_cost_sensor_data") as clean_data:
        cleaned = clean(pd.DataFrame())

    clean_data.assert_not_called()
    assert cleaned.empty


def test_mobile_cleaning_cleans_the_readings_as_raw_mobile_data():
    """Fails when the mobile workflow cleans its readings as another device category or another kind of data."""
    clean = _task(
        "airqo_mobile_measurements.py",
        "AirQo-Raw-Data-Low-Cost-Measurements-Mobile",
        "clean_data_raw_data",
    )
    readings = pd.DataFrame({"device_id": ["aq_mobile_01"]})
    with patch.object(DataUtils, "clean_low_cost_sensor_data") as clean_data:
        clean(readings)

    assert clean_data.call_args.kwargs["data"] is readings
    assert clean_data.call_args.kwargs["device_category"] == DeviceCategory.MOBILE
    assert clean_data.call_args.kwargs["data_type"] == DataType.RAW


def test_calibration_training_window_ends_at_the_first_day_of_the_month_of_the_run():
    """Fails when the calibration training reads another time frame than the configured months before the first day of the month of its run."""
    window = _task(
        "calibration_training_jobs.py",
        "AirQo-calibration-model-training",
        "compute_training_window",
    )
    with patch.object(configuration, "CALIBRATION_TRAINING_MONTHS", 3):
        result = window(logical_date=RUN_TIME)

    assert result == {
        "start_date": "2026-04-01T00:00:00Z",
        "end_date": "2026-07-01T00:00:00Z",
    }


@pytest.mark.parametrize(
    "dag_file, dag_id, task_id, setting, fetch, arguments",
    [
        (
            "satellite_training.py",
            "AirQo-satellite-model-training-job",
            "fetch_historical_satellite_data",
            "SATELLITE_TRAINING_SCOPE",
            "fetch_satellite_readings",
            ("2026-01-01",),
        ),
        (
            "satellite_training.py",
            "AirQo-satellite-model-training-job",
            "fetch_historical_ground_monitor_data",
            "SATELLITE_TRAINING_SCOPE",
            "fetch_device_data_for_satellite_job",
            ("2026-01-01", "train"),
        ),
        (
            "forecast_training_jobs.py",
            "AirQo-forecast-models-training-job",
            "fetch_training_data_for_hourly_forecast_model",
            "HOURLY_FORECAST_TRAINING_JOB_SCOPE",
            "fetch_device_data_for_forecast_job",
            ("2026-01-01", "train"),
        ),
        (
            "forecast_training_jobs.py",
            "AirQo-forecast-models-training-job",
            "fetch_training_data_for_daily_forecast_model",
            "DAILY_FORECAST_TRAINING_JOB_SCOPE",
            "fetch_device_data_for_forecast_job",
            ("2026-01-01", "train"),
        ),
    ],
)
def test_training_data_starts_the_configured_months_before_today(
    dag_file, dag_id, task_id, setting, fetch, arguments
):
    """Fails when a training workflow reads its data from another start date than the configured number of months before today."""
    task = _task(dag_file, dag_id, task_id)
    with patch.dict(task.__globals__, {"datetime": Clock}), patch.object(
        configuration, setting, "6"
    ), patch("airqo_etl_utils.bigquery_api.bigquery.Client"), patch.object(
        BigQueryApi, fetch
    ) as fetched:
        task()

    assert fetched.call_args.args == arguments


@pytest.mark.parametrize(
    "dag_file, dag_id, task_id, columns, expected",
    [
        (
            "weather_measurements.py",
            "Cleanup-Weather-Measurements",
            "remove_duplicated_raw_data",
            ["timestamp", "station_code"],
            {
                "timestamp_col": "timestamp",
                "id_col": "station_code",
                "group_col": "station_code",
                "exclude_cols": ["station_code"],
            },
        ),
        (
            "weather_measurements.py",
            "Cleanup-Weather-Measurements",
            "remove_duplicated_hourly_data",
            ["timestamp", "station_code"],
            {
                "timestamp_col": "timestamp",
                "id_col": "station_code",
                "group_col": "station_code",
                "exclude_cols": ["station_code"],
            },
        ),
        (
            "data_warehouse.py",
            "Cleanup-Consolidated-Data",
            "remove_duplicates",
            [
                "timestamp",
                "device_id",
                "site_id",
                "device_number",
                "device_latitude",
                "device_longitude",
                "network",
            ],
            {
                "timestamp_col": "timestamp",
                "id_col": "device_id",
                "group_col": "site_id",
                "exclude_cols": [
                    "device_number",
                    "device_latitude",
                    "device_longitude",
                    "network",
                ],
            },
        ),
        (
            "data_warehouse.py",
            "Historical-Cleanup-Consolidated-Data",
            "remove_duplicates",
            [
                "timestamp",
                "device_id",
                "site_id",
                "device_number",
                "device_latitude",
                "device_longitude",
                "network",
            ],
            {
                "timestamp_col": "timestamp",
                "id_col": "device_id",
                "group_col": "site_id",
                "exclude_cols": [
                    "device_number",
                    "device_latitude",
                    "device_longitude",
                    "network",
                ],
            },
        ),
    ],
)
def test_cleanup_removes_repeated_rows_by_the_columns_of_its_kind_of_data(
    dag_file, dag_id, task_id, columns, expected
):
    """Fails when a cleanup workflow removes repeated rows by other columns than the ones that identify a row of its kind of data."""
    data = pd.DataFrame(columns=columns)
    with patch.object(DataUtils, "remove_duplicates") as remove:
        _task(dag_file, dag_id, task_id)(data)

    arguments = {**remove.call_args.kwargs}
    assert arguments.pop("data") is data
    assert arguments == expected
