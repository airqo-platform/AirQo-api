import base64

import pandas as pd
from unittest.mock import patch, MagicMock, call

import pytest

from airqo_etl_utils.sources.openweather_adapter import OpenWeatherAdapter
from airqo_etl_utils.sources.tahmo_adapter import TahmoAdapter
from airqo_etl_utils.utils import Result


def test_openweather_missing_coordinates():
    adapter = OpenWeatherAdapter()
    res = adapter.fetch({})
    assert isinstance(res, Result)
    assert res.data["records"] == []
    assert res.error is not None


@patch("airqo_etl_utils.sources.openweather_adapter.HttpClient.get_json")
def test_openweather_success(mock_get_json):
    mock_payload = {"weather": [{"id": 1}], "main": {"temp": 20}}
    mock_get_json.return_value = mock_payload
    adapter = OpenWeatherAdapter()
    device = {"latitude": 0.1, "longitude": 36.8}
    res = adapter.fetch(device)
    mock_get_json.assert_called_once()
    assert isinstance(res, Result)
    assert res.data["records"] == mock_payload


def test_tahmo_no_stations():
    adapter = TahmoAdapter()
    res = adapter.fetch({})
    assert isinstance(res, Result)
    assert res.data["records"] == []
    assert res.error is not None


@patch("airqo_etl_utils.sources.tahmo_adapter.TahmoAdapter.get_tahmo_data")
def test_tahmo_with_data(mock_get_tahmo):
    df = pd.DataFrame([{"value": 1, "variable": "temp", "station": "S1", "time": "t1"}])
    mock_get_tahmo.return_value = df
    adapter = TahmoAdapter()
    device = {"stations": ["S1"]}
    dates = [("2025-01-01T00:00:00Z", "2025-01-01T01:00:00Z")]
    res = adapter.fetch(device, dates=dates)
    mock_get_tahmo.assert_called_once()
    assert isinstance(res, Result)
    assert isinstance(res.data["records"], list)
    assert len(res.data["records"]) == 1


@patch("airqo_etl_utils.sources.tahmo_adapter.TahmoAdapter.get_tahmo_data")
def test_tahmo_single_tuple_dates(mock_get_tahmo):
    """A single (start, end) tuple should be accepted without unpacking errors."""
    df = pd.DataFrame([{"value": 2, "variable": "rh", "station": "S2", "time": "t2"}])
    mock_get_tahmo.return_value = df
    adapter = TahmoAdapter()
    device = {"stations": ["S2"]}
    dates = ("2025-01-01T00:00:00Z", "2025-01-01T01:00:00Z")  # single tuple, not a list
    res = adapter.fetch(device, dates=dates)
    mock_get_tahmo.assert_called_once()
    assert isinstance(res, Result)
    assert res.error is None
    assert len(res.data["records"]) == 1


@patch("airqo_etl_utils.sources.tahmo_adapter.HttpClient.get_json")
@patch("airqo_etl_utils.sources.tahmo_adapter.configuration")
def test_tahmo_station_requests(mock_config, mock_get_json):
    """Fails when the station request changes its address, its window parameters or its authorization header, or when the readings of the windows change."""
    mock_config.MAX_WORKERS = 4
    mock_config.INTEGRATION_DETAILS.get.return_value = {
        "url": "https://api.example.com/tahmo",
        "auth": {"api_key": "test_key"},
        "secret": {"secret": "test_secret"},
        "endpoints": {},
    }
    columns = ["value", "variable", "station", "time"]
    mock_get_json.side_effect = [
        {
            "results": [
                {
                    "series": [
                        {
                            "columns": columns,
                            "values": [[21.5, "te", "TA00001", "2026-07-01T00:05:00Z"]],
                        }
                    ]
                }
            ]
        },
        {
            "results": [
                {
                    "series": [
                        {
                            "columns": columns,
                            "values": [[0.83, "rh", "TA00001", "2026-07-01T01:05:00Z"]],
                        }
                    ]
                }
            ]
        },
    ]

    adapter = TahmoAdapter()
    res = adapter.fetch(
        {"stations": ["TA00001"]},
        dates=[
            ("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"),
            ("2026-07-01T01:00:00Z", "2026-07-01T02:00:00Z"),
        ],
    )

    url = "https://api.example.com/tahmo/services/measurements/v2/stations/TA00001/measurements/controlled"
    credentials = base64.b64encode(b"test_key:test_secret").decode()
    headers = {"authorization": f"Basic {credentials}"}
    assert mock_get_json.call_args_list == [
        call(
            url,
            params={"start": "2026-07-01T00:00:00Z", "end": "2026-07-01T01:00:00Z"},
            headers=headers,
        ),
        call(
            url,
            params={"start": "2026-07-01T01:00:00Z", "end": "2026-07-01T02:00:00Z"},
            headers=headers,
        ),
    ]
    assert res.error is None
    assert res.data == {
        "records": [
            {
                "value": 21.5,
                "variable": "te",
                "station": "TA00001",
                "time": "2026-07-01T00:05:00Z",
            },
            {
                "value": 0.83,
                "variable": "rh",
                "station": "TA00001",
                "time": "2026-07-01T01:05:00Z",
            },
        ],
        "meta": {},
    }
