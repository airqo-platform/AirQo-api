from datetime import datetime
from unittest.mock import patch

import pandas as pd

from airqo_etl_utils.airnow_utils import AirnowDataUtils
from airqo_etl_utils.airqo_utils import AirQoDataUtils
from airqo_etl_utils.constants import DeviceNetwork
from airqo_etl_utils.data_api import DataApi
from airqo_etl_utils.plume_labs_utils import PlumeLabsUtils
from airqo_etl_utils.purple_air_utils import PurpleDataUtils
from airqo_etl_utils.urban_better_utils import UrbanBetterUtils
from airqo_etl_utils.utils import Result
from airqo_etl_utils.weather_data_utils import WeatherDataUtils


def _result(records):
    return Result(data={"records": records, "meta": {}}, error=None)


class TestPlumeLabsUtils:
    def test_merge_gives_each_measure_the_position_nearest_in_time(self):
        """Fails when a measure gets another position than the nearest in time, when a tie takes the earlier position, when the rows of two sensors mix, or when a measure of a sensor without positions stays in the table."""
        measures = pd.DataFrame(
            {
                "pm2_5": [6.5, 8.5, 9.5, 7.5, 5.5, 4.5, 3.5],
                "timestamp": [
                    datetime(2026, 7, 1, 0, 12),
                    datetime(2026, 7, 1, 0, 4),
                    datetime(2026, 7, 1, 0, 22),
                    datetime(2026, 7, 1, 0, 5),
                    datetime(2026, 6, 30, 23, 58),
                    datetime(2026, 7, 1, 0, 5),
                    datetime(2026, 7, 1, 0, 3),
                ],
                "device_number": [103, 101, 101, 102, 101, 101, 103],
            }
        )
        positions = pd.DataFrame(
            {
                "horizontal_accuracy": [5.0, 6.0, 7.0, 8.0],
                "longitude": [32.50, 32.51, 32.53, 32.60],
                "latitude": [0.30, 0.31, 0.33, 0.40],
                "timestamp": [
                    datetime(2026, 7, 1, 0, 0),
                    datetime(2026, 7, 1, 0, 10),
                    datetime(2026, 7, 1, 0, 30),
                    datetime(2026, 7, 1, 0, 6),
                ],
                "device_number": [101, 101, 101, 103],
            }
        )

        merged = PlumeLabsUtils.merge_sensor_measures_and_positions(
            measures=measures, sensor_positions=positions
        )

        expected = pd.DataFrame(
            {
                "pm2_5": [8.5, 9.5, 5.5, 4.5, 6.5, 3.5],
                "timestamp": [
                    datetime(2026, 7, 1, 0, 4),
                    datetime(2026, 7, 1, 0, 22),
                    datetime(2026, 6, 30, 23, 58),
                    datetime(2026, 7, 1, 0, 5),
                    datetime(2026, 7, 1, 0, 12),
                    datetime(2026, 7, 1, 0, 3),
                ],
                "device_number": [101, 101, 101, 101, 103, 103],
                "latitude": [0.30, 0.33, 0.30, 0.31, 0.40, 0.40],
                "longitude": [32.50, 32.53, 32.50, 32.51, 32.60, 32.60],
                "horizontal_accuracy": [5.0, 7.0, 5.0, 6.0, 8.0, 8.0],
                "gps_device_timestamp": [
                    datetime(2026, 7, 1, 0, 0),
                    datetime(2026, 7, 1, 0, 30),
                    datetime(2026, 7, 1, 0, 0),
                    datetime(2026, 7, 1, 0, 10),
                    datetime(2026, 7, 1, 0, 6),
                    datetime(2026, 7, 1, 0, 6),
                ],
                "timestamp_abs_diff": [240.0, 480.0, 120.0, 300.0, 360.0, 180.0],
                "network": ["urbanbetter"] * 6,
            }
        )
        pd.testing.assert_frame_equal(merged, expected)

    def test_merge_of_a_run_without_measures_gives_an_empty_table(self):
        """Fails when a PlumeLabs run without measures stops the merge with an error."""
        merged = PlumeLabsUtils.merge_sensor_measures_and_positions(
            measures=pd.DataFrame(), sensor_positions=pd.DataFrame()
        )

        assert merged.empty

    def test_merge_of_a_run_without_positions_gives_an_empty_table(self):
        """Fails when the measures of a run without positions stay in the table without a location."""
        measures = pd.DataFrame(
            {
                "pm2_5": [8.5],
                "timestamp": [datetime(2026, 7, 1, 0, 4)],
                "device_number": [101],
            }
        )

        merged = PlumeLabsUtils.merge_sensor_measures_and_positions(
            measures=measures, sensor_positions=pd.DataFrame()
        )

        assert merged.empty


class TestPurpleDataUtils:
    def test_readings_carry_the_name_of_the_nasa_network(self):
        """Fails when the NASA readings carry another value than the network name in the network column."""
        readings = pd.DataFrame(
            {
                "time_stamp": ["2026-07-01T00:00:00Z", "2026-07-01T00:10:00Z"],
                "humidity": [45, 46],
                "pm2.5_atm": [8.5, 9.1],
            }
        )

        processed = PurpleDataUtils.process_data(data=readings)

        assert processed["network"].tolist() == [DeviceNetwork.NASA.str] * 2

    def test_run_without_readings_goes_through_the_bigquery_preparation(self):
        """Fails when a NASA run without readings stops the BigQuery preparation with an error."""
        readings = PurpleDataUtils.process_data(data=pd.DataFrame())

        with patch("airqo_etl_utils.purple_air_utils.BigQueryApi") as mock_bigquery:
            prepared = PurpleDataUtils.process_for_bigquery(readings)

        assert prepared.empty
        mock_bigquery.assert_not_called()


class TestAirnowDataUtils:
    def test_extract_bam_data_returns_records_with_network(self):
        """Fails when the BAM extraction asks another network than Met One, or returns the records without the network name."""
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
        """Fails when a BAM run without records stops the extraction with an error."""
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
        """Fails when the pollutants of one reading time land in separate rows, or when the row loses its device, position or network."""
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
        """Fails when an AirBeam run without records stops the extraction with an error."""
        with patch(
            "airqo_etl_utils.sources.fetch_from_adapter", return_value=_result([])
        ):
            data = UrbanBetterUtils.extract_measurements_from_air_beam(
                "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"
            )

        assert data.empty


class TestWeatherDataUtils:
    def test_get_weather_stations_gives_one_row_per_nearby_station(self):
        """Fails when a site loses one of its nearby stations, or when a station row loses the device number of the site."""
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
