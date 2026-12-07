from unittest.mock import patch

import pandas as pd
import pytest

from airqo_etl_utils.config import configuration
from airqo_etl_utils.schemas import tables
from airqo_etl_utils.tests.test_events_posts import _dag_bag

HOURLY_FORECASTS_TABLE = "project.forecasts.hourly_device_forecasts"
DAILY_FORECASTS_TABLE = "project.forecasts.daily_device_forecasts"


@pytest.fixture
def forecast_tables(bigquery_client):
    """Give each forecast table its own name in the settings that the forecast code reads."""
    with patch.object(
        configuration, "BIGQUERY_HOURLY_FORECAST_EVENTS_TABLE", HOURLY_FORECASTS_TABLE
    ), patch.object(
        configuration, "BIGQUERY_DAILY_FORECAST_EVENTS_TABLE", DAILY_FORECASTS_TABLE
    ), patch.dict(
        configuration.TABLE_MODELS,
        {DAILY_FORECASTS_TABLE: tables.Daily24HourlyForecastsTable},
    ):
        yield bigquery_client


def _device_forecasts() -> pd.DataFrame:
    """Give two forecasts of one device in the shape that the forecast generation returns."""
    return pd.DataFrame(
        {
            "site_id": ["site_01", "site_01"],
            "device_id": ["aq_g5_01", "aq_g5_01"],
            "device_number": [1575539, 1575539],
            "timestamp": pd.to_datetime(
                ["2026-07-02T00:00:00Z", "2026-07-03T00:00:00Z"]
            ),
            "pm2_5": [10.5123456, 11.5123456],
        }
    )


def _save_task(task_id: str):
    return (
        _dag_bag("forecast_prediction_jobs.py")
        .dags["AirQo-forecasting-job"]
        .get_task(task_id)
        .python_callable
    )


def test_daily_forecast_task_appends_the_device_forecasts(forecast_tables):
    """Fails when the daily forecast task loads another table, other load settings, or other columns, types or values."""
    _save_task("save_daily_forecasts_to_bigquery")(_device_forecasts())

    forecast_tables.load_table_from_dataframe.assert_called_once()
    loaded, table = forecast_tables.load_table_from_dataframe.call_args.args
    job_config = forecast_tables.load_table_from_dataframe.call_args.kwargs[
        "job_config"
    ]
    assert table == DAILY_FORECASTS_TABLE
    assert job_config.to_api_repr() == {"load": {"writeDisposition": "WRITE_APPEND"}}
    pd.testing.assert_frame_equal(
        loaded, _device_forecasts(), check_like=True, check_exact=True
    )


def test_hourly_forecast_task_fails_before_any_load(forecast_tables):
    """Fails when the hourly forecast task, whose table has no table model, starts a load or ends as a success."""
    with pytest.raises(Exception):
        _save_task("save_hourly_forecasts_to_bigquery")(_device_forecasts())

    forecast_tables.load_table_from_dataframe.assert_not_called()
