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
from airqo_etl_utils.sources import DataSourceAdapter, fetch_from_adapter
from airqo_etl_utils.sources.airqo_metadata_adapter import fetch_registry_metadata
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

# The extraction counts a device with this outcome as a failed fetch.
_FETCH_FAILED = object()


class DeviceFetchFailed(Exception):
    """The fetch of one device ended with an error and without data."""


def _ended_with_an_error(result: Any) -> bool:
    """Return whether a fetch result carries an error other than the one for a time frame without data."""
    return result is not None and result.error not in (
        None,
        DataSourceAdapter.NO_DATA,
    )


# Module-level handle for in-memory cache (lazy-init to avoid test cross-contamination)
_mem_cache = None


def _get_mem_cache() -> TTLCache:
    global _mem_cache
    if _mem_cache is None:
        try:
            _mem_cache = TTLCache(
                default_ttl=configuration.CACHE_TTL_SECONDS,
                cleanup_interval=configuration.CACHE_CLEANUP_INTERVAL_SECONDS,
            )
        except Exception:
            _mem_cache = TTLCache(default_ttl=0, cleanup_interval=60)
    return _mem_cache



class _MetadataMixin:
    @staticmethod
    def get_devices(
        device_category: Optional[DeviceCategory] = None,
        device_network: Optional[DeviceNetwork] = None,
        preferred_source: Optional[str] = "cache",
    ) -> pd.DataFrame:
        """
        Retrieve devices data for specified device network and category.

        Attempts to load devices data from either cached CSV file or API. The function
        prioritizes cached data for performance, falling back to API if cache is unavailable.
        In production environment, only deployed devices are returned.

        Args:
            device_category (Optional[DeviceCategory]): Category of devices to filter by. If None, returns all categories.
            device_network (Optional[DeviceNetwork]): Network of devices to filter by. If None, returns all networks.
            preferred_source (Optional[str]): Data source preference. Defaults to "cache". Options: "cache", "api". The "api" option offers richer devices data.

        Returns:
            pd.DataFrame: DataFrame containing device information including device_number,
                         network, device_category, deployed status, and other metadata.
                         Empty DataFrame if no devices match the criteria.

        Raises:
            RuntimeError: If devices data cannot be obtained from either cache or API.

        Note:
            In production environment, automatically filters to deployed=True devices only.
            Device numbers with missing values are filled with -1 in cached data.
        """
        # TODO: Add bigquery as a source of devices as a 3rd option and also centralize any device cleaning logic
        # There might be some repeated devices data cleaning/column renaming/normalization logic in other places
        local_file_path = "/tmp/devices.csv"
        devices: pd.DataFrame = pd.DataFrame()

        # If caller explicitly requests API, skip cache and fetch directly
        if preferred_source == "api":
            try:
                devices = DataUtils.fetch_devices_from_api()
                if devices is None or devices.empty:
                    raise RuntimeError(
                        "Failed to retrieve devices data from both cache and API."
                    )
            except Exception:
                raise RuntimeError(
                    "Failed to retrieve devices data from both cache and API."
                )
            # apply filters and return
            if Config.ENVIRONMENT == "production":
                devices = devices[devices.deployed == True]

            if device_category:
                devices = devices.loc[devices.device_category == device_category.str]

            if device_network:
                devices = devices.loc[devices.network == device_network.str]

            return devices

        # When preferred_source is cache, always attempt to load on-disk cache first
        disk_devices = pd.DataFrame()
        if preferred_source == "cache":
            try:
                disk_devices = DataUtils.load_cached_data(
                    local_file_path, MetaDataType.DEVICES.str
                )
            except Exception as e:
                logger.exception(f"Failed to load cached devices: {e}")

        # When preferred_source is cache, prefer disk cache first. If disk cache is empty
        # then try API; do not fall back to in-memory cache when disk cache was explicitly
        # requested but empty (helps test determinism where disk cache is mocked).
        if not disk_devices.empty:
            devices = disk_devices
            _get_mem_cache().set("devices_all", devices)
            devices = DataUtils._process_cached_devices(
                devices, device_category, device_network
            )
        else:
            # disk empty -> try API
            try:
                devices = DataUtils.fetch_devices_from_api()
                if not devices.empty:
                    _get_mem_cache().set("devices_all", devices)
            except Exception as e:
                logger.exception(f"Failed to fetch devices from API: {e}")

            # If still empty, do NOT fall back to in-memory cache when the caller explicitly
            # requested disk cache (keeps behavior deterministic for tests that mock disk and API)
            if preferred_source == "cache":
                if devices is None or devices.empty:
                    raise RuntimeError(
                        "Failed to retrieve devices data from both cache and API."
                    )
            else:
                # fallback to in-memory cache as a last resort
                if devices is None or devices.empty:
                    try:
                        cache = _get_mem_cache()
                        cached = cache.get("devices_all")
                        if cached is not None and not cached.empty:
                            devices = cached.copy()
                    except Exception:
                        devices = pd.DataFrame()

        if devices is None or devices.empty:
            raise RuntimeError(
                "Failed to retrieve devices data from both cache and API."
            )

        # TODO: Review deployed status metadata field usage
        if Config.ENVIRONMENT == "production":
            devices = devices[devices.deployed == True]

        if device_category:
            devices = devices.loc[devices.device_category == device_category.str]

        if device_network:
            devices = devices.loc[devices.network == device_network.str]

        return devices

    @staticmethod
    def _load_devices_from_cache(file_path: str) -> pd.DataFrame:
        """
        Load devices data from local cache file.

        Attempts to read devices data from the specified cache file path.
        Handles various file-related exceptions gracefully with appropriate logging.

        Args:
            file_path (str): Path to the cached devices CSV file

        Returns:
            pd.DataFrame: Loaded devices data or empty DataFrame if loading fails

        Note:
            Logs informational messages for common issues like missing files or empty data.
            Uses MetaDataType.DEVICES.str for data loading configuration.
        """
        devices: pd.DataFrame = pd.DataFrame()
        try:
            devices = DataUtils.load_cached_data(file_path, MetaDataType.DEVICES.str)
        except FileNotFoundError:
            logger.info(f"Cache file not found at: {file_path}")
        except pd.errors.EmptyDataError:
            logger.info(f"Cache file at {file_path} is empty.")
        except Exception as e:
            logger.exception(f"Error loading devices from cache: {e}")
        return devices

    @staticmethod
    def _process_cached_devices(
        devices: pd.DataFrame,
        device_category: Optional[DeviceCategory] = None,
        device_network: Optional[DeviceNetwork] = None,
    ) -> pd.DataFrame:
        """
        Process and filter cached devices data.

        Cleans device_number column by filling missing values with -1 and converting
        to integer type. Applies optional filtering by device category and network.

        Args:
            devices (pd.DataFrame): Raw devices DataFrame from cache
            device_category (Optional[DeviceCategory]): Category filter to apply
            device_network (Optional[DeviceNetwork]): Network filter to apply

        Returns:
            pd.DataFrame: Processed and filtered devices DataFrame with clean device_number
                         column and applied filters.

        Note:
            Missing device numbers are standardized to -1 before conversion to int type.
        """

        devices["device_number"] = devices["device_number"].fillna(-1).astype(int)

        if device_category:
            devices = devices.loc[devices.device_category == device_category.str]

        if device_network:
            devices = devices.loc[devices.network == device_network.str]

        return devices

    @staticmethod
    def _extract_keys(devices: pd.DataFrame, network: DeviceNetwork) -> Dict[int, str]:
        """
        Extract device number to key mapping from devices DataFrame.

        Creates a dictionary mapping device numbers to their corresponding keys
        for devices in the specified network. Used for device authentication
        and identification purposes.

        Args:
            devices (pd.DataFrame): Devices DataFrame containing device_number and key columns
            network (DeviceNetwork): Network to filter devices by

        Returns:
            Dict[int, str]: Mapping of device numbers to their corresponding keys for devices in the specified network.

        Note:
            Only processes devices that belong to the specified network.
        """
        keys = dict(
            zip(
                devices.loc[devices.network == network.str, "device_number"].to_numpy(),
                devices.loc[devices.network == network.str, "key"].to_numpy(),
            )
        )
        return keys

    @staticmethod
    def get_sites(
        network: Optional[DeviceNetwork] = None,
        preferred_source: Optional[str] = "cache",
    ) -> pd.DataFrame:
        """
        Retrieve monitoring sites data for specified network.

        Attempts to load sites data from cached CSV file or API. Prioritizes
        cached data for performance, falling back to API if cache is unavailable.
        Sites can be filtered by network if specified.

        Args:
            network (Optional[DeviceNetwork]): Network to filter sites by.
                                             If None, returns sites from all networks.
            preferred_source (Optional[str]): Data source preference. Defaults to "cache". Options: "cache", "api". The "api" options offers richer sites data.

        Returns:
            pd.DataFrame: DataFrame containing site information including site_id,
                         network, location coordinates, and other site metadata.
                         Empty DataFrame if no sites match the criteria.

        Raises:
            RuntimeError: If sites data cannot be obtained from either cache or API.

        Note:
            Uses local cache at /tmp/sites.csv for performance optimization.
        """

        local_file_path = "/tmp/sites.csv"
        sites: pd.DataFrame = pd.DataFrame()

        # If caller explicitly requests API, skip cache and fetch directly
        if preferred_source == "api":
            try:
                datautils = DataUtils()
                sites = datautils.fetch_sites_from_api()
                if sites is None or sites.empty:
                    raise RuntimeError("Failed to retrieve cached/api sites data.")
            except Exception:
                raise RuntimeError("Failed to retrieve cached/api sites data.")

            if network:
                sites = sites.loc[sites.network == network.str]

            return sites

        # When preferred_source is cache, always attempt to load on-disk cache first
        disk_sites = pd.DataFrame()
        if preferred_source == "cache":
            try:
                disk_sites = DataUtils.load_cached_data(
                    local_file_path, MetaDataType.SITES.str
                )
            except Exception as e:
                logger.exception(f"Failed to load cached: {e}")

        # Prefer disk cache if available
        if not disk_sites.empty:
            sites = disk_sites
            _get_mem_cache().set("sites_all", sites)
        else:
            # disk empty -> try API
            try:
                datautils = DataUtils()
                sites = datautils.fetch_sites_from_api()
                if not sites.empty:
                    _get_mem_cache().set("sites_all", sites)
            except Exception as e:
                logger.exception(f"Failed to fetch sites from API: {e}")

            # If still empty, and caller requested disk cache, raise immediately.
            if preferred_source == "cache":
                if sites is None or sites.empty:
                    raise RuntimeError("Failed to retrieve cached/api sites data.")
            else:
                # fallback to in-memory cache as a last resort
                if sites is None or sites.empty:
                    try:
                        cache = _get_mem_cache()
                        cached = cache.get("sites_all")
                        if cached is not None and not cached.empty:
                            sites = cached.copy()
                    except Exception:
                        sites = pd.DataFrame()

        if network and sites is not None and not sites.empty:
            sites = sites.loc[sites.network == network.str]

        if sites is None or sites.empty:
            raise RuntimeError("Failed to retrieve cached/api sites data.")
        return sites

    def fetch_sites_from_api(self) -> pd.DataFrame:
        """
        Fetch all site metadata from the external API.

        Retrieves site information from the DataApi endpoint and converts the response
        into a normalized pandas DataFrame. Applies site metadata normalization and
        handles API failures gracefully.

        Returns:
            pd.DataFrame: DataFrame containing site metadata including site_id, network,
                         coordinates, names, and other site attributes. Returns empty
                         DataFrame if API call fails.

        Note:
            Logs exceptions internally without propagating errors. Uses
            sites_metadata_normalizer() for data standardization.
        """
        sites_data: pd.DataFrame = pd.DataFrame()
        try:
            sites_data = pd.DataFrame(fetch_registry_metadata(MetaDataType.SITES))
            self.sites_metadata_normalizer(sites_data)

        except Exception as e:
            logger.exception(f"Failed to load sites data from api. {e}")
        return sites_data

    @staticmethod
    def extract_devices_data(
        start_date_time: str,
        end_date_time: str,
        device_category: DeviceCategory,
        device_network: Optional[DeviceNetwork] = None,
        resolution: Frequency = Frequency.RAW,
        device_ids: Optional[List[str]] = None,
        date_frequency: Optional[str] = None,
    ) -> pd.DataFrame:
        """
        Extract sensor measurements from network devices for specified time range.

        Retrieves air quality measurements from ThingSpeak API for devices in the specified
        category. Supports filtering by device IDs and handles mobile device categorization.
        Uses parallel processing for efficient data extraction from multiple devices.

        Args:
            - start_date_time (str): Start date and time in ISO 8601 format
            - end_date_time (str): End date and time in ISO 8601 format
            - device_category (DeviceCategory): Category of devices (BAM, LOWCOST, or MOBILE)
            - device_network (Optional[DeviceNetwork]): Network filter for devices
            - resolution (Frequency): Data frequency/resolution. Defaults to RAW.
            - device_ids (Optional[List[str]]): Specific device IDs to extract. If None, extracts from all devices in category.
            - date_frequency (Optional[str]): Optional frequency string for data extraction (e.g., "12H").
                                              If not provided, defaults to internal logic based on data source.

        Returns:
            pd.DataFrame: Combined measurements DataFrame from all specified devices. Includes timestamp, device metadata, and sensor readings.
                         Empty DataFrame if no data found.

        Note:
            - MOBILE category is internally mapped to LOWCOST devices with mobility=True and mount_type='vehicle'.
              Uses ThreadPoolExecutor for parallel processing.
            - date_frequency can be used to control the chunking of date ranges for API queries, which can help manage large date ranges and API rate limits.
        """
        # Temporary fix for mobile devices - TODO: Fix after requirements review
        is_mobile_category = device_category == DeviceCategory.MOBILE

        devices_data = pd.DataFrame()
        if is_mobile_category:
            device_category = DeviceCategory.LOWCOST

        devices = DataUtils.get_devices(device_category, device_network)
        devices.sort_values(by="network", inplace=True)
        # Temporary fix for mobile devices - # TODO: Fix after requirements review
        if is_mobile_category:
            # Device registry metadata has multiple devices tagged as mobile and yet aren't
            devices = devices[
                (devices["mobility"] == True) & (devices["mount_type"] == "vehicle")
            ]

        if not devices.empty and device_network:
            devices = devices.loc[devices.network == device_network.str]

        if device_ids:
            devices = devices.loc[devices.device_id.isin(device_ids)]
        config = Config.device_config_mapping.get(device_category.str, None)
        
        if not config:
            logger.warning("Missing device category configuration.")
            raise RuntimeError("Device category configurations not found.")

        dates = Utils.query_dates_array(
            data_source=DataSource.THINGSPEAK,
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            frequency_=date_frequency,
        )
    
        data_store: List[pd.DataFrame] = []
        failed_devices = 0

        # TODO: Consider using a more robust parallel processing approach if the number of devices is very large, such as multiprocessing or distributed processing frameworks.
        # ThreadPoolExecutor may not be optimal for CPU-bound tasks or when dealing with a very high number of devices due to Python's GIL and potential memory constraints.
        # Poor performance might be realized when device numbers exceed a couple of thousands but also depends on the amount of data per device dependant on the date range and resolution.
        # In such cases, batching devices or using multiprocessing could be considered to improve performance.
        with ThreadPoolExecutor(
            max_workers=max_workers
        ) as executor:  # Adjust worker count to your CPU
            futures = [
                executor.submit(
                    DataUtils.__per_device_data, device, dates, config, resolution
                )
                for _, device in devices.iterrows()
            ]
            for future in as_completed(futures):
                result = future.result()
                if result is _FETCH_FAILED:
                    failed_devices += 1
                elif result is not None:
                    data_store.append(result)
        # A time frame can hold no data, so a run without data fails only when a device fetch ended with an error.
        if not data_store and failed_devices:
            raise RuntimeError(
                f"No device returned data, and the fetch of {failed_devices} devices failed."
            )
        if data_store:
            devices_data = pd.concat(data_store, ignore_index=True)
            # Data could be dropped due to bad datetime entries as well as late propagated data.
            # devices_data = devices_data[
            #     devices_data["timestamp"].between(start_date_time, end_date_time)
            # ]
        return devices_data

    @staticmethod
    def __per_device_data(
        device: Dict[str, Any],
        dates: List[str],
        config: Dict[str, Any],
        resolution: Frequency,
    ) -> Optional[pd.DataFrame]:
        """
        Fetch and process data for a single device across specified dates.

        Extracts raw data from device API, processes it according to the provided
        configuration, and enriches it with metadata. Used internally by
        extract_devices_data() for parallel processing of multiple devices.

        Args:
            device (Dict[str, Any]): Device metadata including identifiers and configuration
            dates (List[str]): List of date strings for data extraction period
            config (Dict[str, Any]): Device category configuration parameters
            resolution (Frequency): Data granularity (RAW, HOURLY, DAILY, etc.)

        Returns:
            Optional[pd.DataFrame]: Processed device data with metadata enrichment.
                                   None if no valid data available for the device.

        Note:
            This is a private method used internally for parallel device processing.
            Handles data extraction, processing, and metadata enrichment in sequence.
        """
        try:
            res = DataUtils._extract_device_api_data(device, dates, config, resolution)
            if res is None:
                return None
            # Support multiple return shapes defensively
            if isinstance(res, (list, tuple)):
                if len(res) >= 2:
                    data, meta_data = res[0], res[1]
                elif len(res) == 1:
                    data, meta_data = res[0], {}
                else:
                    return None
            else:
                # single object returned (e.g., DataFrame), treat as data
                data, meta_data = res, {}
        except Exception as e:
            logger.exception(
                f"Error extracting data for device {device.get('device_id')}: {e}"
            )
            return _FETCH_FAILED

        if isinstance(data, pd.DataFrame) and not data.empty:
            data = DataUtils._process_and_append_device_data(
                device, data, meta_data, config
            )
            if not data.empty:
                return data
        else:
            logger.info(
                f"No data returned from {device.device_id} for the given date range"
            )

    @staticmethod
    def compute_device_site_metadata_per_device(
        table: str,
        unique_id: str,
        entity: Dict[str, Any],
        column: Dict[str, Any],
        frequency: Optional[Frequency] = Frequency.WEEKLY,
    ) -> pd.DataFrame:
        """
        Compute metadata for devices or sites within a maintenance-based time window.

        Calculates metadata for a specific device or site by querying BigQuery within
        a 30-day window from the most recent maintenance or offset date. Used for
        data quality assessment and device performance monitoring.

        Args:
            table (str): BigQuery table name to query for metadata
            unique_id (str): Unique identifier column name (e.g., "device_id", "site_id")
            entity (Dict[str, Any]): Entity details containing:
                                   - device_maintenance: Last maintenance date
                                   - next_offset_date: Previous offset date
                                   - Unique identifier value
            column (Dict[str, Any]): Column configuration for metadata computation
            frequency (Optional[Frequency]): Computation frequency. Defaults to WEEKLY.

        Returns:
            pd.DataFrame: Computed metadata DataFrame. Returns empty DataFrame if
                         end date is in the future or no data available.

        Note:
            Supports weekly, monthly, and yearly frequencies. Uses 30-day window
            from maintenance/offset date for calculation period.
        """
        device_maintenance = entity.get(
            "recent_maintenance_date", entity.get("device_maintenance", None)
        )
        if device_maintenance is None or pd.isna(device_maintenance):
            logger.info("Device maintenance date is missing or invalid.")
            return pd.DataFrame()

        device_previous_offset = entity.get("next_offset_date")
        start_date = max(
            device_maintenance,
            device_maintenance
            if device_previous_offset is None or pd.isna(device_previous_offset)
            else device_previous_offset,
        )
        entity_id = entity.get(unique_id)
        extra_id = entity.get("site_id") if unique_id == "device_id" else None
        end_date = start_date + timedelta(days=frequency.value)
        if end_date > datetime.now(timezone.utc):
            logger.info("End date cannot be in the future.")
            return pd.DataFrame()

        start_date = DateUtils.date_to_str(start_date)
        end_date = DateUtils.date_to_str(end_date)
        big_query_api = BigQueryApi()
        data = big_query_api.fetch_max_min_values(
            table=table,
            start_date_time=start_date,
            end_date_time=end_date,
            unique_id=unique_id,
            filter=entity_id,
            pollutant=column,
        )
        if not data.empty:
            data["next_offset_date"] = end_date
            data[unique_id] = entity_id
            data["run_id"] = str(uuid.uuid4())
            if extra_id:
                data["site_id"] = extra_id
            data["created"] = datetime.now(timezone.utc)
            data["recent_maintenance_date"] = pd.to_datetime(
                device_maintenance, errors="coerce"
            )
            data.dropna(
                inplace=True,
                how="any",
                subset=[
                    "pollutant",
                    "minimum",
                    "maximum",
                    "average",
                    "stdv",
                    "site_id",
                ],
            )
        return data

    @staticmethod
    def compute_device_site_metadata_batch(
        table: str,
        entity_list: List[Dict[str, Any]],
        pollutants_list: List[str],
        unique_id: str,
        start_date: str,
        end_date: str,
    ) -> pd.DataFrame:
        """
        Computes metadata for all devices or sites by batching the computation process.
        Args:
            table (str): BigQuery table name to query for metadata
            entity_list (List[Dict[str, Any]]): List of entities (devices or sites) with their details
            pollutants_list (List[str]): List of pollutants to compute metadata for
            unique_id (str): Unique identifier column name (e.g., "device_id", "site_id")
            start_date (str): Start date for the metadata computation period in ISO 8601 format
            end_date (str): End date for the metadata computation period in ISO 8601 format
        Returns:
            pd.DataFrame: Computed metadata DataFrame. Returns empty DataFrame if
                         end date is in the future or no data available.
        Raises:
            RuntimeError: If metadata computation fails for all entities
            google.api_core.exceptions.GoogleAPIError: If BigQuery API call fails
        """
        # Figure out how to batch the computation given different maintenance dates
        pass

    @staticmethod
    def load_cached_data(local_file_path: str, file_name: str) -> pd.DataFrame:
        """
        Download and load cached CSV data from Google Cloud Storage.

        Attempts to download the specified cached file from GCS and load it as
        a pandas DataFrame. If the local file doesn't exist, downloads from GCS.
        Handles file loading with appropriate error handling and logging.

        Args:
            local_file_path (str): Local file system path for the cached file
            file_name (str): Name of the file in GCS bucket (used for download)

        Returns:
            pd.DataFrame: Loaded cached data. Returns empty DataFrame if
                         file doesn't exist or loading fails.

        Raises:
            FileNotFoundError: If neither local cache nor GCS file exists
            Exception: For other file loading or download errors

        Note:
            Downloads from GCS only if local cache file is not available.
            Uses GCSFileStorage() utility for GCS operations.
        """
        storage: FileStorage = GCSFileStorage()

        try:
            file = Path(local_file_path)
            if not file.exists() or file.stat().st_size == 0:
                storage.download_file(
                    Config.AIRFLOW_XCOM_BUCKET, f"{file_name}.csv", local_file_path
                )
            data = pd.read_csv(local_file_path)
            if not data.empty:
                return data
        except Exception as e:
            logger.exception(f"Failed to download cached {file_name}. {e}")
            return pd.DataFrame()

    @staticmethod
    def fetch_devices_from_api() -> pd.DataFrame:
        """
        Fetch device metadata from the external device registry API.

        Retrieves comprehensive device information from the DataApi endpoint and
        converts it to a normalized pandas DataFrame. Fills missing device_number
        values with -1 for consistency.

        Returns:
            pd.DataFrame: DataFrame containing device metadata including device_id,
                         device_number, network, device_category, deployed status,
                         and other device attributes. Returns empty DataFrame if
                         API call fails.

        Note:
            Logs exceptions internally without propagating errors. Ensures device_number
            consistency by filling missing values with -1. Used as fallback when
            cached device data is unavailable.
        """
        data_api: DataApi = DataApi()
        devices: pd.DataFrame = pd.DataFrame()
        try:
            devices = pd.DataFrame(fetch_registry_metadata(MetaDataType.DEVICES))
            if not devices.empty:
                DataUtils.device_metadata_normalizer(devices)
                devices["device_number"] = (
                    devices["device_number"].fillna(-1).astype(int)
                )
                # It is assumed only airqo devices have keys
                airqo_devices = devices.loc[devices.network == DeviceNetwork.AIRQO.str]
                keys = data_api.get_thingspeak_read_keys(airqo_devices)
                if not keys:
                    raise ValueError("Failed to retrieve device keys from API.")
                devices["key"] = devices["device_number"].map(keys)
        except Exception as e:
            logger.exception(
                f"Failed to fetch devices or read keys from device_registry. {e}"
            )

        return devices

    @staticmethod
    def device_metadata_normalizer(devices: pd.DataFrame) -> None:
        """
        Normalize and clean device metadata DataFrame in-place.

        Standardizes device metadata by renaming columns, converting data types,
        and cleaning values. Handles status mapping, type conversions, and
        removes duplicates to ensure consistent device data structure.

        Args:
            devices(pd.DataFrame): Raw device metadata DataFrame to normalize

        Returns:
            None: Modifies the DataFrame in-place

        Note:
            - Maps status values: "deployed"->True, "not deployed"/"recalled"->False
            - Renames columns to snake_case convention
            - Removes duplicates based on device_id column
            - Modifies the original DataFrame rather than returning a new one
        """
        devices.rename(
            columns={
                "status": "deployed",
                "mountType": "mount_type",
                "powerType": "power_type",
                "createdAt": "created_at",
                "name": "device_id",
                "_id": "id",
                "authRequired": "auth_required",
                "isActive": "active",
            },
            inplace=True,
            errors="ignore",
        )
        devices["deployed"] = devices["deployed"].replace(
            {"deployed": True, "not deployed": False, "recalled": False}
        )

    @staticmethod
    def sites_metadata_normalizer(sites: pd.DataFrame) -> None:
        """
        Normalize and clean site metadata DataFrame in-place.

        Standardizes site metadata by renaming columns to snake_case convention,
        converting data types, parsing list fields, and removing duplicates.
        Ensures consistent site data structure across the application.

        Args:
            sites (pd.DataFrame): Raw site metadata DataFrame to normalize

        Returns:
            None: Modifies the DataFrame in-place

        Note:
            - Renames columns to snake_case convention (e.g., createdAt -> created_at)
            - Parses string representations of lists into actual list objects
            - Removes duplicate entries based on site_id column
            - Modifies the original DataFrame rather than returning a new one
        """
        sites.rename(
            columns={
                "search_name": "display_name",
                "_id": "id",
                "location_name": "display_location",
            },
            inplace=True,
        )

        if "id" in sites.columns:
            sites.drop_duplicates(subset=["id"], keep="first", inplace=True)

    @staticmethod
    def _extract_device_api_data(
        device: pd.Series,
        dates: List[Tuple[str, str]],
        config: dict,
        resolution: Frequency,
    ) -> Tuple[pd.DataFrame, dict]:
        """
        Extract and normalize API data for a single device based on network type.

        Retrieves time-series data from device APIs according to the device's network
        (AirQo ThingSpeak or IQAir). Handles network-specific data fetching patterns
        and applies appropriate field mappings to normalize the response data.

        Args:
            device (pd.Series): Device metadata including device_number, network, and key
            dates (List[Tuple[str, str]]): List of (start_date, end_date) tuples for data extraction
            config (dict): Configuration with network-specific field mappings under "mapping" key
            resolution (Frequency): Data resolution for certain networks (used by IQAir)

        Returns:
            Tuple[pd.DataFrame, dict]:
                - Normalized DataFrame with mapped API data
                - Metadata dictionary from API response (may be empty)
                Returns (empty DataFrame, empty dict) if extraction fails.

        Note:
            - AirQo devices: Iterates through date ranges, aggregates ThingSpeak responses
            - IQAir devices: Single API call with resolution parameter
            - Requires valid device_number for AirQo networks
            - Logs exceptions without propagating errors
        """
        device_number = device.get("device_number")
        key = device.get("key")
        network = device.get("network")
        api_data = []
        failed = False

        if (
            device_number
            and not np.isnan(device_number)
            and device_number != -1
            and network == DeviceNetwork.AIRQO.str
        ):
            key = (
                Utils.decrypt_key(bytes(key, "utf-8")) if isinstance(key, str) else None
            )
            try:
                res = fetch_from_adapter(
                    DeviceNetwork.AIRQO,
                    dates=dates,
                    device=device.to_dict() if hasattr(device, "to_dict") else device,
                )
                if res and res.data and isinstance(res.data, dict):
                    records = res.data.get("records", [])
                    meta_tmp = res.data.get("meta", {})
                    if records:
                        api_data.extend(records)
                        meta_data = meta_tmp or meta_data
                        mapping = config["mapping"][network]
                        return (
                            DataUtils.map_and_extract_data(mapping, api_data),
                            meta_data,
                        )
                failed = _ended_with_an_error(res)
            except Exception as e:
                failed = True
                logger.exception(
                    f"An error occurred fetching data from adapter: {e} - device {device.get('name')}"
                )
        else:
            try:
                # A device of a network without an adapter gives no data.
                try:
                    res = fetch_from_adapter(
                        DeviceNetwork[network.upper()],
                        dates=dates,
                        resolution=resolution,
                        device=(
                            device.to_dict() if hasattr(device, "to_dict") else device
                        ),
                    )
                except Exception:
                    res = None

                if res and res.data and isinstance(res.data, dict):
                    items = res.data.get("records", [])
                    meta = res.data.get("meta", {})
                    if items:
                        mapping = config.get("mapping", {}).get(network, {})
                        return (
                            DataUtils.map_and_extract_data(mapping, items),
                            meta or {},
                        )

                failed = _ended_with_an_error(res)
                logger.info(
                    f"No data returned from {device.get('device_id')} for the given date range or no adapter available"
                )
            except Exception as e:
                failed = True
                logger.exception(
                    f"An error occurred fetching data from adapter: {e} - device {device.get('name')}"
                )
        # A caller tells a failed fetch from a time frame without data by this error.
        if failed:
            raise DeviceFetchFailed(
                f"The fetch of device {device.get('device_id')} ended with an error."
            )
        return pd.DataFrame(), {}

    @staticmethod
    def _process_and_append_device_data(
        device: pd.Series, data: pd.DataFrame, meta_data: dict, config: dict
    ) -> Optional[pd.DataFrame]:
        """
        Process and enrich device API data with metadata and required columns.

        Ensures all required columns exist, enriches data with device metadata,
        and corrects location coordinates using fallback values. Handles both
        stationary and mobile device data processing.

        Args:
            device (pd.Series): Device metadata including device_id, site_id, coordinates
            data (pd.DataFrame): Raw API data from device. Can be empty.
            meta_data (dict): Global metadata providing fallback coordinates
            config (dict): Configuration with required column lists:
                          - field_8_cols: Extra required field names
                          - other_fields_cols: Additional required field names

        Returns:
            Optional[pd.DataFrame]: Enriched DataFrame with device metadata and corrected
                                   coordinates. None if input data is empty.

        Note:
            - Replaces 0.0 or NaN coordinates with fallback values from device/meta_data
            - Mobile devices use device coordinates as fallback
            - Stationary devices prefer meta_data coordinates over device coordinates
        """
        is_mobile = device.get("mobility", False)
        if data.empty:
            logger.warning(f"No data received from {device.get('device_id')}")
            return

        data_columns = list(
            set(
                [
                    "device_number",
                    "device_id",
                    "site_id",
                    "latitude",
                    "longitude",
                    "timestamp",
                    *config["field_8_cols"],
                    *config["other_fields_cols"],
                ]
            )
        )

        if is_mobile:
            lat_fallback = device.get("latitude")
            lon_fallback = device.get("longitude")
        else:
            lat_fallback = device.get("latitude") or meta_data.get("latitude")
            lon_fallback = device.get("longitude") or meta_data.get("longitude")

        # Ensure latitude and longitude are numeric, coercing errors to NaN for consistent processing.
        # Avoid stacking/unstacking (which drops all-NaN rows by default) as that can
        # change the length/shape and trigger "Columns must be same length as key".
        to_convert = [c for c in ("latitude", "longitude") if c in data.columns]
        if to_convert:
            try:
                # apply(pd.to_numeric) preserves shape and is robust.
                data[to_convert] = data[to_convert].apply(
                    pd.to_numeric, errors="coerce"
                )
            except Exception:
                # Fallback: coerce columns individually to be extra-safe.
                for c in to_convert:
                    data[c] = pd.to_numeric(data[c], errors="coerce")

        data = DataValidationUtils.fill_missing_columns(data=data, cols=data_columns)
        data["device_category"] = device.get("device_category")
        data["device_number"] = device.get("device_number")
        data["device_id"] = device.get("device_id")
        data["site_id"] = device.get("site_id")
        data["network"] = device.get("network")
        # Does not update for mobile devices unless sent data is equal to 0
        data["latitude"] = (
            data["latitude"].replace(0.0, lat_fallback).fillna(lat_fallback)
        )
        data["longitude"] = (
            data["longitude"].replace(0.0, lon_fallback).fillna(lon_fallback)
        )
        return data
