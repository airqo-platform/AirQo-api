import json
import time
from datetime import datetime
from unittest.mock import patch, MagicMock, call

import pandas as pd
import pytest
import requests
from cryptography.fernet import Fernet

from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.plume_labs_utils import PlumeLabsUtils
from airqo_etl_utils.sources.thingspeak_adapter import ThingSpeakAdapter
from airqo_etl_utils.sources.iqair_adapter import IQAirAdapter
from airqo_etl_utils.sources.airgradient_adapter import AirGradientAdapter
from airqo_etl_utils.sources.airnow_adapter import AirNowAdapter
from airqo_etl_utils.sources.airbeam_adapter import AirBeamAdapter
from airqo_etl_utils.utils import Result
from airqo_etl_utils.constants import DeviceNetwork


@pytest.fixture
def utc_time_zone(monkeypatch):
    """Run the test in UTC, because the AirBeam adapter converts a window in the time zone of the machine."""
    monkeypatch.setenv("TZ", "UTC")
    time.tzset()
    yield
    monkeypatch.undo()
    time.tzset()


class TestThingspeakMethod:
    """Tests for the thingspeak method of DataSourcesApis class."""

    def setup_method(self):
        """Setup for each test method."""
        self.adapter = ThingSpeakAdapter()
        self.device_number = 12345
        self.start_date_time = "2023-01-01T00:00:00Z"
        self.end_date_time = "2023-01-02T00:00:00Z"
        self.read_key = "TEST_READ_KEY"
        from airqo_etl_utils.config import configuration

        self.expected_url = (
            f"{configuration.THINGSPEAK_CHANNEL_URL}{self.device_number}/feeds.json"
        )
        self.expected_params = {
            "start": self.start_date_time,
            "end": self.end_date_time,
            "api_key": self.read_key,
        }

    @patch("requests.get")
    def test_thingspeak_success(self, mock_get):
        """Test successful data fetch from ThingSpeak."""
        # Prepare mock response
        mock_response = MagicMock()
        mock_response.content = json.dumps(
            {
                "feeds": [
                    {
                        "created_at": "2025-07-10T12:02:15Z",
                        "entry_id": 30735,
                        "field1": "39.37",
                        "field2": "45.47",
                        "field3": "40.63",
                        "field4": "47.77",
                        "field5": "0.000000",
                        "field6": "0.000000",
                        "field7": "4.25",
                        "field8": "0.000000,0.000000,0.00,0.00,0.00,0.00,33,40,28.30,53.21,0.00,0,4.261,100,0",
                    },
                    {
                        "created_at": "2025-07-10T12:03:03Z",
                        "entry_id": 30736,
                        "field1": "41.53",
                        "field2": "48.43",
                        "field3": "44.47",
                        "field4": "53.13",
                        "field5": "0.000000",
                        "field6": "0.000000",
                        "field7": "4.25",
                        "field8": "0.000000,0.000000,0.00,0.00,0.00,0.00,33,40,28.31,53.15,0.00,0,4.257,100,0",
                    },
                ],
                "channel": {
                    "id": 12345,
                    "name": "device1",
                    "latitude": "0.0",
                    "longitude": "0.0",
                    "field1": "Sensor1 PM2.5_CF_1_ug/m3",
                    "field2": "Sensor1 PM10_CF_1_ug/m3",
                    "field3": "Sensor2 PM2.5_CF_1_ug/m3",
                    "field4": "Sensor2 PM10_CF_1_ug/m3",
                    "field5": "Latitude",
                    "field6": "Longitude",
                    "field7": "Battery Voltage",
                    "field8": "ExtraData",
                    "created_at": "2025-03-12T08:32:04Z",
                    "updated_at": "2025-08-21T13:28:22Z",
                    "last_entry_id": 49549,
                },
            }
        ).encode("utf-8")
        # Patch the HttpClient.get_json used by the adapter
        with patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            return_value=json.loads(mock_response.content.decode("utf-8")),
        ) as mock_get_json:
            res = self.adapter.fetch(
                {"device_number": self.device_number, "key": self.read_key},
                [(self.start_date_time, self.end_date_time)],
            )

            # Assertions
            mock_get_json.assert_called_once_with(
                self.expected_url, params=self.expected_params
            )
            data = res.data.get("records")
            meta_data = res.data.get("meta")
            data_available = True if data else False
        assert len(data) == 2
        assert data[0]["field1"] == "39.37"
        assert data[1]["field2"] == "48.43"
        assert meta_data["name"] == "device1"
        assert data_available is True

    @patch("requests.get")
    def test_thingspeak_empty_data(self, mock_get):
        """Test ThingSpeak response with no data."""
        # Prepare mock response with empty feeds
        mock_response = MagicMock()
        mock_response.content = json.dumps(
            {
                "feeds": [],
                "channel": {
                    "id": 12345,
                    "name": "device1",
                    "latitude": "0.0",
                    "longitude": "0.0",
                    "field1": "Sensor1 PM2.5_CF_1_ug/m3",
                    "field2": "Sensor1 PM10_CF_1_ug/m3",
                    "field3": "Sensor2 PM2.5_CF_1_ug/m3",
                    "field4": "Sensor2 PM10_CF_1_ug/m3",
                    "field5": "Latitude",
                    "field6": "Longitude",
                    "field7": "Battery Voltage",
                    "field8": "ExtraData",
                    "created_at": "2025-03-12T08:32:04Z",
                    "updated_at": "2025-08-21T13:28:22Z",
                    "last_entry_id": 49549,
                },
            }
        ).encode("utf-8")
        with patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            return_value=json.loads(mock_response.content.decode("utf-8")),
        ) as mock_get_json:
            res = self.adapter.fetch(
                {"device_number": self.device_number, "key": self.read_key},
                [(self.start_date_time, self.end_date_time)],
            )
            data = res.data.get("records")
            meta_data = res.data.get("meta")
            assert data == []
            assert meta_data["name"] == "device1"
            assert (True if data else False) is False

    @patch("requests.get")
    def test_thingspeak_request_exception(self, mock_get):
        """Test ThingSpeak API request exception handling."""
        mock_get.side_effect = requests.exceptions.RequestException("Connection error")

        # Simulate exception through HttpClient.get_json
        with patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            side_effect=requests.exceptions.RequestException("Connection error"),
        ):
            res = self.adapter.fetch(
                {"device_number": self.device_number, "key": self.read_key},
                [(self.start_date_time, self.end_date_time)],
            )
            assert res.data["records"] == []
            assert res.data["meta"] == {}
            assert res.error is not None

    @patch("requests.get")
    def test_thingspeak_value_error(self, mock_get):
        """Test ThingSpeak response with invalid JSON."""
        mock_response = MagicMock()
        mock_response.content = b"Invalid JSON"
        mock_get.return_value = mock_response

        with patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            side_effect=ValueError("Invalid JSON"),
        ):
            res = self.adapter.fetch(
                {"device_number": self.device_number, "key": self.read_key},
                [(self.start_date_time, self.end_date_time)],
            )
            assert res.data["records"] == []
            assert res.data["meta"] == {}
            assert res.error is not None

    @patch("requests.get")
    def test_thingspeak_generic_exception(self, mock_get):
        """Test ThingSpeak with a generic exception."""
        mock_get.side_effect = Exception("Unknown error")

        with patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            side_effect=Exception("Unknown error"),
        ):
            res = self.adapter.fetch(
                {"device_number": self.device_number, "key": self.read_key},
                [(self.start_date_time, self.end_date_time)],
            )
            assert res.data["records"] == []
            assert res.data["meta"] == {}
            assert res.error is not None

    def test_thingspeak_failed_window_keeps_the_other_windows(self):
        """Fails when a failed request for one window discards the records of the other windows."""
        feeds = [
            {
                "created_at": "2026-07-01T01:02:15Z",
                "entry_id": 30735,
                "field1": "39.37",
            }
        ]
        channel = {"id": 12345, "name": "device1"}

        with patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            side_effect=[
                requests.exceptions.ConnectionError(),
                {"feeds": feeds, "channel": channel},
            ],
        ):
            res = self.adapter.fetch(
                {"device_number": self.device_number, "key": self.read_key},
                [
                    ("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"),
                    ("2026-07-01T01:00:00Z", "2026-07-01T02:00:00Z"),
                ],
            )

        assert res.data == {"records": feeds, "meta": channel}
        assert res.error is None

    def test_thingspeak_failed_window_is_written_to_the_log_without_the_read_key(self):
        """Fails when a failed request for one window leaves no line in the log, or when that line holds the read key of the device."""
        failed_request = requests.exceptions.ConnectionError(
            f"https://api.example.com/feeds.json?api_key={self.read_key}"
        )

        with patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            side_effect=[failed_request, {"feeds": [], "channel": {}}],
        ), patch("airqo_etl_utils.sources.adapter.logger") as mock_logger:
            self.adapter.fetch(
                {"device_number": self.device_number, "key": self.read_key},
                [
                    ("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"),
                    ("2026-07-01T01:00:00Z", "2026-07-01T02:00:00Z"),
                ],
            )

        mock_logger.warning.assert_called_once()
        assert self.read_key not in str(mock_logger.mock_calls)

    def test_thingspeak_stored_key_is_decrypted_for_the_request(self):
        """Fails when the request carries the stored encrypted key, or a device number with a decimal part."""
        secret_key = Fernet.generate_key()
        stored_key = Fernet(secret_key).encrypt(b"TEST_READ_KEY").decode("utf-8")

        with patch(
            "airqo_etl_utils.utils.common_utils.Config.SECRET_KEY",
            secret_key.decode("utf-8"),
        ), patch(
            "airqo_etl_utils.sources.thingspeak_adapter.HttpClient.get_json",
            return_value={"feeds": [], "channel": {}},
        ) as mock_get_json:
            self.adapter.fetch(
                {"device_number": float(self.device_number), "key": stored_key},
                [("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")],
            )

        mock_get_json.assert_called_once_with(
            self.expected_url,
            params={
                "start": "2026-07-01T00:00:00Z",
                "end": "2026-07-01T01:00:00Z",
                "api_key": "TEST_READ_KEY",
            },
        )


class TestIQAirMethod:
    """Tests for the iqair method of DataSourcesApis class."""

    def setup_method(self):
        """Setup for each test method."""
        self.adapter = IQAirAdapter()
        self.valid_device = {
            "api_code": "https://api.example.com/iqair/ABC123",
            "serial_number": "ABC123",
        }

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_success_instant(self, mock_get, mock_config):
        """Test successful data fetch from IQAir API with instant resolution."""
        # Configure mocks
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly", "daily": "daily"}
        }
        mock_response = MagicMock()
        mock_response.json.return_value = {
            "historical": {
                "instant": [
                    {
                        "pm25": {"conc": 21},
                        "pm10": {"conc": 37},
                        "ts": "2025-01-01T00:00:00Z",
                    }
                ]
            }
        }
        mock_get.return_value = mock_response
        # IQAirAdapter uses HttpClient.get_json which calls requests.Session.get and then .json()
        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            return_value=mock_response.json(),
        ) as mock_get_json:
            result = self.adapter.fetch(self.valid_device, resolution="instant")
            expected_url = "https://api.example.com/iqair/ABC123"
            mock_get_json.assert_called_once_with(expected_url)
            assert isinstance(result, Result)
            assert isinstance(result.data, dict) or isinstance(result.data, list)
            # result.data for adapter is {'records': [...] , 'meta': {}}
            assert isinstance(result.data.get("records"), list)
            assert len(result.data.get("records")) == 1
            assert result.data.get("records")[0]["pm25"]["conc"] == 21

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_success_hourly(self, mock_get, mock_config):
        """Test successful data fetch from IQAir API with hourly resolution."""
        # Configure mocks
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly", "daily": "daily"}
        }
        mock_response = MagicMock()
        mock_response.json.return_value = {
            "historical": {
                "hourly": [
                    {
                        "pm25": {"conc": 22},
                        "pm10": {"conc": 38},
                        "ts": "2025-01-01T00:00:00Z",
                    }
                ]
            }
        }
        mock_get.return_value = mock_response
        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            return_value=mock_response.json(),
        ) as mock_get_json:
            result = self.adapter.fetch(self.valid_device, resolution="hourly")
            expected_url = "https://api.example.com/iqair/ABC123"
            mock_get_json.assert_called_once_with(expected_url)
            assert isinstance(result, Result)
            assert isinstance(result.data.get("records"), list)
            assert len(result.data.get("records")) == 1
            assert result.data.get("records")[0]["pm25"]["conc"] == 22

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_success_current(self, mock_get, mock_config):
        """Test successful data fetch from IQAir API with current resolution."""
        # Configure mocks
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly", "current": "current"}
        }
        mock_response = MagicMock()
        mock_response.json.return_value = {
            "current": {
                "pm25": {"conc": 23},
                "pm10": {"conc": 39},
                "ts": "2025-01-01T00:00:00Z",
            }
        }
        mock_get.return_value = mock_response
        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            return_value=mock_response.json(),
        ) as mock_get_json:
            res = self.adapter.fetch(self.valid_device, resolution="current")
            expected_url = "https://api.example.com/iqair/ABC123"
            mock_get_json.assert_called_once_with(expected_url)
            assert isinstance(res, Result)
            assert len(res.data.get("records")) == 1
            assert res.data.get("records")[0]["pm25"]["conc"] == 23

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_empty_api_code(self, mock_get, mock_config):
        """Test IQAir API with empty API code in device."""
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly"}
        }

        invalid_device = {"api_code": "", "serial_number": "ABC123"}

        # Adapter returns empty records and an error when api_code is invalid
        res = self.adapter.fetch(invalid_device, resolution="instant")
        assert res.data.get("records") == []
        assert res.error is not None
        mock_get.assert_not_called()

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_nan_api_code(self, mock_get, mock_config):
        """Test IQAir API with NaN API code in device."""
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly"}
        }
        import numpy as np

        invalid_device = {"api_code": np.nan, "serial_number": "ABC123"}

        res = self.adapter.fetch(invalid_device, resolution="instant")
        assert res.data.get("records") == []
        mock_get.assert_not_called()

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    def test_iqair_device_without_serial_number(self, mock_config):
        """Test IQAir API request for a device that carries only an API code."""
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly"}
        }

        device = {"api_code": "https://api.example.com/iqair/ABC123"}

        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            return_value={},
        ) as mock_get_json:
            self.adapter.fetch(device, resolution="instant")
            mock_get_json.assert_called_once_with(
                "https://api.example.com/iqair/ABC123"
            )

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_request_exception(self, mock_get, mock_config):
        """Test IQAir API request exception handling."""
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly"}
        }
        mock_get.side_effect = requests.exceptions.RequestException("Connection error")

        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            side_effect=requests.exceptions.RequestException("Connection error"),
        ):
            res = self.adapter.fetch(self.valid_device, resolution="instant")
            assert res.data.get("records") == []

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_value_error(self, mock_get, mock_config):
        """Test IQAir API with value error."""
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly"}
        }
        mock_response = MagicMock()
        mock_response.json.side_effect = ValueError("Invalid JSON")
        mock_get.return_value = mock_response

        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            side_effect=ValueError("Invalid JSON"),
        ):
            res = self.adapter.fetch(self.valid_device, resolution="instant")
            assert res.data.get("records") == []

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_generic_exception(self, mock_get, mock_config):
        """Test IQAir API with generic exception."""
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly"}
        }
        mock_get.side_effect = Exception("Unknown error")

        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            side_effect=Exception("Unknown error"),
        ):
            res = self.adapter.fetch(self.valid_device, resolution="instant")
            assert res.data.get("records") == []

    @patch("airqo_etl_utils.sources.iqair_adapter.configuration")
    @patch("requests.get")
    def test_iqair_missing_data_in_response(self, mock_get, mock_config):
        """Test IQAir API with missing data in response."""
        mock_config.DATA_RESOLUTION_MAPPING = {
            "iqair": {"instant": "instant", "hourly": "hourly"}
        }
        mock_response = MagicMock()
        mock_response.json.return_value = {}
        mock_get.return_value = mock_response

        with patch(
            "airqo_etl_utils.sources.iqair_adapter.HttpClient.get_json",
            return_value=mock_response.json(),
        ) as mock_get_json:
            res = self.adapter.fetch(self.valid_device, resolution="instant")
            assert res.data.get("records") == []
            expected_url = "https://api.example.com/iqair/ABC123"
            mock_get_json.assert_called_once_with(expected_url)


class TestAirgradientMethod:
    """Tests for the airgradient method of DataSourcesApis class."""

    def setup_method(self):
        """Setup for each test method."""
        self.adapter = AirGradientAdapter()
        # device_number is the identifier used in the API URL path.
        # No auth_required → uses the "current" (snapshot) endpoint.
        self.valid_device = {
            "api_code": "https://api.example.com/airgradient",
            "serial_number": "DEF456",
            "device_number": "DEF456",
            "device_id": "device_1",
        }
        # The "current" endpoint serves public devices, so its request carries no token and no dates.
        self.params = {}
        self.dates = [("2025-11-05T00:00:00Z", "2025-11-06T00:00:00Z")]
        self.data = [
            {
                "locationId": 1000002992,
                "locationName": "place1",
                "locationType": "outdoor",
                "latitude": 0.99912,
                "longitude": -9.99222,
                "pm01": 7,
                "pm02": 14.6,
                "pm10": 16.4,
                "pm01_corrected": 7,
                "pm02_corrected": 14.6,
                "pm10_corrected": 16.4,
                "pm003Count": 746,
                "atmp": 22.4,
                "rhum": 74.2,
                "rco2": 405,
                "atmp_corrected": 22.4,
                "rhum_corrected": 74.2,
                "rco2_corrected": 405,
                "tvoc": "",
                "wifi": -57,
                "timestamp": "2025-11-05T00:57:28.000Z",
                "serialno": "serialDEF456",
                "model": "modelX",
                "firmwareVersion": "",
                "tvocIndex": 34376,
                "noxIndex": 19078,
                "measure0": 408.669,
                "measure1": 394.544,
                "measure2": 291.406,
                "measure3": 295.181,
                "measure4": 323.9,
                "measure5": 0,
                "measure6": 0,
                "measure7": "",
                "measure8": "",
                "measure9": "",
                "measure10": "",
                "measure11": "",
                "measure12": "",
                "measure13": "",
                "measure14": "",
                "measure15": "",
                "measure16": "",
                "measure17": "",
                "measure18": "",
                "measure19": "",
            },
        ]

    _MOCK_INTEGRATION = {
        "url": "https://api.example.com/airgradient",
        "secret": {"token": "test_token"},
        "endpoints": {
            "raw": "{id}/measures/current",
            "current": "{id}/measures/current",
        },
    }

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_success(self, mock_config):
        """Current endpoint: single request without date params, record within window kept."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            return_value=self.data,
        ) as mock_get_json:
            adapter = AirGradientAdapter()
            res = adapter.fetch(self.valid_device, dates=self.dates)

        mock_get_json.assert_called_once_with(
            "https://api.example.com/airgradient/DEF456/measures/current",
            params=self.params,
        )
        assert isinstance(res, Result)
        assert isinstance(res.data.get("records"), list)
        assert len(res.data.get("records")) == 1

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_no_data(self, mock_config):
        """Current endpoint: empty API response returns No data retrieved error."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            return_value=[],
        ):
            adapter = AirGradientAdapter()
            res = adapter.fetch(self.valid_device, self.dates)

        assert isinstance(res, Result)
        assert res.data.get("records") == []
        assert res.error == "No data retrieved"

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_exception(self, mock_config):
        """Unexpected exception during fetch is caught and returned as an error."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            side_effect=Exception("Unknown error"),
        ):
            adapter = AirGradientAdapter()
            res = adapter.fetch(self.valid_device, self.dates)

        assert isinstance(res, Result)
        assert res.data.get("records") == []
        assert res.error == "An unexpected error occurred"

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_empty_api_code(self, mock_config):
        """Missing device_number returns an error without making any API call."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        invalid_device = {
            "api_code": "",
            "serial_number": "",
            "device_number": "",
            "device_id": "device_1",
        }
        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json"
        ) as mock_get_json:
            adapter = AirGradientAdapter()
            res = adapter.fetch(invalid_device, self.dates)
        assert res.data.get("records") == []
        assert res.error is not None
        mock_get_json.assert_not_called()

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_current_keeps_a_reading_that_is_newer_than_the_time_frame(
        self, mock_config
    ):
        """Fails when the latest reading of a live device is left out because the device sent it after the end of the time frame of the run."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        latest = dict(self.data[0], timestamp="2026-07-01T06:08:20.000Z")

        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            return_value=[latest],
        ):
            res = AirGradientAdapter().fetch(
                self.valid_device,
                [("2026-07-01T05:00:00Z", "2026-07-01T05:59:59Z")],
            )

        assert res.data["records"] == [latest]

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_outage_of_the_raw_endpoint_is_a_failed_fetch(
        self, mock_config
    ):
        """Fails when an outage of the raw endpoint reads as a device without data."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION

        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            side_effect=ConnectionError(),
        ):
            res = AirGradientAdapter().fetch(
                dict(self.valid_device, auth_required=True),
                dates=[
                    ("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"),
                    ("2026-07-01T01:00:00Z", "2026-07-01T02:00:00Z"),
                ],
            )

        assert res.data["records"] == []
        assert res.error == AirGradientAdapter.FETCH_FAILED

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_current_filters_stale_records(self, mock_config):
        """Current endpoint: records outside the date window are discarded."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        stale_record = dict(self.data[0])
        stale_record["timestamp"] = "2025-10-01T00:00:00.000Z"  # before window start
        api_response = self.data + [stale_record]

        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            return_value=api_response,
        ):
            adapter = AirGradientAdapter()
            res = adapter.fetch(self.valid_device, self.dates)

        assert len(res.data.get("records")) == 1
        assert res.data["records"][0]["timestamp"] == "2025-11-05T00:57:28.000Z"

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_raw_loops_through_dates_with_params(self, mock_config):
        """Raw (authenticated) endpoint loops through date chunks and injects from/to params."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        auth_device = dict(self.valid_device, auth_required=True)
        dates = [
            ("2025-11-05T00:00:00Z", "2025-11-06T00:00:00Z"),
            ("2025-11-06T00:00:00Z", "2025-11-07T00:00:00Z"),
        ]
        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            return_value=self.data,
        ) as mock_get_json:
            adapter = AirGradientAdapter()
            res = adapter.fetch(auth_device, dates=dates)

        assert mock_get_json.call_count == 2
        first_call_params = mock_get_json.call_args_list[0].kwargs["params"]
        assert first_call_params["from"] == "20251105000000Z"
        assert first_call_params["to"] == "20251106000000Z"
        assert len(res.data.get("records")) == 2

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_failed_window_keeps_the_records_of_the_other_windows(
        self, mock_config
    ):
        """Fails when one failed date window removes the records of the other windows, or stops the requests for the later windows."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._MOCK_INTEGRATION
        first = dict(self.data[0], timestamp="2026-07-01T00:30:00.000Z")
        third = dict(self.data[0], timestamp="2026-07-01T02:30:00.000Z")
        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            side_effect=[[first], ConnectionError(), [third]],
        ):
            adapter = AirGradientAdapter()
            res = adapter.fetch(
                dict(self.valid_device, auth_required=True),
                dates=[
                    ("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"),
                    ("2026-07-01T01:00:00Z", "2026-07-01T02:00:00Z"),
                    ("2026-07-01T02:00:00Z", "2026-07-01T03:00:00Z"),
                ],
            )

        assert res.data["records"] == [first, third]
        assert res.error is None

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_device_that_requires_auth_uses_the_raw_endpoint(
        self, mock_config
    ):
        """Fails when a device that requires authentication is read from the current endpoint."""
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airgradient",
            "headers": {"accept": "application/json"},
            "secret": {"token": "test_token"},
            "endpoints": {
                "raw": "locations/{id}/measures/raw",
                "current": "world/locations/{id}/measures/current",
            },
        }
        with patch(
            "airqo_etl_utils.sources.airgradient_adapter.HttpClient.get_json",
            return_value=[dict(self.data[0], timestamp="2026-07-01T00:30:00.000Z")],
        ) as mock_get_json:
            adapter = AirGradientAdapter()
            adapter.fetch(
                dict(self.valid_device, auth_required=True),
                dates=[("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")],
            )

        mock_get_json.assert_called_once_with(
            "https://api.example.com/airgradient/locations/DEF456/measures/raw",
            params={
                "token": "test_token",
                "from": "20260701000000Z",
                "to": "20260701010000Z",
            },
        )


class TestAirNowMethod:
    """Tests for AirNowAdapter."""

    def setup_method(self):
        self.dates = [("2025-03-01T00:00:00Z", "2025-03-01T01:00:00Z")]
        self.data = [
            {
                "DateObserved": "2025-03-01",
                "HourObserved": 0,
                "LocalTimeZone": "UTC",
                "ReportingArea": "Test Area",
                "StateCode": "XX",
                "Latitude": 1.23,
                "Longitude": 4.56,
                "ParameterName": "PM2.5",
                "AQI": 42,
                "Category": {"Number": 1, "Name": "Good"},
            }
        ]

    @patch("airqo_etl_utils.sources.airnow_adapter.configuration")
    def test_airnow_success(self, mock_config):
        """Successful fetch returns records and calls the correct URL with required params."""
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airnow",
            "endpoints": {"get_data": "aq/data"},
            "extras": {
                "boundary_box": "-16.9,33.9,54.8,37.2",
                "parameters": "pm25,pm10",
            },
            "auth": {"API_KEY": "test_key"},
        }
        with patch(
            "airqo_etl_utils.sources.airnow_adapter.HttpClient.get_json",
            return_value=self.data,
        ) as mock_get_json:
            adapter = AirNowAdapter()
            res = adapter.fetch({}, dates=self.dates)

        mock_get_json.assert_called_once_with(
            "https://api.example.com/airnow/aq/data",
            params={
                "startDate": "2025-03-01T00:00",
                "endDate": "2025-03-01T01:00",
                "parameters": "pm25,pm10",
                "BBOX": "-16.9,33.9,54.8,37.2",
                "format": "application/json",
                "verbose": 1,
                "nowcastonly": 1,
                "includerawconcentrations": 1,
                "dataType": "B",
                "API_KEY": "test_key",
            },
        )
        assert isinstance(res, Result)
        assert res.error is None
        assert len(res.data.get("records")) == 1

    @patch("airqo_etl_utils.sources.airnow_adapter.configuration")
    def test_airnow_no_data(self, mock_config):
        """Empty response sets error to 'No data retrieved'."""
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airnow",
            "endpoints": {"get_data": "aq/data"},
            "extras": {"boundary_box": "", "parameters": ""},
            "auth": {"API_KEY": "test_key"},
        }
        with patch(
            "airqo_etl_utils.sources.airnow_adapter.HttpClient.get_json",
            return_value=[],
        ):
            adapter = AirNowAdapter()
            res = adapter.fetch({}, dates=self.dates)

        assert isinstance(res, Result)
        assert res.data.get("records") == []
        assert res.error == "No data retrieved"

    @patch("airqo_etl_utils.sources.airnow_adapter.configuration")
    def test_airnow_exception(self, mock_config):
        """HTTP exception returns a graceful Result with an error message."""
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airnow",
            "endpoints": {"get_data": "aq/data"},
            "extras": {"boundary_box": "", "parameters": ""},
            "auth": {"API_KEY": "test_key"},
        }
        with patch(
            "airqo_etl_utils.sources.airnow_adapter.HttpClient.get_json",
            side_effect=Exception("network error"),
        ):
            adapter = AirNowAdapter()
            res = adapter.fetch({}, dates=self.dates)

        assert isinstance(res, Result)
        assert res.data.get("records") == []
        assert res.error == "An unexpected error occurred"

    @patch("airqo_etl_utils.sources.airnow_adapter.configuration")
    def test_airnow_failed_window_keeps_the_other_windows(self, mock_config):
        """Fails when a failed request for one window discards the records of the other windows, or stops the requests for the later windows."""
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airnow",
            "endpoints": {"get_data": "/aq/data"},
            "extras": {
                "boundary_box": "-16.9,33.9,54.8,37.2",
                "parameters": "pm25,pm10",
            },
            "auth": {"API_KEY": "test_key"},
        }
        first_window_records = [
            {
                "Latitude": 1.23,
                "Longitude": 4.56,
                "UTC": "2026-07-01T00:00",
                "Parameter": "PM2.5",
                "Unit": "UG/M3",
                "Value": 14.2,
                "RawConcentration": 14.0,
                "AQI": 42,
                "Category": 1,
                "SiteName": "Test Site",
                "AgencyName": "Test Agency",
                "FullAQSCode": "000000001",
                "IntlAQSCode": "000000000001",
            }
        ]
        third_window_records = [
            dict(first_window_records[0], UTC="2026-07-01T02:00", Value=15.1)
        ]
        with patch(
            "airqo_etl_utils.sources.airnow_adapter.HttpClient.get_json",
            side_effect=[
                first_window_records,
                requests.exceptions.ConnectionError(),
                third_window_records,
            ],
        ):
            adapter = AirNowAdapter()
            res = adapter.fetch(
                {},
                dates=[
                    ("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"),
                    ("2026-07-01T01:00:00Z", "2026-07-01T02:00:00Z"),
                    ("2026-07-01T02:00:00Z", "2026-07-01T03:00:00Z"),
                ],
            )

        assert res.data.get("records") == first_window_records + third_window_records
        assert res.error is None


class TestAirBeamMethod:
    """Tests for AirBeamAdapter."""

    def setup_method(self):
        self.dates = [("2025-03-01T00:00:00Z", "2025-03-01T01:00:00Z")]
        self.sessions_response = {
            "sessions": [
                {
                    "streams": {
                        "airbeam3-pm2.5": {
                            "id": 999,
                            "sensor_package_name": "AirBeam3:AA:BB:CC",
                        }
                    }
                }
            ]
        }
        self.measurements_response = [
            {"value": 14.2, "time": 1740787200000, "latitude": 1.0, "longitude": 2.0},
        ]

    @patch("airqo_etl_utils.sources.airbeam_adapter.configuration")
    def test_airbeam_success(self, mock_config):
        """Full two-step fetch returns records tagged with pollutant and device_id."""
        mock_config.AIR_BEAM_USERNAMES = "testuser"
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airbeam",
            "extras": {
                "west": 10.0,
                "east": 38.0,
                "south": -36.0,
                "north": -19.0,
            },
        }

        def _side_effect(url, params=None, **_):
            if "sessions" in url:
                q = json.loads((params or {}).get("q", "{}"))
                if q.get("sensor_name") == "airbeam3-pm2.5":
                    return self.sessions_response
                return {"sessions": []}
            return self.measurements_response

        with patch(
            "airqo_etl_utils.sources.airbeam_adapter.HttpClient.get_json",
            side_effect=_side_effect,
        ):
            adapter = AirBeamAdapter()
            res = adapter.fetch({}, dates=self.dates)

        assert isinstance(res, Result)
        assert res.error is None
        records = res.data.get("records")
        assert len(records) == 1
        assert records[0]["pollutant"] == "pm2.5"
        assert records[0]["device_id"] == "AirBeam3:AA:BB:CC"

    @patch("airqo_etl_utils.sources.airbeam_adapter.configuration")
    def test_airbeam_empty_sessions(self, mock_config):
        """No sessions found returns empty records with error."""
        mock_config.AIR_BEAM_USERNAMES = "testuser"
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airbeam",
            "extras": {},
        }
        with patch(
            "airqo_etl_utils.sources.airbeam_adapter.HttpClient.get_json",
            return_value={"sessions": []},
        ):
            adapter = AirBeamAdapter()
            res = adapter.fetch({}, dates=self.dates)

        assert isinstance(res, Result)
        assert res.data.get("records") == []
        assert res.error == "No data retrieved"

    @patch("airqo_etl_utils.sources.airbeam_adapter.configuration")
    def test_airbeam_exception(self, mock_config):
        """HTTP exception returns a graceful Result with an error message."""
        mock_config.AIR_BEAM_USERNAMES = "testuser"
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airbeam",
            "extras": {},
        }
        with patch(
            "airqo_etl_utils.sources.airbeam_adapter.HttpClient.get_json",
            side_effect=Exception("connection refused"),
        ):
            adapter = AirBeamAdapter()
            res = adapter.fetch({}, dates=self.dates)

        assert isinstance(res, Result)
        assert res.data.get("records") == []
        assert res.error == "An unexpected error occurred"

    @pytest.mark.usefixtures("utc_time_zone")
    @patch("airqo_etl_utils.sources.airbeam_adapter.configuration")
    def test_airbeam_requests(self, mock_config):
        """Fails when the sessions request or the measurements request changes."""
        mock_config.AIR_BEAM_USERNAMES = "testuser"
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airbeam",
            "extras": {
                "west": 10.0,
                "east": 38.0,
                "south": -36.0,
                "north": -19.0,
            },
        }

        def _side_effect(url, params=None, **_):
            if "sessions" in url:
                q = json.loads(params["q"])
                if q["sensor_name"] == "airbeam3-pm2.5":
                    return self.sessions_response
                return {"sessions": []}
            return [{"value": 14.2, "time": 1782864000000}]

        with patch(
            "airqo_etl_utils.sources.airbeam_adapter.HttpClient.get_json",
            side_effect=_side_effect,
        ) as mock_get_json:
            adapter = AirBeamAdapter()
            adapter.fetch(
                {"usernames": "testuser"},
                dates=[("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")],
            )

        sessions_calls = mock_get_json.call_args_list[:5]
        assert [request.args for request in sessions_calls] == [
            ("https://api.example.com/airbeam/mobile/sessions.json",)
        ] * 5
        session_query = {
            "time_from": 1782864000,
            "time_to": 1782867600,
            "tags": "",
            "usernames": "testuser",
            "west": 10.0,
            "east": 38.0,
            "south": -36.0,
            "north": -19.0,
            "limit": 100,
            "offset": 0,
            "measurement_type": "Particulate Matter",
            "unit_symbol": "µg/m³",
        }
        assert [
            json.loads(request.kwargs["params"]["q"]) for request in sessions_calls
        ] == [
            dict(session_query, sensor_name="airbeam3-pm2.5"),
            dict(session_query, sensor_name="airbeam3-pm10"),
            dict(session_query, sensor_name="airbeam3-pm1"),
            dict(session_query, sensor_name="airbeam3-rh"),
            dict(session_query, sensor_name="airbeam3-f"),
        ]
        assert mock_get_json.call_args_list[5:] == [
            call(
                "https://api.example.com/airbeam/measurements.json",
                params={
                    "start_time": 1782864000000,
                    "end_time": 1782867600000,
                    "stream_ids": 999,
                },
            )
        ]

    @patch("airqo_etl_utils.sources.airbeam_adapter.configuration")
    def test_airbeam_failed_stream_keeps_the_earlier_streams(self, mock_config):
        """Fails when a failed measurements request discards the records of the earlier streams, or hides the failure."""
        mock_config.AIR_BEAM_USERNAMES = "testuser"
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/airbeam",
            "extras": {},
        }
        two_sessions = {
            "sessions": [
                {
                    "streams": {
                        "airbeam3-pm2.5": {
                            "id": 999,
                            "sensor_package_name": "AirBeam3:AA:BB:CC",
                        }
                    }
                },
                {
                    "streams": {
                        "airbeam3-pm2.5": {
                            "id": 1000,
                            "sensor_package_name": "AirBeam3:DD:EE:FF",
                        }
                    }
                },
            ]
        }

        def _side_effect(url, params=None, **_):
            if "sessions" in url:
                q = json.loads(params["q"])
                if q["sensor_name"] == "airbeam3-pm2.5":
                    return two_sessions
                return {"sessions": []}
            if params["stream_ids"] == 999:
                return [{"value": 14.2, "time": 1782864000000}]
            raise requests.exceptions.ConnectionError()

        with patch(
            "airqo_etl_utils.sources.airbeam_adapter.HttpClient.get_json",
            side_effect=_side_effect,
        ):
            adapter = AirBeamAdapter()
            res = adapter.fetch(
                {"usernames": "testuser"},
                dates=[("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")],
            )

        assert res.data.get("records") == [
            {
                "value": 14.2,
                "time": 1782864000000,
                "pollutant": "pm2.5",
                "device_id": "AirBeam3:AA:BB:CC",
            }
        ]
        assert res.error is not None


class TestPurpleAirMethod:
    """Tests for PurpleAirAdapter."""

    _INTEGRATION = {
        "url": "https://api.example.com/purpleair/v1",
        "auth": {"X-API-Key": "test_key"},
        "endpoints": {"sensor_history": "sensors/{sensor}/history"},
    }
    _NASA_DEVICES = pd.DataFrame(
        {
            "device_number": [12345, 67890],
            "device_id": ["nasa_01", "nasa_02"],
            "latitude": [0.33, 0.35],
            "longitude": [32.57, 32.60],
        }
    )

    def _extract(self, mock_config, replies, devices=_NASA_DEVICES):
        """Run the NASA extraction for one hour with one reply or error for each sensor request."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._INTEGRATION
        with patch.object(DataUtils, "get_devices", return_value=devices), patch(
            "airqo_etl_utils.sources.purpleair_adapter.HttpClient.get_json",
            side_effect=replies,
        ):
            return DataUtils.extract_purpleair_data(
                start_date_time="2026-07-01T00:00:00Z",
                end_date_time="2026-07-01T01:00:00Z",
            )

    @patch("airqo_etl_utils.sources.purpleair_adapter.configuration")
    def test_purpleair_failed_sensor_keeps_the_other_sensors(self, mock_config):
        """Fails when the failed request of one sensor discards the readings of the other sensors or fails the task."""
        readings = self._extract(
            mock_config,
            [
                requests.exceptions.ConnectionError(),
                {
                    "fields": ["time_stamp", "humidity"],
                    "data": [["2026-07-01T00:00:00Z", 45]],
                },
            ],
        )

        expected = pd.DataFrame(
            {
                "time_stamp": ["2026-07-01T00:00:00Z"],
                "humidity": [45],
                "device_number": [67890],
                "device_id": ["nasa_02"],
                "latitude": [0.35],
                "longitude": [32.60],
            }
        )
        pd.testing.assert_frame_equal(readings, expected)

    @patch("airqo_etl_utils.sources.purpleair_adapter.configuration")
    def test_purpleair_device_without_a_sensor_index_gets_no_request(
        self, mock_config
    ):
        """Fails when a device whose device number is -1 gets a request or counts as a failed request."""
        devices = pd.DataFrame(
            {
                "device_number": [-1, 67890],
                "device_id": ["nasa_01", "nasa_02"],
                "latitude": [0.33, 0.35],
                "longitude": [32.57, 32.60],
            }
        )
        readings = self._extract(
            mock_config,
            [
                {
                    "fields": ["time_stamp", "humidity"],
                    "data": [["2026-07-01T00:00:00Z", 45]],
                },
            ],
            devices=devices,
        )

        assert readings["device_id"].tolist() == ["nasa_02"]

    @patch("airqo_etl_utils.sources.purpleair_adapter.configuration")
    def test_purpleair_fails_when_every_sensor_request_fails(self, mock_config):
        """Fails when a run in which every sensor request failed ends as a success."""
        with pytest.raises(RuntimeError):
            self._extract(
                mock_config,
                [
                    requests.exceptions.ConnectionError(),
                    requests.exceptions.ConnectionError(),
                ],
            )

    @patch("airqo_etl_utils.sources.purpleair_adapter.configuration")
    def test_purpleair_run_without_readings_succeeds(self, mock_config):
        """Fails when a run in which the sensors have no readings fails the task."""
        no_readings = {"fields": ["time_stamp", "humidity"], "data": []}
        readings = self._extract(mock_config, [no_readings, no_readings])

        assert readings.empty

    @patch("airqo_etl_utils.sources.purpleair_adapter.configuration")
    def test_purpleair_sensor_history(self, mock_config):
        """Fails when the history request changes its address, its parameters or its key header, or when the readings table changes."""
        mock_config.INTEGRATION_DETAILS.get.return_value = self._INTEGRATION
        # PurpleAir returns time_stamp in the format of the start_timestamp of the request.
        response = {
            "sensor_index": 12345,
            "start_timestamp": 1782864000,
            "end_timestamp": 1782867600,
            "average": 10,
            "fields": ["time_stamp", "humidity", "temperature", "pm2.5_atm"],
            "data": [
                ["2026-07-01T00:00:00Z", 45, 78, 12.3],
                ["2026-07-01T00:10:00Z", 44, 79, 11.8],
            ],
        }
        with patch(
            "airqo_etl_utils.sources.purpleair_adapter.HttpClient.get_json",
            return_value=response,
        ) as mock_get_json:
            readings = DataUtils.query_purpleair_data(
                start_date_time="2026-07-01T00:00:00Z",
                end_date_time="2026-07-01T01:00:00Z",
                device_number=12345,
            )

        mock_get_json.assert_called_once_with(
            "https://api.example.com/purpleair/v1/sensors/12345/history",
            params={
                "fields": (
                    "humidity,humidity_a,humidity_b,"
                    "temperature,temperature_a,temperature_b,"
                    "pressure,pressure_a,pressure_b,"
                    "pm1.0_atm,pm1.0_atm_a,pm1.0_atm_b,"
                    "pm2.5_atm,pm2.5_atm_a,pm2.5_atm_b,"
                    "pm10.0_atm,pm10.0_atm_a,pm10.0_atm_b,"
                    "voc,voc_a,voc_b"
                ),
                "start_timestamp": "2026-07-01T00:00:00Z",
                "end_timestamp": "2026-07-01T01:00:00Z",
            },
            headers={"X-API-Key": "test_key"},
        )
        expected = pd.DataFrame(
            {
                "time_stamp": ["2026-07-01T00:00:00Z", "2026-07-01T00:10:00Z"],
                "humidity": [45, 44],
                "temperature": [78, 79],
                "pm2.5_atm": [12.3, 11.8],
            }
        )
        pd.testing.assert_frame_equal(readings, expected)


@patch("airqo_etl_utils.sources.plumelabs_adapter.configuration")
class TestPlumeLabsMethod:
    """Tests for PlumeLabsAdapter."""

    _ONE_SENSOR = {"sensors": [{"id": 101, "device_id": "plume_01"}]}
    _TWO_SENSORS = {
        "sensors": [
            {"id": 101, "device_id": "plume_01"},
            {"id": 102, "device_id": "plume_02"},
        ]
    }

    @staticmethod
    def _measure(date, no2):
        return {
            "date": date,
            "pollutants": {
                "no2": {"value": no2, "pi": 11},
                "voc": {"value": 120, "pi": 12},
                "pm25": {"value": 8.5, "pi": 13},
                "pm10": {"value": 15.5, "pi": 14},
                "pm1": {"value": 4.5, "pi": 15},
            },
        }

    def _extract(self, mock_config, tmp_path, extract, replies):
        """Run one PlumeLabs extraction for one hour with one reply or error for each request."""
        credentials = tmp_path / "plume_labs_organisations.json"
        credentials.write_text(json.dumps({"org1": "test_token"}))
        mock_config.INTEGRATION_DETAILS.get.return_value = {
            "url": "https://api.example.com/plumelabs",
            "extras": {"organisations_credentials": str(credentials)},
        }
        with patch(
            "airqo_etl_utils.sources.plumelabs_adapter.HttpClient.get_json",
            side_effect=replies,
        ) as mock_get_json:
            data = extract(
                start_date_time="2026-07-01T00:00:00Z",
                end_date_time="2026-07-01T00:59:59Z",
                network=DeviceNetwork.URBANBETTER,
            )
        return data, mock_get_json

    def test_plumelabs_sensor_measures(self, mock_config, tmp_path):
        """Fails when a PlumeLabs request changes, when a later page of measures is left out, or when the measures table changes."""
        measures, mock_get_json = self._extract(
            mock_config,
            tmp_path,
            PlumeLabsUtils.extract_sensor_measures,
            [
                self._ONE_SENSOR,
                {
                    "measures": [self._measure(1782864300, 21.5)],
                    "more": True,
                    "offset": "page2",
                },
                {"measures": [self._measure(1782864600, 22.5)], "more": False},
            ],
        )

        window = {
            "token": "test_token",
            "sensor_id": 101,
            "start_date": 1782864000,
            "end_date": 1782867599,
        }
        assert mock_get_json.call_args_list == [
            call(
                "https://api.example.com/plumelabs/organizations/org1/sensors/list",
                params={"token": "test_token"},
            ),
            call(
                "https://api.example.com/plumelabs/organizations/org1/sensors/measures",
                params=window,
            ),
            call(
                "https://api.example.com/plumelabs/organizations/org1/sensors/measures",
                params=dict(window, offset="page2"),
            ),
        ]
        expected = pd.DataFrame(
            [
                [21.5, 11, 120, 12, 8.5, 13, 15.5, 14, 4.5, 15]
                + [datetime(2026, 7, 1, 0, 5), 101, "plume_01", "urbanbetter"],
                [22.5, 11, 120, 12, 8.5, 13, 15.5, 14, 4.5, 15]
                + [datetime(2026, 7, 1, 0, 10), 101, "plume_01", "urbanbetter"],
            ],
            columns=[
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
            ],
        )
        pd.testing.assert_frame_equal(measures, expected)

    def test_plumelabs_sensor_positions(self, mock_config, tmp_path):
        """Fails when the positions request or the positions table changes."""
        positions, mock_get_json = self._extract(
            mock_config,
            tmp_path,
            PlumeLabsUtils.extract_sensor_positions,
            [
                self._ONE_SENSOR,
                {
                    "positions": [
                        {
                            "date": 1782864300,
                            "horizontal_accuracy": 5.0,
                            "longitude": 32.57,
                            "latitude": 0.33,
                        }
                    ],
                    "more": False,
                },
            ],
        )

        assert mock_get_json.call_args_list[1] == call(
            "https://api.example.com/plumelabs/organizations/org1/sensors/positions",
            params={
                "token": "test_token",
                "sensor_id": 101,
                "start_date": 1782864000,
                "end_date": 1782867599,
            },
        )
        expected = pd.DataFrame(
            {
                "horizontal_accuracy": [5.0],
                "longitude": [32.57],
                "latitude": [0.33],
                "timestamp": [datetime(2026, 7, 1, 0, 5)],
                "device_number": [101],
            }
        )
        pd.testing.assert_frame_equal(positions, expected)

    def test_plumelabs_failed_sensor_keeps_the_other_sensors(
        self, mock_config, tmp_path
    ):
        """Fails when the failed request of one sensor discards the measures of the other sensors or fails the task."""
        measures, _ = self._extract(
            mock_config,
            tmp_path,
            PlumeLabsUtils.extract_sensor_measures,
            [
                self._TWO_SENSORS,
                requests.exceptions.ConnectionError(),
                {"measures": [self._measure(1782864300, 21.5)], "more": False},
            ],
        )

        assert measures["device_id"].tolist() == ["plume_02"]

    def test_plumelabs_failed_request_leaves_no_token_in_the_log(
        self, mock_config, tmp_path
    ):
        """Fails when the log of a failed PlumeLabs request holds the organisation token."""
        error = requests.exceptions.HTTPError(
            "403 Client Error: Forbidden for url: "
            "https://api.example.com/plumelabs/organizations/org1/sensors/measures"
            "?token=test_token&sensor_id=101"
        )
        with patch("airqo_etl_utils.sources.plumelabs_adapter.logger") as mock_logger:
            self._extract(
                mock_config,
                tmp_path,
                PlumeLabsUtils.extract_sensor_measures,
                [
                    self._TWO_SENSORS,
                    error,
                    {"measures": [self._measure(1782864300, 21.5)], "more": False},
                ],
            )

        assert mock_logger.mock_calls
        assert "test_token" not in str(mock_logger.mock_calls)

    def test_plumelabs_fails_when_the_sensor_list_fails(self, mock_config, tmp_path):
        """Fails when a run without the sensor list ends as a success."""
        with pytest.raises(RuntimeError):
            self._extract(
                mock_config,
                tmp_path,
                PlumeLabsUtils.extract_sensor_measures,
                [requests.exceptions.ConnectionError()],
            )

    def test_plumelabs_fails_when_every_sensor_request_fails(
        self, mock_config, tmp_path
    ):
        """Fails when a run in which every sensor request failed ends as a success."""
        with pytest.raises(RuntimeError):
            self._extract(
                mock_config,
                tmp_path,
                PlumeLabsUtils.extract_sensor_measures,
                [
                    self._TWO_SENSORS,
                    requests.exceptions.ConnectionError(),
                    requests.exceptions.ConnectionError(),
                ],
            )

    def test_plumelabs_run_without_measures_succeeds(self, mock_config, tmp_path):
        """Fails when a run in which the sensors have no measures fails the task."""
        no_measures = {"measures": [], "more": False}
        measures, _ = self._extract(
            mock_config,
            tmp_path,
            PlumeLabsUtils.extract_sensor_measures,
            [self._TWO_SENSORS, no_measures, no_measures],
        )

        assert measures.empty

    def test_plumelabs_run_without_positions_succeeds(self, mock_config, tmp_path):
        """Fails when a run in which the sensors have no positions fails the task."""
        positions, _ = self._extract(
            mock_config,
            tmp_path,
            PlumeLabsUtils.extract_sensor_positions,
            [self._ONE_SENSOR, {"positions": [], "more": False}],
        )

        assert positions.empty
