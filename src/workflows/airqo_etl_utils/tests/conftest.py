import ast
import copy
import json
import re
import time
from datetime import datetime, timedelta, timezone
from pathlib import Path
from unittest.mock import MagicMock, create_autospec, patch
import numpy as np
import pandas as pd
import pytest
import requests

from airqo_etl_utils.tests._test_dependency_stubs import apply_common_import_stubs

apply_common_import_stubs()

from airqo_etl_utils import bigquery_api
from airqo_etl_utils import config as config_module
from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import JobAction
from airqo_etl_utils.data_validator import DataValidationUtils
from airqo_etl_utils.date import DateUtils
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.bigquery_api import BigQueryApi
from airqo_etl_utils.http_client import HttpClient
from airqo_etl_utils.meta_data_utils import MetaDataUtils
from airqo_etl_utils.schemas import tables
from airqo_etl_utils.sources.lamata_adapter import LamataAdapter
from airqo_etl_utils.storage import BigQueryAdapter
from airqo_etl_utils.storage.registry import _STORAGE_REGISTRY, register_storage

RAW_TABLE = "project.raw_data.device_measurements"

FORMATTED = "the table that the formatting for BigQuery returned"
PREPARED = "the table that the preparation step returned"
INPUT = "the table that the task received"


def pytest_configure(config):
    config.addinivalue_line(
        "markers", "bq_test: mark a test as a bigquery class method"
    )


# -------------------------------------
# Fixtures
# -------------------------------------


@pytest.fixture(scope="session")
def lc_raw_data():
    """Fixture providing low cost raw data."""
    return pd.DataFrame(
        {
            "tenant": ["", "", ""],
            "timestamp": [
                "2025-05-07 10:54:12+00:00",
                "2025-05-07 10:55:42+00:00",
                "2025-05-07 10:14:54+00:00",
            ],
            "site_id": ["6437f682da79c", "64a27372da707f9d5c", "6737f682da70d5c"],
            "device_number": [1000000, 2000000, 3000000],
            "device_id": ["a", "b", "c"],
            "latitude": [-1.414625899410, -2.424775899411, -3.434625899412],
            "longitude": [10.8535027580331, 1.0530502580332, 2.8530250280333],
            "pm2_5": [None, None, None],
            "s1_pm2_5": [0.0, 0.0, 0.0],
            "s2_pm2_5": [9.3, 9.45, 6.9],
            "pm10": [None, None, None],
            "s1_pm10": [0.0, 0.0, 0.0],
            "s2_pm10": [10.1, 10.73, 7.88],
            "no2": [None, None, None],
            "pm1": [None, None, None],
            "s1_pm1": [None, None, None],
            "s2_pm1": [None, None, None],
            "pressure": [None, None, None],
            "s1_pressure": [None, None, None],
            "s2_pressure": [None, None, None],
            "temperature": [28.24, 28.11, 44.67],
            "humidity": [None, None, 28.48],
            "voc": [None, None, None],
            "s1_voc": [None, None, None],
            "s2_voc": [None, None, None],
            "wind_speed": [0.0, 0.0, 0.0],
            "altitude": [0.0, 0.0, 0.0],
            "satellites": [0.0, 0.0, 0.0],
            "hdop": [0.0, 0.0, 0.0],
            "device_temperature": [None, None, None],
            "device_humidity": [0.0, 0.0, 0.0],
            "battery": [4.14, 4.15, 4.15],
            "co": [None, None, None],
            "nh3": [None, None, None],
            "co2": [None, None, None],
            "hcho": [None, None, None],
            "tvoc": [None, None, None],
            "intaketemperature": [None, None, None],
            "intakehumidity": [None, None, None],
            "network": ["zzzz", "zzzz", "zzzz"],
            "device_category": ["lowcost", "lowcost", "lowcost"],
        }
    )


@pytest.fixture(scope="session")
def lc_no_data():
    """Fixture providing empty low cost raw data."""
    # Return empty DataFrame with same columns as lc_raw_data
    columns = [
        "tenant",
        "timestamp",
        "site_id",
        "device_number",
        "device_id",
        "latitude",
        "longitude",
        "pm2_5",
        "s1_pm2_5",
        "s2_pm2_5",
        "pm10",
        "s1_pm10",
        "s2_pm10",
        "no2",
        "pm1",
        "s1_pm1",
        "s2_pm1",
        "pressure",
        "s1_pressure",
        "s2_pressure",
        "temperature",
        "humidity",
        "voc",
        "s1_voc",
        "s2_voc",
        "wind_speed",
        "altitude",
        "satellites",
        "hdop",
        "device_temperature",
        "device_humidity",
        "battery",
        "co",
        "nh3",
        "co2",
        "hcho",
        "tvoc",
        "intaketemperature",
        "intakehumidity",
        "network",
        "device_category",
    ]
    return pd.DataFrame(columns=columns)


@pytest.fixture(scope="session")
def lc_averaged_data():
    """Fixture providing low cost averaged data."""
    return pd.DataFrame(
        {
            "tenant": ["", "", ""],
            "timestamp": [
                "2025-05-07 10:00:00+00:00",
                "2025-05-07 11:00:00+00:00",
                "2025-05-07 12:00:00+00:00",
            ],
            "site_id": ["6437f682da79c", "64a27372da707f9d5c", "6737f682da70d5c"],
            "device_number": [1000000, 2000000, 3000000],
            "device_id": ["a", "b", "c"],
            "latitude": [-1.414625899410, -2.424775899411, -3.434625899412],
            "longitude": [10.8535027580331, 1.0530502580332, 2.8530250280333],
            "pm2_5": [15.5, 18.2, 12.8],
            "pm10": [22.3, 25.1, 19.7],
            "temperature": [28.24, 28.11, 44.67],
            "humidity": [65.2, 68.5, 70.1],
            "network": ["zzzz", "zzzz", "zzzz"],
            "device_category": ["lowcost", "lowcost", "lowcost"],
        }
    )


@pytest.fixture(scope="session")
def bam_raw_data():
    """Fixture providing BAM raw data."""
    return pd.DataFrame(
        {
            "tenant": ["", "", ""],
            "site_id": ["skVJdbywYE7chQWz", "AbEMRQTyS2av6FHu", "P9vWuc8nLDhk3QNrXKM"],
            "device_number": [10000001, 20000001, 30000001],
            "device_id": ["xxxx_01", "xxxx_01", "xxxx_01"],
            "timestamp": [
                "2025-05-07 10:00:00+00:00",
                "2025-05-07 07:00:00+00:00",
                "2025-05-07 08:00:00+00:00",
            ],
            "latitude": [6.52039, 5.92032, 4.52092],
            "longitude": [1.40032, 2.40032, 3.40032],
            "realtime_conc": [13.9, 22.0, 24.8],
            "hourly_conc": [14.8, 25.0, 23.6],
            "short_time_conc": [15.2, 25.4, 23.9],
            "air_flow": [16.59, 16.59, 16.59],
            "wind_speed": [0.0, 0.0, 0.0],
            "wind_direction": [0.0, 0.0, 0.0],
            "temperature": [31.5, 28.3, 29.1],
            "humidity": [71.0, 83.0, 81.0],
            "barometric_pressure": [760.2, 758.9, 759.4],
            "filter_temperature": [42.4, 40.0, 40.4],
            "filter_humidity": [30.0, 35.0, 34.0],
            "status": [0, 0, 0],
            "network": ["xxxx", "xxxx", "xxxx"],
            "device_category": ["bam", "bam", "bam"],
        }
    )


@pytest.fixture(scope="session")
def bam_averaged_data():
    """Fixture providing BAM averaged data."""
    return pd.DataFrame(
        {
            "tenant": ["", "", ""],
            "site_id": ["skVJdbywYE7chQWz", "AbEMRQTyS2av6FHu", "P9vWuc8nLDhk3QNrXKM"],
            "device_number": [10000001, 20000001, 30000001],
            "device_id": ["xxxx_01", "xxxx_01", "xxxx_01"],
            "timestamp": [
                "2025-05-07 10:00:00+00:00",
                "2025-05-07 11:00:00+00:00",
                "2025-05-07 12:00:00+00:00",
            ],
            "latitude": [6.52039, 5.92032, 4.52092],
            "longitude": [1.40032, 2.40032, 3.40032],
            "pm2_5": [14.8, 25.0, 23.6],
            "pm10": [18.5, 28.2, 26.8],
            "temperature": [31.5, 28.3, 29.1],
            "humidity": [71.0, 83.0, 81.0],
            "network": ["xxxx", "xxxx", "xxxx"],
            "device_category": ["bam", "bam", "bam"],
        }
    )


@pytest.fixture(scope="session")
def consolidate_data():
    """Fixture providing consolidated data."""
    return pd.DataFrame(
        {
            "tenant": ["", "", ""],
            "timestamp": [
                "2025-05-07 07:00:00+00:00",
                "2025-05-07 05:00:00+00:00",
                "2025-05-07 02:00:00+00:00",
            ],
            "site_id": ["d84344001eaaaa", "d84344001eaaaa", "d84344001eaaaa"],
            "site_name": ["G, M", "G, M", "G, M"],
            "site_description": ["G, M", "G, M", "G, M"],
            "site_latitude": [1.6052463, 1.6052463, 1.6052463],
            "site_longitude": [2.624193, 2.624193, 2.624193],
            "site_altitude": [1134.0, 1134.0, 1134.0],
            "device_number": [10000001, 10000001, 10000001],
            "device_id": ["cccc_j5_90", "cccc_j5_90", "cccc_j5_90"],
            "device_latitude": [0.25776, 0.25776, 0.25776],
            "device_longitude": [32.63686, 32.63686, 32.63686],
            "pm2_5": [11.846800000000009, 7.785300000000057, 7.321100000000033],
            "pm10": [17.986119252887818, None, None],
            "temperature": [18.02857153756278, 18.13333288828532, 18.00833336512248],
            "humidity": [95.22, 97.162, 97.685],
            "network": ["airqo", "airqo", "airqo"],
            "device_category": ["lowcost", "lowcost", "lowcost"],
            "country": ["Uganda", "Uganda", "Uganda"],
            "region": ["Central Region", "Central Region", "Central Region"],
            "city": ["Kampala", "Kampala", "Kampala"],
        }
    )


@pytest.fixture(scope="session")
def weather_data():
    """Fixture providing weather data."""
    return pd.DataFrame()


@pytest.fixture(scope="session")
def mock_measurement_data():
    """Fixture providing sample measurement data."""
    return pd.DataFrame(
        {
            "device_id": ["device1", "device2"],
            "device_number": [1000, 2000],
            "site_id": ["site1", "site2"],
            "timestamp": ["2025-10-30T10:00:00Z", "2025-10-30T10:00:00Z"],
            "latitude": [-1.2, -1.3],
            "longitude": [36.8, 36.9],
            "pm2_5": [25.0, 30.0],
            "pm2_5_calibrated_value": [24.5, 29.5],
            "pm10": [45.0, 50.0],
            "pm10_calibrated_value": [44.5, 49.5],
            "s1_pm2_5": [24.0, 29.0],
            "s1_pm10": [44.0, 49.0],
            "s2_pm2_5": [26.0, 31.0],
            "s2_pm10": [46.0, 51.0],
            "battery": [4.2, 4.1],
            "altitude": [1200, 1250],
            "wind_speed": [2.5, 3.0],
            "satellites": [8, 9],
            "hdop": [1.0, 1.1],
            "temperature": [25.5, 26.0],
            "humidity": [65, 70],
        }
    )


@pytest.fixture(scope="session")
def mock_devices_data():
    """Fixture providing sample device registry data."""
    return pd.DataFrame(
        {
            "id": ["dev1_id", "dev2_id"],
            "device_id": ["device1", "device2"],
            "network": ["airqo", "airqo"],
        }
    ).set_index("device_id")


@pytest.fixture(scope="session")
def expected_api_payload():
    """Fixture providing expected API payload structure."""
    return [
        {
            "device": "device1",
            "device_id": "dev1_id",
            "site_id": "site1",
            "device_number": 1000,
            "network": "airqo",
            "location": {"latitude": {"value": -1.2}, "longitude": {"value": 36.8}},
            "frequency": "hourly",
            "time": "2025-10-30T10:00:00Z",
            "average_pm2_5": {"value": 25.0, "calibratedValue": 24.5},
            "average_pm10": {"value": 45.0, "calibratedValue": 44.5},
            "pm2_5": {"value": 25.0, "calibratedValue": 24.5},
            "pm10": {"value": 45.0, "calibratedValue": 44.5},
            "s1_pm2_5": {"value": 24.0},
            "s1_pm10": {"value": 44.0},
            "s2_pm2_5": {"value": 26.0},
            "s2_pm10": {"value": 46.0},
            "battery": {"value": 4.2},
            "altitude": {"value": 1200},
            "wind_speed": {"value": 2.5},
            "satellites": {"value": 8},
            "hdop": {"value": 1.0},
            "temperature": {"value": 25.5},
            "humidity": {"value": 65},
        }
    ]


@pytest.fixture(scope="session")
def weather_station_data():
    """Fixture providing weather station data."""
    return pd.DataFrame(
        {
            "station_code": ["TA00001", "TA00001", "TA00001"],
            "timestamp": [
                "2025-05-07 21:00:00+00:00",
                "2025-05-07 16:00:00+00:00",
                "2025-05-07 14:00:00+00:00",
            ],
            "temperature": [20.39166688919068, 22.12499984105428, 24.09166685740153],
            "humidity": [93.20000062386195, 82.87499994039536, 77.22499966621399],
            "wind_speed": [3.04583332935969, 2.8858333230018616, 2.6991666555404663],
            "atmospheric_pressure": [
                88.15000089009602,
                87.9875005086263,
                87.86750030517578,
            ],
            "radiation": [0.0, 0.0, 32.48333295186361],
            "vapor_pressure": [None, None, None],
            "wind_gusts": [3.39166663090388, 3.1800000270207724, 3.639166673024496],
            "precipitation": [0.0, 0.0, 0.0],
            "wind_direction": [311.9166666666667, 312.5833333333333, 316.25],
        }
    )


@pytest.fixture(scope="session")
def devices_data():
    """Fixture providing devices data."""
    return pd.DataFrame(
        {
            "site_id": ["r8Qn65qyg9RHevhwfbB", "r8Qn65q4G9RHevhweyud", ""],
            "device_category": ["lowcost", "lowcost", "lowcost"],
            "_id": ["ma9pMkjs7cYb6B4tKX", "majs7cYET2Db6B4tSX", "NG9pMkjs7cYETB4tKX"],
            "status": ["deployed", "deployed", "recalled"],
            "isActive": [True, True, False],
            "name": ["33_22_lw", "0123lw", "airqo_9876lw"],
            "network": ["xxxx", "zzzz", "airqo"],
            "longitude": [32.9284726, 3.9036253, 22.9837123],
            "latitude": [0.1425362, 1.4895023, 43.9872473],
            "device_number": [-1, 1122222, 5555666],
            "key": ["UZv7psG4uFbmNDkf26Y", "", ""],
        }
    )


@pytest.fixture(scope="session")
def sites_data():
    """Fixture providing sites data."""
    return pd.DataFrame(
        {
            "_id": ["e00137667aaf86", "67aa5555af169", "67aa67aaf1423"],
            "nearest_tahmo_station": [
                "{'id': -1, 'code': None, 'longitude': -1, 'latitude': -1, 'timezone': None}",
                "{'id': -1, 'code': None, 'longitude': -1, 'latitude': -1, 'timezone': None}",
                "{'id': -1, 'code': None, 'longitude': -1, 'latitude': -1, 'timezone': None}",
            ],
            "images": [[], [], []],
            "groups": [
                "['xxxx', 'steel_&somewhere3', 'somewhere']",
                "['xxxx', 'steel_&somewhere3', 'somewhere']",
                "['xxxx', 'steel_&somewhere3', 'somewhere']",
            ],
            "site_codes": [
                "['e00137667aaf86', 'Namanve (Industries)', 'site_538']",
                "['67aa5555af169', 'Namanve (New Town 0973)', 'site_537']",
                "['67aa67aaf1423', 'Namanve (Main Gate Area)', 'site_536']",
            ],
            "formatted_name": [
                "00193464092 somewhere099, SomeCountry",
                "001934666, somewhere099, SomeCountry",
                "4543535, TheYoung002, SomeCountry",
            ],
            "location_name": [
                "location1, somewhere1",
                "location2, somewhere2",
                "location3, somewhere2",
            ],
            "latitude": [0.34743, 0.343922, 0.347548],
            "longitude": [3.696, 3.29, 3.393],
            "name": ["Weigh Bridge", "Boundary wall", "Main Gate Area"],
            "network": ["network1", "network2", "network3"],
            "country": ["country1", "country2", "country3"],
            "region": ["region1", "region2", "region3"],
            "city": ["city1", "city2", "city3"],
            "site_id": ["e00137667aaf86", "67aa5555af169", "67aa67aaf1423"],
            "weather_stations": [[], [], []],
        }
    )


class ForecastFixtures:
    @staticmethod
    @pytest.fixture(scope="session")
    def preprocessing_sample_df():
        data = pd.DataFrame(
            {
                "device_id": ["A", "B"],
                "site_id": ["X", "Y"],
                "device_category": ["LOWCOST", "BAM"],
                "pm2_5": [1, 2],
                "timestamp": ["2023-01-01", "2023-02-01"],
            }
        )
        return data

    @staticmethod
    @pytest.fixture
    def feat_eng_sample_df_daily():
        data = {
            "timestamp": pd.date_range(
                end=pd.Timestamp("2025-12-31"), periods=365
            ).tolist(),
            "device_id": ["device1"] * 365,
            "pm2_5": range(1, 366),
        }
        return pd.DataFrame(data)

    @staticmethod
    @pytest.fixture
    def feat_eng_sample_df_hourly():
        data = {
            "timestamp": pd.date_range(
                end=pd.Timestamp("2025-01-14 23:00:00"), periods=24 * 14, freq="h"
            ).tolist(),
            "device_id": ["device1"] * 24 * 14,
            "pm2_5": range(1, 24 * 14 + 1),
        }
        return pd.DataFrame(data)

    @staticmethod
    @pytest.fixture
    def sample_dataframe_for_location_features():
        data = {
            "timestamp": pd.date_range(
                end=pd.Timestamp("2025-04-10"), periods=100
            ).tolist(),
            "device_id": ["device1"] * 100,
            "latitude": np.random.uniform(-90, 90, 100),
            "longitude": np.random.uniform(-180, 180, 100),
        }
        return pd.DataFrame(data)

    @staticmethod
    @pytest.fixture
    def sample_hourly_forecast_data():
        return pd.DataFrame(
            {
                "device_id": ["dev1", "dev1", "dev2"],
                "pm2_5": [10, 15, 20],
                "timestamp": [
                    datetime(2023, 1, 1, 0),
                    datetime(2023, 1, 1, 1),
                    datetime(2023, 1, 1, 2),
                ],
            }
        )

    @staticmethod
    @pytest.fixture
    def sample_daily_forecast_data():
        return pd.DataFrame(
            {
                "device_id": ["dev1", "dev1", "dev2"],
                "pm2_5": [10, 15, 20],
                "timestamp": [
                    datetime(2023, 1, 1),
                    datetime(2023, 1, 2),
                    datetime(2023, 1, 3),
                ],
            }
        )

    @staticmethod
    @pytest.fixture
    def sample_dataframe_db():
        return pd.DataFrame(
            {
                "device_id": ["dev1", "dev1", "dev2"],
                "site_id": ["site1", "site1", "site2"],
                "device_number": [1, 1, 2],
                "pm2_5": [10.0, 15.0, 20.0],
                "timestamp": pd.date_range("2023-01-01", periods=3, freq="h").tolist(),
            }
        )

    @staticmethod
    @pytest.fixture
    def mock_db(monkeypatch):
        mock_db_obj = MagicMock()
        mock_db_obj.hourly_forecasts_1 = MagicMock()
        mock_db_obj.daily_forecasts_1 = MagicMock()
        monkeypatch.setattr("airqo_etl_utils.ml_utils.db", mock_db_obj)
        return mock_db_obj


class FaultDetectionFixtures:
    @classmethod
    @pytest.fixture(scope="session")
    def df_valid(cls):
        return pd.DataFrame(
            {
                "device_name": ["A", "A", "A", "A", "B", "B", "B", "B"],
                "s1_pm2_5": [10, 11, 12, 13, 20, 21, 22, 23],
                "s2_pm2_5": [9, 10, 11, 12, 19, 20, 21, 22],
            }
        )

    @classmethod
    @pytest.fixture(scope="session")
    def df_invalid_corr(cls):
        return pd.DataFrame(
            {
                "device_name": ["A", "A", "A", "A", "B", "B", "B", "B"],
                "s1_pm2_5": [10, 11, 12, 13, 20, -21, -22, -23],
                "s2_pm2_5": [9, 10, 11, 12, 19, 20, 21, 22],
            }
        )

    @classmethod
    @pytest.fixture(scope="session")
    def df_invalid_nan(cls):
        return pd.DataFrame(
            {
                "device_name": ["A", "A", "A", "A", "B", "B", "B", "B"],
                "s1_pm2_5": [10, None, None, None, None, None, None, None],
                "s2_pm2_5": [9, None, None, None, None, None, None, None],
            }
        )

    @classmethod
    @pytest.fixture(scope="session")
    def df_invalid_type(cls):
        return [1, 2, 3]

    @classmethod
    @pytest.fixture(scope="session")
    def df_invalid_columns(cls):
        return pd.DataFrame(
            {
                "device_name": ["A", "A", "A", "A"],
                "s1_pm10": [10, 11, 12, 13],
                "s2_pm10": [9, 10, 11, 12],
            }
        )

    @classmethod
    @pytest.fixture(scope="session")
    def df_invalid_empty(cls):
        return pd.DataFrame()

    @classmethod
    @pytest.fixture(scope="session")
    def expected_output(cls):
        return pd.DataFrame(
            {
                "device_name": ["B"],
                "correlation_fault": [1],
                "missing_data_fault": [0],
                "created_at": [datetime.now().isoformat(timespec="seconds")],
            }
        )


# ----------------------------------------------------------------
# Tests for querying devices and sites data from device registry.
# ----------------------------------------------------------------
@pytest.fixture
def mock_load_devices_or_sites_cached_data(monkeypatch):
    """Fixture to mock the load_cached_data method."""
    mock_load_cached_data = MagicMock()
    monkeypatch.setattr(
        "airqo_etl_utils.datautils.DataUtils.load_cached_data", mock_load_cached_data
    )
    return mock_load_cached_data


@pytest.fixture
def mock_fetch_devices_from_api(monkeypatch):
    """Fixture to mock the fetch_devices_from_api method."""
    mock_fetch_devices_from_api = MagicMock()
    monkeypatch.setattr(
        "airqo_etl_utils.datautils.DataUtils.fetch_devices_from_api",
        mock_fetch_devices_from_api,
    )
    return mock_fetch_devices_from_api


@pytest.fixture
def airqo_device_keys():
    """Fixture to mock the device keys."""
    keys = {
        "airqo_0123lw": "Rc7zM4r8ZD5n3XdUjsQKVk",
        "airqo_9876lw": "XQ9hvMYw7RqSe4cG8PWfBm",
    }
    return keys


@pytest.fixture
def mock_fetch_sites_from_api(monkeypatch):
    """Fixture to mock the get_sites method."""
    mock_load_sites = MagicMock()
    monkeypatch.setattr(
        "airqo_etl_utils.datautils.DataUtils.fetch_sites_from_api", mock_load_sites
    )
    return mock_load_sites


# ----------------------------------------------------------------
# Tests for querying data from bigquery.
# ----------------------------------------------------------------
@pytest.fixture
def mock_bigquery_api(monkeypatch):
    """Fixture to mock the BigQueryApi class in the datautils modules that build it."""
    mock_api = MagicMock()
    for module in ("metadata", "extract", "formatting"):
        monkeypatch.setattr(
            f"airqo_etl_utils.datautils.{module}.BigQueryApi", lambda: mock_api
        )
    return mock_api


DATAUTILS_MODULES = (
    "metadata",
    "extract",
    "weather",
    "api_format",
    "cleaning",
    "formatting",
    "quality",
)


@pytest.fixture
def mock_data_utils(monkeypatch):
    """Fixture to mock the DataUtils name each datautils module calls through."""
    mock_utils = MagicMock()
    for module in DATAUTILS_MODULES:
        monkeypatch.setattr(f"airqo_etl_utils.datautils.{module}.DataUtils", mock_utils)
    return mock_utils


@pytest.fixture
def mock_data_validation_utils(monkeypatch):
    """Fixture to mock DataValidationUtils in every datautils module that uses it."""
    mock_validation = MagicMock()
    for module in ("metadata", "extract", "weather", "cleaning", "formatting"):
        monkeypatch.setattr(
            f"airqo_etl_utils.datautils.{module}.DataValidationUtils",
            mock_validation,
        )
    return mock_validation


@pytest.fixture
def bigquery_client():
    """Give the BigQuery client of the storage adapter as a stand-in, with the raw table under its own name."""
    client = MagicMock()
    with patch.object(
        configuration, "BIGQUERY_RAW_EVENTS_TABLE", RAW_TABLE
    ), patch.dict(
        configuration.TABLE_MODELS, {RAW_TABLE: tables.RawMeasurementsTable}
    ), patch.object(
        bigquery_api.bigquery, "Client", return_value=client
    ):
        register_storage(
            "bigquery",
            BigQueryAdapter(client=client, schema_mapping=configuration.TABLE_MODELS),
        )
        yield client
        _STORAGE_REGISTRY.clear()


TABLE_MODEL_CLASSES = [
    model
    for model in vars(tables).values()
    if isinstance(model, type)
    and issubclass(model, tables.TableModel)
    and model is not tables.TableModel
]

# The harness sets no table names, so the mapping of the configuration is read from its source by setting name.
MODELS_BY_SETTING = {
    key.id: getattr(tables, value.attr)
    for node in ast.walk(ast.parse(Path(config_module.__file__).read_text()))
    if isinstance(node, ast.Assign)
    and getattr(node.targets[0], "id", None) == "TABLE_MODELS"
    for key, value in zip(node.value.keys, node.value.values)
    if isinstance(key, ast.Name)
}

ROWS = {INPUT: 1, PREPARED: 2, FORMATTED: 3}


def _table_of_data(rows: int) -> pd.DataFrame:
    """Give a table of data that holds every plain column of every table model, so that the column check of each table accepts it."""
    columns = {}
    for model in TABLE_MODEL_CLASSES:
        for column in model.columns():
            if column["type"] == "RECORD":
                continue
            is_time = column["type"] == "TIMESTAMP" or columns.get(column["name"]) == "time"
            columns[column["name"]] = "time" if is_time else "number"
    return pd.DataFrame(
        {
            name: [
                f"2026-07-01T0{row}:00:00Z" if kind == "time" else row + 1
                for row in range(rows)
            ]
            for name, kind in columns.items()
        }
    )


class Writes:
    """Hold the tables of one task and each write that reaches the BigQuery client of the storage adapter."""

    def __init__(self) -> None:
        self.tables = {name: _table_of_data(rows) for name, rows in ROWS.items()}
        self.formatted = []
        self.asked = []
        self.merged = []
        self.loaded = []
        self.handed_over = "another table"
        self.statements = []
        self.parameters = {}
        # A test sets these to give the rows that the table holds, the failure of a statement, or the number of rows that an update changes.
        self.existing = pd.DataFrame()
        self.query_error = None
        self.rows_changed = 0

    def name_of(self, table: pd.DataFrame) -> str:
        return next(
            (name for name, held in self.tables.items() if held is table),
            "another table",
        )

    def time_range(self, name: str) -> tuple:
        """Give the first and the last time of a table of the task, as the delete statement of a reload writes them."""
        times = pd.to_datetime(self.tables[name]["timestamp"])
        return DateUtils.date_to_str(times.min()), DateUtils.date_to_str(times.max())

    def load_table_from_dataframe(self, dataframe, table, job_config=None):
        mode = {"WRITE_APPEND": "APPEND", "WRITE_TRUNCATE": "OVERWRITE"}[
            job_config.write_disposition
        ]
        self.asked.append((mode, table, self.handed_over, {}))
        self.loaded.append(dataframe)
        return MagicMock()

    def query(self, query, job_config=None):
        self.statements.append(query)
        named = re.search(r"(\w+)[^`]*`([^`]+)`", query)
        kind, table = named.groups() if named else (query.split()[0], None)
        bounds = re.search(r"between '([^']*)' and '([^']*)'", query)
        self.asked.append((kind, table, bounds.groups() if bounds else None, {}))
        if job_config is not None:
            self.parameters = {
                parameter.name: getattr(parameter, "value", None)
                or getattr(parameter, "values", None)
                for parameter in job_config.query_parameters
            }
        if self.query_error is not None:
            raise self.query_error
        job = MagicMock()
        job.result.return_value.to_dataframe.return_value = self.existing.copy()
        job.num_dml_affected_rows = self.rows_changed
        return job

    def format_data_for_bigquery(
        self,
        data,
        datatype,
        device_category,
        frequency,
        device_network=None,
        extra_type=None,
    ):
        self.formatted.append(self.name_of(data))
        parts = [datatype, device_category, frequency, device_network, extra_type]
        target = "/".join(part.name for part in parts if part is not None)
        # The stand-in names a table by its lookup values, and that name takes the raw table model.
        configuration.TABLE_MODELS[target] = tables.RawMeasurementsTable
        return self.tables[FORMATTED], target


@pytest.fixture
def writes():
    """Give the BigQuery client of the storage adapter as a stand-in that records each load with the table of the task that the adapter received and each statement, and the merge functions of the metadata utilities as stand-ins that keep the real signatures, with each table setting under its own name."""
    yield from _record_writes(merge_stand_ins=True)


@pytest.fixture
def client_writes():
    """Give the BigQuery client of the storage adapter as a stand-in that records each load and each statement, with the real merge functions and each table setting under its own name."""
    yield from _record_writes(merge_stand_ins=False)


def _record_writes(merge_stand_ins: bool):
    recorded = Writes()
    client = MagicMock()
    client.load_table_from_dataframe.side_effect = recorded.load_table_from_dataframe
    client.query.side_effect = recorded.query

    def update_meta_data(dataframe, target, component):
        recorded.merged.append(
            ("update_meta_data", target, component.name, recorded.name_of(dataframe))
        )

    def merge(function):
        def record(dataframe, target):
            recorded.merged.append(
                (function, target, None, recorded.name_of(dataframe))
            )

        return record

    stand_ins = {
        "update_meta_data": update_meta_data,
        "update_sites_meta_data": merge("update_sites_meta_data"),
        "update_grids_sites_table": merge("update_grids_sites_table"),
        "update_cohorts_devices_table": merge("update_cohorts_devices_table"),
    }
    if not merge_stand_ins:
        stand_ins = {}
    load_dataframe = BigQueryAdapter.load_dataframe

    def load_and_name_the_table(adapter, dataframe, *arguments, **named_arguments):
        recorded.handed_over = recorded.name_of(dataframe)
        return load_dataframe(adapter, dataframe, *arguments, **named_arguments)

    settings = [name for name in dir(configuration) if name.endswith("_TABLE")]
    patches = [
        patch.object(configuration, name, f"setting:{name}") for name in settings
    ]
    patches += [
        patch.object(
            MetaDataUtils,
            name,
            staticmethod(
                create_autospec(getattr(MetaDataUtils, name), side_effect=stand_in)
            ),
        )
        for name, stand_in in stand_ins.items()
    ]
    patches += [
        patch.object(BigQueryAdapter, "load_dataframe", load_and_name_the_table),
        patch.dict(
            configuration.TABLE_MODELS,
            {f"setting:{name}": model for name, model in MODELS_BY_SETTING.items()},
        ),
        patch.object(bigquery_api.bigquery, "Client", return_value=client),
        patch.object(
            DataUtils, "format_data_for_bigquery", recorded.format_data_for_bigquery
        ),
    ]
    for started in patches:
        started.start()
    register_storage(
        "bigquery",
        BigQueryAdapter(client=client, schema_mapping=configuration.TABLE_MODELS),
    )
    yield recorded
    _STORAGE_REGISTRY.clear()
    for started in reversed(patches):
        started.stop()


class LamataApi:
    """The Lamata API as a stand-in that records each sign-in and each request, with the Airflow Variable as a dictionary and a clock that a test sets."""

    address = "https://api.example.com/lamata"
    key = "lamata_test_key"

    def __init__(self):
        self.now = datetime(2026, 12, 10, 11, 5, 37, tzinfo=timezone.utc)
        self.history = {}
        self.details = {}
        self.devices = []
        self.stored = {}
        self.sign_ins = []
        self.requests = []
        self.refused = set()
        self.sign_in_error = None
        self.request_error = None
        self.replies_of_other_providers = {}

    def post(self, url, json=None):
        # The devices of one run start together, so a slow sign-in shows the sign-in of a second device.
        time.sleep(0.05)
        self.sign_ins.append((url, json))
        if self.sign_in_error:
            raise self.sign_in_error
        return {
            "status": "success",
            "data": {
                "access_token": f"token-{len(self.sign_ins)}",
                "token_type": "Bearer",
                "expires_in": 3600,
            },
        }

    def get_json(self, url, params=None, headers=None):
        if url in self.replies_of_other_providers:
            return copy.deepcopy(self.replies_of_other_providers[url])
        token = headers["Authorization"].removeprefix("Bearer ")
        self.requests.append((url, params, token))
        if self.request_error:
            raise self.request_error
        if token in self.refused:
            raise self.refusal()
        if url.endswith("/devices"):
            return {
                "status": "success",
                "data": {
                    "devices": copy.deepcopy(self.devices),
                    "total": len(self.devices),
                },
            }
        if url.endswith("/details"):
            return {
                "status": "success",
                "message": "Device details retrieved.",
                # Lamata stamps its reply with the local time of Lagos, one hour ahead of UTC.
                "timestamp": (self.now + timedelta(hours=1)).strftime(
                    "%Y-%m-%d %H:%M:%S"
                ),
                "data": {"device": copy.deepcopy(self.details[params["device_id"]])},
            }
        history = copy.deepcopy(self.history.get(params["device_id"], []))
        return {
            "status": "success",
            "message": "Historical data retrieved.",
            "timestamp": "2026-12-10 11:05:37",
            "data": {
                "device_id": params["device_id"],
                "range": params["range"],
                "record_count": len(history),
                "history": history,
            },
        }

    @staticmethod
    def refusal() -> requests.exceptions.HTTPError:
        """Give the error of a request that Lamata answered with the status 401."""
        answer = requests.Response()
        answer.status_code = 401
        return requests.exceptions.HTTPError(response=answer)

    def variable_get(self, key, default_var=None, deserialize_json=False):
        if key not in self.stored:
            return default_var
        text = self.stored[key]
        return json.loads(text) if deserialize_json else text

    def variable_set(self, key, value, serialize_json=False):
        # Airflow stores a Variable as text.
        self.stored[key] = json.dumps(value) if serialize_json else str(value)

    @staticmethod
    def new_run():
        """Clear the memory of the adapter, as the new process of a task run starts without it."""
        LamataAdapter._token = None
        LamataAdapter._token_end = None
        LamataAdapter._sign_in_failed = False


@pytest.fixture
def lamata():
    """Give the Lamata API, the Airflow Variable and the clock of the Lamata adapter as stand-ins, with the memory of the adapter cleared before and after the test."""
    api = LamataApi()
    settings = {
        **configuration.INTEGRATION_DETAILS,
        "lamata": {
            **configuration.INTEGRATION_DETAILS["lamata"],
            "url": api.address,
            "secret": {"api_key": api.key},
        },
    }
    api.new_run()
    with patch.object(configuration, "INTEGRATION_DETAILS", settings), patch.object(
        HttpClient, "post", side_effect=api.post
    ), patch.object(HttpClient, "get_json", side_effect=api.get_json), patch(
        "airflow.models.Variable.get", side_effect=api.variable_get
    ), patch(
        "airflow.models.Variable.set", side_effect=api.variable_set
    ), patch.object(
        LamataAdapter, "_now", staticmethod(lambda: api.now)
    ):
        yield api
    api.new_run()
