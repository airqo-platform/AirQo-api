from unittest.mock import patch

import pandas as pd
import pytest
import requests

from airqo_etl_utils.config import configuration
from airqo_etl_utils.http_client import HttpClient
from airqo_etl_utils.weather_data_utils import WeatherDataUtils

ADDRESS = "https://api.example.com/weatherapi/locationforecast/2.0/compact"

SITES = pd.DataFrame(
    {"site_latitude": [0.3476, 0.3136], "site_longitude": [32.5825, 32.5811]}
)


def _forecast() -> dict:
    """Give the forecast of one place in the shape that the MET Norway API returns."""
    return {
        "type": "Feature",
        "properties": {
            "timeseries": [
                {
                    "time": "2026-07-01T00:00:00Z",
                    "data": {
                        "instant": {
                            "details": {
                                "air_pressure_at_sea_level": 1008.1,
                                "air_temperature": 27.7,
                                "cloud_area_fraction": 100.0,
                                "relative_humidity": 80.9,
                                "wind_from_direction": 213.1,
                                "wind_speed": 4.6,
                            }
                        },
                        "next_1_hours": {"details": {"precipitation_amount": 0.2}},
                    },
                }
            ]
        },
    }


@pytest.fixture
def met_no():
    """Give the MET Norway request as a stand-in that answers with one forecast hour."""
    with patch.object(configuration, "MET_NO_BASE_URL", ADDRESS), patch.object(
        HttpClient, "get_json", return_value=_forecast()
    ) as get_json:
        yield get_json


@pytest.mark.parametrize(
    "fetch",
    [
        WeatherDataUtils.fetch_met_no_hourly_data_for_sites,
        WeatherDataUtils.fetch_met_no_daily_data_for_sites,
    ],
)
def test_forecast_of_each_rounded_place_is_requested(met_no, fetch):
    """Fails when the MET Norway request of a place changes its address, its rounded coordinates or its headers, or when a place gets no row."""
    weather = fetch(sites=SITES)

    requests_sent = sorted(
        (call.args, tuple(sorted(call.kwargs["params"].items())))
        for call in met_no.call_args_list
    )
    assert requests_sent == [
        ((ADDRESS,), (("lat", latitude), ("lon", longitude)))
        for latitude, longitude in [(0.31, 32.58), (0.35, 32.58)]
    ]
    # MET Norway refuses a request that does not identify its client.
    assert all(call.kwargs["headers"].get("User-Agent") for call in met_no.call_args_list)
    assert sorted(weather["met_no_query_latitude"]) == [0.31, 0.35]
    assert weather["air_temperature"].tolist() == [27.7, 27.7]


def test_place_with_a_failed_request_is_left_out(met_no):
    """Fails when a failed MET Norway request for one place fails the fetch or removes the forecast of the other place."""

    def answer(url, params=None, headers=None):
        if params["lat"] == 0.35:
            raise requests.exceptions.ConnectionError()
        return _forecast()

    met_no.side_effect = answer

    weather = WeatherDataUtils.fetch_met_no_hourly_data_for_sites(sites=SITES)

    assert weather["met_no_query_latitude"].tolist() == [0.31]
