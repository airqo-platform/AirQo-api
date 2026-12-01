import numpy as np
import pandas as pd

from airqo_etl_utils.datautils import DataUtils

FIRST_READING_TIME = "2026-07-01T00:00:00Z"
SECOND_READING_TIME = "2026-07-01T00:05:00Z"

PARAMETERS = [
    "temperature",
    "humidity",
    "wind_speed",
    "atmospheric_pressure",
    "radiation",
    "vapor_pressure",
    "wind_gusts",
    "precipitation",
    "wind_direction",
]


def _reading(value, variable, station, time=FIRST_READING_TIME):
    return {"value": value, "variable": variable, "station": station, "time": time}


def _expected(rows, columns=None):
    """Build the transformed frame; a parameter that a row leaves out is empty."""
    columns = columns or ["timestamp", "station_code"] + PARAMETERS
    frame = pd.DataFrame(
        [{parameter: np.nan for parameter in PARAMETERS} | row for row in rows]
    )[columns]
    frame["timestamp"] = pd.to_datetime(frame["timestamp"], utc=True)
    return frame


class TestTransformWeatherData:
    def test_gives_one_row_per_station_and_time_with_parameters_in_first_seen_order(
        self,
    ):
        """Fails when the row order, the column order, a column type, the numeric precision or the humidity percentage changes."""
        data = pd.DataFrame(
            [
                _reading(23.4, "te", "TA00002"),
                _reading(0.83, "rh", "TA00002"),
                _reading(3.75, "sm", "TA00002"),
                _reading(1.25, "ws", "TA00001"),
                _reading(20.5, "te", "TA00001", SECOND_READING_TIME),
            ]
        )

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [
                {
                    "timestamp": FIRST_READING_TIME,
                    "station_code": "TA00001",
                    "wind_speed": 1.25,
                },
                {
                    "timestamp": SECOND_READING_TIME,
                    "station_code": "TA00001",
                    "temperature": 20.5,
                },
                {
                    "timestamp": FIRST_READING_TIME,
                    "station_code": "TA00002",
                    "temperature": 23.399999618530273,
                    "humidity": 82.99999833106995,
                },
            ],
            columns=[
                "timestamp",
                "station_code",
                "wind_speed",
                "temperature",
                "humidity",
                "atmospheric_pressure",
                "radiation",
                "vapor_pressure",
                "wind_gusts",
                "precipitation",
                "wind_direction",
            ],
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)

    def test_readings_that_arrive_out_of_time_order_give_rows_in_time_order(self):
        """Fails when the rows of a station follow the arrival order and not the time order."""
        data = pd.DataFrame(
            [
                _reading(20.5, "te", "TA00001", SECOND_READING_TIME),
                _reading(1.25, "ws", "TA00001"),
            ]
        )

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [
                {
                    "timestamp": FIRST_READING_TIME,
                    "station_code": "TA00001",
                    "wind_speed": 1.25,
                },
                {
                    "timestamp": SECOND_READING_TIME,
                    "station_code": "TA00001",
                    "temperature": 20.5,
                },
            ],
            columns=[
                "timestamp",
                "station_code",
                "wind_speed",
                "temperature",
                "humidity",
                "atmospheric_pressure",
                "radiation",
                "vapor_pressure",
                "wind_gusts",
                "precipitation",
                "wind_direction",
            ],
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)

    def test_repeated_reading_keeps_the_last_value(self):
        """Fails when a repeated reading for one station, time and variable keeps another value than the last."""
        data = pd.DataFrame(
            [_reading(21.5, "te", "TA00001"), _reading(22.5, "te", "TA00001")]
        )

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [
                {
                    "timestamp": FIRST_READING_TIME,
                    "station_code": "TA00001",
                    "temperature": 22.5,
                }
            ]
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)

    def test_repeated_reading_with_an_empty_last_value_gives_an_empty_value(self):
        """Fails when an empty last reading lets an earlier value through."""
        data = pd.DataFrame(
            [_reading(21.5, "te", "TA00001"), _reading(None, "te", "TA00001")]
        )

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [{"timestamp": FIRST_READING_TIME, "station_code": "TA00001"}]
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)

    def test_time_with_only_unmapped_variables_keeps_an_empty_row(self):
        """Fails when a station time that holds only unmapped variables loses its row."""
        data = pd.DataFrame(
            [
                _reading(21.5, "te", "TA00001"),
                _reading(3.75, "sm", "TA00001", SECOND_READING_TIME),
            ]
        )

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [
                {
                    "timestamp": FIRST_READING_TIME,
                    "station_code": "TA00001",
                    "temperature": 21.5,
                },
                {"timestamp": SECOND_READING_TIME, "station_code": "TA00001"},
            ]
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)

    def test_time_with_only_empty_values_keeps_an_empty_row(self):
        """Fails when a station time whose mapped readings are all empty loses its row."""
        data = pd.DataFrame(
            [
                _reading(21.5, "te", "TA00001"),
                _reading(None, "te", "TA00001", SECOND_READING_TIME),
            ]
        )

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [
                {
                    "timestamp": FIRST_READING_TIME,
                    "station_code": "TA00001",
                    "temperature": 21.5,
                },
                {"timestamp": SECOND_READING_TIME, "station_code": "TA00001"},
            ]
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)

    def test_parameter_that_is_empty_in_every_reading_keeps_its_first_seen_position(
        self,
    ):
        """Fails when a parameter with no value in the batch moves to another column position."""
        data = pd.DataFrame(
            [
                _reading(None, "ws", "TA00001"),
                _reading(21.5, "te", "TA00001"),
            ]
        )

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [
                {
                    "timestamp": FIRST_READING_TIME,
                    "station_code": "TA00001",
                    "temperature": 21.5,
                }
            ],
            columns=[
                "timestamp",
                "station_code",
                "wind_speed",
                "temperature",
                "humidity",
                "atmospheric_pressure",
                "radiation",
                "vapor_pressure",
                "wind_gusts",
                "precipitation",
                "wind_direction",
            ],
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)

    def test_batch_with_only_unmapped_variables_gives_empty_rows(self):
        """Fails when a batch that holds no mapped variable loses its rows or its parameter columns."""
        data = pd.DataFrame([_reading(3.75, "sm", "TA00001")])

        transformed = DataUtils.transform_weather_data(data)

        expected = _expected(
            [{"timestamp": FIRST_READING_TIME, "station_code": "TA00001"}]
        )
        pd.testing.assert_frame_equal(transformed, expected, check_exact=True)
