from unittest.mock import MagicMock, patch

import pytest

from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.tests.conftest import FORMATTED, INPUT, PREPARED
from airqo_etl_utils.tests.test_events_posts import _dag_bag

# Each row names a task, its preparation step, the table that it hands over, and the write that it asks for.
APPEND_TASKS = [
    ("satellite_data.py", "Satellite-Data", "save_to_bigquery", None, INPUT, "setting:BIGQUERY_SATELLITE_DATA_TABLE"),
    ("satellite_data.py", "Copernicus-Climate-measurements", "store_data", None, FORMATTED, "RAW/SATELLITE/RAW"),
    ("satellite_data.py", "NOMADS-measurements", "store_data", None, FORMATTED, "RAW/SATELLITE/RAW"),
    ("satellite_data.py", "Satellite-Data-Location-Approximations", "load_to_bigquery", None, FORMATTED, "AVERAGED/SATELLITE/HOURLY"),
    ("weather_measurements.py", "Historical-Raw-Weather-Measurements", "load", "transform_for_bigquery_weather", PREPARED, "setting:BIGQUERY_RAW_WEATHER_TABLE"),
    ("weather_measurements.py", "Historical-Hourly-Weather-Measurements", "load", None, INPUT, "setting:BIGQUERY_HOURLY_WEATHER_TABLE"),
    ("weather_measurements.py", "Weather-Measurements", "save_raw_data_to_bigquery", "transform_for_bigquery_weather", PREPARED, "setting:BIGQUERY_RAW_WEATHER_TABLE"),
    ("weather_measurements.py", "Weather-Measurements", "save_hourly_data_to_bigquery", "transform_for_bigquery_weather", PREPARED, "setting:BIGQUERY_HOURLY_WEATHER_TABLE"),
    ("weather_measurements.py", "OpenWeatherMap-Weather-Measurements", "save_weather_data", None, INPUT, "setting:BIGQUERY_OPENWEATHERMAP_TABLE"),
    ("airqo_bam_measurements.py", "AirQo-Historical-Bam-Measurements", "save_unclean_data", "clean_bam_data", FORMATTED, "RAW/BAM/RAW"),
    ("airqo_bam_measurements.py", "AirQo-Historical-Bam-Measurements", "save_clean_bam_data", None, FORMATTED, "AVERAGED/BAM/HOURLY"),
    ("airqo_bam_measurements.py", "AirQo-Realtime-Bam-Measurements", "save_unclean_data", "clean_bam_data", FORMATTED, "RAW/BAM/RAW"),
    ("airqo_bam_measurements.py", "AirQo-Realtime-Bam-Measurements", "save_clean_bam_data", None, FORMATTED, "AVERAGED/BAM/HOURLY"),
    ("airqo_mobile_measurements.py", "AirQo-Raw-Data-Low-Cost-Measurements-Mobile", "send_raw_measurements_to_bigquery", None, FORMATTED, "RAW/MOBILE/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Historical-Raw-Measurements", "load_measures", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Historical-Raw-Measurements", "load_sensor_positions", None, FORMATTED, "EXTRAS/LOWCOST/NONE/URBANBETTER/SENSORPOSITIONS"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Historical-Processed-Measurements", "load_measures", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Historical-Processed-Measurements", "load_sensor_positions", None, FORMATTED, "EXTRAS/LOWCOST/NONE/URBANBETTER/SENSORPOSITIONS"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Historical-Processed-Measurements", "load_unclean_data", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Historical-Processed-Measurements", "load_clean_data", None, FORMATTED, "RAW/MOBILE/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Realtime-Raw-Measurements", "load_measures", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Realtime-Raw-Measurements", "load_sensor_positions", None, FORMATTED, "EXTRAS/LOWCOST/NONE/URBANBETTER/SENSORPOSITIONS"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Realtime-Raw-Measurements", "load_unclean_data", None, FORMATTED, "RAW/MOBILE/NONE"),
    ("urban_better_measurements.py", "Urban-Better-Plume-Labs-Realtime-Raw-Measurements", "load_clean_data", None, FORMATTED, "RAW/MOBILE/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Air-Beam-Historical-Raw-Measurements", "load", None, FORMATTED, "RAW/MOBILE/RAW"),
    ("urban_better_measurements.py", "Urban-Better-Air-Beam-Realtime-Raw-Measurements", "load", None, FORMATTED, "RAW/MOBILE/RAW"),
    ("meta_data.py", "AirQo-devices-computed-metadata", "store_computed_metadata", None, FORMATTED, "EXTRAS/LOWCOST/WEEKLY/AIRQO/DEVICES"),
    ("meta_data.py", "AirQo-devices-computed-metadata-monthly", "store_computed_metadata", None, FORMATTED, "EXTRAS/LOWCOST/MONTHLY/AIRQO/DEVICES"),
    ("meta_data.py", "AirQo-devices-computed-store-device-baseline-weekly", "store_computed_baseline_data", None, FORMATTED, "EXTRAS/LOWCOST/WEEKLY/AIRQO/DATAQUALITYCHECKS"),
    ("meta_data.py", "AirQo-devices-computed-store-device-baseline-monthly", "store_computed_baseline_data", None, FORMATTED, "EXTRAS/LOWCOST/MONTHLY/AIRQO/DATAQUALITYCHECKS"),
    ("daily_measurements.py", "Realtime-Daily-Measurements", "load", None, FORMATTED, "AVERAGED/GENERAL/DAILY"),
    ("daily_measurements.py", "Historical-Daily-Measurements", "load", None, FORMATTED, "AVERAGED/GENERAL/DAILY"),
    ("airnow.py", "Airnow-Historical-Bam-Data", "send_to_bigquery", None, FORMATTED, "AVERAGED/GENERAL/HOURLY"),
    ("airnow.py", "Airnow-Realtime-Bam-Data", "send_to_bigquery", None, FORMATTED, "AVERAGED/GENERAL/HOURLY"),
    ("airqo_measurements.py", "AirQo-Historical-Hourly-Measurements", "load", None, FORMATTED, "AVERAGED/GENERAL/HOURLY"),
    ("airqo_measurements.py", "AirQo-Historical-Raw-Low-Cost-Measurements", "load_data", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("airqo_measurements.py", "AirQo-Realtime-Low-Cost-Measurements", "save_merged_data", None, FORMATTED, "AVERAGED/GENERAL/RAW"),
    ("airqo_measurements.py", "AirQo-Realtime-Low-Cost-Measurements", "send_hourly_measurements_to_bigquery", None, FORMATTED, "AVERAGED/GENERAL/HOURLY"),
    ("airqo_measurements.py", "AirQo-Realtime-Low-Cost-Measurements", "send_raw_measurements_to_bigquery", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("airqo_measurements.py", "AirQo-Raw-Data-Low-Cost-Measurements", "send_raw_measurements_to_bigquery", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("airqo_measurements.py", "AirQo-Raw-Gaseous-Low-Cost-Measurements", "send_raw_measurements_to_bigquery", None, FORMATTED, "RAW/GENERAL/RAW"),
    ("airqo_measurements.py", "Re-calibrate-missing-calibrated-data", "send_hourly_measurements_to_bigquery", None, FORMATTED, "AVERAGED/GENERAL/HOURLY"),
    ("airqo_measurements.py", "Re-calibrate-missing-calibrated-data", "send_raw_measurements_to_bigquery", None, FORMATTED, "RAW/GENERAL/RAW"),
]

RELOAD_TASKS = [
    ("weather_measurements.py", "Cleanup-Weather-Measurements", "load_raw_data", "setting:BIGQUERY_RAW_WEATHER_TABLE"),
    ("weather_measurements.py", "Cleanup-Weather-Measurements", "load_hourly_data", "setting:BIGQUERY_HOURLY_WEATHER_TABLE"),
    ("airqo_bam_measurements.py", "AirQo-BAM-Measurements-Cleanup", "load_raw_data", "setting:BIGQUERY_RAW_BAM_DATA_TABLE"),
    ("airqo_bam_measurements.py", "AirQo-BAM-Measurements-Cleanup", "load_hourly_data", "setting:BIGQUERY_HOURLY_BAM_EVENTS_TABLE"),
    ("airqo_measurements.py", "Cleanup-AirQo-Measurements", "load_raw_data", "setting:BIGQUERY_RAW_EVENTS_TABLE"),
    ("airqo_measurements.py", "Cleanup-AirQo-Measurements", "load_hourly_data", "setting:BIGQUERY_HOURLY_EVENTS_TABLE"),
]


def _task(dag_file: str, dag_id: str, task_id: str):
    return _dag_bag(dag_file).dags[dag_id].get_task(task_id).python_callable


@pytest.mark.parametrize(
    "dag_file, dag_id, task_id, preparation, handed_over, table", APPEND_TASKS
)
def test_task_appends_its_table_to_its_bigquery_table(
    writes, dag_file, dag_id, task_id, preparation, handed_over, table
):
    """Fails when a task appends to another BigQuery table, hands over another table of data, asks for another write than one append, or formats another table than its own."""
    own_table = PREPARED if preparation else INPUT
    prepared = MagicMock(return_value=writes.tables[PREPARED])

    with patch.object(DataUtils, preparation or "clean_bam_data", prepared):
        _task(dag_file, dag_id, task_id)(writes.tables[INPUT])

    assert writes.asked == [("APPEND", table, handed_over, {})]
    assert writes.formatted == ([own_table] if handed_over == FORMATTED else [])


@pytest.mark.parametrize("dag_file, dag_id, task_id, table", RELOAD_TASKS)
def test_cleanup_task_reloads_its_table_into_its_bigquery_table(
    writes, dag_file, dag_id, task_id, table
):
    """Fails when a cleanup task reloads another BigQuery table, hands over another table of data, or asks for another write than one reload with the time range of its data."""
    _task(dag_file, dag_id, task_id)(writes.tables[INPUT])

    assert writes.asked == [("RELOAD", table, INPUT, {})]


def test_daily_cleanup_task_reloads_the_formatted_table_with_open_bounds(writes):
    """Fails when the daily cleanup task reloads another BigQuery table, hands over another table of data, or passes other bounds for the delete."""
    _task("daily_measurements.py", "Cleanup-Daily-Measurements", "cleanup_and_load")(
        writes.tables[INPUT]
    )

    assert writes.asked == [
        (
            "RELOAD",
            "AVERAGED/GENERAL/DAILY",
            FORMATTED,
            {"start_date_time": None, "end_date_time": None},
        )
    ]
    assert writes.formatted == [INPUT]