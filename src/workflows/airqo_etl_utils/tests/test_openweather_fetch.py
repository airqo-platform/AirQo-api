from unittest.mock import patch

import pandas as pd
import pytest
import requests

from airqo_etl_utils.config import configuration
from airqo_etl_utils.http_client import HttpClient
from airqo_etl_utils.weather_data_utils import WeatherDataUtils

ADDRESS = "https://api.example.com/data/2.5/weather"
KEY = "test_key"

SITES = pd.DataFrame(
    {"latitude": [0.3476, 0.3136], "longitude": [32.5825, 32.5811]}
)


def _current_weather(latitude: float, longitude: float) -> dict:
    """Give the current weather of one place in the shape that the OpenWeather API returns."""
    return {
        "coord": {"lon": longitude, "lat": latitude},
        "weather": [{"id": 500, "main": "Rain", "description": "light rain"}],
        "main": {
            "temp": 21.4,
            "pressure": 1014,
            "humidity": 83,
            "sea_level": 1014,
            "grnd_level": 881,
        },
        "visibility": 10000,
        "wind": {"speed": 2.1, "deg": 160, "gust": 4.3},
        "rain": {"1h": 0.4},
        "clouds": {"all": 75},
        "dt": 1782864000,
    }


@pytest.fixture
def openweather():
    """Give the OpenWeather request as a stand-in that answers with the current weather of the requested place."""

    def answer(url, params=None, headers=None):
        return _current_weather(params["lat"], params["lon"])

    with patch.object(configuration, "OPENWEATHER_BASE_URL", ADDRESS), patch.object(
        configuration, "OPENWEATHER_API_KEY", KEY
    ), patch.object(configuration, "OPENWEATHER_DATA_BATCH_SIZE", "10"), patch.object(
        HttpClient, "get_json", side_effect=answer
    ) as get_json:
        yield get_json


def test_weather_of_each_site_is_requested_and_returned(openweather):
    """Fails when the OpenWeather request of a site changes its address or its parameters, or when a value of the answer lands in another column."""
    weather = WeatherDataUtils.fetch_openweathermap_data_for_sites(sites=SITES)

    requests_sent = sorted(
        (call.args, tuple(sorted(call.kwargs["params"].items())))
        for call in openweather.call_args_list
    )
    assert requests_sent == [
        (
            (ADDRESS,),
            (("appid", KEY), ("lat", latitude), ("lon", longitude), ("units", "metric")),
        )
        for latitude, longitude in [(0.3136, 32.5811), (0.3476, 32.5825)]
    ]
    assert weather.to_dict("records") == [
        {
            "timestamp": "2026-07-01 00:00:00",
            "latitude": latitude,
            "longitude": longitude,
            "temperature": 21.4,
            "humidity": 83,
            "pressure": 1014,
            "wind_speed": 2.1,
            "wind_direction": 160,
            "wind_gust": 4.3,
            "weather_description": "light rain",
            "sea_level": 1014,
            "ground_level": 881,
            "visibility": 10000,
            "cloudiness": 75,
            "rain": 0.4,
        }
        for latitude, longitude in [(0.3476, 32.5825), (0.3136, 32.5811)]
    ]


def test_site_with_a_failed_request_is_left_out(openweather, caplog):
    """Fails when a failed OpenWeather request for one site fails the fetch, removes the weather of the other site, or leaves the key of the request in the log."""

    def answer(url, params=None, headers=None):
        if params["lat"] == 0.3476:
            raise requests.exceptions.ConnectionError(f"{ADDRESS}?appid={KEY}")
        return _current_weather(params["lat"], params["lon"])

    openweather.side_effect = answer

    with caplog.at_level("WARNING", logger="airflow.task"):
        weather = WeatherDataUtils.fetch_openweathermap_data_for_sites(sites=SITES)

    assert weather["latitude"].tolist() == [0.3136]
    assert caplog.records
    assert KEY not in caplog.text
