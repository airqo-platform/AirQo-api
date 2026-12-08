import logging
from typing import Any, Dict, List, Optional, Tuple

from .adapter import DataSourceAdapter
from ..constants import DeviceNetwork
from .http_client import HttpClient
from ..config import configuration
from ..utils import Result

logger = logging.getLogger("airflow.task")


class OpenWeatherAdapter(DataSourceAdapter):
    """Fetch the current weather of one place from the OpenWeather API.

    ``device`` holds ``latitude`` and ``longitude``, or a ``site_coordinates`` pair.
    """

    def __init__(self) -> None:
        self.http = HttpClient()

    def fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]] = None,
        resolution: Optional[str] = None,
    ) -> Result:
        try:
            lat = (
                device.get("latitude")
                or (device.get("site_coordinates") or (None, None))[0]
            )
            lon = (
                device.get("longitude")
                or (device.get("site_coordinates") or (None, None))[1]
            )

            if lat is None or lon is None:
                return Result(
                    data={"records": [], "meta": {}}, error="Missing coordinates"
                )

            params = {
                "lat": lat,
                "lon": lon,
                "appid": configuration.OPENWEATHER_API_KEY,
                "units": "metric",
            }

            resp = self.http.get_json(configuration.OPENWEATHER_BASE_URL, params=params)
            return Result(data={"records": resp or {}, "meta": {}}, error=None)
        except Exception as e:
            # The message of a failed request can hold the address with its key, so the log line holds the kind of the error only.
            logger.error(
                f"OpenWeather: the weather at {lat}, {lon} was not retrieved: {type(e).__name__}"
            )
            return Result(data={"records": [], "meta": {}}, error=self.FETCH_FAILED)


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.OPENWEATHER, OpenWeatherAdapter)
