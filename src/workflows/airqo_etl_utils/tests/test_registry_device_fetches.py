from unittest.mock import patch

from airqo_etl_utils.airqo_utils import AirQoDataUtils
from airqo_etl_utils.constants import DeviceNetwork
from airqo_etl_utils.data_api import DataApi
from airqo_etl_utils.tests.test_events_posts import _dag_bag

# One device in the shape that the device registry returns.
DEVICE = {
    "_id": "64f1b2c3d4e5f6a7b8c9d0e1",
    "name": "aq_g5_01",
    "network": "airqo",
    "device_number": 1575539,
    "latitude": 0.3476,
    "longitude": 32.5825,
    "isActive": True,
}


def test_devices_task_returns_the_devices_of_the_registry():
    """Fails when the task that feeds the devices topic requests the devices with a filter or returns other records than the registry gives."""
    extract = (
        _dag_bag("airqo_kafka_workflows.py")
        .dags["AirQo-devices-to-kafka-pipeline"]
        .get_task("extract_devices")
        .python_callable
    )

    with patch.object(DataApi, "get_devices", return_value=[DEVICE]) as get_devices:
        devices = extract()

    get_devices.assert_called_once_with()
    assert devices == [DEVICE]


def test_offline_devices_are_requested_with_their_filter():
    """Fails when the fetch of the offline devices changes its filter or returns other records than the registry gives."""
    with patch.object(DataApi, "get_devices", return_value=[DEVICE]) as get_devices:
        devices = AirQoDataUtils.extract_devices_with_missing_measurements_api()

    get_devices.assert_called_once_with(
        params={
            "device_network": DeviceNetwork.AIRQO,
            "status": "deployed",
            "online_status": "offline",
        }
    )
    assert devices.to_dict("records") == [DEVICE]
