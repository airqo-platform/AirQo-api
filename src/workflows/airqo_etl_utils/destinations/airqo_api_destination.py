import concurrent.futures
import logging
from typing import Any, Dict, List

from .adapter import DestinationAdapter
from ..config import configuration
from ..data_api import DataApi
from ..utils import Result

logger = logging.getLogger("airflow.task")

AIRQO_API = "airqo_api"
EVENTS_ENDPOINT = "devices/events"


class AirQoApiDestination(DestinationAdapter):
    """Post measurements to the AirQo API in batches of ``configuration.POST_EVENTS_BODY_SIZE`` records."""

    DELIVERY_FAILED = "Some batches were not delivered"

    def __init__(self) -> None:
        self.api = DataApi()

    def send(
        self,
        data: List[Dict[str, Any]],
        target: str = EVENTS_ENDPOINT,
        **kwargs: Any,
    ) -> Result:
        """Post each batch of ``data`` once to the ``target`` endpoint, and report the batches that were not delivered.

        ``Result.data`` holds the number of ``records``, ``batches`` and ``failed_batches``.
        """
        batch_size = int(configuration.POST_EVENTS_BODY_SIZE)
        batches = [data[i : i + batch_size] for i in range(0, len(data), batch_size)]

        with concurrent.futures.ThreadPoolExecutor(
            max_workers=configuration.MAX_WORKERS
        ) as executor:
            delivered = list(
                executor.map(lambda batch: self._post_batch(batch, target), batches)
            )

        failed_batches = delivered.count(False)
        if failed_batches:
            logger.error(
                f"{failed_batches} of {len(batches)} batches were not delivered to {target}."
            )
        return Result(
            data={
                "records": len(data),
                "batches": len(batches),
                "failed_batches": failed_batches,
            },
            error=self.DELIVERY_FAILED if failed_batches else None,
        )

    def _post_batch(self, batch: List[Dict[str, Any]], target: str) -> bool:
        """Post one batch, write the answer of the API to the log, and return whether the API answered."""
        try:
            response = self.api._request(endpoint=target, method="post", body=batch)
        except Exception as e:
            logger.error(
                f"A batch was not delivered to {target}: {type(e).__name__}"
            )
            return False
        if response is None:
            return False
        logger.info(f"{len(batch)} records sent to {target}: {response}")
        return True


# Self-register with the destination registry
from .registry import register_destination  # noqa: E402

register_destination(AIRQO_API, AirQoApiDestination)
