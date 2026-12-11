import copy
from datetime import datetime, timezone
from unittest.mock import patch

import pandas as pd
import pytest
import requests

from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import DeviceCategory, Frequency
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.http_client import HttpClient
from airqo_etl_utils.sources.lamata_adapter import LamataAdapter
from airqo_etl_utils.tests.test_events_posts import _dag_bag
from airqo_etl_utils.utils import Utils
from airqo_etl_utils.weather_data_utils import WeatherDataUtils

DATES = [("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")]
LOW_COST = configuration.device_config_mapping["lowcost"]

INTEGRATION = {
    "airgradient": {
        "url": "https://api.example.com/airgradient",
        "secret": {"token": "test_token"},
        "endpoints": {
            "raw": "locations/{id}/measures/raw",
            "current": "world/locations/{id}/measures/current",
        },
    },
    "tahmo": {
        "url": "https://api.example.com/tahmo",
        "auth": {"api_key": "test_key"},
        "secret": {"secret": "test_secret"},
        "endpoints": {},
    },
}


IQAIR_DATES = [("2026-12-03T05:00:00Z", "2026-12-03T05:59:59Z")]
IQAIR_DEVICE = pd.Series(
    {
        "device_id": "iqair_abc123",
        "device_number": -1,
        "network": "iqair",
        "api_code": "https://api.example.com/iqair/ABC123",
        "serial_number": "ABC123",
    }
)
IQAIR_INSTANT_AT_0559 = {
    "ts": "2026-12-03T05:59:20.000Z",
    "pm1": 17,
    "pr": 101130,
    "hm": 74,
    "tp": 20.5,
    "pm25": {"aqius": 77, "aqicn": 33, "conc": 23},
    "pm10": {"aqius": 35, "aqicn": 38, "conc": 38},
}
IQAIR_REPLY = {
    "historical": {
        "hourly": [
            {
                "ts": "2026-12-03T05:00:00.000Z",
                "pm1": 22,
                "pr": 101092,
                "hm": 73,
                "tp": 21,
                "pm25": {"aqius": 92, "aqicn": 44, "conc": 31},
                "pm10": {"aqius": 50, "aqicn": 52, "conc": 54},
            }
        ],
        "instant": [
            {
                "ts": "2026-12-03T06:08:20.000Z",
                "pm1": 15,
                "pr": 101140,
                "hm": 74,
                "tp": 20.6,
                "pm25": {"aqius": 75, "aqicn": 31, "conc": 22},
                "pm10": {"aqius": 37, "aqicn": 40, "conc": 40},
            },
            IQAIR_INSTANT_AT_0559,
        ],
    },
    "current": {
        "pm25": {"conc": 22, "aqius": 75, "aqicn": 31},
        "pm10": {"conc": 40, "aqius": 37, "aqicn": 40},
        "pm1": {"conc": 15, "aqius": 62, "aqicn": 21},
        "pr": 101140,
        "hm": 74,
        "tp": 20.6,
        "ts": "2026-12-03T06:08:20.000Z",
        "mainus": "pm25",
        "maincn": "pm10",
        "aqius": 75,
        "aqicn": 40,
    },
}


THINGSPEAK_FEEDS = [
    {
        "created_at": "2026-07-01T00:02:15Z",
        "entry_id": 30735,
        "field1": "39.37",
        "field2": "45.47",
        "field3": "40.63",
        "field4": "47.77",
        "field5": "0.000000",
        "field6": "0.000000",
        "field7": "4.25",
        "field8": "0.000000,0.000000,0.00,0.00,0.00,0.00,33,40,28.30,53.21,0.00,0,4.261,100,0",
    }
]
AIRGRADIENT_READINGS = [
    {
        "locationId": 80146,
        "pm01": 4.0,
        "pm02": 7.5,
        "pm10": 9.0,
        "atmp": 24.1,
        "rhum": 61.0,
        "timestamp": "2026-07-01T00:30:00.000Z",
    }
]
LAMATA_READING = {
    "timestamp": "2026-12-03T05:00:00Z",
    "pm1_0": None,
    "pm2_5": 159.3,
    "pm10": 298,
    "temperature": None,
    "humidity": None,
    "aqi": 210,
    "battery_percentage": 0,
    "solar_voltage": 0,
    "rssi": 0,
    "co2": 673,
    "tvoc": 0,
    "pressure": 999.99,
    "no2": 7.8,
    "o3": 238,
}
# Lamata gives the time of a reading in the local time of Lagos, which is one hour ahead of UTC.
LAMATA_HISTORY = [{**LAMATA_READING, "timestamp": "2026-12-03 06:00:00"}]
PROVIDER_READINGS = {
    "airqo": THINGSPEAK_FEEDS,
    "airgradient": AIRGRADIENT_READINGS,
    "iqair": [IQAIR_INSTANT_AT_0559],
    "lamata": [LAMATA_READING],
}


def test_thingspeak_device_gives_the_mapped_feeds_and_the_channel():
    """Fails when the feeds of an AirQo device reach the field mapping changed, or when the channel metadata is lost."""
    feeds = copy.deepcopy(THINGSPEAK_FEEDS)
    channel = {"id": 1575539, "name": "aq_g5_01"}
    device = pd.Series(
        {
            "device_id": "aq_g5_01",
            "device_number": 1575539,
            "key": "gAAAAencrypted",
            "network": "airqo",
        }
    )

    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["airqo"], copy.deepcopy(feeds)
    )

    with patch.object(Utils, "decrypt_key", return_value="read_key"), patch.object(
        HttpClient, "get_json", return_value={"feeds": feeds, "channel": channel}
    ) as mock_get_json:
        data, meta = DataUtils._extract_device_api_data(
            device, DATES, LOW_COST, Frequency.RAW
        )

    mock_get_json.assert_called_once_with(
        f"{configuration.THINGSPEAK_CHANNEL_URL}1575539/feeds.json",
        params={
            "start": "2026-07-01T00:00:00Z",
            "end": "2026-07-01T01:00:00Z",
            "api_key": "read_key",
        },
    )
    pd.testing.assert_frame_equal(data, expected)
    assert meta == channel


def test_airgradient_device_gives_the_mapped_readings():
    """Fails when the readings of a public AirGradient device reach the field mapping changed, or when the request changes."""
    readings = copy.deepcopy(AIRGRADIENT_READINGS)
    device = pd.Series(
        {
            "device_id": "airgradient_80146",
            "device_number": 80146,
            "network": "airgradient",
            "auth_required": False,
        }
    )

    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["airgradient"], copy.deepcopy(readings)
    )

    with patch.object(configuration, "INTEGRATION_DETAILS", INTEGRATION), patch.object(
        HttpClient, "get_json", return_value=readings
    ) as mock_get_json:
        data, meta = DataUtils._extract_device_api_data(
            device, DATES, LOW_COST, Frequency.RAW
        )

    mock_get_json.assert_called_once_with(
        "https://api.example.com/airgradient/world/locations/80146/measures/current",
        params={},
    )
    pd.testing.assert_frame_equal(data, expected)
    assert meta == {}


def test_iqair_device_gives_the_instant_readings_of_the_time_frame():
    """Fails when the low-cost workflow gets an IQAir reading from outside its time frame, gets no reading, or when the request changes."""
    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["iqair"], [copy.deepcopy(IQAIR_INSTANT_AT_0559)]
    )

    with patch.object(
        HttpClient, "get_json", return_value=copy.deepcopy(IQAIR_REPLY)
    ) as mock_get_json:
        data, meta = DataUtils._extract_device_api_data(
            IQAIR_DEVICE, IQAIR_DATES, LOW_COST, Frequency.RAW_LOW_COST
        )

    mock_get_json.assert_called_once_with("https://api.example.com/iqair/ABC123")
    pd.testing.assert_frame_equal(data, expected)
    assert meta == {}


def test_iqair_device_gives_the_instant_readings_of_the_time_frame_to_the_raw_data_workflow():
    """Fails when the raw data workflow gets an IQAir reading from outside its time frame, or gets no reading."""
    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["iqair"], [copy.deepcopy(IQAIR_INSTANT_AT_0559)]
    )

    with patch.object(HttpClient, "get_json", return_value=copy.deepcopy(IQAIR_REPLY)):
        data, meta = DataUtils._extract_device_api_data(
            IQAIR_DEVICE, IQAIR_DATES, LOW_COST, Frequency.RAW
        )

    pd.testing.assert_frame_equal(data, expected)
    assert meta == {}


def test_iqair_device_keeps_its_valid_readings_beside_entries_without_a_readable_time():
    """Fails when an IQAir entry without a readable time removes the valid readings of the device, or reaches the pipeline itself."""
    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["iqair"], [copy.deepcopy(IQAIR_INSTANT_AT_0559)]
    )
    reply = copy.deepcopy(IQAIR_REPLY)
    reply["historical"]["instant"] += [{**IQAIR_INSTANT_AT_0559, "ts": ""}, "unavailable"]

    with patch.object(HttpClient, "get_json", return_value=reply):
        data, meta = DataUtils._extract_device_api_data(
            IQAIR_DEVICE, IQAIR_DATES, LOW_COST, Frequency.RAW_LOW_COST
        )

    pd.testing.assert_frame_equal(data, expected)
    assert meta == {}


def test_tahmo_stations_give_one_row_for_each_reading():
    """Fails when the readings of the TAHMO stations come back changed, or when a station code is lost on the way to the request."""
    reading = [21.5, "te", "TA00001", "2026-07-01T00:05:00Z"]
    reply = {
        "results": [
            {
                "series": [
                    {
                        "columns": ["value", "variable", "station", "time"],
                        "values": [reading],
                    }
                ]
            }
        ]
    }

    with patch.object(configuration, "INTEGRATION_DETAILS", INTEGRATION), patch.object(
        HttpClient, "get_json", return_value=reply
    ) as mock_get_json:
        data = WeatherDataUtils.query_raw_data_from_tahmo(
            "2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z", station_codes=["TA00001"]
        )

    assert {call.args for call in mock_get_json.call_args_list} == {
        (
            "https://api.example.com/tahmo/services/measurements/v2/stations/TA00001/measurements/controlled",
        )
    }
    assert data.to_dict("records") == [
        {
            "value": 21.5,
            "variable": "te",
            "station": "TA00001",
            "time": "2026-07-01T00:05:00Z",
        }
    ]
    mock_get_json.assert_called_once()


@pytest.mark.parametrize(
    "device, secret",
    [
        (IQAIR_DEVICE, "ABC123"),
        (
            pd.Series(
                {
                    "device_id": "airgradient_80146",
                    "device_number": 80146,
                    "network": "airgradient",
                    "auth_required": True,
                }
            ),
            "test_token",
        ),
    ],
)
def test_failed_device_request_leaves_no_key_in_the_log(caplog, device, secret):
    """Fails when a failed IQAir or AirGradient request leaves no line in the log, or when the log holds the key of the request."""
    failed_request = requests.exceptions.ConnectionError(
        f"https://api.example.com/readings?key={secret}"
    )

    with patch.object(configuration, "INTEGRATION_DETAILS", INTEGRATION), patch.object(
        HttpClient, "get_json", side_effect=failed_request
    ), caplog.at_level("WARNING", logger="airflow.task"):
        DataUtils._extract_device_api_data(
            device, IQAIR_DATES, LOW_COST, Frequency.RAW_LOW_COST
        )

    assert caplog.records
    assert secret not in caplog.text


@pytest.mark.parametrize(
    "network, mapped",
    [
        (
            "airqo",
            {
                "altitude": "0.00",
                "battery": "4.25",
                "device_humidity": "40",
                "device_temperature": "33",
                "hdop": "0.00",
                "humidity": "53.21",
                "latitude": "0.000000",
                "longitude": "0.000000",
                "s1_pm10": "45.47",
                "s1_pm2_5": "39.37",
                "s2_pm10": "47.77",
                "s2_pm2_5": "40.63",
                "satellites": "0.00",
                "temperature": "28.30",
                "timestamp": "2026-07-01T00:02:15Z",
                "vapor_pressure": "0.00",
                "wind_speed": "0.00",
            },
        ),
        (
            "airgradient",
            {
                "atmospheric_temperature": 24.1,
                "pm1": 4.0,
                "pm10": 9.0,
                "pm2_5": 7.5,
                "relative_humidity": 61.0,
                "timestamp": "2026-07-01T00:30:00.000Z",
            },
        ),
        (
            "iqair",
            {
                "humidity": 74,
                "pm1": 17,
                "pm10": 38,
                "pm2_5": 23,
                "pressure": 101130,
                "temperature": 20.5,
                "timestamp": "2026-12-03T05:59:20.000Z",
            },
        ),
        (
            "lamata",
            {
                "battery": 0,
                "co2": 673,
                "humidity": None,
                "no2": 7.8,
                "pm1": None,
                "pm10": 298,
                "pm2_5": 159.3,
                "pressure": 999.99,
                "temperature": None,
                "timestamp": "2026-12-03T05:00:00Z",
                "tvoc": 0,
            },
        ),
    ],
)
def test_field_mapping_gives_the_columns_of_the_low_cost_pipeline(network, mapped):
    """Fails when the field mapping of a provider gives another column or value for a reading."""
    data = DataUtils.map_and_extract_data(
        LOW_COST["mapping"][network], copy.deepcopy(PROVIDER_READINGS[network])
    )

    assert data.to_dict("records") == [mapped]


def test_raw_data_workflow_requests_the_time_slot_before_its_run():
    """Fails when the raw data workflow requests another time frame than its own slot, so that two runs read the same reading or a slot gets no run."""
    extract = (
        _dag_bag("airqo_measurements.py")
        .dags["AirQo-Raw-Data-Low-Cost-Measurements"]
        .get_task("extract_raw_data")
        .python_callable
    )

    with patch.object(
        DataUtils, "extract_devices_data", return_value=pd.DataFrame()
    ) as mock_extract:
        extract(logical_date=datetime(2026, 12, 3, 10, 30, tzinfo=timezone.utc))

    assert mock_extract.call_args.kwargs["start_date_time"] == "2026-12-03T10:20:00Z"
    assert mock_extract.call_args.kwargs["end_date_time"] == "2026-12-03T10:29:59Z"


FIRST_IQAIR_ADDRESS = "https://api.example.com/iqair/ABC123"
SECOND_IQAIR_ADDRESS = "https://api.example.com/iqair/DEF456"
IQAIR_REPLY_WITHOUT_READINGS = {"historical": {"instant": []}, "current": {}}


def _extract_two_iqair_devices(replies: dict) -> pd.DataFrame:
    """Run the device extraction for two IQAir devices, each with its own reply or its own failed request."""
    devices = pd.DataFrame(
        [
            IQAIR_DEVICE.to_dict(),
            {
                **IQAIR_DEVICE.to_dict(),
                "device_id": "iqair_def456",
                "api_code": SECOND_IQAIR_ADDRESS,
                "serial_number": "DEF456",
            },
        ]
    )

    def get_json(url, **kwargs):
        reply = replies[url]
        if isinstance(reply, Exception):
            raise reply
        return copy.deepcopy(reply)

    with patch.object(DataUtils, "get_devices", return_value=devices), patch.object(
        HttpClient, "get_json", side_effect=get_json
    ), patch.object(
        DataUtils,
        "_process_and_append_device_data",
        side_effect=lambda device, data, meta_data, config: data,
    ):
        return DataUtils.extract_devices_data(
            start_date_time=IQAIR_DATES[0][0],
            end_date_time=IQAIR_DATES[0][1],
            device_category=DeviceCategory.LOWCOST,
            resolution=Frequency.RAW_LOW_COST,
            date_frequency="1H",
        )


def test_extraction_succeeds_when_every_device_fetch_failed():
    """Fails when the failed requests of the devices of one run fail the task."""
    data = _extract_two_iqair_devices(
        {
            FIRST_IQAIR_ADDRESS: requests.exceptions.ConnectionError(),
            SECOND_IQAIR_ADDRESS: requests.exceptions.ConnectionError(),
        }
    )

    assert data.empty


@pytest.mark.parametrize(
    "device",
    [
        {"network": "airqo", "device_number": -1},
        {"network": "airgradient", "device_number": -1},
        {"network": "iqair", "device_number": -1, "api_code": ""},
        {"network": "iqair", "device_number": -1, "api_code": None},
    ],
)
def test_device_without_the_identifier_of_its_provider_causes_no_request(device):
    """Fails when the extraction sends a request for a device that has no channel number or no address."""
    device = pd.Series({"device_id": "device_01", **device})

    with patch.object(HttpClient, "get_json") as get_json:
        data, _ = DataUtils._extract_device_api_data(
            device, IQAIR_DATES, LOW_COST, Frequency.RAW_LOW_COST
        )

    assert data.empty
    get_json.assert_not_called()


def test_extraction_succeeds_without_data_in_the_time_frame():
    """Fails when a run whose devices have no readings in the time frame fails its task."""
    data = _extract_two_iqair_devices(
        {
            FIRST_IQAIR_ADDRESS: IQAIR_REPLY_WITHOUT_READINGS,
            SECOND_IQAIR_ADDRESS: IQAIR_REPLY_WITHOUT_READINGS,
        }
    )

    assert data.empty


def test_extraction_keeps_the_data_of_one_device_when_another_device_failed():
    """Fails when one failed device fetch fails the run or removes the readings of the other device."""
    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["iqair"], [copy.deepcopy(IQAIR_INSTANT_AT_0559)]
    )

    data = _extract_two_iqair_devices(
        {
            FIRST_IQAIR_ADDRESS: requests.exceptions.ConnectionError(),
            SECOND_IQAIR_ADDRESS: IQAIR_REPLY,
        }
    )

    pd.testing.assert_frame_equal(data, expected)


LAMATA_NUMBERS = (123, 124, 125)


def _extract_lamata_devices(lamata, other_devices=()) -> pd.DataFrame:
    """Run the device extraction for three Lamata devices of the registry, each with one reading in the time frame, and for the other devices."""
    lamata.now = datetime(2026, 12, 3, 6, 10, tzinfo=timezone.utc)
    for number in LAMATA_NUMBERS:
        lamata.history[number] = copy.deepcopy(LAMATA_HISTORY)
    devices = pd.DataFrame(
        [
            *(
                {
                    "device_id": f"lamata_{number}",
                    "device_number": number,
                    "network": "lamata",
                }
                for number in LAMATA_NUMBERS
            ),
            *other_devices,
        ]
    )

    with patch.object(DataUtils, "get_devices", return_value=devices), patch.object(
        DataUtils,
        "_process_and_append_device_data",
        side_effect=lambda device, data, meta_data, config: data,
    ):
        return DataUtils.extract_devices_data(
            start_date_time=IQAIR_DATES[0][0],
            end_date_time=IQAIR_DATES[0][1],
            device_category=DeviceCategory.LOWCOST,
            resolution=Frequency.RAW_LOW_COST,
            date_frequency="1H",
        )


def test_raw_data_workflow_takes_the_current_lamata_reading_with_the_reply_time_in_utc(
    lamata,
):
    """Fails when the raw data workflow reads the Lamata history in place of the current reading, or keeps the Lagos time of the reply."""
    lamata.now = datetime(2026, 12, 11, 7, 49, 51, tzinfo=timezone.utc)
    lamata.details[123] = {
        "device_id": 123,
        "location_name": "Victoria Island",
        "last_online": "2026-12-11 09:00:00",
        "online_status": "online",
        "coordinates": {"latitude": 6.4277, "longitude": 3.4221},
        "readings": {
            "pm1_0": None,
            "pm2_5": 114.6,
            "pm10": 189.5,
            "temperature": None,
            "humidity": None,
            "pressure": 0,
            "co": 489,
            "no2": None,
            "o3": None,
            "tvoc": None,
            "battery_percentage": 0,
            "solar_voltage": 0,
            "rssi": 0,
            "sd_capacity": 0,
            "sd_remaining": 0,
        },
    }
    devices = pd.DataFrame(
        [{"device_id": "lamata_123", "device_number": 123, "network": "lamata"}]
    )

    with patch.object(DataUtils, "get_devices", return_value=devices), patch.object(
        DataUtils,
        "_process_and_append_device_data",
        side_effect=lambda device, data, meta_data, config: data,
    ):
        data = DataUtils.extract_devices_data(
            start_date_time="2026-12-11T07:30:00Z",
            end_date_time="2026-12-11T07:39:59Z",
            device_category=DeviceCategory.LOWCOST,
            date_frequency="1H",
        )

    assert [url for url, _, _ in lamata.requests] == [
        f"{lamata.address}/devices/details"
    ]
    assert data[["timestamp", "pm2_5", "pm10"]].to_dict("records") == [
        {"timestamp": "2026-12-11T07:49:51Z", "pm2_5": 114.6, "pm10": 189.5}
    ]


def test_lamata_devices_of_one_run_give_their_mapped_readings_with_one_sign_in(lamata):
    """Fails when a Lamata device of the registry gives no mapped reading in UTC, or when the devices that one run fetches together each sign in."""
    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["lamata"],
        [copy.deepcopy(LAMATA_READING) for _ in LAMATA_NUMBERS],
    )

    data = _extract_lamata_devices(lamata)

    pd.testing.assert_frame_equal(data, expected)
    assert len(lamata.sign_ins) == 1


def test_lamata_devices_of_one_run_share_one_sign_in_after_a_refused_stored_token(
    lamata,
):
    """Fails when the devices that one run fetches together each sign in after Lamata refused the stored token, or when a device loses its reading."""
    lamata.variable_set(
        LamataAdapter.TOKEN_VARIABLE,
        {
            "access_token": "token-that-lamata-ended",
            "expires_at": "2026-12-03T07:00:00+00:00",
        },
        serialize_json=True,
    )
    lamata.refused.add("token-that-lamata-ended")

    data = _extract_lamata_devices(lamata)

    assert len(data) == len(LAMATA_NUMBERS)
    assert len(lamata.sign_ins) == 1


def test_failed_lamata_sign_in_is_tried_once_and_keeps_the_readings_of_another_network(
    lamata,
):
    """Fails when a failed Lamata sign-in is repeated for each device, is followed by a history request, fails the run, or removes the readings of a device of another network."""
    lamata.sign_in_error = lamata.refusal()
    lamata.replies_of_other_providers[FIRST_IQAIR_ADDRESS] = IQAIR_REPLY
    expected = DataUtils.map_and_extract_data(
        LOW_COST["mapping"]["iqair"], [copy.deepcopy(IQAIR_INSTANT_AT_0559)]
    )

    data = _extract_lamata_devices(lamata, other_devices=[IQAIR_DEVICE.to_dict()])

    pd.testing.assert_frame_equal(data, expected)
    assert len(lamata.sign_ins) == 1
    assert lamata.requests == []


def test_lamata_device_without_its_number_causes_no_sign_in_and_no_request(lamata):
    """Fails when the extraction signs in or sends a request for a Lamata device of the registry that has no Lamata identifier."""
    device = pd.Series(
        {"device_id": "lamata_unknown", "device_number": -1, "network": "lamata"}
    )

    data, _ = DataUtils._extract_device_api_data(
        device, IQAIR_DATES, LOW_COST, Frequency.RAW_LOW_COST
    )

    assert data.empty
    assert lamata.sign_ins == [] and lamata.requests == []
