"""Destination adapter registry.

Adapters self-register by calling ``register_destination`` at the bottom of
their module, as the data-source adapters do in ``sources/registry.py``.
"""
from typing import Any, Dict, Optional, Type

from ..utils import Result

from .adapter import DestinationAdapter

_DESTINATION_REGISTRY: Dict[str, Type[DestinationAdapter]] = {}


def register_destination(name: str, adapter_cls: Type[DestinationAdapter]) -> None:
    """Register an adapter class under a destination name."""
    _DESTINATION_REGISTRY[name] = adapter_cls


def get_destination(name: str) -> Optional[DestinationAdapter]:
    """Return a fresh adapter instance for ``name``, or ``None`` when the name has no registered adapter."""
    cls = _DESTINATION_REGISTRY.get(name)
    if cls is None:
        return None
    return cls()


def send_to_destination(name: str, data: Any, target: str, **kwargs: Any) -> Result:
    """Send ``data`` to ``target`` through the adapter that is registered for ``name``.

    Raises:
        ValueError: If no adapter is registered for ``name``.
    """
    adapter = get_destination(name)
    if adapter is None:
        raise ValueError(f"No destination adapter available for: {name}")
    return adapter.send(data, target, **kwargs)
