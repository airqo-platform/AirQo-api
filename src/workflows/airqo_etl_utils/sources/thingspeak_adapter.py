from typing import List, Dict, Tuple, Any, Optional

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..constants import DeviceNetwork
from ..utils import Utils, Result


class ThingSpeakAdapter(DataSourceAdapter):
    """Fetch the feeds of a ThingSpeak channel for one device within date windows.

    ``device`` carries ``device_number`` (the channel id) and ``key`` (the read key, which may be encrypted).

    ThingSpeak returns at most 8000 entries per `feeds.json` request. Each (start, end)
    tuple in `dates` is one request, so a range that holds more than 8000 entries for a
    channel comes back trimmed. Keep each range narrow enough to stay under that limit,
    for example with `date_frequency="1H"` in `DataUtils.extract_devices_data`.
    """

    def __init__(self) -> None:
        self.client = HttpClient()
        self._read_key: Optional[str] = None

    def _pre_fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]],
        resolution: Any,
    ) -> Optional[Result]:
        if device.get("device_number") is None:
            return Result(
                data={"records": [], "meta": {}},
                error="Missing device_number",
            )

        key = device.get("key")
        # A stored read key is a Fernet token, and every Fernet token starts with "gAAAA".
        if isinstance(key, str) and key.startswith("gAAAA"):
            try:
                decrypted = Utils.decrypt_key(bytes(key, "utf-8"))
                if decrypted:
                    key = decrypted
            except Exception:
                pass
        self._read_key = key
        return None

    def _fetch_page(
        self,
        device: Dict[str, Any],
        start: str,
        end: str,
        resolution: Any,
        records: List[Dict[str, Any]],
    ) -> Optional[Dict[str, Any]]:
        base_url = configuration.THINGSPEAK_CHANNEL_URL
        url = f"{base_url}{int(device.get('device_number'))}/feeds.json"
        params = {"start": start, "end": end, "api_key": self._read_key}
        response = self.client.get_json(url, params=params)
        if response != -1 and isinstance(response, dict) and "feeds" in response:
            feeds = response.get("feeds", [])
            if feeds:
                records.extend(feeds)
            return response.get("channel", {})
        return None


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.AIRQO, ThingSpeakAdapter)
