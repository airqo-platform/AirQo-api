import json
from unittest.mock import MagicMock, patch

import numpy as np
import pandas as pd
import pytest

from airqo_etl_utils.airqo_utils import AirQoDataUtils
from airqo_etl_utils.config import configuration
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.tests.test_events_posts import _dag_bag

HOURLY_TOPIC = "hourly-measurements-topic"
AVERAGED_TOPIC = "averaged-hourly-measurements-topic"
DEVICES_TOPIC = "devices-topic"

# Each row names a task that publishes measurements, the topic that it publishes to, and whether it keeps only the latest measurements first.
MEASUREMENT_TASKS = [
    ("airqo_measurements.py", "AirQo-Historical-Hourly-Measurements", "send_hourly_measurements_to_message_broker", HOURLY_TOPIC, False),
    ("airqo_measurements.py", "AirQo-Realtime-Low-Cost-Measurements", "send_hourly_measurements_to_message_broker", HOURLY_TOPIC, False),
    ("airqo_measurements.py", "AirQo-Realtime-Low-Cost-Measurements", "update_latest_data_topic", AVERAGED_TOPIC, True),
    ("airqo_bam_measurements.py", "AirQo-Realtime-Bam-Measurements", "update_latest_data_topic", AVERAGED_TOPIC, True),
    ("airnow.py", "Airnow-Historical-Bam-Data", "send_to_message_broker", HOURLY_TOPIC, False),
    ("airnow.py", "Airnow-Realtime-Bam-Data", "send_to_message_broker", HOURLY_TOPIC, False),
]


def _measurements() -> pd.DataFrame:
    """Give two hourly measurements in the shape that the preparation for the message broker returns, one of them with an empty value."""
    return pd.DataFrame(
        {
            "device_name": ["aq_g5_01", "aq_g5_02"],
            "site_id": ["site_01", "site_02"],
            "timestamp": ["2026-07-01T00:00:00Z", "2026-07-01T00:00:00Z"],
            "pm2_5": [12.5, np.nan],
        }
    )


def _devices() -> pd.DataFrame:
    return pd.DataFrame(
        {
            "device_name": ["aq_g5_01", "aq_g5_02"],
            "device_number": [1575539, 1575540],
            "network": ["airqo", "airqo"],
        }
    )


def _task(dag_file: str, dag_id: str, task_id: str):
    return _dag_bag(dag_file).dags[dag_id].get_task(task_id).python_callable


@pytest.fixture
def producer():
    """Give the Kafka producer as a stand-in, with each topic setting under its own name and the preparation steps returning the measurements."""
    stand_in = MagicMock()
    with patch(
        "airqo_etl_utils.message_broker_utils.Producer", return_value=stand_in
    ), patch.object(
        configuration, "HOURLY_MEASUREMENTS_TOPIC", HOURLY_TOPIC
    ), patch.object(
        configuration, "AVERAGED_HOURLY_MEASUREMENTS_TOPIC", AVERAGED_TOPIC
    ), patch.object(
        configuration, "DEVICES_TOPIC", DEVICES_TOPIC
    ), patch.object(
        DataUtils, "process_data_for_message_broker", return_value=_measurements()
    ) as prepare, patch.object(
        AirQoDataUtils, "process_latest_data", return_value=_measurements()
    ) as latest:
        stand_in.prepare = prepare
        stand_in.latest = latest
        yield stand_in


def _messages(producer) -> list:
    return [
        (
            call.kwargs["topic"],
            call.kwargs["key"],
            json.loads(call.kwargs["value"]),
            "partition" in call.kwargs,
        )
        for call in producer.produce.call_args_list
    ]


@pytest.mark.parametrize(
    "dag_file, dag_id, task_id, topic, keeps_latest", MEASUREMENT_TASKS
)
def test_task_publishes_its_measurements_to_its_topic(
    producer, dag_file, dag_id, task_id, topic, keeps_latest
):
    """Fails when a task that publishes measurements leaves out a preparation step, or sends them to another topic, with a key, with a partition, in another message body, or ends before the flush."""
    received = pd.DataFrame({"device_id": ["aq_g5_01"]})

    _task(dag_file, dag_id, task_id)(received)

    if keeps_latest:
        assert producer.latest.call_args.kwargs["data"] is received
        prepared_from = producer.latest.return_value
    else:
        prepared_from = received
    assert producer.prepare.call_args.kwargs["data"] is prepared_from

    assert _messages(producer) == [
        (
            topic,
            None,
            {
                "schema_version": 1,
                "data": [
                    {
                        "device_name": "aq_g5_01",
                        "site_id": "site_01",
                        "timestamp": "2026-07-01T00:00:00Z",
                        "pm2_5": 12.5,
                    },
                    {
                        "device_name": "aq_g5_02",
                        "site_id": "site_02",
                        "timestamp": "2026-07-01T00:00:00Z",
                        "pm2_5": None,
                    },
                ]
            },
            False,
        )
    ]
    producer.flush.assert_called_once_with()


def test_devices_task_publishes_one_message_for_each_device_with_its_name_as_the_key(
    producer,
):
    """Fails when the devices task sends its devices to another topic, groups them into one message, or uses another key than the device name."""
    send = _task(
        "airqo_kafka_workflows.py",
        "AirQo-devices-to-kafka-pipeline",
        "send_device_data_to_broker",
    )

    send(_devices())

    assert _messages(producer) == [
        (
            DEVICES_TOPIC,
            name,
            {"device_name": name, "device_number": number, "network": "airqo"},
            False,
        )
        for name, number in [("aq_g5_01", 1575539), ("aq_g5_02", 1575540)]
    ]
    producer.flush.assert_called_once_with()


def test_devices_task_publishes_nothing_for_a_run_without_devices(producer):
    """Fails when the devices task publishes a message or fails for a run without devices."""
    send = _task(
        "airqo_kafka_workflows.py",
        "AirQo-devices-to-kafka-pipeline",
        "send_device_data_to_broker",
    )

    send(_devices().iloc[0:0])

    producer.produce.assert_not_called()


def test_measurement_that_differs_from_the_record_model_is_logged_and_published(
    producer, caplog
):
    """Fails when the record check stays silent for a measurement without a device name, or when the check stops the publish."""
    prepared = _measurements()
    prepared["device_name"] = [None, "aq_g5_02"]
    send = _task(
        "airqo_measurements.py",
        "AirQo-Realtime-Low-Cost-Measurements",
        "send_hourly_measurements_to_message_broker",
    )

    with patch.object(
        DataUtils, "process_data_for_message_broker", return_value=prepared
    ), caplog.at_level("WARNING", logger="airflow.task"):
        send(_measurements())

    assert [record.module for record in caplog.records] == ["validation"]
    assert len(producer.produce.call_args_list) == 1


def test_failed_message_leaves_the_task_as_a_success(producer):
    """Fails when an error on one message fails the task or stops the flush of the other messages."""
    producer.produce.side_effect = BufferError("the queue is full")
    send = _task(
        "airqo_measurements.py",
        "AirQo-Realtime-Low-Cost-Measurements",
        "send_hourly_measurements_to_message_broker",
    )

    send(_measurements())

    producer.flush.assert_called_once_with()
