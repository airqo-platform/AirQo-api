import pandas as pd
import numpy as np
import os
import ast
import hashlib
from typing import Optional, Callable, List, Dict, Any
from datetime import datetime, timezone, timedelta
from concurrent.futures import ThreadPoolExecutor, as_completed

from .data_api import DataApi
from .sources.airqo_metadata_adapter import fetch_registry_metadata
from .date import DateUtils
from .bigquery_api import BigQueryApi
from .datautils import DataUtils
from .data_validator import DataValidationUtils
from .airqo_data_drift_compute import AirQoDataDriftCompute
from .weather_data_utils import WeatherDataUtils
from .constants import MetaDataType, DataType, DeviceCategory, Frequency, DeviceNetwork
from .config import configuration as Config
from .destinations import BIGQUERY, OVERWRITE, send_to_destination
from .storage import FileStorage, GCSFileStorage, require_storage

import logging

logger = logging.getLogger("airflow.task")

cpu_count = os.cpu_count() or 2
max_workers = min(20, cpu_count * 10)


class MetaDataUtils:
    @staticmethod
    def extract_devices(preferred_source: Optional[str] = "cache") -> pd.DataFrame:
        """
        Extracts and processes device information into a structured Pandas DataFrame.

        This function retrieves device data, selects relevant columns, and adds additional fields
        such as `name` and `last_updated` to enhance the dataset.

        Returns:
            pd.DataFrame: A DataFrame containing device information.
        """
        devices = DataUtils.get_devices(preferred_source=preferred_source)
        devices = devices[
            [
                "network",
                "deployed",
                "active",
                "latitude",
                "longitude",
                "site_id",
                "id",
                "auth_required",
                "device_id",
                "device_number",
                "description",
                "device_manufacturer",
                "device_category",
                "mount_type",
                "mobility",
                "device_maintenance",
                "assigned_grid",
                "power_type",
                "api_code",
                "key",
                "created_at",
            ]
        ]

        devices.loc[:, "last_updated"] = datetime.now(timezone.utc)
        devices.loc[:, "device_maintenance"] = pd.to_datetime(
            devices["device_maintenance"], errors="coerce"
        )

        return devices

    @staticmethod
    def extract_sites(preferred_source: Optional[str] = "cache") -> pd.DataFrame:
        """
        Extracts site information for a given device network and standardizes the data format.

        This function retrieves site data, selects relevant columns, renames certain fields
        for consistency, and adds a timestamp indicating when the data was last updated.

        Args:
            network (Optional[DeviceNetwork]): The device network to filter sites by. If None, data for all networks is retrieved.

        Returns:
            pd.DataFrame: A DataFrame containing the extracted site information with standardized columns.
        """
        sites = DataUtils.get_sites(preferred_source=preferred_source)
        sites = sites[
            [
                "network",
                "id",
                "latitude",
                "longitude",
                "approximate_latitude",
                "approximate_longitude",
                "name",
                "display_name",
                "display_location",
                "description",
                "city",
                "region",
                "country",
                "weather_stations",
            ]
        ]

        sites["last_updated"] = datetime.now(timezone.utc)

        return sites

    def compute_device_site_metadata(
        self,
        data_type: DataType,
        device_category: DeviceCategory,
        metadata_type: MetaDataType,
        frequency: Frequency,
    ) -> pd.DataFrame:
        """
        Computes additional metadata for devices or sites based on the specified parameters.

        This function retrieves metadata for devices or sites, merges it with recent readings,
        and computes additional metadata using a thread pool for parallel processing.

        Args:
            data_type (DataType): The type of data to process (e.g., air quality, weather).
            device_category (DeviceCategory): The category of the device (e.g., LOWCOST, GENERAL).
            metadata_type (MetaDataType): The type of metadata to compute (e.g., DEVICES, SITES).
            frequency (Frequency): The frequency of the data (e.g., hourly, daily).

        Returns:
            pd.DataFrame: A DataFrame containing the computed metadata.
        """
        frequency_: Frequency = frequency
        # Adjust frequency for extra time grouping scenarios
        if frequency.str in Config.extra_time_grouping:
            # Use hourly for better data granularity
            frequency_ = Frequency.HOURLY

        exclude_column = "site_id" if metadata_type == MetaDataType.DEVICES else None
        device_category_ = (
            DeviceCategory.GENERAL
            if device_category == DeviceCategory.LOWCOST
            else None
        )
        # Uses the device category passed to the function to get pollutants
        pollutants = Config.COMMON_POLLUTANT_MAPPING.get(device_category.str, {}).get(
            data_type.str, None
        )

        metadata_method: Dict[str, Callable[[], Any]] = {
            MetaDataType.DEVICES: lambda: self.extract_devices(preferred_source="api"),
            MetaDataType.SITES: lambda: self.extract_sites(preferred_source="api"),
        }
        unique_id = "device_id" if metadata_type == MetaDataType.DEVICES else "site_id"
        entities = metadata_method.get(metadata_type)()
        entities = entities[(entities.network == "airqo") & (entities.deployed == True)]

        # Fetch recent readings and merge with entities
        pollutants_ = (
            [p for _, pollutant in pollutants.items() for p in pollutant]
            if pollutants
            else None
        )
        recent_readings = DataUtils.extract_most_recent_metadata_record(
            MetaDataType.DEVICES,
            "device_id",
            "next_offset_date",
            frequency=frequency,
            filter={"pollutant": pollutants_},
        )

        if exclude_column:
            recent_readings.drop(
                columns=[exclude_column], inplace=True, errors="ignore"
            )
        entities = pd.merge(entities, recent_readings, how="left", on=unique_id)
        entities.fillna(np.nan, inplace=True)

        # Compute additional metadata
        computed_data = []
        data_table, _ = DataUtils._get_table(data_type, device_category_, frequency_)
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            futures = [
                executor.submit(
                    DataUtils.compute_device_site_metadata_per_device,
                    data_table,
                    unique_id,
                    entity,
                    pollutants,
                    frequency,
                )
                for _, entity in entities.iterrows()
            ]

            for future in as_completed(futures):
                result = future.result()
                if result is not None:
                    computed_data.append(result)

        computed_data = (
            pd.concat(computed_data, ignore_index=True)
            if computed_data
            else pd.DataFrame()
        )
        if not computed_data.empty:
            computed_data["data_resolution"] = frequency_.str
            computed_data["baseline_type"] = frequency.str
            computed_data["auto_baseline_computed"] = False
        return computed_data

    @staticmethod
    def store_in_temp_storage(data: pd.DataFrame, destination_file: str) -> None:
        """Upload ``data`` as one CSV file to the temporary storage bucket. An empty table ends the function before the upload."""
        storage: FileStorage = GCSFileStorage()
        if not data.empty and storage is not None:
            storage.upload_dataframe(
                Config.AIRFLOW_XCOM_BUCKET,
                data,
                destination_file=destination_file,
                format="csv",
            )

    @staticmethod
    def update_computed_data_table(data: pd.DataFrame) -> None:
        """
        Updates the computed data table in BigQuery to mark records as having their auto baseline computed.
        A table of data without rows ends the function before the update.
        Args:
            data (pd.DataFrame): DataFrame containing the records to be updated.
        Returns:
            None
        """
        if data.empty:
            return
        data = data[["reference_data_id"]]
        data.rename(columns={"reference_data_id": "run_id"}, inplace=True)
        data = data.to_dict(orient="list")

        table, _ = DataUtils._get_metadata_table(
            MetaDataType.DATAQUALITYCHECKS, MetaDataType.DEVICES
        )
        updated = require_storage().batch_update_records(
            table,
            {
                "auto_baseline_computed": True,
                "last_updated": DateUtils.date_to_str(datetime.now(timezone.utc)),
            },
            data,
        )

        if updated and updated > 0:
            logger.info(f"Updated {updated} records in the computed data table.")
        return

    @staticmethod
    def compute_device_site_baseline(
        data_type: DataType,
        device_category: DeviceCategory,
        device_network: Optional[DeviceNetwork] = DeviceNetwork.AIRQO,
        start_date: Optional[str] = None,
        end_date: Optional[str] = None,
        frequency: Optional[Frequency] = Frequency.WEEKLY,
    ) -> pd.DataFrame:
        """
        Computes baseline statistics for devices or sites based on the specified parameters.
        This function retrieves data for devices or sites, and computes baseline statistics
        using a thread pool for parallel processing.
        Args:
            data_type (DataType): The type of data to process (e.g., air quality, weather).
            device_category (DeviceCategory): The category of the device (e.g., LOWCOST, GENERAL).
            device_network (DeviceNetwork): The network of the device (e.g., AIRQO, OTHER).
            start_date (str): The start date for the baseline computation in ISO 8601 format.
            end_date (str): The end date for the baseline computation in ISO 8601 format.
            frequency (Frequency): The frequency of the data (e.g., HOURLY, DAILY, WEEKLY).
        Returns:
            pd.DataFrame: A DataFrame containing the computed baseline statistics. If no data is found, returns an empty DataFrame.
        Raises:
            ValueError: If no data is found for the specified parameters.
        """
        if start_date is None or end_date is None:
            start_date, end_date = DateUtils.frequency_to_dates(frequency)

        # Uses the device category passed to the function to get pollutants
        pollutants = Config.COMMON_POLLUTANT_MAPPING.get(device_category.str, {}).get(
            data_type.str, None
        )

        pollutants_ = (
            [p for _, pollutant in pollutants.items() for p in pollutant]
            if pollutants
            else None
        )

        # TODO: Should be dynamic enough to handle both devices and sites
        device_metadata = DataUtils.extract_most_recent_metadata_record(
            MetaDataType.DEVICES,
            "device_id",
            "next_offset_date",
            frequency=frequency,
            filter={"pollutant": pollutants_},
            baseline_run=True,
            order="ASC",
        )

        if device_metadata.empty:
            logger.warning("No device metadata returned")
            return pd.DataFrame()

        # TODO: Come up with a structure for pollutants for multi-sensor devices. Currently, only one pollutant is considered.
        with ThreadPoolExecutor(max_workers=max_workers) as executor:
            results = []
            futures = [
                executor.submit(
                    MetaDataUtils.compute_baseline_per_entity,
                    data_type,
                    device_data,
                    frequency,
                    device_category,
                    device_network=device_network,
                )
                for _, device_data in device_metadata.iterrows()
            ]
            for future in as_completed(futures):
                try:
                    result = future.result()
                    if result:
                        results.extend(result)
                except Exception as e:
                    logger.exception(f"Exception in baseline computation: {e}")

        return pd.DataFrame(results)

    @staticmethod
    def compute_baseline_per_entity(
        data_type: DataType,
        entity_data: pd.Series,
        frequency: Frequency,
        device_category: DeviceCategory,
        device_network: Optional[DeviceNetwork],
        start_date: Optional[str] = None,
        end_date: Optional[str] = None,
    ) -> List[Dict[str, Any]]:
        """
        Computes baseline statistics for a single device or site.

        Args:
            data_type (DataType): The type of data to process (e.g., air quality, weather).
            entity_data (pd.Series): The metadata for the device or site.
            pollutants (List[str]): The list of pollutants to compute baselines for.
            frequency (Frequency): The frequency of the data (e.g., HOURLY, DAILY, WEEKLY).
            start_date (str): The start date for the baseline computation in ISO 8601 format.
            end_date (str): The end date for the baseline computation in ISO 8601 format.
        """
        frequency_: Frequency = frequency

        if frequency.str in Config.extra_time_grouping:
            frequency_ = Frequency.HOURLY

        filter: Dict[str, Any] = {"device_id": [entity_data.loc["device_id"]]}

        start_date: str = DateUtils.format_datetime_by_unit_str(
            (entity_data.loc["next_offset_date"] - timedelta(days=frequency.value)),
            unit="days_start",
        )
        end_date: str = DateUtils.format_datetime_by_unit_str(
            entity_data.loc["next_offset_date"], unit="days_end"
        )
        data = DataUtils.extract_data_from_bigquery(
            data_type,
            start_date,
            end_date,
            frequency_,
            device_category,
            device_network,
            data_filter=filter,
        )
        data.dropna(subset=[entity_data["pollutant"]], inplace=True)
        return AirQoDataDriftCompute.compute_baseline(
            data_type,
            data,
            entity_data,
            [entity_data["pollutant"]],
            data_resolution=frequency_,
            baseline_type=frequency,
            window_start=start_date,
            window_end=end_date,
            region_min=entity_data["minimum"],
            region_max=entity_data["maximum"],
            reference_data_id=entity_data["run_id"],
        )

    @staticmethod
    def extract_airqlouds_from_api(
        network: Optional[DeviceNetwork] = None,
    ) -> pd.DataFrame:
        # Airclouds are deprecated.
        airqlouds = fetch_registry_metadata(MetaDataType.AIRQLOUDS, network)
        airqlouds = [
            {**airqloud, **{"sites": ",".join(map(str, airqloud.get("sites", [""])))}}
            for airqloud in airqlouds
        ]
        airqlouds = pd.DataFrame(airqlouds)
        airqlouds["last_updated"] = datetime.now(timezone.utc)
        return airqlouds

    @staticmethod
    def extract_grids_from_api(network: Optional[DeviceNetwork] = None) -> pd.DataFrame:
        """
        Retrieves grid data from the AirQo API and formats it into a Pandas DataFrame.

        This function fetches grids from the AirQo API, processes the site information by converting lists of site IDs into comma-separated strings, and returns a structured DataFrame.

        Args:
            network(Optional[DeviceNetwork]): The device network to filter grids by. If None, grids from all networks are retrieved.

        Returns:
            pd.DataFrame: A DataFrame containing the grid data, with site lists represented as comma-separated strings.
        """
        grids = fetch_registry_metadata(MetaDataType.GRIDS, network)
        grids = [
            {**grid, **{"sites": ",".join(map(str, grid.get("sites", [""])))}}
            for grid in grids
        ]
        grids = pd.DataFrame(grids)
        return grids

    @staticmethod
    def extract_cohorts_from_api(
        network: Optional[DeviceNetwork] = None,
    ) -> pd.DataFrame:
        """
        Retrieves cohort data from the AirQo API and formats it into a Pandas DataFrame.

        This function fetches cohorts from the AirQo API, processes the device information by converting lists of device IDs into comma-separated strings, and returns a structured DataFrame.

        Args:
            network(Optional[DeviceNetwork]): The device network to filter cohorts by. If None, cohorts from all networks are retrieved.

        Returns:
            pd.DataFrame: A DataFrame containing the cohort data, with device lists represented as comma-separated strings.
        """
        cohorts = fetch_registry_metadata(MetaDataType.COHORTS, network)
        cohorts = [
            {**cohort, **{"devices": ",".join(map(str, cohort.get("devices", [""])))}}
            for cohort in cohorts
        ]
        cohorts = pd.DataFrame(cohorts)
        cohorts["last_updated"] = datetime.now(timezone.utc)
        return cohorts

    @staticmethod
    def merge_airqlouds_and_sites(data: pd.DataFrame) -> pd.DataFrame:
        merged_data = []
        data = data.dropna(subset=["sites", "id"])

        for _, row in data.iterrows():
            merged_data.extend(
                [
                    {
                        **{"airqloud_id": row["id"], "network": row["network"]},
                        **{"site_id": site},
                    }
                    for site in row["sites"].split(",")
                ]
            )
        merged_data = pd.DataFrame(merged_data)
        merged_data["last_updated"] = datetime.now(timezone.utc)
        return merged_data

    @staticmethod
    def merge_grids_and_sites(data: pd.DataFrame) -> pd.DataFrame:
        """
        Merges grid data with associated site IDs into a structured DataFrame.

        Args:
            data(pd.DataFrame): A DataFrame containing grid information, which must include columns for 'sites' (comma-separated site IDs) and 'id' (grid IDs).

        Returns:
            pd.DataFrame: A DataFrame with each row representing a unique combination of grid ID and site ID, along with the corresponding network information.
        """
        merged_data = []
        data = data.dropna(subset=["sites", "id"])

        for _, row in data.iterrows():
            merged_data.extend(
                [
                    {
                        **{"grid_id": row["id"], "network": row["network"]},
                        **{"site_id": site},
                    }
                    for site in row["sites"].split(",")
                ]
            )
        merged_data = pd.DataFrame(merged_data)
        merged_data["last_updated"] = datetime.now(timezone.utc)
        return merged_data

    @staticmethod
    def merge_cohorts_and_devices(data: pd.DataFrame) -> pd.DataFrame:
        """
        Merges cohort data with associated device IDs into a structured DataFrame.

        Args:
            data(pd.DataFrame): A DataFrame containing cohort information, which must include columns for 'devices' (comma-separated device IDs) and 'id' (cohort IDs).

        Returns:
            pd.DataFrame: A DataFrame with each row representing a unique combination of cohort ID and device ID, along with the corresponding network information.
        """
        merged_data = []
        data = data.dropna(subset=["devices", "id"])

        for _, row in data.iterrows():
            merged_data.extend(
                [
                    {
                        **{"cohort_id": row["id"], "network": row["network"]},
                        **{"device_id": device},
                    }
                    for device in row["devices"].split(",")
                ]
            )

        merged_data = pd.DataFrame(merged_data)
        merged_data["last_updated"] = datetime.now(timezone.utc)
        return merged_data

    @staticmethod
    def update_meta_data(
        dataframe: pd.DataFrame, target: str, component: MetaDataType
    ) -> None:
        """Replace the BigQuery table ``target`` with the rows of ``dataframe`` and the held rows of the other sites, devices, grids, AirQlouds or cohorts.

        Raises:
            Exception: If ``component`` has no merge rule.
        """
        storage = require_storage()
        dataframe["last_updated"] = datetime.now(timezone.utc)
        dataframe.reset_index(drop=True, inplace=True)
        dataframe = storage.validate_data(dataframe=dataframe, table=target)

        unique_ids = {
            "sites": ["id"],
            "devices": ["device_id", "device_number", "network"],
            "grids": ["id", "network"],
            "airqlouds": ["id", "network"],
            "cohorts": ["id", "network"],
        }

        unique_id = unique_ids.get(component.str, None)
        if unique_id is None:
            raise Exception(f"Invalid metadata component: {component.str}")

        dataframe.drop_duplicates(subset=unique_id, inplace=True, keep="first")

        q = f"SELECT * FROM `{target}` "
        if "last_updated" in dataframe.columns.to_list():
            q += "ORDER BY last_updated"

        available_data = storage.download_query(q)

        if not available_data.empty:
            # TODO: Include update some fields of existing data as well as adding new ones
            # Update device_maintenance, site_id, deployed, key, active, assigned_grid, mount_type, mobility if changed.
            available_data.drop_duplicates(subset=unique_id, inplace=True, keep="first")
            data_not_for_updating = available_data.loc[
                ~available_data[unique_id[0]].isin(dataframe[unique_id[0]].to_list())
            ]
            if component == MetaDataType.DEVICES:
                # Update dynamic fields in existing data before merging with new data
                MetaDataUtils._update_dynamic_metadata_fields(
                    new_data=dataframe, existing_data=data_not_for_updating
                )
            dataframe = pd.concat([data_not_for_updating, dataframe], ignore_index=True)

        send_to_destination(BIGQUERY, dataframe, target=target, mode=OVERWRITE)

    @staticmethod
    def _update_dynamic_metadata_fields(
        new_data: pd.DataFrame, existing_data: pd.DataFrame
    ) -> None:
        """Copy the changing device fields from ``new_data`` into the rows of ``existing_data`` with the same device, in place."""
        columns_to_update = [
            "device_number",
            "site_id",
            "device_maintenance",
            "deployed",
            "key",
            "active",
            "assigned_grid",
            "mount_type",
            "mobility",
        ]

        existing_data.set_index("device_id", inplace=True)
        new_data.set_index("device_id", inplace=True)

        existing_data.update(new_data[columns_to_update])

        # Reset the index for both DataFrames
        existing_data.reset_index(inplace=True)
        new_data.reset_index(inplace=True)

    @staticmethod
    def update_sites_meta_data(dataframe: pd.DataFrame, target: str) -> None:
        """Replace the site metadata table ``target`` with the rows of ``dataframe`` and the held rows of the other sites."""
        storage = require_storage()
        dataframe.reset_index(drop=True, inplace=True)
        dataframe = storage.validate_data(dataframe=dataframe, table=target)

        unique_id = "site_id"
        dataframe.drop_duplicates(subset=[unique_id], inplace=True, keep="first")

        available_data = storage.download_query(f"SELECT * FROM `{target}`")

        if available_data.empty:
            up_to_date_data = dataframe
        else:
            available_data.drop_duplicates(
                subset=[unique_id], inplace=True, keep="first"
            )
            data_not_for_updating = available_data.loc[
                ~available_data[unique_id].isin(dataframe[unique_id].to_list())
            ]
            up_to_date_data = pd.concat(
                [data_not_for_updating, dataframe], ignore_index=True
            )

        send_to_destination(BIGQUERY, up_to_date_data, target=target, mode=OVERWRITE)

    @staticmethod
    def update_airqlouds_sites_table(dataframe: pd.DataFrame, target: str) -> None:
        """Replace the table ``target``, which links AirQlouds and sites, with its held rows and the rows of ``dataframe``, each row once."""
        storage = require_storage()
        dataframe.reset_index(drop=True, inplace=True)
        dataframe = storage.validate_data(dataframe=dataframe, table=target)

        available_data = storage.download_query(f"SELECT * FROM `{target}`")

        up_to_date_data = pd.concat([available_data, dataframe], ignore_index=True)
        up_to_date_data.drop_duplicates(inplace=True, keep="first")

        send_to_destination(BIGQUERY, up_to_date_data, target=target, mode=OVERWRITE)

    @staticmethod
    def update_grids_sites_table(dataframe: pd.DataFrame, target: str) -> None:
        """Replace the table ``target``, which links grids and sites, with the rows of ``dataframe`` and the held rows of other pairs of grid and site."""
        storage = require_storage()
        dataframe.reset_index(drop=True, inplace=True)
        dataframe = storage.validate_data(dataframe=dataframe, table=target)

        available_data = storage.download_query(f"SELECT * FROM `{target}`")

        up_to_date_data = pd.concat([dataframe, available_data], ignore_index=True)
        up_to_date_data.drop_duplicates(
            subset=["grid_id", "site_id"], inplace=True, keep="first"
        )

        send_to_destination(BIGQUERY, up_to_date_data, target=target, mode=OVERWRITE)

    @staticmethod
    def update_cohorts_devices_table(dataframe: pd.DataFrame, target: str) -> None:
        """Replace the table ``target``, which links cohorts and devices, with its held rows and the rows of ``dataframe`` for other pairs of cohort and device."""
        storage = require_storage()
        dataframe.reset_index(drop=True, inplace=True)
        dataframe = storage.validate_data(dataframe=dataframe, table=target)

        available_data = storage.download_query(f"SELECT * FROM `{target}`")

        up_to_date_data = pd.concat([available_data, dataframe], ignore_index=True)
        up_to_date_data.drop_duplicates(
            subset=["cohort_id", "device_id"], inplace=True, keep="first"
        )

        send_to_destination(BIGQUERY, up_to_date_data, target=target, mode=OVERWRITE)

    @staticmethod
    def extract_sites_meta_data(
        network: Optional[DeviceNetwork] = None,
    ) -> pd.DataFrame:
        """
        Extracts site metadata for a given device network and ensures the DataFrame
        contains all required columns based on the BigQuery schema.

        This function fetches site metadata from the data source, retrieves the expected
        column schema from BigQuery, fills in any missing columns, and returns a
        standardized DataFrame with only the necessary columns.

        Args:
            network (Optional[DeviceNetwork]): The device network to filter sites by. Defaults to None.

        Returns:
            pd.DataFrame: A DataFrame containing the extracted site metadata with the correct schema.
        """
        sites = DataUtils.get_sites(preferred_source="api")
        sites.rename(columns={"id": "site_id"}, inplace=True)
        big_query_api = BigQueryApi()
        cols = big_query_api.get_columns(table=big_query_api.sites_meta_data_table)
        sites = DataValidationUtils.fill_missing_columns(data=sites, cols=cols)
        sites = sites[cols]
        return sites

    @staticmethod
    def update_nearest_weather_stations(
        network: Optional[DeviceNetwork] = None,
    ) -> None:
        """
        Updates the nearest weather stations for each site in the specified network.

        This function retrieves site data, determines the nearest weather stations for each site,
        and updates the site records with the retrieved weather station information.

        Args:
            network(Optional[DeviceNetwork]): The device network to filter sites by. If None, all sites are processed.

        Returns:
            None: This function updates site data in place and does not return a value.
        """
        data_api = DataApi()
        sites_data = DataUtils.get_sites(network=network)
        sites_data.rename(
            columns={
                "id": "site_id",
                "approximate_latitude": "latitude",
                "approximate_longitude": "longitude",
            },
            inplace=True,
        )

        updated_sites = WeatherDataUtils.get_nearest_weather_stations(sites_data)
        updated_sites = [
            {
                "site_id": site.get("site_id"),
                "network": site.get("network"),
                "weather_stations": ast.literal_eval(site.get("weather_stations")),
            }
            for site in updated_sites
        ]
        data_api.update_sites(updated_sites)

    @staticmethod
    def update_sites_distance_measures(network: Optional[DeviceNetwork] = None) -> None:
        """
        Updates site records with distance-related metadata based on their latitude and longitude.

        This function retrieves site data, fetches additional metadata for each site's coordinates and updates the site records with the obtained information.

        Args:
            network(Optional[DeviceNetwork]): The device network to filter sites by. If None, all sites are processed.

        Returns:
            None: This function updates site data in place and does not return a value.
        """
        data_api = DataApi()
        sites = DataUtils.get_sites(network=network)
        sites.rename(columns={"id": "site_id"}, inplace=True)
        updated_sites = []
        for _, site in sites.iterrows():
            latitude = site.get("approximate_latitude", None)
            longitude = site.get("approximate_longitude", None)
            record = {
                "site_id": site.get("site_id", None),
                "network": site.get("network", None),
                "latitude": latitude,
                "longitude": longitude,
            }
            meta_data = data_api.get_meta_data(
                latitude=latitude,
                longitude=longitude,
            )

            if len(meta_data) != 0:
                updated_sites.append(
                    {
                        **meta_data,
                        **{"site_id": record["site_id"], "network": record["network"]},
                    }
                )

        data_api.update_sites(updated_sites)

    @staticmethod
    def refresh_airqlouds(network: DeviceNetwork) -> None:
        """
        Refreshes all AirQlouds for the specified device network.

        This method retrieves all AirQlouds associated with the given network and triggers a refresh
        operation for each AirQloud using the DataApi.

        Args:
            network (DeviceNetwork): The device network for which to refresh AirQlouds.

        Returns:
            None
        """
        data_api = DataApi()
        airqlouds = fetch_registry_metadata(MetaDataType.AIRQLOUDS, network)
        for airqloud in airqlouds:
            data_api.refresh_airqloud(airqloud_id=airqloud.get("id"))

    @staticmethod
    def refresh_grids(network: DeviceNetwork) -> None:
        """
        Refreshes all grids for the specified device network.

        This method retrieves all grids associated with the given network and triggers a refresh
        operation for each grid using the DataApi.

        Args:
            network (DeviceNetwork): The device network for which to refresh grids.

        Returns:
            None
        """
        data_api = DataApi()
        grids = fetch_registry_metadata(MetaDataType.GRIDS, network)
        for grid in grids:
            data_api.refresh_grid(grid_id=grid.get("id"))

    def extract_transform_and_decrypt_metadata(
        self, metadata_type: MetaDataType
    ) -> pd.DataFrame:
        """
        Extracts, transforms, and decrypts metadata for a given type.

        For metadata type 'DEVICES':
        - Retrieves devices data,
        - Decrypts read keys,
        - Adds a 'key' column to the DataFrame.

        For metadata type 'SITES':
        - Retrieves site data and converts it to a DataFrame.

        Returns:
            pd.DataFrame: The processed metadata DataFrame. If no data is found, returns an empty DataFrame.
        """
        endpoints: Dict[str, Callable[[], Any]] = {
            MetaDataType.DEVICES: lambda: self.extract_devices(preferred_source="api"),
            MetaDataType.SITES: lambda: self.extract_sites(preferred_source="api"),
        }
        result: pd.DataFrame = pd.DataFrame()
        match metadata_type:
            case MetaDataType.DEVICES:
                result = endpoints.get(metadata_type)()
            case MetaDataType.SITES:
                result = endpoints.get(metadata_type)()

        return result

    def transform_devices(devices: List[Dict[str, Any]], taskinstance) -> pd.DataFrame:
        """
        Transforms and processes the devices DataFrame. If the checksum of the
        devices data has not changed since the last execution, it returns an empty DataFrame.
        Otherwise, it updates the checksum in XCom and returns the transformed DataFrame.

        Args:
            devices (pd.DataFrame): A Pandas DataFrame containing the devices data.
            task_instance: The Airflow task instance used to pull and push XCom values.

        Returns:
            pd.DataFrame: Transformed DataFrame if the devices data has changed since
                        the last execution; otherwise, an empty DataFrame.
        """
        devices = pd.DataFrame(devices)
        devices.rename(
            columns={
                "device_id": "device_name",
                "_id": "device_id",
                "latitude": "device_latitude",
                "longitude": "device_longitude",
            },
            inplace=True,
        )

        # Convert devices DataFrame to JSON for consistency since JSON stores metadata and compute checksum
        if not devices.empty:
            devices_json = devices.to_json(orient="records", date_format="iso")
            api_devices_checksum = hashlib.md5(devices_json.encode()).hexdigest()

            previous_checksum = taskinstance.xcom_pull(key="devices_checksum")

            if previous_checksum == api_devices_checksum:
                return pd.DataFrame()

            taskinstance.xcom_push(key="devices_checksum", value=api_devices_checksum)
        else:
            logger.warning("No devices returned.")

        return devices
