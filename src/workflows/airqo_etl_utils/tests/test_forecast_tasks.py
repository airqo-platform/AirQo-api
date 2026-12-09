from datetime import datetime, timezone
from unittest.mock import patch

import pandas as pd
import pytest

from airqo_etl_utils.bigquery_api import BigQueryApi
from airqo_etl_utils.config import configuration
from airqo_etl_utils.ml_utils import ForecastModelTrainer
from airqo_etl_utils.tests.test_events_posts import _dag_bag

RUN_TIME = datetime(2026, 7, 1, 10, 30, tzinfo=timezone.utc)
DEVICE_FORECASTS = "AirQo-forecasting-job"
SITE_DAILY = "AirQo-site-daily-forecasting-job_Q"
SITE_HOURLY = "AirQo-site-HOURLY-forecasting-job_Q"


def _clock(day: int):
    """Give a clock that reads the given day of July 2026, 10:30, as the current time."""

    class Clock(datetime):
        @classmethod
        def now(cls, tz=None):
            return datetime(2026, 7, day, 10, 30, tzinfo=tz)

    return Clock


def _task(dag_file: str, dag_id: str, task_id: str):
    return _dag_bag(dag_file).dags[dag_id].get_task(task_id).python_callable


def _forecast_task(dag_id: str, task_id: str):
    return _task("forecast_prediction_jobs.py", dag_id, task_id)


def test_hourly_device_forecast_reads_its_history_from_the_configured_hours_before_now():
    """Fails when the hourly device forecast reads its history from another start date than the configured hours before the current time."""
    task = _forecast_task(DEVICE_FORECASTS, "get_historical_data_for_hourly_forecasts")
    with patch.dict(task.__globals__, {"datetime": _clock(1)}), patch.object(
        configuration, "HOURLY_FORECAST_PREDICTION_JOB_SCOPE", "48"
    ), patch("airqo_etl_utils.bigquery_api.bigquery.Client"), patch.object(
        BigQueryApi, "fetch_device_data_for_forecast_job"
    ) as fetch:
        task()

    assert fetch.call_args.args == ("2026-06-29", "predict")


def test_daily_device_forecast_reads_its_history_from_the_configured_days_before_the_run():
    """Fails when the daily device forecast reads its history from another start date than the configured days before its run."""
    task = _forecast_task(DEVICE_FORECASTS, "get_historical_data_for_daily_forecasts")
    with patch.object(
        configuration, "DAILY_FORECAST_PREDICTION_JOB_SCOPE", "7"
    ), patch("airqo_etl_utils.bigquery_api.bigquery.Client"), patch.object(
        BigQueryApi, "fetch_device_data_for_forecast_job"
    ) as fetch:
        task(logical_date=RUN_TIME)

    assert fetch.call_args.args == ("2026-06-24", "predict")


@pytest.mark.parametrize("scope, lookback_days", [("10", 10), (None, 30)])
def test_site_daily_forecast_reads_the_configured_days_of_history(scope, lookback_days):
    """Fails when the site daily forecast reads another number of days of history than the setting gives, or than 30 days without a setting."""
    with patch.object(
        configuration, "DAILY_FORECAST_PREDICTION_JOB_SCOPE", scope
    ), patch.object(ForecastModelTrainer, "fetch_site_prediction_data") as fetch:
        _forecast_task(SITE_DAILY, "fetch_site_prediction_data")(logical_date=RUN_TIME)

    assert fetch.call_args.kwargs == {
        "execution_date": RUN_TIME,
        "lookback_days": lookback_days,
    }


def test_site_hourly_forecast_reads_the_configured_days_of_history():
    """Fails when the site hourly forecast reads another number of days of history than the setting gives, or accepts sites with less than 2 hours of data."""
    with patch.object(
        configuration, "SITE_HOURLY_FORECAST_LOOKBACK_DAYS", "10"
    ), patch.object(ForecastModelTrainer, "fetch_site_hourly_prediction_data") as fetch:
        _forecast_task(SITE_HOURLY, "fetch_site_prediction_data")(logical_date=RUN_TIME)

    assert fetch.call_args.kwargs == {
        "execution_date": RUN_TIME,
        "lookback_days": 10,
        "min_hours": 2,
    }


@pytest.mark.parametrize("setting, horizon", [("5", 5), (None, 7)])
def test_site_daily_forecast_starts_today_for_the_configured_days(setting, horizon):
    """Fails when the site daily forecast starts on another day than today, or covers another number of days than the setting gives, or than 7 days without a setting."""
    task = _forecast_task(SITE_DAILY, "generate_site_forecasts")
    history = pd.DataFrame()
    with patch.dict(task.__globals__, {"datetime": _clock(1)}), patch.object(
        configuration, "DAILY_FORECAST_HORIZON", setting
    ), patch.object(ForecastModelTrainer, "generate_site_daily_forecasts") as generate:
        task(history)

    assert generate.call_args.args == (history,)
    assert generate.call_args.kwargs == {
        "horizon": horizon,
        "forecast_start_date": "2026-07-01",
        "include_met_no_weather": False,
    }


def test_site_hourly_forecast_covers_the_configured_hours():
    """Fails when the site hourly forecast covers another number of hours than the setting gives."""
    history = pd.DataFrame()
    with patch.object(
        configuration, "SITE_HOURLY_FORECAST_HORIZON_HOURS", "120"
    ), patch.object(ForecastModelTrainer, "generate_site_hourly_forecasts") as generate:
        _forecast_task(SITE_HOURLY, "generate_site_forecasts")(history)

    assert generate.call_args.args == (history,)
    assert generate.call_args.kwargs == {
        "horizon_hours": 120,
        "include_met_no_weather": False,
    }


@pytest.mark.parametrize(
    "dag_id, save",
    [
        (SITE_DAILY, "save_site_daily_forecasts_to_mongo"),
        (SITE_HOURLY, "save_site_hourly_forecasts_to_mongo"),
    ],
)
def test_weather_update_of_the_site_forecasts_saves_only_enriched_forecasts(dag_id, save):
    """Fails when the weather update saves forecasts although the weather was unavailable, or reports another outcome than the one that happened."""
    update = _forecast_task(dag_id, "update_site_forecasts_met_in_mongodb")
    forecasts = pd.DataFrame({"site_id": ["site_01"]})
    with patch.object(ForecastModelTrainer, save, return_value={"rows": 1}) as saved:
        without_weather = update(None)
        saved.assert_not_called()
        with_weather = update(forecasts)

    assert without_weather == {"updated": False, "reason": "met_unavailable"}
    assert saved.call_args.args == (forecasts,)
    assert with_weather == {"updated": True, "details": {"rows": 1}}

