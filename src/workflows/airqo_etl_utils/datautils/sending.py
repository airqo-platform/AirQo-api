from typing import Any, Optional

import pandas as pd
from airflow.sdk.exceptions import AirflowFailException

from ..constants import DataType, DeviceCategory, DeviceNetwork, Frequency
from ..destinations import (
    AIRQO_API,
    BIGQUERY,
    EVENTS_ENDPOINT,
    KAFKA,
    send_to_destination,
)
from ..schemas import PublishedMeasurement


class _SendingMixin:
    def send_to_bigquery(
        data: pd.DataFrame,
        datatype: DataType,
        device_category: DeviceCategory,
        frequency: Frequency,
        device_network: Optional[DeviceNetwork] = None,
        extra_type: Optional[Any] = None,
        skip_empty: bool = False,
    ) -> None:
        """Format ``data`` for the BigQuery table of its kind of data and append it to that table.

        With ``skip_empty``, a table of data without rows ends the function before the formatting.
        """
        if skip_empty and data.empty:
            return
        data, table = DataUtils.format_data_for_bigquery(
            data,
            datatype,
            device_category,
            frequency,
            device_network=device_network,
            extra_type=extra_type,
        )
        send_to_destination(BIGQUERY, data, target=table)

    def send_to_api(
        data: pd.DataFrame,
        frequency: Frequency = Frequency.HOURLY,
        skip_empty: bool = False,
    ) -> None:
        """Format ``data`` as events and send them to the events endpoint of the AirQo API.

        With ``skip_empty``, a table of data without rows ends the function before the formatting.
        """
        if skip_empty and data.empty:
            return
        data = DataUtils.process_data_for_api(data, frequency=frequency)
        send_to_destination(AIRQO_API, data, target=EVENTS_ENDPOINT)

    def send_to_api_on_request(
        data: pd.DataFrame, frequency: Frequency = Frequency.HOURLY, **kwargs: Any
    ) -> None:
        """Send ``data`` to the AirQo API when the run sets the parameter ``send_to_api``, which the Airflow context in ``kwargs`` gives."""
        if kwargs.get("params", {}).get("send_to_api"):
            DataUtils.send_to_api(data, frequency=frequency)

    def send_to_message_broker(data: pd.DataFrame, topic: str) -> None:
        """Prepare ``data`` for the message broker and publish it to the Kafka ``topic``.

        Raises:
            AirflowFailException: If the preparation returns no rows.
        """
        data = DataUtils.process_data_for_message_broker(data=data)
        if not isinstance(data, pd.DataFrame) or data.empty:
            raise AirflowFailException(
                "Processing for message broker failed. Please check if kafka is up and running."
            )
        # One message carries the measurements of one hour, so a resend repeats only the hour that the broker lost.
        send_to_destination(
            KAFKA,
            data,
            target=topic,
            record_model=PublishedMeasurement,
            group_by="timestamp",
        )

    def send_raw_to_message_broker(data: pd.DataFrame, topic: str) -> None:
        """Prepare raw readings for the message broker and publish them to the Kafka ``topic``. An empty table ends the function before the preparation.

        Raises:
            AirflowFailException: If ``topic`` is empty.
        """
        if not topic:
            raise AirflowFailException(
                "The setting RAW_MEASUREMENTS_TOPIC holds no topic name."
            )
        if data.empty:
            return
        data = DataUtils.process_raw_data_for_message_broker(data)
        # One message carries the readings of one device, so a resend repeats only the device that the broker lost.
        send_to_destination(
            KAFKA,
            data,
            target=topic,
            record_model=PublishedMeasurement,
            group_by="device_name",
        )

    def send_devices_to_message_broker(devices: pd.DataFrame, topic: str) -> None:
        """Publish each device as one message to the Kafka ``topic``, with the device name as the key. An empty table ends the function before the publish."""
        if not devices.empty:
            send_to_destination(
                KAFKA, devices, target=topic, column_key="device_name"
            )
