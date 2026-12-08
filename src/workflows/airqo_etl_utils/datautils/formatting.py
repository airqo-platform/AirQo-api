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


class _FormattingMixin:
    def format_data_for_bigquery(
        data: pd.DataFrame,
        datatype: DataType,
        device_category: DeviceCategory,
        frequency: Frequency,
        device_network: Optional[DeviceNetwork] = None,
        extra_type: Optional[Any] = None,
    ) -> Tuple[pd.DataFrame, str]:
        """
        Formats a pandas DataFrame for BigQuery by ensuring all required columns are present
        and the timestamp column is correctly parsed to datetime.

        Args:
            data (pd.DataFrame): The input DataFrame to be formatted.
            data_type (DataType): The type of data (e.g., raw, averaged or processed).
            device_category (DeviceCategory): The category of the device (e.g., BAM, low-cost).
            frequency (Frequency): The data frequency (e.g., raw, hourly, daily).
            device_network (DeviceNetwork): The network the device is connected to.
            metadata_type (Optional[str]): The type of metadata to include (if any).
            extra_type (Any): Any additional type information.

        Returns:
            pd.DataFrame: A DataFrame formatted for BigQuery with required columns populated.
            str: Name of the table.

        Raises:
            KeyError: If the combination of data_type, device_category, and frequency is invalid.
            Exception: For unexpected errors during column retrieval or data processing.
        """
        big_query_api = BigQueryApi()
        table, cols = DataUtils._get_table(
            datatype, device_category, frequency, device_network, extra_type
        )
        # A run without data is a success, so an empty table goes through without formatting.
        if data.empty:
            logger.info(f"No data to format for {table}.")
            return pd.DataFrame(columns=cols), table

        timestamp_columns = big_query_api.get_columns(
            table=table, column_type=[ColumnDataType.TIMESTAMP]
        )
        try:
            for col in timestamp_columns:
                data[col] = pd.to_datetime(data[col], errors="coerce")
        except Exception as e:
            logger.exception(f"Possible table and column mismatch: {e}")
            raise
        if "timestamp" in data.columns:
            data.dropna(subset=["timestamp"], inplace=True)

        data = DataValidationUtils.fill_missing_columns(data=data, cols=cols)
        data = DataValidationUtils.remove_outliers_fix_types(data)
        return data[cols], table

    @staticmethod
    def transform_for_bigquery_weather(data: pd.DataFrame) -> pd.DataFrame:
        """
        Transforms the input DataFrame to match the schema of the BigQuery hourly weather table.

        This function retrieves the required columns from the BigQuery hourly weather table and populates any missing columns in the input DataFrame.

        Args:
            data(pd.DataFrame): The input DataFrame containing weather data that needs to be transformed.

        Returns:
            pd.DataFrame: A transformed DataFrame that includes all required columns for the BigQuery hourly weather table, with missing columns populated.
        """
        bigquery = BigQueryApi()
        cols = bigquery.get_columns(table=bigquery.hourly_weather_table)
        return DataValidationUtils.fill_missing_columns(data=data, cols=cols)

    @staticmethod
    def get_devices_kafka(group_id: str) -> pd.DataFrame:
        """
        Fetches and returns a DataFrame of devices from the 'devices-topic' Kafka topic.

        Args:
            group_id (str): The consumer group ID used to track message consumption from the topic.

        Returns:
            pd.DataFrame: A DataFrame containing the list of devices, where each device is represented as a row.
                      If any errors occur during the process, an empty DataFrame is returned.
        """
        broker = MessageBrokerUtils()
        devices_list: List = []

        for message in broker.consume_from_topic(
            topic="devices-topic",
            group_id=group_id,
            auto_offset_reset="earliest",
            auto_commit=False,
        ):
            try:
                key = message.get("key", None)
                try:
                    value = json.loads(message.get("value", None))
                except json.JSONDecodeError as e:
                    logger.exception(f"Error decoding JSON: {e}")
                    continue

                if not key or not value.get("device_id"):
                    logger.warning(
                        f"Skipping message with key: {key}, missing 'device_id'."
                    )
                    continue

                devices_list.append(value)
            except KafkaException as e:
                logger.exception(f"Error while consuming message: {e}")
            continue

        try:
            devices = pd.DataFrame(devices_list)
        except Exception as e:
            logger.exception(f"Failed to convert consumed messages to DataFrame: {e}")
            # Return empty DataFrame on failure
            devices = pd.DataFrame()

        if "device_name" in devices.columns.tolist():
            devices.drop_duplicates(subset=["device_name"], keep="last")
        elif "device_id" in devices.columns.tolist():
            devices.drop_duplicates(subset=["device_id"], keep="last")

        return devices

    @staticmethod
    def process_raw_data_for_message_broker(data: pd.DataFrame) -> pd.DataFrame:
        """Prepare raw readings for the message broker: the frequency is raw, the time is text, the device identifier becomes the device name, and the site name replaces the site identifier."""
        data = data.copy()
        data["frequency"] = Frequency.RAW.str
        data["timestamp"] = pd.to_datetime(data["timestamp"]).dt.strftime(
            "%Y-%m-%dT%H:%M:%SZ"
        )
        data.rename(columns={"device_id": "device_name"}, inplace=True)

        sites = DataUtils.get_sites()
        site_names = dict(zip(sites["id"], sites["name"]))
        data["site_name"] = data["site_id"].map(site_names)
        unnamed = data.loc[data["site_name"].isna(), "site_id"].dropna().unique()
        if len(unnamed):
            logger.warning(f"The site list holds no name for the sites {list(unnamed)}.")
        return data.drop(columns=["site_id"])

    @staticmethod
    def process_data_for_message_broker(
        data: pd.DataFrame,
        frequency: Frequency = Frequency.HOURLY,
    ) -> pd.DataFrame:
        """
        Processes the input DataFrame for message broker consumption based on the specified network, frequency.

        Args:
            data (pd.DataFrame): The input data to be processed.
            frequency (Frequency): The data frequency (e.g., hourly), defaults to Frequency.HOURLY.

        Returns:
            pd.DataFrame: The processed DataFrame ready for message broker consumption.
        """

        data["frequency"] = frequency.str
        data["timestamp"] = pd.to_datetime(data["timestamp"])
        data["timestamp"] = data["timestamp"].dt.strftime("%Y-%m-%dT%H:%M:%SZ")

        devices = DataUtils.get_devices()

        try:
            data.rename(columns={"device_id": "device_name"}, inplace=True)
            devices.rename(
                columns={
                    "device_id": "device_name",
                    "latitude": "device_latitude",
                    "longitude": "device_longitude",
                },
                inplace=True,
            )
            devices = devices[
                [
                    "device_name",
                    "site_id",
                    "device_latitude",
                    "device_longitude",
                    "network",
                ]
            ]

            data = pd.merge(
                left=data,
                right=devices,
                on=["device_name", "site_id", "network"],
                how="left",
            )
        except KeyError as e:
            logger.exception(
                f"KeyError: The key(s) '{e.args}' are not available in the returned devices data."
            )
            return None
        except Exception as e:
            logger.exception(f"An error occured: {e}")
            return None
        return data

    # Clarity
    def _flatten_location_coordinates_clarity(coordinates: str) -> pd.Series:
        """
        Extracts latitude and longitude from a string representation of coordinates.

        Args:
            coordinates(str): A string containing a list or tuple with two numeric values representing latitude and longitude (e.g., "[37.7749, -122.4194]").

        Returns:
            pd.Series: A Pandas Series containing two values:
                    - latitude (float) at index 0
                    - longitude (float) at index 1
                    If parsing fails or the format is invalid, returns Series([None, None]).
        """
        try:
            coords = ast.literal_eval(coordinates)

            if isinstance(coords, (list, tuple)) and len(coords) == 2:
                return pd.Series(coords)
        except (ValueError, SyntaxError):
            logger.exception("Error occurred while cleaning up coordinates")

        return pd.Series([None, None])

    def _transform_clarity_data(data: pd.DataFrame) -> pd.DataFrame:
        """
        Transforms Clarity API data by renaming columns, extracting location details,
        mapping devices, and ensuring required columns are present.

        Args:
            data(pd.DataFrame): The input data frame containing raw Clarity API data.

        Returns:
            pd.DataFrame: The transformed data frame with cleaned and formatted data.

        Processing Steps:
        1. Renames columns for consistency.
        2. Extracts latitude and longitude from the `location.coordinates` field.
        3. Adds site and device details from the `device_id` field.
        4. Retrieves required columns from BigQuery and fills missing ones.
        5. Removes outliers before returning the final dataset.
        """
        data.rename(
            columns={
                "time": "timestamp",
                "deviceCode": "device_id",
                "characteristics.pm2_5ConcMass.value": "pm2_5",
                "characteristics.pm2_5ConcMass.raw": "pm2_5_raw_value",
                "characteristics.pm2_5ConcMass.calibratedValue": "pm2_5_calibrated_value",
                "characteristics.pm10ConcMass.value": "pm10",
                "characteristics.pm10ConcMass.raw": "pm10_raw_value",
                "characteristics.pm10ConcMass.calibratedValue": "pm10_calibrated_value",
                "characteristics.pm1ConcMass.value": "pm1",
                "characteristics.pm1ConcMass.raw": "pm1_raw_value",
                "characteristics.pm1ConcMass.calibratedValue": "pm1_calibrated_value",
                "characteristics.no2Conc.value": "no2",
                "characteristics.no2Conc.raw": "no2_raw_value",
                "characteristics.no2Conc.calibratedValue": "no2_calibrated_value",
                "characteristics.windSpeed.value": "wind_speed",
                "characteristics.temperature.value": "temperature",
                "characteristics.relHumid.value": "humidity",
                "characteristics.altitude.value": "altitude",
            },
            inplace=True,
        )

        data[["latitude", "longitude"]] = data["location.coordinates"].apply(
            DataUtils._flatten_location_coordinates_clarity
        )

        devices = DataUtils.get_devices()
        data[["site_id", "device_number"]] = data["device_id"].apply(
            lambda device_id: DataUtils._add_site_and_device_details(
                devices=devices, device_id=device_id
            )
        )

        big_query_api = BigQueryApi()
        required_cols = big_query_api.get_columns(
            table=big_query_api.hourly_measurements_table
        )
        data = DataValidationUtils.fill_missing_columns(data=data, cols=required_cols)
        data = data[required_cols]

        return DataValidationUtils.remove_outliers_fix_types(data)

    def _add_site_and_device_details(devices: pd.DataFrame, device_id) -> pd.Series:
        """
        Retrieves site and device details for a given device ID from the provided DataFrame.

        This function filters the `devices` DataFrame to find a row matching the specified `device_id`.
        If a matching device is found, it returns a pandas Series containing the `site_id` and
        `device_number` associated with that device. If no matching device is found or an error occurs,
        it returns a Series with None values.

        Args:
            devices(pd.DataFrame): A DataFrame containing device information, including 'device_id'.
            device_id(str): The ID of the device to search for in the DataFrame.

        Returns:
            pd.Series: A Series containing 'site_id' and 'device_number' for the specified device ID,
                    or None values if the device is not found or an error occurs.
        """
        try:
            filtered_devices = devices.loc[devices.device_id == device_id]
            if not filtered_devices.empty:
                result = filtered_devices.iloc[0]
                return pd.Series(
                    {
                        "site_id": result.get("site_id", None),
                        "device_number": result.get("device_number", None),
                    }
                )
        except Exception as e:
            logger.exception(f"An erro has occurred: {e}")

        logger.info("No matching device_id found.")
        return pd.Series({"site_id": None, "device_number": None})

    def _get_table(
        datatype: DataType,
        device_category: DeviceCategory,
        frequency: Optional[Frequency] = None,
        device_network: Optional[DeviceNetwork] = None,
        extra_type: Optional[Any] = None,
    ) -> Tuple[str, List[str]]:
        """
        Retrieves the appropriate BigQuery table name and its column names based on the given parameters.

        Args:
            datatype(DataType): The type of data to retrieve (e.g., EXTRAS, AIR_QUALITY).
            device_category(DeviceCategory): The category of the device.
            frequency(Frequency): The data collection frequency.
            device_network(DeviceNetwork, optional): The device network, required for EXTRAS data.
            extra_type(Any, optional): The specific extra type, required for EXTRAS data.

        Returns:
            Tuple[str, List[str]]: A tuple containing:
                - The table name (str) if found, otherwise None.
                - A list of column names if found, otherwise an empty list.

        Raises:
            KeyError: If the combination of parameters does not exist in the data source.
            Exception: Logs and handles unexpected errors during retrieval.
        """
        bigquery = BigQueryApi()
        frequency_: Frequency = frequency
        if frequency_ in Config.extra_time_grouping:
            frequency_ = Frequency.HOURLY
        try:
            datasource = Config.DataSource
            if datatype == DataType.EXTRAS:
                table = datasource.get(datatype).get(device_network).get(extra_type)
            else:
                table = datasource.get(datatype).get(device_category).get(frequency_)
            cols = bigquery.get_columns(table=table)
            return table, cols
        except KeyError:
            logger.exception(
                f"Invalid combination: {datatype.str}, {device_category.str}, {frequency.str}, {extra_type}"
            )
        except Exception as e:
            logger.exception(
                f"An unexpected error occurred during column retrieval: {e}"
            )
        return None, []

    def get_columns(table: str) -> List[str]:
        """
        Retrieves the column names for a specified BigQuery table.

        Args:
            table (str): The name of the BigQuery table.
        Returns:
            List[str]: A list of column names for the specified table. If the table does not exist or an error occurs, returns an empty list.
        """
        bigquery = BigQueryApi()
        try:
            cols = bigquery.get_columns(table=table)
            return cols
        except Exception as e:
            logger.exception(
                f"An unexpected error occurred during column retrieval: {e}"
            )
        return []

    def _get_metadata_table(
        metadata_type: MetaDataType,
        category: Union[DeviceCategory, MetaDataType],
    ) -> Tuple[Optional[str], List[str]]:
        """
        Retrieve the BigQuery metadata table name and its column names based on the given parameters.

        This function determines the appropriate metadata table and its schema for the specified metadata type
        and category. It queries the BigQuery API to fetch the column names for the table.

        Args:
            metadata_type (MetaDataType): The type of metadata to retrieve (e.g., DEVICES, SITES).
            category (Union[DeviceCategory, MetaDataType]): The category or metadata type.

        Returns:
            Tuple[Optional[str], List[str]]:
                - The table name (str) if found, otherwise None.
                - A list of column names (List[str]) if found, otherwise an empty list.

        Raises:
            KeyError: If the combination of metadata_type and category does not exist in the configuration.
            Exception: Logs and handles unexpected errors during table or column retrieval.

        Notes:
            - The `Config.MetaDataStore` dictionary is used to map metadata types and categories to table names.
            - If the table name is not found or an error occurs, the function returns `None` and an empty list.
        """
        bigquery = BigQueryApi()
        try:
            datasource = Config.MetaDataStore
            table = datasource.get(metadata_type)
            if isinstance(table, dict):
                table = table.get(category)
            cols = bigquery.get_columns(table=table)
            return table, cols
        except KeyError:
            logger.exception(
                f"Invalid combination of metadata_type: {metadata_type} and category: {category}"
            )
        except Exception as e:
            logger.exception(
                f"An unexpected error occurred during table or column retrieval: {e}"
            )
        return None, []
