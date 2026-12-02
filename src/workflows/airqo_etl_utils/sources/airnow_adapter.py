from datetime import datetime
from typing import Any, Dict, List, Optional

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..config_models import IntegrationConfig
from ..constants import DeviceNetwork
from ..utils.auth import AuthHeaderBuilder


class AirNowAdapter(DataSourceAdapter):
    """Fetch the BAM data of every station inside the configured bounding box from the AirNow API."""

    def __init__(self) -> None:
        self.client = HttpClient()
        self.config = IntegrationConfig.from_mapping(
            configuration.INTEGRATION_DETAILS.get(DeviceNetwork.METONE.str)
        )

    def _fetch_page(
        self,
        device: Dict[str, Any],
        start: str,
        end: str,
        resolution: Any,
        records: List[Dict[str, Any]],
    ) -> Optional[Dict[str, Any]]:
        base_url = self.config.url.rstrip("/")
        endpoint = self.config.endpoints.get("get_data", "aq/data").lstrip("/")
        url = f"{base_url}/{endpoint}"

        start_fmt = datetime.strptime(start, "%Y-%m-%dT%H:%M:%SZ").strftime(
            "%Y-%m-%dT%H:%M"
        )
        end_fmt = datetime.strptime(end, "%Y-%m-%dT%H:%M:%SZ").strftime(
            "%Y-%m-%dT%H:%M"
        )
        params = {
            "startDate": start_fmt,
            "endDate": end_fmt,
            "parameters": self.config.extras.get("parameters", ""),
            "BBOX": self.config.extras.get("boundary_box", ""),
            "format": "application/json",
            "verbose": 1,
            "nowcastonly": 1,
            "includerawconcentrations": 1,
            "dataType": "B",
        }
        _, params = AuthHeaderBuilder.build(
            network=DeviceNetwork.METONE,
            integration=self.config,
            headers={},
            params=params,
        )
        data = self.client.get_json(url, params=params)
        if isinstance(data, list) and data:
            records.extend(data)
        return None


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.METONE, AirNowAdapter)
