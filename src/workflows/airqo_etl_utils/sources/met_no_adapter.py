import logging
from typing import Any, Dict, List, Optional, Tuple

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from .registry import register_adapter
from ..config import configuration
from ..utils import Result

logger = logging.getLogger("airflow.task")

MET_NO = "met_no"


class MetNoAdapter(DataSourceAdapter):
    """Fetch the weather forecast of one place from the MET Norway API.

    ``device`` holds ``latitude`` and ``longitude``.
    """

    # MET Norway asks each client to identify itself with a User-Agent header.
    HEADERS = {"User-Agent": "AirQo-workflows/1.0 (data-engineering@airqo.net)"}

    def __init__(self) -> None:
        self.client = HttpClient(timeout=20)

    def fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]] = None,
        resolution: Any = None,
    ) -> Result:
        try:
            payload = self.client.get_json(
                configuration.MET_NO_BASE_URL,
                params={"lat": device["latitude"], "lon": device["longitude"]},
                headers=self.HEADERS,
            )
        except Exception as e:
            status = getattr(getattr(e, "response", None), "status_code", None)
            logger.warning(
                f"MET Norway: the forecast of latitude {device.get('latitude')} and longitude "
                f"{device.get('longitude')} was not retrieved: {type(e).__name__}, status {status}"
            )
            return Result(data={"records": [], "meta": {}}, error=self.FETCH_FAILED)

        # The forecast entries of the answer decide whether the place has data.
        entries = ((payload or {}).get("properties") or {}).get("timeseries")
        return Result(
            data={"records": payload or [], "meta": {}},
            error=None if entries else self.NO_DATA,
        )


# Self-register with the adapter registry
register_adapter(MET_NO, MetNoAdapter)
