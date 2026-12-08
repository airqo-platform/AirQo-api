import logging
from typing import Any, Optional, Type

import pandas as pd

from .adapter import DestinationAdapter
from ..message_broker_utils import MessageBrokerUtils
from ..schemas import RecordModel, validate_records
from ..schemas.validation import SAMPLE_SIZE
from ..utils import Result

logger = logging.getLogger("airflow.task")

KAFKA = "kafka"


class KafkaDestination(DestinationAdapter):
    """Publish a table of pipeline data to a Kafka topic."""

    def send(
        self,
        data: pd.DataFrame,
        target: str,
        record_model: Optional[Type[RecordModel]] = None,
        **kwargs: Any,
    ) -> Result:
        """Publish ``data`` to the Kafka topic ``target`` and report the number of ``rows``.

        ``column_key`` names the column whose value is the key of each message, and ``record_model`` names the shape that the first rows are compared with.
        A failed flush raises, so that the task of the caller fails.
        """
        self._check_records(data, record_model, target)
        MessageBrokerUtils().publish_to_topic(topic=target, data=data, **kwargs)
        return Result(data={"rows": len(data), "target": target}, error=None)

    @staticmethod
    def _check_records(
        data: pd.DataFrame, record_model: Optional[Type[RecordModel]], target: str
    ) -> None:
        """Compare the first rows with the record model as the consumer receives them, with an empty value left out, and only write to the log."""
        try:
            records = [
                {name: value for name, value in row.items() if pd.notna(value)}
                for row in data.head(SAMPLE_SIZE).to_dict("records")
            ]
            validate_records(records, record_model, source=target)
        except Exception as ex:
            # A failed check leaves the publish as it is.
            logger.warning(
                f"The record check for {target} did not run: {type(ex).__name__}"
            )


# Self-register with the destination registry
from .registry import register_destination  # noqa: E402

register_destination(KAFKA, KafkaDestination)
