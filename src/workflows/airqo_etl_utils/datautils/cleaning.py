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


class _CleaningMixin:
    @staticmethod
    def aggregate_low_cost_sensors_data(data: pd.DataFrame) -> pd.DataFrame:
        """
        Aggregates low-cost sensor data by resampling numeric fields to hourly averages. This method processes the input DataFrame by grouping data by `device_id` and
        resampling numeric columns on an hourly basis. It ensures that required metadata columns are preserved and handles missing or invalid data gracefully.

        Args:
            data(pd.DataFrame): A pandas DataFrame containing cleaned low-cost sensor data. Must include `timestamp` and `device_id` columns.

        Returns:
            pd.DataFrame: A DataFrame containing hourly averages of numeric fields, with metadata columns preserved.
        """

        required_columns = {"timestamp", "device_id"}
        if not required_columns.issubset(data.columns):
            raise ValueError(
                f"Input data must contain the following columns: {required_columns}"
            )

        data["timestamp"] = pd.to_datetime(data["timestamp"], errors="coerce")

        try:
            # TODO: Make this more dynamic and device-type agnostic
            # Might drop some columns if not included in group metadata
            group_metadata = (
                data[
                    [
                        "device_id",
                        "site_id",
                        "device_number",
                        "network",
                        "device_category",
                        "last_updated",
                    ]
                ]
                .drop_duplicates("device_id")
                .set_index("device_id")
            )
        except KeyError as e:
            logger.exception(f"Missing required metadata columns: {e}")
            return pd.DataFrame(columns=data.columns)

        numeric_columns = data.select_dtypes(include=["number"]).columns.difference(
            ["device_number"]
        )
        data_for_aggregation = data[["timestamp", "device_id"] + list(numeric_columns)]

        try:
            aggregated = (
                data_for_aggregation.groupby("device_id")
                .apply(lambda group: group.resample("1H", on="timestamp").mean())
                .reset_index()
            )
            aggregated = aggregated.merge(group_metadata, on="device_id", how="left")
        except Exception as e:
            logger.exception(f"Aggregation error: {e}")
            aggregated = pd.DataFrame(columns=data.columns)

        return drop_rows_with_bad_data("number", aggregated, exclude=["device_number"])

    @staticmethod
    def clean_mobile_raw_data(data: pd.DataFrame) -> pd.DataFrame:
        """Clean the raw readings of the mobile devices, and return an empty table for a run that gave an empty table."""
        if data.empty:
            return pd.DataFrame()
        return DataUtils.clean_low_cost_sensor_data(
            data=data, device_category=DeviceCategory.MOBILE, data_type=DataType.RAW
        )

    @staticmethod
    def clean_low_cost_sensor_data(
        data: pd.DataFrame,
        device_category: DeviceCategory,
        data_type: DataType,
        frequency: Frequency = None,
        remove_outliers: Optional[bool] = True,
    ) -> pd.DataFrame:
        """
        Cleans low-cost sensor data by performing outlier removal, raw data quality checks,
        timestamp conversion, duplicate removal, and network-specific calculations.

        The cleaning process includes:
        1. Optional removal of outliers.
        2. Device-specific raw data quality checks.
        3. Conversion of the 'timestamp' column to pandas datetime format.
        4. Removal of duplicate rows based on 'timestamp' and 'device_id'.
        5. Computation of mean values for PM2.5 and PM10 raw data, specifically for the AirQo network.

        Args:
            data(pd.DataFrame): The input data to be cleaned.
            device_category(DeviceCategory): The category of the device, as defined in the DeviceCategory enum.
            frequency(Frequency): This is the frequency of the dag that executed this method.
            remove_outliers(bool, optional): Determines whether outliers should be removed. Defaults to True.

        Returns:
            pd.DataFrame: The cleaned DataFrame.

        Raises:
            KeyError: If there are issues with the 'timestamp' column during processing.

        Notes:
            #TODO Find a better way to extract frequency of dag that is executing the method. #
        """
        # It's assumed that if a row has no site_id, it could be from an undeployed device.
        if (
            device_category != DeviceCategory.MOBILE
        ):  # Temporary until location data requirements for mobile data are revised.
            data.dropna(subset=["site_id"], how="any", inplace=True)

        if remove_outliers:
            data = DataValidationUtils.remove_outliers_fix_types(data)

        # Perform data quality checks on separate thread.
        if frequency and frequency == Frequency.HOURLY:
            # Pass copy as pandas does not guarantee returned data to be a view or copy
            DataUtils.execute_data_quality_checks(
                device_category,
                data_type,
                data[data["network"] == DeviceNetwork.AIRQO.str].copy(),
                frequency,
                async_mode=False,
            )

        try:
            networks = set(data.network.unique())
            dropna_subset = []

            if "airqo" in networks:
                if "vapor_pressure" in data.columns:
                    values = pd.to_numeric(data["vapor_pressure"], errors="coerce")
                    converted = values * 0.1
                    mask_valid = ~values.isna()
                    data.loc[:, "vapor_pressure"] = converted[mask_valid]

                # Airqo devices specific fields
                dropna_subset.extend(["s1_pm2_5", "s2_pm2_5", "s1_pm10", "s2_pm10"])

            if networks - {"airqo"}:
                # Expected fields from non-airqo devices
                dropna_subset.extend(["pm2_5", "pm10"])

            data.dropna(
                subset=dropna_subset,
                how="all",
                inplace=True,
            )
            data.dropna(subset=["timestamp"], inplace=True)
            data["timestamp"] = pd.to_datetime(data["timestamp"])
            data["last_updated"] = DateUtils.date_to_str(datetime.now(timezone.utc))
        except Exception as e:
            logger.exception(
                f"There is an issue with the timestamp column. Shape of data: {data.shape}"
            )
            raise KeyError(
                f"An error has occurred with the 'timestamp' column: {e}"
            ) from e

        data.drop_duplicates(
            subset=["timestamp", "device_id"], keep="first", inplace=True
        )
        # columns to drop rows from if all are NaN
        lc_raw_cols = ["s1_pm2_5", "s2_pm2_5", "s1_pm10", "s2_pm10", "pm2_5", "pm10"]
        unique_networks = set(data.network.unique())
        if unique_networks == {"airqo"}:  # Cleaner way to check "only airqo exists"
            to_remove = {"pm2_5", "pm10"}
            lc_raw_cols = [col for col in lc_raw_cols if col not in to_remove]

        # If only airqo data is present, drop rows where all raw columns are NaN
        data.dropna(
            subset=lc_raw_cols,
            how="all",
            inplace=True,
        )

        return data

    # ----------------------------------------------------------------------------------
    # BAM data
    # ----------------------------------------------------------------------------------
    @staticmethod
    def clean_bam_data(
        data: pd.DataFrame, datatype: DataType, frequency: Frequency
    ) -> pd.DataFrame:
        """
        Cleans and transforms BAM data for BigQuery insertion.

        This function processes the input DataFrame by removing outliers, dropping duplicate entries based on timestamp and device number, and renaming columns according to a
        specified mapping. It also adds a network identifier and ensures that all required columns for the BigQuery BAM hourly measurements table are present.

        Args:
            data(pd.DataFrame): The input DataFrame containing BAM data with columns such as 'timestamp' and 'device_number'.

        Returns:
            pd.DataFrame: A cleaned DataFrame containing only the required columns, with outliers removed, duplicates dropped, and column names mapped according to the defined configuration.
        """
        remove_outliers = True
        data["network"] = DeviceNetwork.AIRQO.str

        if datatype == DataType.RAW:
            remove_outliers = False
        else:
            data.rename(columns=Config.AIRQO_BAM_MAPPING, inplace=True)
        data = DataValidationUtils.remove_outliers_fix_types(
            data, remove_outliers=remove_outliers
        )
        data.dropna(subset=["timestamp"], inplace=True)

        data["timestamp"] = pd.to_datetime(data["timestamp"], errors="coerce")

        data.drop_duplicates(
            subset=["timestamp", "device_number"], keep="first", inplace=True
        )
        _, required_cols = DataUtils._get_table(datatype, DeviceCategory.BAM, frequency)
        data = DataValidationUtils.fill_missing_columns(data=data, cols=required_cols)
        data = data[required_cols]

        if datatype == DataType.AVERAGED:
            # This is so that averaged data is always cleaned of reference monitor device codes which are sometimes transmitted in the raw data but should not be included in the averaged data.
            data.dropna(subset=["pm2_5", "pm10"], how="all", inplace=True)
        return drop_rows_with_bad_data("number", data, exclude=["device_number"])

    @staticmethod
    def process_bam_data_airnow(data: pd.DataFrame) -> pd.DataFrame:
        """
        Processes raw BAM device data by matching it to corresponding device details and constructing
        a structured DataFrame of air quality measurements.

        Steps:
        1. Maps each device code to its corresponding device details using a device mapping.
        2. Iterates over the input DataFrame, validates the device details, and retrieves pollutant values.
        3. Constructs a list of air quality measurements with relevant device information and pollutant data.
        4. Removes outliers from the processed data.

        Args:
            data(pd.DataFrame): A DataFrame containing raw BAM device data, with columns such as 'FullAQSCode', 'Parameter', 'Value', 'Latitude', 'Longitude', and 'UTC'.

        Returns:
            pd.DataFrame: A cleaned and structured DataFrame containing processed air quality data. The resulting DataFrame includes columns such as 'timestamp', 'network', 'site_id', 'device_id', and pollutant values ('pm2_5', 'pm10', 'no2', etc.).
        """
        air_now_data = []

        devices = DataUtils.get_devices(
            device_category=DeviceCategory.BAM, device_network=DeviceNetwork.METONE
        )
        device_mapping = {
            device_code: device
            for device in devices.to_dict(orient="records")
            for device_code in ast.literal_eval(device.get("device_codes", []))
        }
        for _, row in data.iterrows():
            pollutant_value = {"pm2_5": None, "pm10": None, "no2": None}
            try:
                # Temp external device id  # Lookup device details based on FullAQSCode
                device_id_ = str(row["FullAQSCode"])
                device_details = device_mapping.get(device_id_)

                if not device_details:
                    logger.exception(f"Device with ID {device_id_} not found")
                    continue

                parameter_col_name = (
                    Config.device_config_mapping.get(DeviceCategory.BAM.str, {})
                    .get("mapping", {})
                    .get(DeviceNetwork.METONE.str, {})
                    .get(row["Parameter"].lower(), None)
                )
                if parameter_col_name and parameter_col_name in pollutant_value:
                    pollutant_value[parameter_col_name] = row["Value"]

                if row["network"] != device_details.get("network"):
                    logger.exception(f"Network mismatch for device ID {device_id_}")
                    continue

                air_now_data.append(
                    {
                        "timestamp": row["UTC"],
                        "network": row["network"],
                        "site_id": device_details.get("site_id"),
                        "device_id": device_details.get("device_id"),
                        "mongo_id": device_details.get("_id"),
                        "device_number": device_details.get("device_number"),
                        "frequency": Frequency.HOURLY.str,
                        "latitude": row["Latitude"],
                        "longitude": row["Longitude"],
                        "device_category": DeviceCategory.BAM.str,
                        "pm2_5": pollutant_value["pm2_5"],
                        "pm2_5_calibrated_value": pollutant_value["pm2_5"],
                        "pm2_5_raw_value": pollutant_value["pm2_5"],
                        "pm10": pollutant_value["pm10"],
                        "pm10_calibrated_value": pollutant_value["pm10"],
                        "pm10_raw_value": pollutant_value["pm10"],
                        "no2": pollutant_value["no2"],
                        "no2_calibrated_value": pollutant_value["no2"],
                        "no2_raw_value": pollutant_value["no2"],
                    }
                )
            except Exception as e:
                logger.exception(f"Error processing row: {e}")

        air_now_data = pd.DataFrame(air_now_data)
        air_now_data = DataValidationUtils.remove_outliers_fix_types(air_now_data)

        return air_now_data

    # ----------------------------------------------------------------------------------
    # Storage
    # ----------------------------------------------------------------------------------
