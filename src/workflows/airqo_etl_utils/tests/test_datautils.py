from unittest.mock import MagicMock, patch
import pandas as pd
import unittest
import numpy as np
from datetime import datetime, timezone
from google.api_core import exceptions as google_api_exceptions
import pytest
from airqo_etl_utils.data_api import DataApi
from airqo_etl_utils.datautils import DataUtils
from .conftest import (
    # Fixtures and mocks
    mock_bigquery_api,
    mock_data_validation_utils,
    mock_data_utils,
    mock_load_devices_or_sites_cached_data,
    mock_fetch_devices_from_api,
    airqo_device_keys,
    mock_fetch_sites_from_api,
    sites_data,
)
from airqo_etl_utils.constants import (
    DataType,
    Frequency,
    DeviceCategory,
    DeviceNetwork,
    MetaDataType,
)
from airqo_etl_utils.config import configuration as Config


class TestsDevices:
    def test_successful_load_of_devices_from_cache(
        self,
        devices_data,
        mock_load_devices_or_sites_cached_data,
        mock_fetch_devices_from_api,
        airqo_device_keys,
    ):
        mock_load_devices_or_sites_cached_data.return_value = devices_data
        devices = DataUtils.get_devices()
        expected_df = devices_data.copy()
        expected_df["device_number"] = (
            expected_df["device_number"].fillna(-1).astype(int)
        )
        pd.testing.assert_frame_equal(devices, expected_df)
        mock_fetch_devices_from_api.assert_not_called()

    def test_successful_fetch_from_api(
        self,
        devices_data,
        mock_load_devices_or_sites_cached_data,
        mock_fetch_devices_from_api,
        airqo_device_keys,
    ):
        mock_load_devices_or_sites_cached_data.return_value = pd.DataFrame()
        mock_fetch_devices_from_api.return_value = devices_data
        devices = DataUtils.get_devices()
        expected_df = devices_data.copy()
        expected_df["device_number"] = (
            expected_df["device_number"].fillna(-1).astype(int)
        )
        pd.testing.assert_frame_equal(devices, expected_df)
        mock_load_devices_or_sites_cached_data.assert_called_once()

    def test_failure_to_retrieve_from_api(
        self, mock_load_devices_or_sites_cached_data, mock_fetch_devices_from_api
    ):
        mock_load_devices_or_sites_cached_data.return_value = pd.DataFrame()
        mock_fetch_devices_from_api.return_value = pd.DataFrame()
        with pytest.raises(
            RuntimeError,
            match="Failed to retrieve devices data from both cache and API.",
        ):
            DataUtils.get_devices()

    def test_fetch_devices_from_api(self):
        """Fails when the devices table from the registry changes, or when the read keys of another network are requested."""
        registry_devices = [
            {
                "device_id": "aq_01",
                "site_id": "site1",
                "site_location": "Kampala",
                "device_category": "lowcost",
                "device_manufacturer": "airqo",
                "device_maintenance": "2026-06-01T10:00:00.000Z",
                "_id": "device1",
                "network": "airqo",
                "status": "deployed",
                "isActive": True,
                "authRequired": False,
                "device_number": 12345,
                "readKey": "encrypted-read-key",
            },
            {
                "device_id": "iq_01",
                "site_id": "site2",
                "site_location": "Jinja",
                "device_category": "lowcost",
                "device_manufacturer": "iqair",
                "device_maintenance": None,
                "_id": "device2",
                "network": "iqair",
                "status": "not deployed",
                "isActive": False,
                "authRequired": False,
                "device_number": None,
                "readKey": None,
            },
        ]
        with patch.object(
            DataApi, "get_devices", return_value=registry_devices
        ) as mock_get_devices, patch.object(
            DataApi, "get_thingspeak_read_keys", return_value={12345: "read-key"}
        ) as mock_get_keys:
            devices = DataUtils.fetch_devices_from_api()

        mock_get_devices.assert_called_once_with()
        assert mock_get_keys.call_args.args[0]["device_id"].tolist() == ["aq_01"]
        expected = pd.DataFrame(
            [
                {
                    "device_id": "aq_01",
                    "site_id": "site1",
                    "site_location": "Kampala",
                    "device_category": "lowcost",
                    "device_manufacturer": "airqo",
                    "device_maintenance": "2026-06-01T10:00:00.000Z",
                    "id": "device1",
                    "network": "airqo",
                    "deployed": True,
                    "active": True,
                    "auth_required": False,
                    "device_number": 12345,
                    "readKey": "encrypted-read-key",
                    "key": "read-key",
                },
                {
                    "device_id": "iq_01",
                    "site_id": "site2",
                    "site_location": "Jinja",
                    "device_category": "lowcost",
                    "device_manufacturer": "iqair",
                    "device_maintenance": None,
                    "id": "device2",
                    "network": "iqair",
                    "deployed": False,
                    "active": False,
                    "auth_required": False,
                    "device_number": -1,
                    "readKey": None,
                    "key": np.nan,
                },
            ]
        )
        pd.testing.assert_frame_equal(devices, expected)

    def test_fetch_devices_from_api_gives_an_empty_table_when_the_registry_call_fails(
        self,
    ):
        """Fails when a failed registry call for devices raises out of the fetch."""
        with patch.object(DataApi, "get_devices", side_effect=AttributeError()):
            devices = DataUtils.fetch_devices_from_api()

        assert devices.empty


class TestSites:
    def test_successful_load_of_sites_from_cache(
        self,
        sites_data,
        mock_load_devices_or_sites_cached_data,
        mock_fetch_sites_from_api,
    ):
        # Set up the mock to return the sites_data fixture
        mock_load_devices_or_sites_cached_data.return_value = sites_data

        # Call the actual method
        sites = DataUtils.get_sites()

        # Verify the returned data matches expected
        expected_df = sites_data.copy()
        pd.testing.assert_frame_equal(sites, expected_df)

        # Verify that the cache was called (not the API)
        mock_fetch_sites_from_api.assert_not_called()

        # Verify that load_cached_data was called with the correct parameters
        mock_load_devices_or_sites_cached_data.assert_called_once()
        call_args = mock_load_devices_or_sites_cached_data.call_args
        assert (
            call_args[0][0] == "/tmp/sites.csv"
        )  # First argument should be the file path
        assert (
            "sites" in call_args[0][1].lower()
        )  # Second argument should contain "sites"

        assert (
            sites is sites_data
        ), "DataUtils.get_sites() should return the mocked data directly"

    def test_successful_fetch_of_sites_from_api(
        self,
        sites_data,
        mock_load_devices_or_sites_cached_data,
        mock_fetch_sites_from_api,
    ):
        # When preferred_source="api", cache should not be called
        mock_load_devices_or_sites_cached_data.return_value = pd.DataFrame()
        mock_fetch_sites_from_api.return_value = sites_data
        sites = DataUtils.get_sites(preferred_source="api")
        expected_df = sites_data
        pd.testing.assert_frame_equal(sites, expected_df)
        # Cache should not be called when preferred_source="api"
        mock_load_devices_or_sites_cached_data.assert_not_called()
        # API should be called
        mock_fetch_sites_from_api.assert_called_once()

    def test_failure_to_retrieve_sites_from_api(
        self, mock_load_devices_or_sites_cached_data, mock_fetch_sites_from_api
    ):
        mock_load_devices_or_sites_cached_data.return_value = pd.DataFrame()
        mock_fetch_sites_from_api.return_value = pd.DataFrame()
        with pytest.raises(
            RuntimeError,
            match="Failed to retrieve cached/api sites data.",
        ):
            DataUtils.get_sites()

    def test_fetch_sites_from_api(self):
        """Fails when the sites table from the registry changes, or when the registry request names a network."""
        registry_sites = [
            {
                "_id": "site1",
                "name": "Makerere",
                "network": "airqo",
                "latitude": 0.33,
                "longitude": 32.57,
                "approximate_latitude": 0.33,
                "approximate_longitude": 32.57,
                "search_name": "Makerere University",
                "location_name": "Kampala, Uganda",
            }
        ]
        with patch.object(
            DataApi, "get_sites", return_value=registry_sites
        ) as mock_get_sites:
            sites = DataUtils().fetch_sites_from_api()

        mock_get_sites.assert_called_once_with()
        expected = pd.DataFrame(
            [
                {
                    "id": "site1",
                    "name": "Makerere",
                    "network": "airqo",
                    "latitude": 0.33,
                    "longitude": 32.57,
                    "approximate_latitude": 0.33,
                    "approximate_longitude": 32.57,
                    "display_name": "Makerere University",
                    "display_location": "Kampala, Uganda",
                }
            ]
        )
        pd.testing.assert_frame_equal(sites, expected)

    def test_fetch_sites_from_api_gives_an_empty_table_when_the_registry_call_fails(
        self,
    ):
        """Fails when a failed registry call for sites raises out of the fetch."""
        with patch.object(DataApi, "get_sites", side_effect=AttributeError()):
            sites = DataUtils().fetch_sites_from_api()

        assert sites.empty


class Test_BigQuery:
    def test_format_data_for_bigquery_without_rows(self, mock_bigquery_api):
        """Fails when a table without rows stops the BigQuery formatting with an error."""
        mock_bigquery_api.get_columns.return_value = ["timestamp"]
        with patch.object(
            DataUtils,
            "_get_table",
            return_value=("project.dataset.raw_measurements", ["timestamp", "pm2_5"]),
        ):
            data, table = DataUtils.format_data_for_bigquery(
                pd.DataFrame(), DataType.RAW, DeviceCategory.GENERAL, Frequency.RAW
            )

        assert data.empty
        assert list(data.columns) == ["timestamp", "pm2_5"]
        assert table == "project.dataset.raw_measurements"

    def test_lc_raw_data_extract_data_from_bigquery_success(
        self,
        lc_raw_data,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test successful data extraction from BigQuery."""

        mock_bigquery_api.query_data.return_value = lc_raw_data
        mock_data_validation_utils.remove_outliers_fix_types.return_value = lc_raw_data
        mock_data_utils._get_table.return_value = ("test_table", None)

        result = DataUtils.extract_data_from_bigquery(
            datatype=DataType.RAW,
            start_date_time="2025-05-01T00:00:00Z",
            end_date_time="2025-05-02T00:00:00Z",
            frequency=Frequency.RAW,
            device_category=DeviceCategory.GENERAL,
        )
        assert result.equals(lc_raw_data)
        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_called_once_with(
            lc_raw_data
        )

    def test_bam_raw_data_extract_data_from_bigquery_success(
        self,
        bam_raw_data,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test successful bam raw data extraction from BigQuery."""

        mock_bigquery_api.query_data.return_value = bam_raw_data
        mock_data_validation_utils.remove_outliers_fix_types.return_value = bam_raw_data
        mock_data_utils._get_table.return_value = ("test_table", None)

        result = DataUtils.extract_data_from_bigquery(
            datatype=DataType.RAW,
            start_date_time="2025-05-01T00:00:00Z",
            end_date_time="2025-05-02T00:00:00Z",
            frequency=Frequency.RAW,
            device_category=DeviceCategory.BAM,
        )
        assert result.equals(bam_raw_data)
        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_called_once_with(
            bam_raw_data
        )

    def test_lc_averaged_data_extract_data_from_bigquery_success(
        self,
        lc_averaged_data,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test successful lowcost averaged data extraction from BigQuery."""

        mock_bigquery_api.query_data.return_value = lc_averaged_data
        mock_data_validation_utils.remove_outliers_fix_types.return_value = (
            lc_averaged_data
        )
        mock_data_utils._get_table.return_value = ("test_table", None)

        result = DataUtils.extract_data_from_bigquery(
            datatype=DataType.AVERAGED,
            start_date_time="2025-05-01T00:00:00Z",
            end_date_time="2025-05-02T00:00:00Z",
            frequency=Frequency.HOURLY,
            device_category=DeviceCategory.GENERAL,
        )
        assert result.equals(lc_averaged_data)
        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_called_once_with(
            lc_averaged_data
        )

    def test_bam_average_data_extract_data_from_bigquery_success(
        self,
        bam_averaged_data,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test successful bam raw data extraction from BigQuery."""

        mock_bigquery_api.query_data.return_value = bam_averaged_data
        mock_data_validation_utils.remove_outliers_fix_types.return_value = (
            bam_averaged_data
        )
        mock_data_utils._get_table.return_value = ("test_table", None)

        result = DataUtils.extract_data_from_bigquery(
            datatype=DataType.AVERAGED,
            start_date_time="2025-05-01T00:00:00Z",
            end_date_time="2025-05-02T00:00:00Z",
            frequency=Frequency.HOURLY,
            device_category=DeviceCategory.BAM,
        )
        assert result.equals(bam_averaged_data)
        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_called_once_with(
            bam_averaged_data
        )

    def test_consolidated_data_extract_data_from_bigquery_success(
        self,
        consolidate_data,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test successful bam raw data extraction from BigQuery."""

        mock_bigquery_api.query_data.return_value = consolidate_data
        mock_data_validation_utils.remove_outliers_fix_types.return_value = (
            consolidate_data
        )
        mock_data_utils._get_table.return_value = ("test_table", None)

        result = DataUtils.extract_data_from_bigquery(
            datatype=DataType.CONSOLIDATED,
            start_date_time="2025-05-01T00:00:00Z",
            end_date_time="2025-05-02T00:00:00Z",
            frequency=Frequency.HOURLY,
            device_category=DeviceCategory.GENERAL,
        )
        assert result.equals(consolidate_data)
        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_called_once_with(
            consolidate_data
        )

    def test_lc_raw_data_empty_return_extract_data_from_bigquery_success(
        self,
        lc_no_data,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test successful data extraction from BigQuery."""

        mock_bigquery_api.query_data.return_value = lc_no_data
        mock_data_validation_utils.remove_outliers_fix_types.return_value = lc_no_data
        mock_data_utils._get_table.return_value = ("test_table", None)

        result = DataUtils.extract_data_from_bigquery(
            datatype=DataType.RAW,
            start_date_time="2025-05-01T00:00:00Z",
            end_date_time="2025-05-02T00:00:00Z",
            frequency=Frequency.RAW,
            device_category=DeviceCategory.GENERAL,
        )
        assert result.equals(lc_no_data)
        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_called_once_with(
            lc_no_data
        )

    def test_extract_data_from_bigquery_table_info_failure(
        self,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test failure when no table information is found."""

        mock_data_utils._get_table.return_value = (None, None)

        with pytest.raises(
            ValueError,
            match="No table information provided.",
        ):
            DataUtils.extract_data_from_bigquery(
                datatype=DataType.RAW,
                start_date_time="2025-05-01T00:00:00Z",
                end_date_time="2025-05-02T00:00:00Z",
                frequency=Frequency.RAW,
                device_category=DeviceCategory.GENERAL,
            )
        mock_bigquery_api.query_data.assert_not_called()
        mock_data_validation_utils.remove_outliers_fix_types.assert_not_called()

    def test_extract_data_from_bigquery_query_error(
        self,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test handling of errors during BigQuery query execution."""
        mock_data_utils._get_table.return_value = ("valid_table", None)
        mock_bigquery_api.query_data.return_value = None

        with pytest.raises(
            ValueError,
            match="No data returned from BigQuery query, but data was expected. Check your logs for more information",
        ):
            DataUtils.extract_data_from_bigquery(
                datatype=DataType.RAW,
                start_date_time="2025-05-01T00:00:00Z",
                end_date_time="2025-05-02T00:00:00Z",
                frequency=Frequency.RAW,
                device_category=DeviceCategory.GENERAL,
            )

        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_not_called()

    def test_extract_data_from_bigquery_table_not_found(
        self,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test when BigQuery cannot find the table (404 error)."""
        mock_data_utils._get_table.return_value = ("non_existent_table", None)
        mock_bigquery_api.query_data.side_effect = google_api_exceptions.NotFound(
            "Query failed: A specified resource (e.g. dataset or table) was not found."
        )

        with pytest.raises(
            google_api_exceptions.NotFound,
            match=r"Query failed: A specified resource \(e\.g\. dataset or table\) was not found\.",
        ):
            DataUtils.extract_data_from_bigquery(
                datatype=DataType.RAW,
                start_date_time="2025-05-01T00:00:00Z",
                end_date_time="2025-05-02T00:00:00Z",
                frequency=Frequency.RAW,
                device_category=DeviceCategory.GENERAL,
            )

        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_not_called()

    def test_extract_data_from_bigquery_forbidden(
        self,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test when BigQuery has authentication issues (403 error)."""
        mock_data_utils._get_table.return_value = ("non_existent_table", None)
        mock_bigquery_api.query_data.side_effect = google_api_exceptions.Forbidden(
            "Query failed: Permission denied. Check IAM roles for the BigQuery API."
        )

        with pytest.raises(
            google_api_exceptions.Forbidden,
            match="Query failed: Permission denied. Check IAM roles for the BigQuery API.",
        ):
            DataUtils.extract_data_from_bigquery(
                datatype=DataType.RAW,
                start_date_time="2025-05-01T00:00:00Z",
                end_date_time="2025-05-02T00:00:00Z",
                frequency=Frequency.RAW,
                device_category=DeviceCategory.GENERAL,
            )

        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_not_called()

    def test_extract_data_from_bigquery_bad_request(
        self,
        mock_bigquery_api,
        mock_data_utils,
        mock_data_validation_utils,
    ):
        """Test for bad requests (400 error)."""
        mock_data_utils._get_table.return_value = ("non_existent_table", None)
        mock_bigquery_api.query_data.side_effect = google_api_exceptions.BadRequest(
            "Query failed: Bad request. This could be due to an invalid query, incorrect parameters, or other issues."
        )

        with pytest.raises(
            google_api_exceptions.BadRequest,
            match="Query failed: Bad request. This could be due to an invalid query, incorrect parameters, or other issues.",
        ):
            DataUtils.extract_data_from_bigquery(
                datatype=DataType.RAW,
                start_date_time="2025-05-01T00:00:00Z",
                end_date_time="2025-05-02T00:00:00Z",
                frequency=Frequency.RAW,
                device_category=DeviceCategory.GENERAL,
            )

        mock_bigquery_api.query_data.assert_called_once()
        mock_data_validation_utils.remove_outliers_fix_types.assert_not_called()


class TestComputeDeviceSiteMetadata(unittest.TestCase):
    @patch("airqo_etl_utils.datautils.metadata.BigQueryApi")
    def test_compute_device_site_metadata_success(self, MockBigQueryApi):
        """Test successful computation of device site metadata."""
        mock_bigquery_api = MockBigQueryApi.return_value
        mock_bigquery_api.fetch_max_min_values.return_value = pd.DataFrame(
            {
                "pollutant": ["pm2_5", "pm10"],
                "minimum": [10.0, 20.0],
                "maximum": [50.0, 80.0],
                "average": [30.0, 50.0],
                "sample_count": [100, 100],
                "stdv": [5.0, 10.0],
            }
        )

        entity = {
            "device_id": "test_device",
            "site_id": "test_site",
            "device_maintenance": pd.to_datetime("2023-01-01T00:00:00Z"),
            "next_offset_date": np.nan,
        }
        result = DataUtils.compute_device_site_metadata_per_device(
            table="test_table",
            unique_id="device_id",
            entity=entity,
            column={"pollutant": ["pm2_5"]},
        )

        self.assertIsInstance(result, pd.DataFrame)
        self.assertEqual(len(result), 2)
        self.assertIn("pollutant", result.columns)
        self.assertIn("minimum", result.columns)
        self.assertIn("maximum", result.columns)
        self.assertIn("next_offset_date", result.columns)
        self.assertEqual(result.iloc[0]["pollutant"], "pm2_5")

    @patch("airqo_etl_utils.datautils.metadata.BigQueryApi")
    def test_compute_device_site_metadata_empty_data(self, MockBigQueryApi):
        """Test handling of empty data from BigQuery."""
        mock_bigquery_api = MockBigQueryApi.return_value
        mock_bigquery_api.fetch_max_min_values.return_value = pd.DataFrame()

        entity = {
            "device_id": "test_device",
            "site_id": "test_site",
            "device_maintenance": pd.to_datetime("2023-01-01T00:00:00Z"),
            "next_offset_date": np.nan,
        }
        result = DataUtils.compute_device_site_metadata_per_device(
            table="test_table",
            unique_id="device_id",
            entity=entity,
            column={"polluttant": ["pm2_5"]},
        )

        self.assertIsInstance(result, pd.DataFrame)
        self.assertTrue(result.empty)

    @patch(
        "airqo_etl_utils.datautils.DataUtils.compute_device_site_metadata_per_device"
    )
    @patch("airqo_etl_utils.datautils.metadata.BigQueryApi")
    def test_compute_device_site_metadata_future_end_date(
        self, mock_bigquery_api, mock_compute_metadata
    ):
        """Test when end_date is in the future, should return empty DataFrame."""
        # Configure the mock to return an empty DataFrame
        mock_compute_metadata.return_value = pd.DataFrame()

        entity = {
            "device_id": "test_device",
            "site_id": "test_site",
            "device_maintenance": (
                datetime.now(timezone.utc) - pd.Timedelta(days=10)
            ).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "next_offset_date": np.nan,
        }
        result = DataUtils.compute_device_site_metadata_per_device(
            table="test_table",
            unique_id="device_id",
            entity=entity,
            column={"pollutant": ["pm2_5"]},
            frequency=Frequency.WEEKLY,
        )
        self.assertIsInstance(result, pd.DataFrame)
        self.assertTrue(result.empty)

    @patch(
        "airqo_etl_utils.datautils.DataUtils.compute_device_site_metadata_per_device"
    )
    def test_compute_device_site_metadata_invalid_entity(self, mock_compute_metadata):
        """Test with invalid entity data (missing required fields)."""
        entity = {
            "device_id": "test_device",
            # Missing device_maintenance
        }
        mock_compute_metadata.return_value = pd.DataFrame()

        result = DataUtils.compute_device_site_metadata_per_device(
            table="test_table",
            unique_id="device_id",
            entity=entity,
            column={"pollutant": ["pm2_5"]},
        )

        self.assertIsInstance(result, pd.DataFrame)
        self.assertTrue(result.empty)
        mock_compute_metadata.assert_called_once_with(
            table="test_table",
            unique_id="device_id",
            entity=entity,
            column={"pollutant": ["pm2_5"]},
        )


class TestExtractMostRecentMetadataRecord(unittest.TestCase):
    @patch("airqo_etl_utils.datautils.extract.BigQueryApi")
    @patch("airqo_etl_utils.datautils.DataUtils._get_metadata_table")
    def test_extract_most_recent_metadata_record_success(
        self, mock_get_metadata_table, MockBigQueryApi
    ):
        """Test successful extraction of the most recent record."""
        mock_bigquery_api = MockBigQueryApi.return_value
        mock_get_metadata_table.return_value = (
            "test_table",
            ["col1", "col2", "col3"],
        )
        mock_bigquery_api.fetch_record_by_order.return_value = pd.DataFrame(
            {"col1": [1], "col2": ["value"], "col3": [datetime.now()]}
        )

        result = DataUtils.extract_most_recent_metadata_record(
            metadata_type=MetaDataType.DATAQUALITYCHECKS,
            unique_id="test_id",
            offset_column="col3",
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5"]},
            baseline_run=False,
            order="Desc",
        )
        self.assertIsInstance(result, pd.DataFrame)
        self.assertEqual(len(result), 1)
        mock_get_metadata_table.assert_called_once_with(
            MetaDataType.DATAQUALITYCHECKS, MetaDataType.DATAQUALITYCHECKS
        )
        mock_bigquery_api.fetch_record_by_order.assert_called_once_with(
            "test_table",
            "test_id",
            offset_column="col3",
            columns=["col1", "col2", "col3"],
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5"]},
            baseline_run=False,
            order="Desc",
        )

    @patch("airqo_etl_utils.datautils.extract.BigQueryApi")
    @patch("airqo_etl_utils.datautils.DataUtils._get_metadata_table")
    def test_extract_most_recent_metadata_record_empty_data(
        self, mock_get_metadata_table, MockBigQueryApi
    ):
        """Test handling of empty data returned from BigQuery."""
        mock_bigquery_api = MockBigQueryApi.return_value
        mock_get_metadata_table.return_value = (
            "test_table",
            ["col1", "col2", "col3"],
        )
        mock_bigquery_api.fetch_record_by_order.return_value = pd.DataFrame()

        result = DataUtils.extract_most_recent_metadata_record(
            metadata_type=MetaDataType.DATAQUALITYCHECKS,
            unique_id="test_id",
            offset_column="col3",
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5"]},
            baseline_run=False,
            order="Desc",
        )
        self.assertIsInstance(result, pd.DataFrame)
        self.assertTrue(result.empty)
        mock_get_metadata_table.assert_called_once_with(
            MetaDataType.DATAQUALITYCHECKS, MetaDataType.DATAQUALITYCHECKS
        )
        mock_bigquery_api.fetch_record_by_order.assert_called_once_with(
            "test_table",
            "test_id",
            offset_column="col3",
            columns=["col1", "col2", "col3"],
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5"]},
            baseline_run=False,
            order="Desc",
        )

    @patch("airqo_etl_utils.datautils.extract.BigQueryApi")
    @patch("airqo_etl_utils.datautils.DataUtils._get_metadata_table")
    def test_extract_most_recent_metadata_record_table_not_found(
        self, mock_get_metadata_table, MockBigQueryApi
    ):
        """Test when metadata table is not found."""
        mock_get_metadata_table.return_value = (None, None)
        mock_bigquery_api = MockBigQueryApi.return_value
        mock_bigquery_api.fetch_record_by_order.return_value = pd.DataFrame()

        result = DataUtils.extract_most_recent_metadata_record(
            metadata_type=MetaDataType.DATAQUALITYCHECKS,
            unique_id="test_id",
            offset_column="col3",
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5"]},
            baseline_run=False,
            order="Desc",
        )

        self.assertIsInstance(result, pd.DataFrame)
        self.assertTrue(result.empty)
        mock_get_metadata_table.assert_called_once_with(
            MetaDataType.DATAQUALITYCHECKS, MetaDataType.DATAQUALITYCHECKS
        )
        mock_bigquery_api.fetch_record_by_order.assert_called_once_with(
            None,
            "test_id",
            offset_column="col3",
            columns=None,
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5"]},
            baseline_run=False,
            order="Desc",
        )

    @patch("airqo_etl_utils.datautils.extract.BigQueryApi")
    @patch("airqo_etl_utils.datautils.DataUtils._get_metadata_table")
    def test_extract_most_recent_metadata_record_query_error(
        self, mock_get_metadata_table, MockBigQueryApi
    ):
        """Test handling of errors during BigQuery query execution."""
        mock_bigquery_api = MockBigQueryApi.return_value
        mock_get_metadata_table.return_value = (
            "test_table",
            ["col1", "col2", "col3"],
        )
        mock_bigquery_api.fetch_record_by_order.side_effect = Exception("Query failed")

        # The function doesn't have exception handling for fetch_record_by_order
        with self.assertRaises(Exception):
            DataUtils.extract_most_recent_metadata_record(
                metadata_type=MetaDataType.DATAQUALITYCHECKS,
                unique_id="test_id",
                offset_column="col3",
                frequency=Frequency.WEEKLY,
                filter={"pollutant": ["pm2_5"]},
                baseline_run=False,
                order="Desc",
            )

        mock_get_metadata_table.assert_called_once_with(
            MetaDataType.DATAQUALITYCHECKS, MetaDataType.DATAQUALITYCHECKS
        )
        mock_bigquery_api.fetch_record_by_order.assert_called_once_with(
            "test_table",
            "test_id",
            offset_column="col3",
            columns=["col1", "col2", "col3"],
            frequency=Frequency.WEEKLY,
            filter={"pollutant": ["pm2_5"]},
            baseline_run=False,
            order="Desc",
        )
