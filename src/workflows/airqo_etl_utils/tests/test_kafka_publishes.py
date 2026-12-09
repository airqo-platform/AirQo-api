import json
import sys
from unittest.mock import MagicMock, patch

import numpy as np
import pandas as pd
import pytest
from airflow.sdk.exceptions import AirflowFailException

from airqo_etl_utils.airqo_utils import AirQoDataUtils
from airqo_etl_utils.config import configuration
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.message_broker_utils import MessageBrokerUtils
from airqo_etl_utils.tests.test_events_posts import _dag_bag

RAW_TOPIC = "raw-measurements-topic"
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


def _report_deliveries(stand_in) -> None:
    """Make the stand-in refuse the produce calls whose position is in ``refused``, and report at each flush the calls in ``lost`` as timed out and every other accepted call as delivered."""
    stand_in.refused = set()
    stand_in.lost = set()
    reported = []

    def produce(**kwargs):
        if stand_in.produce.call_count - 1 in stand_in.refused:
            raise BufferError("the queue is full")

    def flush():
        calls = stand_in.produce.call_args_list
        for position in range(len(reported), len(calls)):
            reported.append(position)
            if position in stand_in.refused:
                continue
            # The client gives an error object and the message for a lost message, and no error for a delivered one.
            error = MagicMock() if position in stand_in.lost else None
            calls[position].kwargs["on_delivery"](error, MagicMock())

    stand_in.produce.side_effect = produce
    stand_in.flush.side_effect = flush


@pytest.fixture
def producer():
    """Give the Kafka producer as a stand-in that reports each message as delivered, with each topic setting under its own name and the preparation steps returning the measurements."""
    stand_in = MagicMock()
    _report_deliveries(stand_in)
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


@pytest.mark.parametrize("device_name", [None, ""])
def test_measurement_that_differs_from_the_record_model_is_logged_and_published(
    producer, caplog, device_name
):
    """Fails when the record check stays silent for a measurement without a device name or with an empty one, or when the check stops the publish."""
    prepared = _measurements()
    prepared["device_name"] = [device_name, "aq_g5_02"]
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


def _realtime_publish():
    return _task(
        "airqo_measurements.py",
        "AirQo-Realtime-Low-Cost-Measurements",
        "send_hourly_measurements_to_message_broker",
    )


def _two_hours() -> pd.DataFrame:
    """Give the measurements of one device for two hours in the shape that the preparation for the message broker returns."""
    return pd.DataFrame(
        {
            "device_name": ["aq_g5_01", "aq_g5_01"],
            "site_id": ["site_01", "site_01"],
            "timestamp": ["2026-07-01T00:00:00Z", "2026-07-01T01:00:00Z"],
            "pm2_5": [12.5, 14.0],
        }
    )


def _hours_sent(producer) -> list:
    """Give, for each message that reached the producer, the hours of the measurements that it carries."""
    return [
        sorted({row["timestamp"] for row in json.loads(call.kwargs["value"])["data"]})
        for call in producer.produce.call_args_list
    ]


@pytest.mark.parametrize(
    "dag_file, dag_id, task_id",
    [
        (
            "airqo_measurements.py",
            "AirQo-Realtime-Low-Cost-Measurements",
            "send_hourly_measurements_to_message_broker",
        ),
        ("airnow.py", "Airnow-Realtime-Bam-Data", "send_to_message_broker"),
    ],
)
def test_undelivered_hour_is_sent_again_alone_and_the_task_succeeds(
    producer, dag_file, dag_id, task_id
):
    """Fails when the measurements of two hours share one message, when a resend repeats an hour that the broker confirmed, or when the task fails although the resend delivered the lost hour."""
    producer.prepare.return_value = _two_hours()
    producer.lost = {0}

    _task(dag_file, dag_id, task_id)(_measurements())

    assert _hours_sent(producer) == [
        ["2026-07-01T00:00:00Z"],
        ["2026-07-01T01:00:00Z"],
        ["2026-07-01T00:00:00Z"],
    ]


def test_refused_hour_is_sent_again_and_the_later_hour_still_goes_out(producer):
    """Fails when a message that the producer refuses stops the messages after it, so that a later hour is lost while the task succeeds."""
    producer.prepare.return_value = _two_hours()
    producer.refused = {0}

    _realtime_publish()(_measurements())

    assert _hours_sent(producer) == [
        ["2026-07-01T00:00:00Z"],
        ["2026-07-01T01:00:00Z"],
        ["2026-07-01T00:00:00Z"],
    ]


def test_hour_above_the_size_limit_goes_out_as_several_messages(producer):
    """Fails when the measurements of one hour that exceed the size limit of a message go out as one message."""
    one_hour = _two_hours()
    one_hour["timestamp"] = "2026-07-01T00:00:00Z"
    producer.prepare.return_value = one_hour
    row_size = sys.getsizeof(json.dumps(one_hour.to_dict("records")[0]))

    with patch.object(MessageBrokerUtils, "MAX_MESSAGE_SIZE", row_size):
        _realtime_publish()(_measurements())

    assert [
        len(json.loads(call.kwargs["value"])["data"])
        for call in producer.produce.call_args_list
    ] == [1, 1]


def _raw_publish():
    return _task(
        "airqo_measurements.py",
        "AirQo-Raw-Data-Low-Cost-Measurements",
        "send_raw_measurements_to_message_broker",
    )


def _cleaned_raw_readings() -> pd.DataFrame:
    """Give the cleaned raw readings of two devices at one site, two of them from the first device, with the columns that the raw measurements table holds."""
    return pd.DataFrame(
        {
            "network": ["airqo"] * 3,
            "timestamp": pd.to_datetime(
                [
                    "2026-07-01T10:22:15Z",
                    "2026-07-01T10:24:40Z",
                    "2026-07-01T10:25:15Z",
                ]
            ),
            "site_id": ["64f1b2c3d4e5f6a7b8c9d0e1"] * 3,
            "device_id": ["aq_g5_01", "aq_g5_02", "aq_g5_01"],
            "pm2_5": [12.5, 9.1, 13.0],
        }
    )


SITES = pd.DataFrame({"id": ["64f1b2c3d4e5f6a7b8c9d0e1"], "name": ["Makerere"]})


def test_raw_readings_go_out_with_the_site_name_and_one_message_for_each_device(
    producer, caplog
):
    """Fails when the raw data workflow publishes to another topic, puts the readings of two devices in one message, sends another message body than the reading with the raw frequency, the device name and the site name, or prepares a reading that the record check reports."""
    with patch.object(configuration, "RAW_MEASUREMENTS_TOPIC", RAW_TOPIC), patch.object(
        DataUtils, "get_sites", return_value=SITES
    ), caplog.at_level("WARNING", logger="airflow.task"):
        _raw_publish()(_cleaned_raw_readings())

    assert caplog.records == []
    assert _messages(producer) == [
        (
            RAW_TOPIC,
            None,
            {
                "schema_version": 1,
                "data": [
                    {
                        "network": "airqo",
                        "timestamp": time,
                        "device_name": device,
                        "pm2_5": pm2_5,
                        "frequency": "raw",
                        "site_name": "Makerere",
                    }
                    for time, pm2_5 in readings
                ],
            },
            False,
        )
        for device, readings in [
            (
                "aq_g5_01",
                [("2026-07-01T10:22:15Z", 12.5), ("2026-07-01T10:25:15Z", 13.0)],
            ),
            ("aq_g5_02", [("2026-07-01T10:24:40Z", 9.1)]),
        ]
    ]


def test_raw_publish_sends_nothing_when_the_cleaning_removed_every_reading(producer):
    """Fails when the raw data workflow fails or publishes for a 10-minute slot whose readings the cleaning step removed."""
    with patch.object(configuration, "RAW_MEASUREMENTS_TOPIC", RAW_TOPIC), patch.object(
        DataUtils, "get_sites", return_value=SITES
    ) as get_sites:
        _raw_publish()(_cleaned_raw_readings().iloc[0:0])

    get_sites.assert_not_called()
    producer.produce.assert_not_called()


def test_raw_publish_without_its_topic_setting_fails_before_a_message_goes_out(
    producer,
):
    """Fails when the raw data workflow hands readings to the producer although the setting of the raw topic is empty."""
    with patch.object(configuration, "RAW_MEASUREMENTS_TOPIC", None), pytest.raises(
        AirflowFailException
    ):
        _raw_publish()(_cleaned_raw_readings())

    producer.produce.assert_not_called()


@pytest.mark.parametrize("prepared", [None, pd.DataFrame()])
def test_publish_fails_its_task_when_the_preparation_gives_no_rows(producer, prepared):
    """Fails when a failed preparation ends the publish task as a success or with another kind of error."""
    producer.prepare.return_value = prepared

    with pytest.raises(AirflowFailException):
        _realtime_publish()(_measurements())

    producer.produce.assert_not_called()


def test_message_that_stays_undelivered_fails_the_task_after_the_resends(producer):
    """Fails when a task ends as a success or stays open for a task retry although the producer refused a message in every attempt, or when the publisher gives up before its resends."""
    producer.refused = range(3)

    with pytest.raises(AirflowFailException):
        _realtime_publish()(_measurements())

    assert producer.produce.call_count == 3
