from unittest.mock import patch

import pytest

from airqo_etl_utils.constants import DeviceNetwork
from airqo_etl_utils.sources import fetch_from_adapter, get_adapter
from airqo_etl_utils.utils import Result

DATES = [("2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z")]

THINGSPEAK_FEED = {
    "created_at": "2026-07-01T00:02:15Z",
    "entry_id": 30735,
    "field1": "39.37",
    "field2": "45.47",
}
AIRGRADIENT_READING = {
    "locationId": 80146,
    "pm02": 7.5,
    "timestamp": "2026-07-01T00:30:00.000Z",
}
IQAIR_READING = {
    "ts": "2026-12-03T06:08:20.000Z",
    "pm1": 15,
    "pr": 101140,
    "hm": 74,
    "tp": 20.6,
    "pm25": {"aqius": 75, "aqicn": 31, "conc": 22},
    "pm10": {"aqius": 37, "aqicn": 40, "conc": 40},
}
TAHMO_READING = {
    "value": 21.5,
    "variable": "te",
    "station": "TA00001",
    "time": "2026-07-01T00:05:00Z",
}


def _fetch(network: DeviceNetwork, record: dict):
    """Fetch through the shared entry point, with the adapter of the network returning one record."""
    fetched = Result(data={"records": [record], "meta": {}}, error=None)
    with patch.object(
        type(get_adapter(network)), "fetch", return_value=fetched
    ), patch("airqo_etl_utils.schemas.validation.logger") as mock_logger:
        result = fetch_from_adapter(
            network, dates=DATES, device={"device_number": 1}, stations=["TA00001"]
        )
    return result, mock_logger


@pytest.mark.parametrize(
    "network, record",
    [
        (DeviceNetwork.AIRQO, THINGSPEAK_FEED),
        (DeviceNetwork.AIRGRADIENT, AIRGRADIENT_READING),
        (DeviceNetwork.IQAIR, IQAIR_READING),
        (DeviceNetwork.TAHMO, TAHMO_READING),
    ],
)
def test_record_of_a_provider_matches_its_model(network, record):
    """Fails when a record model rejects a record that its provider sends, which writes a warning on every fetch."""
    result, mock_logger = _fetch(network, record)

    mock_logger.warning.assert_not_called()
    assert result.data["records"] == [record]


def test_record_that_differs_from_its_model_stays_in_the_result_with_a_warning():
    """Fails when the check changes or drops a record that differs from its model, or writes no warning about it."""
    feed_without_time = {"entry_id": 30735, "field1": "39.37"}

    result, mock_logger = _fetch(DeviceNetwork.AIRQO, feed_without_time)

    mock_logger.warning.assert_called_once()
    assert result.data["records"] == [feed_without_time]
    assert result.error is None
