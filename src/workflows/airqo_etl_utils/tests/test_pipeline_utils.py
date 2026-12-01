from unittest.mock import patch

import pandas as pd

from airqo_etl_utils.airnow_utils import AirnowDataUtils
from airqo_etl_utils.airqo_utils import AirQoDataUtils
from airqo_etl_utils.constants import DeviceNetwork
from airqo_etl_utils.data_api import DataApi
from airqo_etl_utils.urban_better_utils import UrbanBetterUtils
from airqo_etl_utils.utils import Result
from airqo_etl_utils.weather_data_utils import WeatherDataUtils


def _result(records):
    return Result(data={"records": records, "meta": {}}, error=None)


class TestAirnowDataUtils:
    def test_extract_bam_data_returns_records_with_network(self):
        records = [
            {
                "Latitude": 0.3,
                "Longitude": 32.6,
                "UTC": "2026-07-01T00:00",
                "Parameter": "PM2.5",
                "Unit": "UG/M3",
                "Value": 12.0,
                "FullAQSCode": "800000000001",
            }
        ]
        with patch(
            "airqo_etl_utils.airnow_utils.fetch_from_adapter",
            return_value=_result(records),
        ) as mock_fetch:
            data = AirnowDataUtils.extract_bam_data(
                "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"
            )

        mock_fetch.assert_called_once_with(
            DeviceNetwork.METONE,
            dates=[("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")],
        )
        assert list(data.columns) == [
            "Latitude",
            "Longitude",
            "UTC",
            "Parameter",
            "Unit",
            "Value",
            "FullAQSCode",
            "network",
        ]
        assert data["network"].tolist() == ["metone"]

    def test_extract_bam_data_without_records_returns_empty_frame(self):
        with patch(
            "airqo_etl_utils.airnow_utils.fetch_from_adapter",
            return_value=_result([]),
        ):
            data = AirnowDataUtils.extract_bam_data(
                "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"
            )

        assert data.empty


class TestUrbanBetterUtils:
    def test_extract_measurements_gives_one_row_per_reading_time(self):
        reading = {
            "time": 1782864000000,
            "device_id": "ab1",
            "latitude": 0.3,
            "longitude": 32.6,
        }
        records = [
            {**reading, "pollutant": "pm2.5", "value": 9.0},
            {**reading, "pollutant": "pm10", "value": 15.0},
        ]
        with patch(
            "airqo_etl_utils.sources.fetch_from_adapter",
            return_value=_result(records),
        ) as mock_fetch:
            data = UrbanBetterUtils.extract_measurements_from_air_beam(
                "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"
            )

        assert mock_fetch.call_args.args == (DeviceNetwork.AIRBEAM,)
        assert mock_fetch.call_args.kwargs["dates"] == [
            ("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")
        ]
        assert list(data.columns) == [
            "pm2_5",
            "timestamp",
            "device_id",
            "latitude",
            "longitude",
            "pm10",
            "network",
        ]
        assert data.to_dict("records") == [
            {
                "pm2_5": 9.0,
                "timestamp": pd.Timestamp("2026-07-01 00:00:00"),
                "device_id": "ab1",
                "latitude": 0.3,
                "longitude": 32.6,
                "pm10": 15.0,
                "network": "urbanbetter",
            }
        ]

    def test_extract_measurements_without_records_returns_empty_frame(self):
        with patch(
            "airqo_etl_utils.sources.fetch_from_adapter", return_value=_result([])
        ):
            data = UrbanBetterUtils.extract_measurements_from_air_beam(
                "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"
            )

        assert data.empty


class TestWeatherDataUtils:
    def test_get_weather_stations_gives_one_row_per_nearby_station(self):
        meta_data = AirQoDataUtils.flatten_meta_data(
            [
                {
                    "latitude": 0.3,
                    "longitude": 32.6,
                    "start_date_time": "2026-07-01T00:00:00Z",
                    "end_date_time": "2026-07-01T01:00:00Z",
                    "device_numbers": [1575539],
                }
            ]
        )
        stations = [
            {"code": "TA00001", "distance": 1.2, "name": "Station 1"},
            {"code": "TA00002", "distance": 4.5, "name": "Station 2"},
        ]
        with patch.object(
            DataApi, "get_nearest_weather_stations", autospec=True
        ) as mock_stations:
            mock_stations.return_value = stations
            data = WeatherDataUtils.get_weather_stations(meta_data)

        assert mock_stations.call_count == 1
        assert mock_stations.call_args.kwargs == {"latitude": 0.3, "longitude": 32.6}
        assert list(data.columns) == [
            "latitude",
            "longitude",
            "start_date_time",
            "end_date_time",
            "device_number",
            "station_code",
            "distance",
        ]
        assert data["station_code"].tolist() == ["TA00001", "TA00002"]
        assert data["distance"].tolist() == [1.2, 4.5]
        assert data["device_number"].tolist() == [1575539, 1575539]
