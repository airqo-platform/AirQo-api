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
from airqo_etl_utils.sources import DataSourceAdapter, get_adapter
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


class _ExtractMixin:

    @staticmethod
    def extract_data_from_bigquery(
        datatype: DataType,
        start_date_time: str,
        end_date_time: str,
        frequency: Frequency,
        device_category: DeviceCategory,
        device_network: Optional[DeviceNetwork] = None,
        dynamic_query: Optional[bool] = False,
        remove_outliers: Optional[bool] = True,
        data_filter: Optional[Dict[str, Any]] = {},
        use_cache: Optional[bool] = False,
    ) -> pd.DataFrame:
        """
        Extract air quality data from BigQuery with filtering and cleaning options.

        Queries BigQuery tables for air quality measurements within specified time range
        and applies optional filtering, aggregation, and outlier removal. Supports
        different data types, frequencies, and device categories.

        Args:
            datatype (DataType): Type of data to extract from source asset
            start_date_time (str): Start of time range in ISO 8601 format
            end_date_time (str): End of time range in ISO 8601 format
            frequency (Frequency): Data frequency (RAW, HOURLY, etc.)
            device_category (DeviceCategory): Category of devices to query
            device_network (Optional[DeviceNetwork]): Network filter for devices
            dynamic_query (Optional[bool]): If True, returns aggregated data grouped
                                          by device identifiers. Defaults to False.
            remove_outliers (Optional[bool]): Whether to remove outliers. Defaults to True.
            data_filter (Optional[Dict[str, Any]]): Column filters e.g. {"device_id": ["aq_001"]}
            use_cache (Optional[bool]): Whether to use BigQuery cache. Defaults to False.

        Returns:
            pd.DataFrame: Cleaned DataFrame containing air quality data. Returns empty
                         DataFrame if no data found or extraction fails.

        Raises:
            ValueError: If frequency is unsupported or no table mapping found.

        Note:
            LOWCOST category is automatically mapped to GENERAL category for table lookup.
        """
        bigquery_api = BigQueryApi()
        table: str = None

        if datatype == DataType.CONSOLIDATED:
            data_filter.update({"device_category": device_category.str})

        if not device_category or device_category == DeviceCategory.LOWCOST:
            device_category = DeviceCategory.GENERAL

        table, _ = DataUtils._get_table(
            datatype, device_category, frequency, device_network
        )

        if not table:
            raise ValueError("No table information provided.")

        raw_data = bigquery_api.query_data(
            table=table,
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            network=device_network,
            dynamic_query=dynamic_query,
            where_fields=data_filter,
            use_cache=use_cache,
        )

        if not isinstance(raw_data, pd.DataFrame):
            raise ValueError(
                "No data returned from BigQuery query, but data was expected. Check your logs for more information"
            )

        if remove_outliers:
            raw_data = DataValidationUtils.remove_outliers_fix_types(raw_data)

        return raw_data

    @staticmethod
    def extract_most_recent_metadata_record(
        metadata_type: MetaDataType,
        unique_id: str,
        offset_column: str,
        frequency: Optional[Frequency] = Frequency.WEEKLY,
        filter: Dict[str, Any] = None,
        baseline_run: Optional[bool] = False,
        order: Optional[str] = "DESC",
    ) -> pd.DataFrame:
        """
        Extracts the most recent record for a specific metadata type and unique ID given some sort of ordering.

        Args:
            metadata_type (MetaDataType): The type of metadata to extract.
            unique_id (str): The unique ID of the record to extract.
            offset_column (str): The column to use for offsetting the results.
            frequency (Optional[Frequency]): The frequency of the data. Defaults to WEEKLY.
            filter (Dict[str, Any]): Additional filters to apply to the query.
            order (Optional[str]): The order of the results. Defaults to "DESC".

        Returns:
            pd.DataFrame: A DataFrame containing the most recent record.
        """
        big_query_api = BigQueryApi()
        try:
            # TODO : Refactor to avoid using hardcoded MetaDataType
            metadata_table, cols = DataUtils._get_metadata_table(
                MetaDataType.DATAQUALITYCHECKS, metadata_type
            )
        except Exception as e:
            logger.exception(f"Failed to get metadata table. {e}")
            return pd.DataFrame()

        data = big_query_api.fetch_record_by_order(
            metadata_table,
            unique_id,
            offset_column=offset_column,
            columns=cols,
            frequency=frequency,
            filter=filter,
            baseline_run=baseline_run,
            order=order,
        )
        return data

    @staticmethod
    def extract_purpleair_data(
        start_date_time: str, end_date_time: str
    ) -> pd.DataFrame:
        """
        Extract PurpleAir sensor data from NASA network devices for specified time range.

        Queries PurpleAir sensors deployed in the NASA network to collect air quality
        measurements. Enriches the data with device metadata including location
        coordinates and device identifiers.

        Args:
            start_date_time (str): Start datetime in ISO 8601 format
            end_date_time (str): End datetime in ISO 8601 format

        Returns:
            pd.DataFrame: Combined DataFrame containing sensor readings with metadata
                         (device_number, device_id, latitude, longitude). Returns
                         empty DataFrame if no data available for the time range.
                         A device without a PurpleAir sensor index is left out.

        Raises:
            RuntimeError: If every PurpleAir request of the run failed.

        Note:
            Uses DataSource.PURPLE_AIR for date range splitting and processes
            data from all NASA network devices in parallel queries.
        """
        all_data: List[Any] = []
        queries = 0
        failed_queries = 0
        devices = DataUtils.get_devices(device_network=DeviceNetwork.NASA)

        dates = Utils.query_dates_array(
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            data_source=DataSource.PURPLE_AIR,
        )

        for _, device in devices.iterrows():
            device_number = device["device_number"]
            device_id = device["device_id"]
            latitude = device["latitude"]
            longitude = device["longitude"]

            # A device number of -1 marks a device that has no PurpleAir sensor index.
            if pd.isna(device_number) or device_number == -1:
                logger.warning(
                    f"Device {device_id} has no PurpleAir sensor index and was left out."
                )
                continue

            for start, end in dates:
                queries += 1
                try:
                    query_data = DataUtils.query_purpleair_data(
                        start_date_time=start,
                        end_date_time=end,
                        device_number=device_number,
                    )
                except Exception as e:
                    # One failed sensor request leaves the data of the other requests in the run.
                    failed_queries += 1
                    logger.exception(f"PurpleAir data was not retrieved. {e}")
                    continue

                if not query_data.empty:
                    query_data = query_data.assign(
                        device_number=device_number,
                        device_id=device_id,
                        latitude=latitude,
                        longitude=longitude,
                    )
                    all_data.append(query_data)

        # The task fails only when every request failed; an empty result is a success.
        if queries and failed_queries == queries:
            raise RuntimeError("Every PurpleAir request failed.")
        return pd.concat(all_data, ignore_index=True) if all_data else pd.DataFrame()

    @staticmethod
    def query_purpleair_data(
        start_date_time: str, end_date_time: str, device_number: int
    ) -> pd.DataFrame:
        """
        Query PurpleAir API for specific sensor data within time range.

        Retrieves air quality measurements from a specific PurpleAir sensor
        through the PurpleAir adapter. Converts the records into a
        standardized pandas DataFrame format.

        Args:
            start_date_time (str): Start datetime in ISO 8601 format
            end_date_time (str): End datetime in ISO 8601 format
            device_number (int): PurpleAir sensor ID to query

        Returns:
            pd.DataFrame: DataFrame with sensor measurements using API response
                         fields as columns. Returns empty DataFrame if no data found.

        Raises:
            RuntimeError: If the request for the sensor failed.

        Note:
            Each record holds one measurement, keyed by the field names of the response.
        """
        # The device number of a NASA device holds its PurpleAir sensor index.
        result = get_adapter(DeviceNetwork.PURPLEAIR).fetch(
            {"sensor_index": device_number}, [(start_date_time, end_date_time)]
        )
        if result.error == DataSourceAdapter.FETCH_FAILED:
            raise RuntimeError(
                f"The PurpleAir request for sensor {device_number} failed."
            )
        return pd.DataFrame(result.data["records"])

    @staticmethod
    def remove_duplicated_device_measurements(data: pd.DataFrame) -> pd.DataFrame:
        """Remove the repeated rows of device measurements, with one row for each device and time inside a site."""
        exclude_cols = [
            data.device_number.name,
            data.latitude.name,
            data.longitude.name,
            data.network.name,
        ]
        return DataUtils.remove_duplicates(
            data=data,
            timestamp_col=data.timestamp.name,
            id_col=data.device_id.name,
            group_col=data.site_id.name,
            exclude_cols=exclude_cols,
        )

    @staticmethod
    def remove_duplicated_consolidated_measurements(data: pd.DataFrame) -> pd.DataFrame:
        """Remove the repeated rows of consolidated measurements, with one row for each device and time inside a site."""
        exclude_cols = [
            data.device_number.name,
            data.device_latitude.name,
            data.device_longitude.name,
            data.network.name,
        ]
        return DataUtils.remove_duplicates(
            data=data,
            timestamp_col=data.timestamp.name,
            id_col=data.device_id.name,
            group_col=data.site_id.name,
            exclude_cols=exclude_cols,
        )

    @staticmethod
    def remove_duplicated_weather_measurements(data: pd.DataFrame) -> pd.DataFrame:
        """Remove the repeated rows of weather measurements, with one row for each station and time."""
        exclude_cols = [data.station_code.name]
        return DataUtils.remove_duplicates(
            data=data,
            timestamp_col=data.timestamp.name,
            id_col=data.station_code.name,
            group_col=data.station_code.name,
            exclude_cols=exclude_cols,
        )

    @staticmethod
    def remove_duplicates(
        data: pd.DataFrame,
        timestamp_col: str,
        id_col: str,
        group_col: str,
        exclude_cols: Optional[List[str]] = None,
    ) -> pd.DataFrame:
        """
        Remove duplicate rows and fill missing values using intelligent grouping.

        Identifies and handles duplicate records based on ID and timestamp columns.
        For duplicates, fills missing values using forward/backward filling within
        groups, then retains only the first occurrence. Non-essential NaN rows are dropped.

        Args:
            data (pd.DataFrame): Input DataFrame to process
            timestamp_col (str): Column name containing timestamps for duplicate detection
            id_col (str): Column name for identifying duplicates (e.g., 'device_id')
            group_col (str): Column name for grouping during value filling (e.g., 'site_id')
            exclude_cols (Optional[List[str]]): Columns to exclude from forward/backward filling

        Returns:
            pd.DataFrame: Cleaned DataFrame with duplicates removed and missing values filled
                         intelligently within groups.

        Note:
            - Drops rows where all non-essential columns are NaN
            - Uses forward and backward filling within groups for duplicates
            - Preserves first occurrence of duplicate records after filling
        """
        data[timestamp_col] = pd.to_datetime(data[timestamp_col])

        exclude_cols = exclude_cols or []
        essential_cols = (
            [timestamp_col, id_col]
            if id_col == group_col
            else [timestamp_col, id_col, group_col]
        )
        non_essential_cols = [
            col for col in data.columns if col not in essential_cols + exclude_cols
        ]

        data.dropna(subset=non_essential_cols, how="all", inplace=True)

        # If grouping column is specified, drop rows where it is NaN
        if group_col in data.columns:
            data.dropna(subset=[group_col], inplace=True)

        data["duplicated"] = data.duplicated(keep=False, subset=[id_col, timestamp_col])

        # If no duplicates exist, clean up and return the data
        if not data["duplicated"].any():
            data.drop(columns=["duplicated"], inplace=True)
            return data

        duplicates = data[data["duplicated"]].copy()
        non_duplicates = data[~data["duplicated"]].copy()

        columns_to_fill = [
            col
            for col in duplicates.columns
            if col not in essential_cols + exclude_cols
        ]

        filled_duplicates = []
        for _, group in duplicates.groupby(group_col):
            group = group.sort_values(by=[timestamp_col, id_col])
            group[columns_to_fill] = (
                group[columns_to_fill].fillna(method="ffill").fillna(method="bfill")
            )
            group = group.drop_duplicates(subset=[id_col, timestamp_col], keep="first")
            filled_duplicates.append(group)

        duplicates = pd.concat(filled_duplicates, ignore_index=True)
        cleaned_data = pd.concat([non_duplicates, duplicates], ignore_index=True)

        cleaned_data.drop(columns=["duplicated"], inplace=True)

        return cleaned_data

    # --------------------------------------------------------------------
    # Weather Data
    # --------------------------------------------------------------------
