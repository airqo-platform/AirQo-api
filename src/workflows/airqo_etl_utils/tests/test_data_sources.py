import json
from unittest.mock import patch, MagicMock, call

import pytest
import requests

from airqo_etl_utils.sources.thingspeak_adapter import ThingSpeakAdapter
from airqo_etl_utils.sources.iqair_adapter import IQAirAdapter
from airqo_etl_utils.sources.airgradient_adapter import AirGradientAdapter
from airqo_etl_utils.sources.airnow_adapter import AirNowAdapter
from airqo_etl_utils.sources.airbeam_adapter import AirBeamAdapter
from airqo_etl_utils.utils import Result
from airqo_etl_utils.constants import DeviceNetwork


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
            # current returns a dict under 'records'
            assert isinstance(res.data.get("records"), dict)
            assert res.data.get("records")["pm25"]["conc"] == 23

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
        # "current" endpoint sends only the auth token; no from/to date params.
        self.params = {"token": "test_token"}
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
        "endpoints": {
            "raw": "{id}/measures/current",
            "current": "{id}/measures/current",
        },
    }

    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_success(self, mock_config):
        """Current endpoint: single request without date params, record within window kept."""
        mock_config.AIR_GRADIENT_API_KEY = "test_token"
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
        mock_config.AIR_GRADIENT_API_KEY = "test_token"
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
        mock_config.AIR_GRADIENT_API_KEY = "test_token"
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
        mock_config.AIR_GRADIENT_API_KEY = "test_token"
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

    @pytest.mark.xfail(
        strict=True,
        raises=AssertionError,
        reason="The date-window filter on the current endpoint is switched off.",
    )
    @patch("airqo_etl_utils.sources.airgradient_adapter.configuration")
    def test_airgradient_current_filters_stale_records(self, mock_config):
        """Current endpoint: records outside the date window are discarded."""
        mock_config.AIR_GRADIENT_API_KEY = "test_token"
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
        mock_config.AIR_GRADIENT_API_KEY = "test_token"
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
