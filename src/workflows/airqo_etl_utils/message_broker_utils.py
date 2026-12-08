import json
import logging
import sys

import numpy as np
import pandas as pd
from airflow.sdk.exceptions import AirflowFailException
from confluent_kafka import Producer, Consumer, TopicPartition

from .config import configuration

from typing import Any, Dict, Generator, Optional, List, Tuple

logger = logging.getLogger("airflow.task")


class MessageBrokerUtils:
    """
    A utility class for interacting with a Kafka message broker, including publishing data to
    a topic and consuming messages from a topic. This class is designed for data ingestion
    and retrieval using Kafka as a transport layer.
    """

    MAX_MESSAGE_SIZE = 1 * 1024 * 1024
    # The number names the format of a message that carries a list of records.
    MESSAGE_SCHEMA_VERSION = 1
    # The send rounds of one publish fit inside the 10-minute schedule of the raw data workflow.
    RESEND_ATTEMPTS = 2
    MESSAGE_TIMEOUT_MS = 120000

    def __init__(self):
        """
        Initialize the MessageBrokerUtils class with configuration settings.
        """
        self.__partitions = configuration.TOPIC_PARTITIONS
        self.__bootstrap_servers = configuration.BOOTSTRAP_SERVERS
        # Initialize partition loads. Should only be used if you know the partions available.
        # Note: This should be updated in case the number of partions used changes.
        self.partition_loads = {int(p): 0 for p in self.__partitions}
        self.config = {
            "bootstrap.servers": self.__bootstrap_servers,
            "metadata.max.age.ms": 60000,
        }

    def __get_least_loaded_partition(self) -> int:
        """Select the least loaded partition."""
        return min(self.partition_loads, key=self.partition_loads.get)

    def _generate_chunks(
        self, dataframe_list: List[dict]
    ) -> Generator[List[dict], None, None]:
        """
        Generator that yields chunks of data that fit within the MAX_MESSAGE_SIZE.

        Args:
            dataframe_list: List of dictionaries representing data records.

        yield:
            Chunked data fitting within 1MB size.
        """
        chunk = []
        size = 0
        for row in dataframe_list:
            row_size = sys.getsizeof(json.dumps(row))
            if size + row_size > self.MAX_MESSAGE_SIZE:
                logger.info(f"Message size: {size}")
                yield chunk
                chunk = []
                size = 0
            chunk.append(row)
            size += row_size

        if chunk:  # yield the last chunk
            yield chunk

    def _keyed_messages(self, rows: List[dict], column_key: str) -> List[Tuple]:
        """Give one message for each row, with the value of ``column_key`` as the key of the message."""
        messages = []
        for row in rows:
            key = row.get(column_key, None)
            if key is None:
                logger.warning(f"No key found for column '{column_key}' in row: {row}")
                continue
            messages.append((key, json.dumps(row, allow_nan=True).encode("utf-8")))
        return messages

    def _grouped_messages(self, rows: List[dict], group_by: Optional[str]) -> List[Tuple]:
        """Give the messages that carry ``rows`` as lists of records, with the rows of one value of ``group_by`` together and each message inside the size limit."""
        groups: Dict[Any, List[dict]] = {}
        for row in rows:
            groups.setdefault(row.get(group_by) if group_by else None, []).append(row)

        messages = []
        for group in groups.values():
            for chunk_data in self._generate_chunks(group):
                message = json.dumps(
                    {
                        "schema_version": self.MESSAGE_SCHEMA_VERSION,
                        "data": chunk_data,
                    }
                ).encode("utf-8")
                messages.append((None, message))
        return messages

    def _send_messages(
        self,
        producer: Producer,
        topic: str,
        messages: List[Tuple],
        auto_partition: bool,
    ) -> List[Tuple]:
        """Send ``messages`` to ``topic``, wait for the broker to confirm them, and return the messages that the producer refused or the broker reported as undelivered."""
        failed: List[Tuple] = []
        for message in messages:
            key, value = message

            def on_delivery(err, msg, message=message):
                if err is not None:
                    failed.append(message)
                    logger.error(f"Message delivery failed: {err}")
                else:
                    logger.info(
                        f"Message delivered to {msg.topic()} [{msg.partition()}] at offset {msg.offset()}"
                    )

            try:
                if auto_partition:
                    producer.produce(
                        topic=topic, key=key, value=value, on_delivery=on_delivery
                    )
                    producer.poll(0)
                else:
                    partition = self.__get_least_loaded_partition()
                    producer.produce(
                        topic=topic,
                        key=key,
                        value=value,
                        partition=partition,
                        on_delivery=on_delivery,
                    )
                    self.partition_loads[partition] += 1
            except Exception as e:
                failed.append(message)
                logger.exception(f"Error while sending message to topic {topic}: {e}")

        producer.flush()
        return failed

    def publish_to_topic(
        self,
        topic: str,
        data: pd.DataFrame,
        column_key: Optional[str] = None,
        auto_partition: Optional[bool] = True,
        group_by: Optional[str] = None,
    ):
        """
        Publishes data to a Kafka topic. If a `column_key` is provided, each row is one message with the
        value of that column as its key, otherwise the rows go out as lists of records without keys.

        Args:
            topic: The Kafka topic to publish data to.
            data: A Pandas DataFrame containing the data to be published.
            column_key: Optional column name to be used as the message key.
            auto_partition: If True, Kafka will automatically select the partition. If False, partitions are selected manually based on load.
            group_by: Optional column name. The rows of one value of this column share a message, and a group above the size limit goes out as several messages.

        Raises:
            AirflowFailException: If a message stays undelivered after the publisher sent it again ``RESEND_ATTEMPTS`` times.
        """
        producer_config = self.config.copy()
        producer_config.update(
            {
                "retries": 5,
                "batch.num.messages": 100,
                "batch.size": 10 * 1024 * 1024,
                "retry.backoff.ms": 1000,
                "debug": "msg",
                "linger.ms": 100,
                "message.timeout.ms": self.MESSAGE_TIMEOUT_MS,
                "message.max.bytes": 2 * 1024 * 1024,
                "request.timeout.ms": self.MESSAGE_TIMEOUT_MS,
            }
        )
        producer = Producer(producer_config)

        logger.info(f"Preparing to publish data to topic: {topic}")
        data.replace(np.nan, None, inplace=True)
        dataframe_list = data.to_dict("records")
        if column_key:
            logger.info(f"Using '{column_key}' as the key for messages")
            messages = self._keyed_messages(dataframe_list, column_key)
        else:
            logger.info("No key provided, publishing the rows as lists of records")
            messages = self._grouped_messages(dataframe_list, group_by)
        logger.info(f"{len(messages)} messages hold {len(dataframe_list)} rows.")

        # A resend carries only the undelivered messages, so a lost message repeats the fewest records.
        undelivered = self._send_messages(producer, topic, messages, auto_partition)
        for _ in range(self.RESEND_ATTEMPTS):
            if not undelivered:
                break
            logger.warning(
                f"Sending {len(undelivered)} undelivered messages to topic {topic} again."
            )
            undelivered = self._send_messages(
                producer, topic, undelivered, auto_partition
            )

        # A lost message fails the task at once, because a task retry sends the confirmed messages again.
        if undelivered:
            raise AirflowFailException(
                f"{len(undelivered)} messages were not delivered to topic {topic}."
            )

    def consume_from_topic(
        self,
        topic: str,
        group_id: str,
        auto_offset_reset: Optional[str] = "latest",
        max_messages: Optional[int] = None,
        auto_commit: bool = True,
        offset: Optional[int] = None,
        wait_time_sec: int = 40,
        streaming: bool = False,
    ) -> Any:
        """
        Consume messages from a Kafka topic and return them.

        Args:
            topic: The Kafka topic to consume from.
            group_id: The consumer group ID.
            auto_offset_reset: Determines where to start reading when there's no valid offset. Default is 'latest'.
            max_messages: Limit on the number of messages to consume. If None, consume all available messages.
            auto_commit: Whether to auto-commit offsets.
            offset: Start consuming from a specific offset if provided.
            wait_time_sec: How long to wait for messages (useful for one-time data requests).
            streaming: If True, run as a continuous streaming job.

        Return:
            A generator that yields consumed messages from the topic.
        """

        consumer_config = self.config.copy()
        consumer_config.update(
            {
                "group.id": group_id,
                "auto.offset.reset": auto_offset_reset,
                "enable.auto.commit": "true" if auto_commit else "false",
                "fetch.message.max.bytes": 2 * 1024 * 1024,
                "api.version.request.timeout.ms": 15000,
                "socket.timeout.ms": 30000,
            }
        )
        consumer = Consumer(consumer_config)
        consumer.subscribe([topic])

        assigned = False
        while not assigned and wait_time_sec > 0:
            logger.info("Waiting for partition assignment...")
            msg = consumer.poll(timeout=1.0)
            if msg is not None and msg.error() is None:
                assigned = True
            wait_time_sec -= 1
        if offset is not None:
            logger.info(f"Seeking to offset {offset} for all partitions...")
            partitions = [
                TopicPartition(topic, p.partition, p.offset)
                for p in consumer.assignment()
            ]
            consumer.assign(partitions)
        message_count = 0
        try:
            while streaming or (message_count < max_messages if max_messages else True):
                msg = consumer.poll(timeout=1.0)
                if msg is None:
                    logger.info("No messages in this poll.")
                    if not streaming:
                        break
                    continue

                if msg.error():
                    logger.exception(f"Consumer error: {msg.error()}")
                    continue
                msg_value = msg.value().decode("utf-8")
                yield {
                    "key": msg.key().decode("utf-8"),
                    "value": msg_value,
                } if msg.key() else {"value": msg_value}
                message_count += 1

        except Exception as e:
            logger.exception(f"Error while consuming messages from topic {topic}: {e}")

        finally:
            consumer.close()
            logger.info(
                f"Closed consumer. No more messages to consume from topic: {topic}"
            )
