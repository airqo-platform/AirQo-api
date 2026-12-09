import json
from functools import lru_cache
from pathlib import Path
from unittest.mock import patch

import pandas as pd
import pytest
import requests

from airqo_etl_utils.airnow_utils import AirnowDataUtils
from airqo_etl_utils.config import configuration
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.http_client import HttpClient

DAG_FOLDER = Path(__file__).resolve().parents[2] / "dags"

EVENTS_ADDRESS = "https://api.example.com/api/v2/devices/events"

INTEGRATION = {
    "airqo": {
        "url": "https://api.example.com/api/v2/",
        "auth": {"Authorization": "JWT jwt_key"},
        "secret": {"token": "api_token"},
        "endpoints": {},
    }
}

HOURS = [f"2026-07-01T0{hour}:00:00Z" for hour in range(5)]


def _hourly_measurements() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "device_id": ["aq_g5_01"] * 5,
            "device_number": [1575539] * 5,
            "site_id": ["site_01"] * 5,
            "timestamp": HOURS,
            "latitude": [0.3] * 5,
            "longitude": [32.6] * 5,
            "pm2_5": [10.5, 11.5, 12.5, 13.5, 14.5],
            "pm10": [20.5, 21.5, 22.5, 23.5, 24.5],
            "pm2_5_calibrated_value": [9.5, 10.5, 11.5, 12.5, 13.5],
            "pm10_calibrated_value": [19.5, 20.5, 21.5, 22.5, 23.5],
        }
    )


def _airnow_measurements() -> pd.DataFrame:
    """Give hourly rows in the shape that the AirNow processing builds for a reference monitor."""
    return pd.DataFrame(
        {
            "timestamp": HOURS,
            "network": ["metone"] * 5,
            "site_id": ["site_02"] * 5,
            "device_id": ["us_embassy_bam_01"] * 5,
            "mongo_id": ["device_02"] * 5,
            "device_number": [-1] * 5,
            "frequency": ["hourly"] * 5,
            "latitude": [0.3] * 5,
            "longitude": [32.6] * 5,
            "device_category": ["bam"] * 5,
            "pm2_5": [10.5, 11.5, 12.5, 13.5, 14.5],
            "pm2_5_calibrated_value": [10.5, 11.5, 12.5, 13.5, 14.5],
            "pm2_5_raw_value": [10.5, 11.5, 12.5, 13.5, 14.5],
            "pm10": [20.5, 21.5, 22.5, 23.5, 24.5],
            "pm10_calibrated_value": [20.5, 21.5, 22.5, 23.5, 24.5],
            "pm10_raw_value": [20.5, 21.5, 22.5, 23.5, 24.5],
            "no2": [None] * 5,
            "no2_calibrated_value": [None] * 5,
            "no2_raw_value": [None] * 5,
        }
    )


def _registry_devices() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "id": ["device_01", "device_02"],
            "device_id": ["aq_g5_01", "us_embassy_bam_01"],
            "network": ["airqo", "metone"],
        }
    )


@pytest.fixture
def events_post():
    """Give the post method of the HTTP client as a stand-in, with two measurements for each post."""
    with patch.object(configuration, "INTEGRATION_DETAILS", INTEGRATION), patch.object(
        configuration, "POST_EVENTS_BODY_SIZE", 2
    ), patch.object(
        DataUtils, "get_devices", return_value=_registry_devices()
    ), patch.object(
        HttpClient, "post", return_value={"success": True}
    ) as mock_post:
        yield mock_post


def _posted_bodies(mock_post) -> list:
    return sorted(
        (json.loads(call.kwargs["data"]) for call in mock_post.call_args_list),
        key=lambda body: body[0]["time"],
    )


@lru_cache(maxsize=None)
def _dag_bag(dag_file: str):
    try:
        from airflow.dag_processing.dagbag import DagBag
    except ImportError:
        from airflow.models.dagbag import DagBag

    return DagBag(dag_folder=str(DAG_FOLDER / dag_file))


def _realtime_send():
    """Give the task of the realtime low-cost workflow that sends the hourly measurements to the API."""
    return (
        _dag_bag("airqo_measurements.py")
        .dags["AirQo-Realtime-Low-Cost-Measurements"]
        .get_task("send_hourly_measurements_to_api")
        .python_callable
    )


def test_events_request_carries_the_address_and_the_batches(events_post):
    """Fails when the events request changes its address or its body, or when a batch gets another number of posts than one."""
    _realtime_send()(_hourly_measurements())

    for call in events_post.call_args_list:
        assert call.args == (EVENTS_ADDRESS,)
    bodies = _posted_bodies(events_post)
    assert [[event["time"] for event in body] for body in bodies] == [
        HOURS[0:2],
        HOURS[2:4],
        HOURS[4:5],
    ]
    assert bodies[0][0] == {
        "device": "aq_g5_01",
        "device_id": "device_01",
        "site_id": "site_01",
        "device_number": 1575539,
        "network": "airqo",
        "location": {"latitude": {"value": 0.3}, "longitude": {"value": 32.6}},
        "frequency": "hourly",
        "time": "2026-07-01T00:00:00Z",
        "average_pm2_5": {"value": 10.5, "calibratedValue": 9.5},
        "average_pm10": {"value": 20.5, "calibratedValue": 19.5},
        "pm2_5": {"value": 10.5, "calibratedValue": 9.5},
        "pm10": {"value": 20.5, "calibratedValue": 19.5},
        "s1_pm2_5": {"value": None},
        "s1_pm10": {"value": None},
        "s2_pm2_5": {"value": None},
        "s2_pm10": {"value": None},
        "battery": {"value": None},
        "altitude": {"value": None},
        "wind_speed": {"value": None},
        "satellites": {"value": None},
        "hdop": {"value": None},
        "temperature": {"value": None},
        "humidity": {"value": None},
    }


def test_failed_events_post_ends_the_send_without_an_error_or_a_second_post(
    events_post,
):
    """Fails when a failed events post stops the task with an error, or when a batch is posted again."""
    events_post.side_effect = requests.ConnectionError()

    _realtime_send()(_hourly_measurements())

    assert events_post.call_count == 3


def test_airnow_run_with_the_send_parameter_posts_its_measurements(events_post):
    """Fails when an AirNow run with its send parameter on posts to another address or leaves out a measurement."""
    AirnowDataUtils.send_to_api(_airnow_measurements(), params={"send_to_api": True})

    assert {call.args for call in events_post.call_args_list} == {(EVENTS_ADDRESS,)}
    assert [
        event["time"] for body in _posted_bodies(events_post) for event in body
    ] == HOURS


def test_airnow_run_without_the_send_parameter_posts_no_events(events_post):
    """Fails when an AirNow run posts events although its send parameter is off."""
    AirnowDataUtils.send_to_api(_airnow_measurements(), params={"send_to_api": False})

    events_post.assert_not_called()


@pytest.mark.parametrize("context", [{}, {"params": {"send_to_api": False}}])
def test_historical_hourly_run_without_the_send_parameter_posts_no_events(
    events_post, context
):
    """Fails when a scheduled run of the historical hourly workflow posts events although its send parameter is off or absent."""
    send = (
        _dag_bag("airqo_measurements.py")
        .dags["AirQo-Historical-Hourly-Measurements"]
        .get_task("send_hourly_measurements_to_api")
        .python_callable
    )

    send(_hourly_measurements(), **context)

    events_post.assert_not_called()


@pytest.mark.parametrize(
    "dag_file, dag_id, task_id, context",
    [
        (
            "airqo_measurements.py",
            "AirQo-Historical-Hourly-Measurements",
            "send_hourly_measurements_to_api",
            {"params": {"send_to_api": True}},
        ),
        (
            "airqo_measurements.py",
            "Stream-Old-Data",
            "send_hourly_measurements_to_api",
            {},
        ),
        (
            "airqo_measurements.py",
            "Re-calibrate-missing-calibrated-data",
            "send_hourly_measurements_to_api",
            {},
        ),
        (
            "airqo_measurements.py",
            "AirQo-API-missing-measurements-fix",
            "send_data_to_api",
            {},
        ),
        (
            "airqo_bam_measurements.py",
            "AirQo-Realtime-Bam-Measurements",
            "send_hourly_measurements_to_api",
            {},
        ),
    ],
)
def test_dag_task_posts_its_measurements_to_the_events_address(
    events_post, dag_file, dag_id, task_id, context
):
    """Fails when a DAG task that sends measurements to the API posts to another address or leaves out a measurement."""
    send = _dag_bag(dag_file).dags[dag_id].get_task(task_id).python_callable

    with patch(
        "airflow.models.Variable.get", return_value="2026-07-01T00:00:00Z"
    ), patch("airflow.models.Variable.set"):
        send(_hourly_measurements(), **context)

    assert {call.args for call in events_post.call_args_list} == {(EVENTS_ADDRESS,)}
    assert [
        event["time"] for body in _posted_bodies(events_post) for event in body
    ] == HOURS
