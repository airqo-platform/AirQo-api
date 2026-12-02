"""Data-source adapter registry.

Adapters self-register by calling ``register_adapter`` (typically at the
bottom of their module).  ``get_adapter`` instantiates the adapter class
registered for a :class:`DeviceNetwork` key.  This avoids a hardcoded
``match`` statement that must be edited every time a new data source is added.

Adding a new adapter
--------------------
1. Create ``my_adapter.py`` implementing :class:`DataSourceAdapter`.
2. At module level call::

       from .registry import register_adapter
       register_adapter(DeviceNetwork.MY_NETWORK, MyAdapter)

3. Import the module from ``__init__.py`` so registration runs at package load.
"""
from typing import Optional, Tuple, Type, List, Dict, Any

from ..constants import DeviceNetwork
from ..utils import Result

from .adapter import DataSourceAdapter


# ---------------------------------------------------------------------------
# Registry internals
# ---------------------------------------------------------------------------

_ADAPTER_REGISTRY: Dict[str, Type[DataSourceAdapter]] = {}


def register_adapter(
    network: DeviceNetwork | str,
    adapter_cls: Type[DataSourceAdapter],
) -> None:
    """Register an adapter class for a network.

    Args:
        network: Network enum value or its string representation.
        adapter_cls: The adapter *class* (not an instance).  ``get_adapter``
            will call this with no arguments to create a fresh instance.
    """
    key = network.str if hasattr(network, "str") else str(network)
    _ADAPTER_REGISTRY[key] = adapter_cls


def get_adapter(network: DeviceNetwork | str) -> Optional[DataSourceAdapter]:
    """Return a fresh adapter instance for *network*, or ``None`` if unsupported.

    Args:
        network (DeviceNetwork | str): Network enum value or its string representation.

    Returns:
        Optional[DataSourceAdapter]: A new adapter instance, or ``None`` when the
        network has no registered adapter.
    """
    key = network.str if hasattr(network, "str") else str(network)
    cls = _ADAPTER_REGISTRY.get(key)
    if cls is None:
        return None
    return cls()


def list_adapters() -> Dict[str, Type[DataSourceAdapter]]:
    """Return a snapshot of all registered adapter classes (useful for debugging)."""
    return dict(_ADAPTER_REGISTRY)


def fetch_from_adapter(
    network: DeviceNetwork | str,
    dates: Optional[List[Tuple[str, str]]] = None,
    resolution: Any = None,
    device: Optional[Dict[str, Any]] = None,
    site: Optional[Dict[str, Any]] = None,
    stations: Optional[List[str]] = None,
) -> Result:
    """Resolve the correct adapter for ``network`` and delegate the fetch call.

    Different adapters are scoped to different entity types.  This function
    accepts all three entity types as explicit keyword arguments and composes
    the right input for each adapter so callers do not need to know internal
    adapter conventions.

    Entity mapping per network
    --------------------------
    * **AirQo / ThingSpeak** — ``device`` dict with ``device_number`` + ``key``.
    * **IQAir** — ``device`` dict with ``api_code`` + ``serial_number``.
    * **AirGradient** — ``device`` dict with ``api_code`` + ``serial_number``.
    * **TAHMO** — ``stations`` list (e.g. ``["TA00001", "TA00002"]``) extracted
      from a site's ``weather_stations`` attribute.  Falls back to
      ``site["weather_stations"]`` when ``stations`` is not supplied directly.
    * **AirNow (METONE)** — bbox-scoped; no device needed. Pass an empty dict or omit.
    * **AirBeam** — ``device`` dict with optional ``"usernames"`` key (comma-separated).
      Falls back to ``configuration.AIR_BEAM_USERNAMES`` when absent.
    * **OpenWeather** — ``site`` dict carrying ``latitude`` / ``longitude``
      (or ``site_coordinates`` tuple).  Falls back to ``device`` when ``site``
      is absent.
    * **NOMADS / other** — no entity required; pass nothing.

    Args:
        network (DeviceNetwork | str): Target provider network.
        dates (Optional[List[Tuple[str, str]]]): List of ``(start_iso, end_iso)``
            tuples defining the time windows to fetch.  May be ``None`` for
            adapters that do not use date ranges (e.g. OpenWeather, Nomads).
        resolution (Any): Provider-specific resolution hint (e.g. ``"hourly"``).
            Pass ``None`` when not applicable.
        device (Optional[Dict[str, Any]]): Device metadata dict.  Required for
            device-scoped adapters (AirQo, IQAir, AirGradient, AirBeam).
            Ignored for bbox-scoped adapters (AirNow/METONE).
        site (Optional[Dict[str, Any]]): Site metadata dict.  Used by
            site-scoped adapters (OpenWeather) and as a fallback source of
            ``weather_stations`` for TAHMO.
        stations (Optional[List[str]]): Explicit list of TAHMO station codes.
            Takes precedence over ``site["weather_stations"]`` when provided.

    Returns:
        Result: Canonical ``Result`` object whose ``data`` is a dict with
        ``"records"`` (list) and ``"meta"`` (dict) keys.  ``error`` is ``None``
        on success or an error message string on failure.

    Raises:
        ValueError: If no adapter is registered for ``network``.
    """
    # TODO: Consider using generics for types.
    adapter = get_adapter(network)
    if adapter is None:
        raise ValueError(f"No adapter available for network: {network}")

    # Build the first-arg entity dict each adapter's fetch() expects.
    if network == DeviceNetwork.TAHMO:
        # TAHMO is site/station-scoped: resolve station codes from explicit
        # `stations` arg first, then fall back to site's weather_stations list.
        resolved_stations = stations or [
            ws.get("station_code")
            for ws in (site or {}).get("weather_stations", [])
            if ws.get("station_code")
        ]
        entity: Dict[str, Any] = {"stations": resolved_stations}
    elif network == DeviceNetwork.METONE:
        # AirNow is bbox-scoped; no device entity needed.
        entity = {}
    elif network == DeviceNetwork.AIRBEAM:
        # AirBeam is user-scoped; device dict may carry explicit usernames.
        entity = device or {}
    elif network in (
        DeviceNetwork.AIRQO,
        DeviceNetwork.IQAIR,
        DeviceNetwork.AIRGRADIENT,
    ):
        # Device-scoped adapters receive the device dict directly.
        entity = device or {}
    else:
        # Site-scoped adapters (OpenWeather) prefer `site`; Nomads ignores all.
        entity = site or device or {}

    try:
        return adapter.fetch(entity, dates, resolution)
    except Exception as ex:
        return Result(data=None, error=str(ex))
