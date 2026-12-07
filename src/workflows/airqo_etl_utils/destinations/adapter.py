from abc import ABC, abstractmethod
from typing import Any

from ..utils import Result


class DestinationAdapter(ABC):
    """Base class of the destination adapters, which send pipeline data to one target system."""

    @abstractmethod
    def send(self, data: Any, target: str, **kwargs: Any) -> Result:
        """Send ``data`` to ``target`` and return a ``Result`` whose ``error`` is ``None`` when the destination accepted every write.

        ``target`` names the place inside the destination, such as an API endpoint.
        """
        raise NotImplementedError()
