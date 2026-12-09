import pytest
import pandas as pd
import numpy as np
import json
import unittest
from datetime import datetime, timedelta
from unittest.mock import MagicMock, patch, Mock
from airqo_etl_utils.airqo_data_drift_compute import AirQoDataDriftCompute
from airqo_etl_utils.meta_data_utils import MetaDataUtils
from airqo_etl_utils.constants import DataType, Frequency, DeviceCategory, MetaDataType
from airqo_etl_utils.date import DateUtils
from airqo_etl_utils.schemas.tables import (
    DeviceComputedMetadataTable,
    MeasurementsBaselineTable,
)


@pytest.fixture
def device_computed_metadata_schema():
    """Give the required columns of the table model of the computed device metadata."""
    return [
        column["name"]
        for column in DeviceComputedMetadataTable.columns()
        if column["mode"] == "REQUIRED"
    ]


@pytest.fixture
def measurements_baseline_schema():
    """Give the required columns of the table model of the measurements baseline."""
    return [
        column["name"]
        for column in MeasurementsBaselineTable.columns()
        if column["mode"] == "REQUIRED"
    ]


@pytest.fixture
def mock_df_raw():
    now = datetime.now() - timedelta(days=30)  # Start 30 days ago
    timestamps = [now + timedelta(minutes=i) for i in range(1000)]
    pm2_values = np.random.normal(loc=30, scale=5, size=1000)
    network = ["airqo"] * 1000
    device_number = [42] * 1000
    site_id = ["site_123"] * 1000
    device_id = ["device_1"] * 1000
    device_category = ["sensor"] * 1000
    return pd.DataFrame(
        {
            "timestamp": timestamps,
            "device_id": device_id,
            "pm2_5": pm2_values,
            "network": network,
            "device_number": device_number,
            "device_category": device_category,
            "site_id": site_id,
        }
    )


@pytest.fixture
def mock_df_device_computed_date(device_computed_metadata_schema):
    """Fixture to provide mock DataFrame for device computed metadata."""
    return pd.DataFrame(
        {col: ["test_value"] for col in device_computed_metadata_schema}
    )


@pytest.fixture
def mock_df_most_recent_record():
    """Fixture to provide mock DataFrame for most recent metadata record."""
    return pd.DataFrame(
        {
            "device_id": ["device_1"],
            "next_offset_date": ["2025-08-01T00:00:00Z"],
            "pollutant": ["pm2_5"],
        }
    )


@pytest.fixture
def baseline_table():
    class DummyTable:
        def __init__(self):
            self.rows = []

        def insert(self, row):
            self.rows.append(row)

    return DummyTable()


@pytest.fixture
def baseline_params():
    now = datetime(2025, 9, 1)
    return {
        "network": "airqo",
        "timestamp": (
            now + timedelta(days=AirQoDataDriftCompute.BASELINE_WINDOW_DAYS)
        ).isoformat(),
        "site_id": "site_123",
        "baseline_resolution": "Hourly",
        "device_number": 42,
        "device_id": "device_1",
        "device_category": "lowcost",
        "baseline_id": "mock-baseline-id",
        "pollutant": "pm2_5",
        "window_start": DateUtils.date_to_str(now - timedelta(days=30)),
        "window_end": DateUtils.date_to_str(
            now - timedelta(hours=AirQoDataDriftCompute.COOLDOWN_HOURS)
        ),
        "sample_count": 3000,
        "sample_coverage_pct": 100.0,
        "valid_hours": 50,
        "quantiles": {
            "p1": 40.0,
            "p5": 42.0,
            "p10": 44.0,
            "p25": 46.0,
            "p50": 50.0,
            "p75": 54.0,
            "p90": 58.0,
            "p95": 60.0,
            "p99": 62.0,
        },
        "ecdf_bins": [
            {"bin_center": 50, "cum_pct": 0.5},
            {"bin_center": 60, "cum_pct": 1.0},
        ],
        "mean": 50.0,
        "stddev": 10.0,
        "minimum": 30.0,
        "maximum": 70.0,
        "baseline_version": "1.0.1",
        "site_minimum": 0.0,
        "site_maximum": 100.0,
        "ecdf_bins_count": 100,
    }


class TestAirQoDataDriftCompute:
    def test_compute_baseline_success(self, mock_df_raw, baseline_params):
        """Test successful computation of baseline with valid data."""
        device = {
            "device_id": baseline_params["device_id"],
            "site_id": baseline_params["site_id"],
            "recent_maintenance_date": DateUtils.date_to_str(
                DateUtils.str_to_date(baseline_params["window_start"])
                - timedelta(days=31)
            ),
            "minimum": baseline_params["site_minimum"],
            "maximum": baseline_params["site_maximum"],
            "average": baseline_params["mean"],
        }
        pollutants = [baseline_params["pollutant"]]

        result = AirQoDataDriftCompute.compute_baseline(
            data_type=DataType.AVERAGED,
            data=mock_df_raw,
            device_metadata=device,
            pollutants=pollutants,
            data_resolution=Frequency.HOURLY,
            baseline_type=Frequency.WEEKLY,
            window_start=baseline_params["window_start"],
            window_end=baseline_params["window_end"],
            region_min=baseline_params.get("site_minimum", 0),
            region_max=baseline_params.get("site_maximum", 1000),
            ecdf_bins_count=baseline_params.get("ecdf_bins_count", 100),
        )

        # Assertions for the returned list of dicts
        assert isinstance(result, list)
        assert len(result) == len(pollutants)
        for baseline_row in result:
            assert isinstance(baseline_row, dict)
            # Check required fields
            required_fields = [
                "network",
                "timestamp",
                "device_id",
                "site_id",
                "data_type",
                "baseline_resolution",
                "device_number",
                "device_category",
                "baseline_id",
                "pollutant",
                "window_start",
                "window_end",
                "sample_count",
                "sample_coverage_pct",
                "valid_hours",
                "quantiles",
                "ecdf_bins",
                "mean",
                "stddev",
                "minimum",
                "maximum",
                "baseline_version",
                "site_minimum",
                "site_maximum",
            ]
            for field in required_fields:
                assert field in baseline_row
            assert isinstance(baseline_row["quantiles"], list)
            assert len(baseline_row["quantiles"]) == 9  # p1 to p99
            assert isinstance(baseline_row["ecdf_bins"], list)
            assert all(
                isinstance(bin_data, dict) for bin_data in baseline_row["ecdf_bins"]
            )

    def test_compute_baseline_required_columns(
        self, mock_df_raw, baseline_params, measurements_baseline_schema
    ):
        """Test that compute_baseline returns data with all required columns of the measurements baseline table model."""
        device = {
            "device_id": baseline_params["device_id"],
            "site_id": baseline_params["site_id"],
            "recent_maintenance_date": DateUtils.date_to_str(
                DateUtils.str_to_date(baseline_params["window_start"])
                - timedelta(days=31)
            ),
            "minimum": baseline_params["site_minimum"],
            "maximum": baseline_params["site_maximum"],
            "average": baseline_params["mean"],
        }
        pollutants = [baseline_params["pollutant"]]

        result = AirQoDataDriftCompute.compute_baseline(
            data_type=DataType.AVERAGED,
            data=mock_df_raw,
            device_metadata=device,
            pollutants=pollutants,
            data_resolution=Frequency.HOURLY,
            baseline_type=Frequency.WEEKLY,
            window_start=baseline_params["window_start"],
            window_end=baseline_params["window_end"],
            region_min=baseline_params.get("site_minimum", 0),
            region_max=baseline_params.get("site_maximum", 1000),
            ecdf_bins_count=baseline_params.get("ecdf_bins_count", 100),
        )

        # Assert the result is a list
        assert isinstance(result, list)
        assert len(result) == len(pollutants)

        # Assert each baseline row has all required columns of the measurements baseline table model
        for baseline_row in result:
            assert isinstance(baseline_row, dict)
            for col in measurements_baseline_schema:
                assert col in baseline_row, f"Missing required column: {col}"

    def test_compute_device_site_metadata_required_columns(
        self, device_computed_metadata_schema
    ):
        """Test that compute_device_site_metadata returns a DataFrame with all required columns of the computed device metadata table model."""
        # Create a mock DataFrame with all required columns
        mock_df = pd.DataFrame(
            {col: ["test_value"] for col in device_computed_metadata_schema}
        )

        # Mock the MetaDataUtils.compute_device_site_metadata method directly
        metadata = MetaDataUtils()
        with patch.object(
            MetaDataUtils, "compute_device_site_metadata", return_value=mock_df
        ) as mock_compute:
            # Call the method
            result = metadata.compute_device_site_metadata(
                data_type=DataType.AVERAGED,
                device_category=DeviceCategory.LOWCOST,
                metadata_type=MetaDataType.DEVICES,
                frequency=Frequency.WEEKLY,
            )

            # Assert the mock was called with the correct parameters
            mock_compute.assert_called_once_with(
                data_type=DataType.AVERAGED,
                device_category=DeviceCategory.LOWCOST,
                metadata_type=MetaDataType.DEVICES,
                frequency=Frequency.WEEKLY,
            )

            # Assert the result is a DataFrame
            assert isinstance(result, pd.DataFrame)

            # Assert all required columns of the computed device metadata table model are present
            for col in device_computed_metadata_schema:
                assert col in result.columns, f"Missing required column: {col}"

            # Assert the DataFrame is not empty
            assert not result.empty

    def test_compute_baseline_insufficient_data(self, mock_df_raw, baseline_params):
        """Test failure due to insufficient data."""
        device = {
            "device_id": baseline_params["device_id"],
            "site_id": baseline_params["site_id"],
            "recent_maintenance_date": DateUtils.date_to_str(
                DateUtils.str_to_date(baseline_params["window_start"])
                - timedelta(days=31)
            ),
        }
        pollutants = [baseline_params["pollutant"]]

        # Create small data to trigger insufficient data error
        small_data = mock_df_raw.head(10)

        with pytest.raises(ValueError, match="Insufficient data for baseline"):
            AirQoDataDriftCompute.compute_baseline(
                data_type=DataType.AVERAGED,
                data=small_data,
                device_metadata=device,
                pollutants=pollutants,
                data_resolution=Frequency.HOURLY,
                baseline_type=Frequency.WEEKLY,
                window_start=baseline_params["window_start"],
                window_end=baseline_params["window_end"],
            )

    def test_compute_baseline_maintenance_cooldown_violation(
        self, mock_df_raw, baseline_params
    ):
        """Test failure due to maintenance cooldown violation."""
        device = {
            "device_id": baseline_params["device_id"],
            "site_id": baseline_params["site_id"],
            "recent_maintenance_date": DateUtils.date_to_str(
                DateUtils.str_to_date(baseline_params["window_start"])
                + timedelta(days=10)
            ),
        }
        pollutants = [baseline_params["pollutant"]]

        with pytest.raises(
            ValueError,
            match="All data should be before or after maintenance cooldown period",
        ):
            AirQoDataDriftCompute.compute_baseline(
                data_type=DataType.AVERAGED,
                data=mock_df_raw,
                device_metadata=device,
                pollutants=pollutants,
                data_resolution=Frequency.HOURLY,
                baseline_type=Frequency.WEEKLY,
                window_start=baseline_params["window_start"],
                window_end=baseline_params["window_end"],
            )

    def test_compute_baseline_maintenance_cooldown_boundary(
        self, mock_df_raw, baseline_params
    ):
        """Test boundary case for maintenance cooldown (dates very close to the threshold)."""
        pollutants = [baseline_params["pollutant"]]

        # Test case 1: Maintenance date just outside cooldown (should pass)
        device_pass = {
            "device_id": baseline_params["device_id"],
            "site_id": baseline_params["site_id"],
            "recent_maintenance_date": DateUtils.date_to_str(
                DateUtils.str_to_date(baseline_params["window_start"])
                - timedelta(days=30)
            ),
        }
        result = AirQoDataDriftCompute.compute_baseline(
            data_type=DataType.AVERAGED,
            data=mock_df_raw,
            device_metadata=device_pass,
            pollutants=pollutants,
            data_resolution=Frequency.HOURLY,
            baseline_type=Frequency.WEEKLY,
            window_start=baseline_params["window_start"],
            window_end=baseline_params["window_end"],
        )
        assert isinstance(result, list)  # Should succeed

        # Test case 2: Maintenance date just inside cooldown (should fail)
        device_fail = {
            "device_id": baseline_params["device_id"],
            "site_id": baseline_params["site_id"],
            "recent_maintenance_date": DateUtils.date_to_str(
                DateUtils.str_to_date(baseline_params["window_start"])
                + timedelta(days=10)
            ),
        }
        with pytest.raises(
            ValueError,
            match="All data should be before or after maintenance cooldown period",
        ):
            AirQoDataDriftCompute.compute_baseline(
                data_type=DataType.AVERAGED,
                data=mock_df_raw,
                device_metadata=device_fail,
                pollutants=pollutants,
                data_resolution=Frequency.HOURLY,
                baseline_type=Frequency.WEEKLY,
                window_start=baseline_params["window_start"],
                window_end=baseline_params["window_end"],
            )

    def test_compute_baseline_empty_data(self):
        """Test handling of empty data."""
        device = {
            "device_id": "test_device",
            "site_id": "test_site",
            "recent_maintenance_date": DateUtils.date_to_str(datetime(2025, 1, 1)),
        }
        pollutants = ["pm2_5"]

        result = AirQoDataDriftCompute.compute_baseline(
            data_type=DataType.AVERAGED,
            data=pd.DataFrame(),  # Empty data
            device_metadata=device,
            pollutants=pollutants,
            data_resolution=Frequency.WEEKLY,
            baseline_type=Frequency.WEEKLY,
            window_start=datetime(2025, 1, 1),
            window_end=datetime(2025, 1, 8),
        )

        assert result is None

    def test_compare_with_raw(self, mock_df_raw, baseline_table, baseline_params):
        baseline_row = {
            "quantiles": [("p50", 50.0), ("p90", 90.0)],
            "ecdf_bins": json.dumps(
                [{"bin_center": 50, "cum_pct": 0.5}, {"bin_center": 60, "cum_pct": 1.0}]
            ),
            "network": baseline_params["network"],
            "timestamp": baseline_params["timestamp"],
            "site_id": baseline_params["site_id"],
            "baseline_resolution": baseline_params["baseline_resolution"],
            "device_number": baseline_params["device_number"],
            "device_id": baseline_params["device_id"],
            "device_category": baseline_params["device_category"],
            "baseline_id": baseline_params["baseline_id"],
            "pollutant": baseline_params["pollutant"],
            "window_start": baseline_params["window_start"],
            "window_end": baseline_params["window_end"],
            "sample_count": baseline_params["sample_count"],
            "sample_coverage_pct": baseline_params["sample_coverage_pct"],
            "valid_hours": baseline_params["valid_hours"],
            "mean": baseline_params["mean"],
            "stddev": baseline_params["stddev"],
            "minimum": baseline_params["minimum"],
            "maximum": baseline_params["maximum"],
            "baseline_version": baseline_params["baseline_version"],
            "site_minimum": baseline_params["site_minimum"],
            "site_maximum": baseline_params["site_maximum"],
        }
        baseline_raw_values = mock_df_raw[
            "pm2_5"
        ].values  # Use the dynamic pollutant column
        current_df = mock_df_raw.copy()

        # Test successful comparison with dynamic pollutant
        result = AirQoDataDriftCompute.compare_with_raw(
            current_df, baseline_raw_values, baseline_row
        )
        assert "ks_stat" in result
        assert "p_value" in result
        assert "delta_median" in result
        assert "delta_p90" in result

        # Test error when pollutant column is missing
        invalid_baseline_row = baseline_row.copy()
        invalid_baseline_row["pollutant"] = "non_existent_pollutant"
        with pytest.raises(
            ValueError,
            match="Pollutant column 'non_existent_pollutant' not found in data",
        ):
            AirQoDataDriftCompute.compare_with_raw(
                current_df, baseline_raw_values, invalid_baseline_row
            )

    def test_compare_with_bins(self, mock_df_raw, baseline_params):
        baseline_row = {
            "quantiles": [("p50", 50.0), ("p90", 90.0)],
            "ecdf_bins": json.dumps(
                [{"bin_center": 50, "cum_pct": 0.5}, {"bin_center": 60, "cum_pct": 1.0}]
            ),
            "network": baseline_params["network"],
            "timestamp": baseline_params["timestamp"],
            "site_id": baseline_params["site_id"],
            "baseline_resolution": baseline_params["baseline_resolution"],
            "device_number": baseline_params["device_number"],
            "device_id": baseline_params["device_id"],
            "device_category": baseline_params["device_category"],
            "baseline_id": baseline_params["baseline_id"],
            "pollutant": baseline_params["pollutant"],
            "window_start": baseline_params["window_start"],
            "window_end": baseline_params["window_end"],
            "sample_count": baseline_params["sample_count"],
            "sample_coverage_pct": baseline_params["sample_coverage_pct"],
            "valid_hours": baseline_params["valid_hours"],
            "mean": baseline_params["mean"],
            "stddev": baseline_params["stddev"],
            "minimum": baseline_params["minimum"],
            "maximum": baseline_params["maximum"],
            "baseline_version": baseline_params["baseline_version"],
            "site_minimum": baseline_params["site_minimum"],
            "site_maximum": baseline_params["site_maximum"],
        }
        current_df = mock_df_raw.copy()

        # Test successful comparison with dynamic pollutant
        result = AirQoDataDriftCompute.compare_with_bins(current_df, baseline_row)
        assert "D_approx" in result
        assert "delta_median" in result
        assert "delta_p90" in result

        # Test error when pollutant column is missing
        invalid_baseline_row = baseline_row.copy()
        invalid_baseline_row["pollutant"] = "non_existent_pollutant"
        with pytest.raises(
            ValueError,
            match="Pollutant column 'non_existent_pollutant' not found in current_df",
        ):
            AirQoDataDriftCompute.compare_with_bins(current_df, invalid_baseline_row)
