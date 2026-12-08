import uuid
import numpy as np
import pandas as pd
import json
import os
from pathlib import Path
from datetime import datetime, timedelta, timezone
from confluent_kafka import KafkaException
from typing import List, Dict, Any, Union, Tuple, Optional
import ast
from concurrent.futures import ThreadPoolExecutor, as_completed

from ..config import configuration as Config
from airqo_etl_utils.storage import GCSFileStorage, FileStorage
from ..bigquery_api import BigQueryApi
from airqo_etl_utils.data_api import DataApi
from airqo_etl_utils.sources import get_adapter
from ..airqo_gx_expectations import AirQoGxExpectations
from ..constants import (
    DeviceCategory,
    DeviceNetwork,
    Frequency,
    DataSource,
    DataType,
    MetaDataType,
    ColumnDataType,
)
from ..message_broker_utils import MessageBrokerUtils

from airqo_etl_utils.utils import Utils, drop_rows_with_bad_data
from ..date import DateUtils
from ..data_validator import DataValidationUtils
from ..cache import TTLCache
from ..config import configuration
import os
import time

import logging

logger = logging.getLogger("airflow.task")

max_workers = Config.MAX_WORKERS


class _ApiFormatMixin:

    @staticmethod
    def process_data_for_api(
        data: pd.DataFrame, frequency: Frequency
    ) -> List[Dict[str, Any]]:
        """
        Transform **CLEANED** device measurements into the payload format required by the API events endpoint.

        This function:
            - Ensures `timestamp` is converted to a string format expected by the API.
            - Retrieves device metadata from the device registry.
            - Merges measurement data with device metadata.
            - Restructures each row into a nested JSON-like dict for the events endpoint.

        Args:
            data(pd.DataFrame): Cleaned device measurements. Must contain:
                - "device_id", "device_number", "site_id", "timestamp", "latitude", "longitude", pollutant columns, etc.
            frequency(Frequency): The measurement frequency (e.g., hourly, daily).

        Returns:
            list[dict]: A list of measurement dicts ready to send to the API.
        """

        data["timestamp"] = pd.to_datetime(data["timestamp"], errors="coerce")
        data["timestamp"] = data["timestamp"].apply(DateUtils.date_to_str)
        devices = DataUtils.get_devices()
        devices = devices[["id", "device_id", "network"]]
        devices = devices.drop_duplicates(subset="device_id", keep="first")
        devices = devices.set_index("device_id")

        restructured_data = DataUtils.__device_registry_api_data(
            data, devices, frequency
        )

        return restructured_data

    def __device_registry_api_data(
        data: pd.DataFrame, devices: pd.DataFrame, frequency: Frequency
    ) -> List[Dict[str, Any]]:
        """
        Merge measurement rows with device metadata and format into the API's expected structure.

        Each row:
            - Is matched to its corresponding device details from the registry.
            - Includes pollutant values and calibrated equivalents (if both exist).
            - Adds location, network, frequency, and additional sensor metadata.

        Args:
            data(pd.DataFrame): Measurement data with required fields.
            devices(pd.DataFrame): Device metadata indexed by `device_id`, containing at least `_id` and `network`.
            frequency(Frequency): Measurement frequency.

        Returns:
            list[dict]: Structured measurement dicts suitable for the API.
        """
        known_mask = data["device_id"].isin(devices.index)
        for dev_id in data.loc[~known_mask, "device_id"].unique():
            logger.exception(f"Device number {dev_id} not found in device list")

        data = data[known_mask]

        merged = data.merge(
            devices.rename(columns={"id": "_id", "network": "_network"}),
            left_on="device_id",
            right_index=True,
            how="inner",
        )

        _SENSOR_KEYS = (
            "s1_pm2_5",
            "s1_pm10",
            "s2_pm2_5",
            "s2_pm10",
            "battery",
            "altitude",
            "wind_speed",
            "satellites",
            "hdop",
            "temperature",
            "humidity",
        )

        restructured_data = []
        for _, row in merged.iterrows():
            try:
                (
                    average_pollutants,
                    calibrated_pollutants,
                    uncalibrated_pollutants,
                ) = DataUtils.__averaged_calibrated_data_structure(row)

                row_data = {
                    "device": row["device_id"],
                    "device_id": row["_id"],
                    "site_id": row.get("site_id"),
                    "device_number": row["device_number"],
                    "network": row["_network"],
                    "location": {
                        k: {"value": row[k]} for k in ("latitude", "longitude")
                    },
                    "frequency": frequency.str,
                    "time": row["timestamp"],
                    **average_pollutants,  # Can be empty
                    **calibrated_pollutants,  # Can be empty
                    **uncalibrated_pollutants,  # Can be empty
                    # extra sensor metadata
                    **{k: {"value": row.get(k)} for k in _SENSOR_KEYS},
                }
                restructured_data.append(row_data)
            except Exception as e:
                logger.exception(
                    f"An error occurred while processing data for the api: {e}"
                )
        return restructured_data

    def __averaged_calibrated_data_structure(
        row: Dict,
    ) -> Tuple[Dict[str, Any], Dict[str, Any]]:
        """
        Build pollutant data structures for averaged and calibrated values.

        This function extracts pollutant measurements (`pm2_5`, `pm10`) and their calibrated values from a given `row` dictionary, but only includes entries if both the raw value and its calibrated counterpart (`<pollutant>_calibrated_value`) are present.

        Args:
            row(Dict): A dictionary containing pollutant values and possibly their calibrated values.
                Expected keys include:
                - "pm2_5", "pm10"
                - "pm2_5_calibrated_value", "pm10_calibrated_value"

        Returns:
            Tuple[Dict[str, Any], Dict[str, Any]]:
                - average_pollutants: A dict with keys like `"average_pm2_5"` and `"average_pm10"`, each containing:
                    {
                        "value": <raw_value>,
                        "calibratedValue": <calibrated_value>
                    }
                - calibrated_pollutants: A dict with keys `"pm2_5"` and `"pm10"` in the same structure.
                - uncalibrated_pollutants: A dict with keys `"pm2_5"` and `"pm10"` containing only the raw values if calibrated values are not present.
        """
        average_pollutants: Dict[str, Any] = {}
        calibrated_pollutants: Dict[str, Any] = {}
        uncalibrated_pollutants: Dict[str, Any] = {}

        for key in ("pm2_5", "pm10"):
            cal_key = f"{key}_calibrated_value"
            if key in row and cal_key in row:
                entry = {"value": row[key], "calibratedValue": row[cal_key]}
                average_pollutants[f"average_{key}"] = entry
                calibrated_pollutants[key] = entry

        if not average_pollutants:
            uncalibrated_pollutants = {
                f"average_{key}": {"value": row[key]}
                for key in ("pm2_5", "pm10")
                if key in row
            }

        return average_pollutants, calibrated_pollutants, uncalibrated_pollutants

    @staticmethod
    def map_and_extract_data(
        data_mapping: Dict[str, Union[str, Dict[str, List[str]]]],
        data: Union[List[Any], Dict[str, Any]],
    ) -> pd.DataFrame:
        """
        Map and extract specified fields from input data based on a provided mapping and extraction fields.

        Args:
            data_mapping (Dict[str, str]): A dictionary mapping source keys to target keys.
                Example: {"pm25": "pm2_5", "pm10": "pm10", "tp": "temperature"}
            data (Dict[str, Any]|): Input data containing raw key-value pairs to map and extract.
                Example:
                {
                    "pm25": {"conc": 21, "aqius": 73, "aqicn": 30},
                    "pm10": {"conc": 37, "aqius": 34, "aqicn": 37},
                    "pr": 100836,
                    "hm": 28,
                    "tp": 39.7,
                    "ts": "2024-11-24T13:14:40.000Z"
                }

        Returns:
            pd.Series: A pandas Series containing the mapped and extracted data.
        """

        def process_single_entry(entry: Dict[str, Any]) -> Dict[str, Any]:
            """
            Process a single dictionary entry and map its data based on the mapping.

            Args:
                entry (Dict[str, Any]): A single data entry.

            Returns:
                Dict[str, Any]: A dictionary with the mapped data.
            """
            row_data = {}

            # Process 'field8' mapping
            if "field8" in entry and isinstance(entry["field8"], str):
                field8_mapping = data_mapping.get("field8")
                try:
                    field8_values: List[str] = entry.pop("field8").split(",")
                    for index, target_key in field8_mapping.items():
                        if target_key not in row_data:
                            row_data[target_key] = (
                                field8_values[index]
                                if index < len(field8_values)
                                else None
                            )
                except (ValueError, TypeError, AttributeError) as e:
                    logger.warning(f"Error processing field8: {e}")

            # Process the remaining fields
            if isinstance(entry, dict):
                for key, value_data in entry.items():
                    target_key = data_mapping.get(key, None)
                    target_value = None
                    if isinstance(target_key, dict):
                        target_value = target_key.get("value")
                        target_key = target_key.get("key")

                    if target_key and target_key not in row_data:
                        if isinstance(value_data, dict):
                            extracted_value = DataUtils._extract_nested_value(
                                value_data, target_value
                            )
                        else:
                            extracted_value = value_data
                        row_data[target_key] = extracted_value
            return row_data

        if isinstance(data, dict):
            data = [data]
        elif not isinstance(data, list):
            raise ValueError(
                f"Invalid data format. Expected a dictionary or a list of dictionaries got {type(data)}"
            )

        processed_rows = [process_single_entry(entry) for entry in data]
        return pd.DataFrame(processed_rows)

    def _extract_nested_value(data: Dict[str, Any], key: str) -> Any:
        """
        Helper function to extract a nested value from a dictionary.

        Args:
            data (Dict[str, Any]): The input dictionary containing nested data.
            key (str): The key to extract the value for.

        Returns:
            Any: The extracted value or None if not found.
        """
        return data.get(key)

    # ----------------------------------------------------------------------------------
    # Lowcost
    # ----------------------------------------------------------------------------------
