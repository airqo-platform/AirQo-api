import datetime
import logging

import pandas as pd

from .air_quality_utils import AirQualityUtils
from .constants import DeviceNetwork
from .data_validator import DataValidationUtils
from .sources import DataSourceAdapter, get_adapter

logger = logging.getLogger("airflow.task")


class PlumeLabsUtils:
    @staticmethod
    def _fetch_records(kind: str, start_date_time: str, end_date_time: str) -> list:
        """Fetch the PlumeLabs records of one kind, and raise when the fetch failed."""
        result = get_adapter(DeviceNetwork.PLUMELABS).fetch(
            {}, [(start_date_time, end_date_time)], kind
        )
        if result.error == DataSourceAdapter.FETCH_FAILED:
            raise RuntimeError(f"The PlumeLabs {kind} were not retrieved.")
        return result.data["records"]

    @staticmethod
    def _to_utc_datetime(timestamp: int) -> datetime.datetime:
        """Convert epoch seconds to a UTC datetime without a time zone, as the tables hold it."""
        return datetime.datetime.fromtimestamp(
            timestamp, datetime.timezone.utc
        ).replace(tzinfo=None)

    @staticmethod
    def extract_sensor_measures(
        start_date_time: str, end_date_time: str, network: DeviceNetwork
    ) -> pd.DataFrame:
        records = PlumeLabsUtils._fetch_records(
            "measures", start_date_time, end_date_time
        )
        if not records:
            return pd.DataFrame()

        frames = []
        for record in records:
            device_data = pd.json_normalize(record["data"])
            device_data["device_number"] = record["device_number"]
            device_data["device_id"] = record["device_id"]
            frames.append(device_data)
        data = pd.concat(frames, ignore_index=True)

        data.rename(
            columns={
                "pollutants.no2.value": "no2",
                "pollutants.voc.value": "voc",
                "pollutants.pm25.value": "pm2_5",
                "pollutants.pm10.value": "pm10",
                "pollutants.pm1.value": "pm1",
                "pollutants.no2.pi": "no2_pi",
                "pollutants.voc.pi": "voc_pi",
                "pollutants.pm25.pi": "pm2_5_pi",
                "pollutants.pm10.pi": "pm10_pi",
                "pollutants.pm1.pi": "pm1_pi",
                "date": "timestamp",
            },
            inplace=True,
        )
        data["timestamp"] = data["timestamp"].apply(PlumeLabsUtils._to_utc_datetime)
        data.loc[:, "network"] = network.str
        return data[
            [
                "no2",
                "no2_pi",
                "voc",
                "voc_pi",
                "pm2_5",
                "pm2_5_pi",
                "pm10",
                "pm10_pi",
                "pm1",
                "pm1_pi",
                "timestamp",
                "device_number",
                "device_id",
                "network",
            ]
        ]

    @staticmethod
    def extract_sensor_positions(
        start_date_time: str, end_date_time: str, network: DeviceNetwork
    ) -> pd.DataFrame:
        records = PlumeLabsUtils._fetch_records(
            "positions", start_date_time, end_date_time
        )
        if not records:
            return pd.DataFrame()

        frames = []
        for record in records:
            positions = pd.DataFrame(record["positions"])
            positions["device_number"] = record["device_number"]
            frames.append(positions)
        data = pd.concat(frames, ignore_index=True)
        data.rename(
            columns={
                "date": "timestamp",
            },
            inplace=True,
        )
        data["timestamp"] = data["timestamp"].apply(PlumeLabsUtils._to_utc_datetime)
        data.loc[:, "network"] = network.str
        return data[
            [
                "horizontal_accuracy",
                "longitude",
                "latitude",
                "timestamp",
                "device_number",
            ]
        ]

    @staticmethod
    def merge_sensor_measures_and_positions(
        measures: pd.DataFrame, sensor_positions: pd.DataFrame
    ) -> pd.DataFrame:
        """Give each measure the position of its sensor that is nearest in time, and leave out a measure of a sensor without positions.

        The rows come back by sensor, and in their given order within a sensor.
        """
        # A run without measures is a success, so an empty table goes through without a merge.
        if measures.empty:
            return measures
        # A measure of a mobile sensor without a position belongs to no place, so it is left out.
        if sensor_positions.empty:
            logger.info(
                f"No PlumeLabs positions were found, so {len(measures)} measures were left out."
            )
            return measures.iloc[0:0]

        measures["timestamp"] = pd.to_datetime(measures["timestamp"]).astype(
            "datetime64[ns]"
        )
        ordered = measures.assign(_given_order=range(len(measures)))
        positions = sensor_positions.assign(
            gps_device_timestamp=pd.to_datetime(sensor_positions["timestamp"]).astype(
                "datetime64[ns]"
            )
        )[
            [
                "device_number",
                "gps_device_timestamp",
                "latitude",
                "longitude",
                "horizontal_accuracy",
            ]
        ]
        sorted_measures = ordered.sort_values("timestamp", kind="stable")
        sorted_positions = positions.sort_values("gps_device_timestamp", kind="stable")

        def with_position(direction: str) -> pd.DataFrame:
            matched = pd.merge_asof(
                sorted_measures,
                sorted_positions,
                left_on="timestamp",
                right_on="gps_device_timestamp",
                by="device_number",
                direction=direction,
            )
            matched["timestamp_abs_diff"] = (
                (matched["gps_device_timestamp"] - matched["timestamp"])
                .abs()
                .dt.total_seconds()
            )
            return matched

        earlier = with_position("backward")
        later = with_position("forward")
        # A measure that is equally near to two positions takes the later one.
        use_later = later["gps_device_timestamp"].notna() & (
            earlier["gps_device_timestamp"].isna()
            | (later["timestamp_abs_diff"] <= earlier["timestamp_abs_diff"])
        )
        data = earlier.where(~use_later, later)
        data = data[
            list(ordered.columns)
            + [
                "latitude",
                "longitude",
                "horizontal_accuracy",
                "gps_device_timestamp",
                "timestamp_abs_diff",
            ]
        ]

        located = data.dropna(subset=["gps_device_timestamp"])
        if len(located) < len(data):
            logger.info(
                f"{len(data) - len(located)} PlumeLabs measures of sensors without positions were left out."
            )
        data = located.sort_values(
            ["device_number", "_given_order"], ignore_index=True
        ).drop(columns="_given_order")
        data.loc[:, "network"] = DeviceNetwork.URBANBETTER.str
        return data

    @staticmethod
    def clean_data(data: pd.DataFrame, add_air_quality: bool = True) -> pd.DataFrame:
        data = DataValidationUtils.remove_outliers_fix_types(data)
        if add_air_quality:
            data = AirQualityUtils.add_categorisation(data)
        return data
