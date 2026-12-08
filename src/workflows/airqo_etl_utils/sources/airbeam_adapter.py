import json
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..config_models import IntegrationConfig
from ..constants import DeviceNetwork
from ..utils import Result


class AirBeamAdapter(DataSourceAdapter):
    """Fetch the AirBeam mobile session measurements of each username and pollutant within date windows.

    ``device`` may carry ``usernames`` as a comma-separated string or a list, and ``configuration.AIR_BEAM_USERNAMES`` is the default.
    """

    POLLUTANTS = ["pm2.5", "pm10", "pm1", "rh", "f"]

    def __init__(self) -> None:
        self.client = HttpClient()
        self.config = IntegrationConfig.from_mapping(
            configuration.INTEGRATION_DETAILS.get(DeviceNetwork.AIRBEAM.str)
        )
        self._usernames: List[str] = []

    def _pre_fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]],
        resolution: Any,
    ) -> Optional[Result]:
        usernames_raw = (
            (device.get("usernames") if device else None)
            or configuration.AIR_BEAM_USERNAMES
            or ""
        )
        usernames = [
            u.strip()
            for u in (
                usernames_raw.split(",")
                if isinstance(usernames_raw, str)
                else list(usernames_raw)
            )
            if u.strip()
        ]
        if not usernames:
            return Result(
                data={"records": [], "meta": {}}, error="No usernames configured"
            )
        self._usernames = usernames
        return None

    def _fetch_page(
        self,
        device: Dict[str, Any],
        start: str,
        end: str,
        resolution: Any,
        records: List[Dict[str, Any]],
    ) -> Optional[Dict[str, Any]]:
        base_url = self.config.url.rstrip("/")
        bbox = self.config.extras

        start_dt = datetime.strptime(start, "%Y-%m-%dT%H:%M:%SZ")
        end_dt = datetime.strptime(end, "%Y-%m-%dT%H:%M:%SZ")
        start_ts = int(start_dt.timestamp())
        end_ts = int(end_dt.timestamp())

        streams: List[Tuple[int, str, str]] = []  # (stream_id, pollutant, device_id)
        for username in self._usernames:
            for pollutant in self.POLLUTANTS:
                params = {
                    "q": json.dumps(
                        {
                            "time_from": start_ts,
                            "time_to": end_ts,
                            "tags": "",
                            "usernames": username,
                            "west": bbox.get("west", 10.581214853439886),
                            "east": bbox.get("east", 38.08577769782265),
                            "south": bbox.get("south", -36.799337832603314),
                            "north": bbox.get("north", -19.260169583742446),
                            "limit": 100,
                            "offset": 0,
                            "sensor_name": f"airbeam3-{pollutant}",
                            "measurement_type": "Particulate Matter",
                            "unit_symbol": "µg/m³",
                        }
                    )
                }
                response = self.client.get_json(
                    f"{base_url}/mobile/sessions.json", params=params
                )
                if not response:
                    continue
                for session in response.get("sessions", []):
                    for stream in session.get("streams", {}).values():
                        stream_id = stream.get("id")
                        device_id = stream.get("sensor_package_name")
                        if stream_id:
                            streams.append((stream_id, pollutant, device_id))

        for stream_id, pollutant, device_id in streams:
            params = {
                "start_time": start_ts * 1000,
                "end_time": end_ts * 1000,
                "stream_ids": stream_id,
            }
            measurements = self.client.get_json(
                f"{base_url}/measurements.json", params=params
            )
            if measurements:
                for m in measurements:
                    m["pollutant"] = pollutant
                    m["device_id"] = device_id
                records.extend(measurements)
        return None


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.AIRBEAM, AirBeamAdapter)
