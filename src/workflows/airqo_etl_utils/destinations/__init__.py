"""Destination adapters: uniform ``send(data, target)`` access to the systems that receive pipeline data.

Usage::

    from airqo_etl_utils.destinations import AIRQO_API, send_to_destination

    send_to_destination(AIRQO_API, measurements, target="devices/events")

Adding a new destination
------------------------
1. Create ``destinations/my_destination.py`` implementing :class:`DestinationAdapter`.
2. At module level call ``register_destination("my_destination", MyDestination)``.
3. Import the module here so registration runs at package load time.
"""

from .adapter import DestinationAdapter
from .registry import get_destination, register_destination, send_to_destination

# Import adapter modules to trigger self-registration.
from .airqo_api_destination import AIRQO_API, EVENTS_ENDPOINT
from .bigquery_destination import BIGQUERY, OVERWRITE, RELOAD
from .kafka_destination import KAFKA

__all__ = [
    "AIRQO_API",
    "BIGQUERY",
    "EVENTS_ENDPOINT",
    "KAFKA",
    "OVERWRITE",
    "RELOAD",
    "DestinationAdapter",
    "get_destination",
    "register_destination",
    "send_to_destination",
]
