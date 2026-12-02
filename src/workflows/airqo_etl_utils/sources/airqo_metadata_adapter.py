import logging
from typing import Any, Dict, List, Optional, Tuple

from .adapter import DataSourceAdapter
from .registry import get_adapter, register_adapter
from ..constants import DeviceNetwork, MetaDataType
from ..data_api import DataApi
from ..utils import Result

logger = logging.getLogger("airflow.task")

AIRQO_METADATA = "airqo_metadata"


class AirQoMetadataAdapter(DataSourceAdapter):
    """Fetch devices, sites, grids, cohorts or AirQlouds from the AirQo device registry.

    ``device`` holds ``kind`` (a ``MetaDataType``) and, for grids, cohorts and AirQlouds, an optional ``network``.
    """

    def __init__(self) -> None:
        self.api = DataApi()

    def fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]] = None,
        resolution: Any = None,
    ) -> Result:
        kind = device.get("kind")
        network = device.get("network")

        try:
            if kind == MetaDataType.DEVICES:
                records = self.api.get_devices()
            elif kind == MetaDataType.SITES:
                records = self.api.get_sites()
            elif kind == MetaDataType.GRIDS:
                records = self.api.get_grids(network=network)
            elif kind == MetaDataType.COHORTS:
                records = self.api.get_cohorts(network=network)
            elif kind == MetaDataType.AIRQLOUDS:
                records = self.api.get_airqlouds(network=network)
            else:
                raise ValueError(f"Unsupported metadata kind: {kind!r}")
        except Exception as e:
            logger.exception(f"The registry {kind} were not retrieved. {e}")
            return Result(data={"records": [], "meta": {}}, error=self.FETCH_FAILED)

        return Result(
            data={"records": records, "meta": {}},
            error=None if records else self.NO_DATA,
        )


def fetch_registry_metadata(
    kind: MetaDataType, network: Optional[DeviceNetwork] = None
) -> List[Dict[str, Any]]:
    """Return the registry records of one kind, and raise when the registry call failed."""
    result = get_adapter(AIRQO_METADATA).fetch({"kind": kind, "network": network})
    if result.error == DataSourceAdapter.FETCH_FAILED:
        raise RuntimeError(f"The registry {kind} were not retrieved.")
    return result.data["records"]


# Self-register with the adapter registry
register_adapter(AIRQO_METADATA, AirQoMetadataAdapter)
