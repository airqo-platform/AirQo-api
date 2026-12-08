import logging
from typing import Any, Dict, List, Optional, Tuple

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..config_models import IntegrationConfig
from ..constants import DeviceNetwork
from ..utils import Result
from ..utils.auth import AuthHeaderBuilder

logger = logging.getLogger("airflow.task")

HISTORY_FIELDS = ",".join(
    [
        "humidity",
        "humidity_a",
        "humidity_b",
        "temperature",
        "temperature_a",
        "temperature_b",
        "pressure",
        "pressure_a",
        "pressure_b",
        "pm1.0_atm",
        "pm1.0_atm_a",
        "pm1.0_atm_b",
        "pm2.5_atm",
        "pm2.5_atm_a",
        "pm2.5_atm_b",
        "pm10.0_atm",
        "pm10.0_atm_a",
        "pm10.0_atm_b",
        "voc",
        "voc_a",
        "voc_b",
    ]
)


class PurpleAirAdapter(DataSourceAdapter):
    """Fetch the history of one PurpleAir sensor within date windows.

    ``device`` carries ``sensor_index``, the PurpleAir identifier of the sensor.
    """

    def __init__(self) -> None:
        self.client = HttpClient()
        self.config = IntegrationConfig.from_mapping(
            configuration.INTEGRATION_DETAILS.get(DeviceNetwork.PURPLEAIR.str)
        )

    def _pre_fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]],
        resolution: Any,
    ) -> Optional[Result]:
        if device.get("sensor_index") is None:
            return Result(
                data={"records": [], "meta": {}},
                error="Missing sensor_index",
            )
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
        endpoint = self.config.endpoints.get(
            "sensor_history", "sensors/{sensor}/history"
        ).format(sensor=int(device["sensor_index"]))

        params = {
            "fields": HISTORY_FIELDS,
            "start_timestamp": start,
            "end_timestamp": end,
        }
        headers, params = AuthHeaderBuilder.build(
            network=DeviceNetwork.PURPLEAIR,
            integration=self.config,
            headers={},
            params=params,
        )
        try:
            response = self.client.get_json(
                f"{base_url}/{endpoint}", params=params, headers=headers
            )
        except Exception as e:
            logger.exception(
                f"PurpleAir history was not retrieved for sensor {device['sensor_index']}. {e}"
            )
            raise
        fields = response.get("fields", [])
        records.extend(dict(zip(fields, row)) for row in response.get("data", []))
        return None


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.PURPLEAIR, PurpleAirAdapter)
