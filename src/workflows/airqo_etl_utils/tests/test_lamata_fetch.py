from datetime import timedelta
from unittest.mock import patch

import pytest
import requests

from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import DeviceNetwork
from airqo_etl_utils.sources import fetch_from_adapter, get_adapter
from airqo_etl_utils.sources.adapter import DataSourceAdapter
from airqo_etl_utils.sources.lamata_adapter import LamataAdapter

DEVICE = {"device_id": "lamata_123", "device_number": 123, "network": "lamata"}
# The hour from 10:00 in UTC is the hour from 11:00 in Lagos.
DATES = [("2026-12-10T10:00:00Z", "2026-12-10T10:59:59Z")]
DATE_FORMAT = "%Y-%m-%dT%H:%M:%SZ"


def _reading(time: str, pm2_5: float) -> dict:
    """Give one reading in the shape that the history endpoint of Lamata returns."""
    return {
        "timestamp": time,
        "pm1_0": None,
        "pm2_5": pm2_5,
        "pm10": 298,
        "temperature": None,
        "humidity": None,
        "aqi": 210,
        "battery_percentage": 0,
        "solar_voltage": 0,
        "rssi": 0,
        "co2": 673,
        "tvoc": 0,
        "pressure": 999.99,
        "no2": 7.8,
        "o3": 238,
    }


HISTORY = [
    _reading("2026-12-10 12:00:00", 159.3),
    _reading("2026-12-10 11:00:00", 179.3),
    _reading("2026-12-10 10:00:00", 182.1),
]
LISTED_DEVICE = {
    "device_id": 48,
    "location_name": "Iyana Ipaja",
    "coordinates": {"latitude": 6.6194, "longitude": 3.2958},
    "online_status": "online",
    "last_online": "2026-12-10 12:00:00",
    "readings": {
        "pm2_5": 159.3,
        "pm10": 298,
        "temperature": 29.4,
        "humidity": 61,
        "battery_percentage": 87,
        "solar_voltage": 5.1,
    },
    "aqi": {
        "value": 210,
        "level": "Very Unhealthy",
        "color": "#8f3f97",
        "recommendation": "Avoid outdoor activity.",
    },
}


def _fetch(dates=DATES):
    return fetch_from_adapter(DeviceNetwork.LAMATA, device=DEVICE, dates=dates)


def _tokens(lamata) -> list:
    return [token for _, _, token in lamata.requests]


def test_device_fetch_gives_the_readings_of_the_time_frame_in_utc(lamata):
    """Fails when the adapter keeps the Lagos times, keeps a reading from outside the time frame, or changes the sign-in or the history request."""
    lamata.history[123] = HISTORY

    result = _fetch()

    assert result.error is None
    assert result.data["records"] == [
        {**HISTORY[1], "timestamp": "2026-12-10T10:00:00Z"}
    ]
    assert lamata.sign_ins == [
        (f"{lamata.address}/auth/token", {"api_key": lamata.key})
    ]
    assert lamata.requests == [
        (
            f"{lamata.address}/devices/history",
            {"device_id": 123, "range": "24h"},
            "token-1",
        )
    ]


def test_next_run_signs_in_only_after_the_stored_token_ended(lamata):
    """Fails when a new task run signs in while the stored token is valid, or sends a stored token that ends within the margin."""
    _fetch()
    lamata.new_run()
    lamata.now += timedelta(minutes=50)
    _fetch()
    lamata.new_run()
    lamata.now += timedelta(minutes=6)
    _fetch()

    assert _tokens(lamata) == ["token-1", "token-1", "token-2"]


def test_refused_token_gives_one_sign_in_and_one_repeat_of_the_request(lamata):
    """Fails when a device loses its readings after Lamata refused the token, or when the next run finds the refused token in the store."""
    lamata.history[123] = HISTORY
    _fetch()
    lamata.refused.add("token-1")

    result = _fetch()

    assert result.error is None
    assert _tokens(lamata) == ["token-1", "token-1", "token-2"]
    stored = lamata.variable_get(LamataAdapter.TOKEN_VARIABLE, deserialize_json=True)
    assert stored["access_token"] == "token-2"


def test_refused_token_gives_way_to_the_token_that_another_run_stored(lamata):
    """Fails when a run signs in after a refused token although another run already stored a new token."""
    _fetch()
    lamata.variable_set(
        LamataAdapter.TOKEN_VARIABLE,
        {
            "access_token": "token-of-another-run",
            "expires_at": (lamata.now + timedelta(hours=1)).isoformat(),
        },
        serialize_json=True,
    )
    lamata.refused.add("token-1")

    _fetch()

    assert len(lamata.sign_ins) == 1
    assert _tokens(lamata)[-1] == "token-of-another-run"


@pytest.mark.parametrize(
    "days_back, request_range",
    [(3, {"range": "7d", "limit": 5000}), (20, {"range": "1m", "limit": 5000})],
)
def test_older_time_frame_asks_the_range_that_holds_it(
    lamata, days_back, request_range
):
    """Fails when a run for an older time frame asks a range that ends before the start of the time frame."""
    start = lamata.now - timedelta(days=days_back)
    end = start + timedelta(hours=1)

    _fetch([(start.strftime(DATE_FORMAT), end.strftime(DATE_FORMAT))])

    assert [params for _, params, _ in lamata.requests] == [
        {"device_id": 123, **request_range}
    ]


def test_time_frame_before_every_range_sends_no_request(lamata):
    """Fails when a run for a time frame that no range of Lamata holds spends a request."""
    start = lamata.now - timedelta(days=40)
    end = start + timedelta(hours=1)

    result = _fetch([(start.strftime(DATE_FORMAT), end.strftime(DATE_FORMAT))])

    assert result.error == DataSourceAdapter.NO_DATA
    assert lamata.sign_ins == [] and lamata.requests == []


def test_failed_history_request_gives_a_failed_fetch_without_a_secret_in_the_log(
    lamata, caplog
):
    """Fails when a failed Lamata request reads as a device without data, leaves no line in the log, or puts the token or the key in the log."""
    lamata.request_error = requests.exceptions.ConnectionError(
        f"{lamata.address}/devices/history?token=token-1&api_key={lamata.key}"
    )

    with caplog.at_level("WARNING", logger="airflow.task"):
        result = _fetch()

    assert result.error == DataSourceAdapter.FETCH_FAILED
    assert caplog.records
    assert "token-1" not in caplog.text and lamata.key not in caplog.text


def test_unset_key_sends_no_request(lamata):
    """Fails when a deployment without the Lamata key sends a sign-in or a history request."""
    without_key = {
        **configuration.INTEGRATION_DETAILS,
        "lamata": {
            **configuration.INTEGRATION_DETAILS["lamata"],
            "secret": {"api_key": None},
        },
    }

    with patch.object(configuration, "INTEGRATION_DETAILS", without_key):
        result = _fetch()

    assert result.error == DataSourceAdapter.FETCH_FAILED
    assert lamata.sign_ins == [] and lamata.requests == []


def test_device_list_gives_the_devices_of_lamata(lamata):
    """Fails when the device list loses a device or a field, or when its request changes."""
    lamata.devices = [LISTED_DEVICE]

    result = get_adapter(DeviceNetwork.LAMATA).fetch_devices()

    assert result.error is None
    assert result.data["records"] == [LISTED_DEVICE]
    assert lamata.requests == [(f"{lamata.address}/devices", None, "token-1")]


def test_failed_device_list_request_gives_a_failed_fetch(lamata):
    """Fails when a failed request for the device list reads as a list without devices."""
    lamata.request_error = requests.exceptions.ConnectionError()

    result = get_adapter(DeviceNetwork.LAMATA).fetch_devices()

    assert result.error == DataSourceAdapter.FETCH_FAILED
