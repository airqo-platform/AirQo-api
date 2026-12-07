import json
import logging
from typing import Any, Dict, List, Optional, Tuple

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..config_models import IntegrationConfig
from ..constants import DeviceNetwork
from ..date import DateUtils
from ..utils import Result
from ..utils.auth import redact_secrets

logger = logging.getLogger("airflow.task")

KINDS = ("measures", "positions")


class PlumeLabsAdapter(DataSourceAdapter):
    """Fetch the measures or the positions of every sensor of the PlumeLabs organisation.

    ``resolution`` names the kind, ``"measures"`` or ``"positions"``.
    """

    def __init__(self) -> None:
        self.client = HttpClient()
        self.config = IntegrationConfig.from_mapping(
            configuration.INTEGRATION_DETAILS.get(DeviceNetwork.PLUMELABS.str)
        )

    def fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]] = None,
        resolution: Any = "measures",
    ) -> Result:
        """Fetch one record for each sensor that has data between the first start and the last end of ``dates``.

        The error is ``FETCH_FAILED`` when the sensor list fails or when the request of every sensor fails.
        """
        # The shared fetch entry point passes an empty kind on, and the measures are the default kind.
        resolution = resolution or "measures"
        if resolution not in KINDS:
            raise ValueError(f"Unsupported PlumeLabs kind: {resolution!r}")

        records: List[Dict[str, Any]] = []
        token = None
        try:
            start = int(DateUtils.str_to_date(min(s for s, _ in dates)).timestamp())
            end = int(DateUtils.str_to_date(max(e for _, e in dates)).timestamp())
            organisation_id, token = self._load_credentials()
            sensors = self._list_sensors(organisation_id, token)
        except Exception as e:
            logger.error(
                f"The PlumeLabs sensor list was not retrieved. {self._describe(e, token)}"
            )
            return Result(
                data={"records": records, "meta": {}}, error=self.FETCH_FAILED
            )

        failed_sensors = 0
        for sensor in sensors:
            sensor_id = sensor["id"]
            try:
                sensor_data = self._query_pages(
                    resolution, organisation_id, token, sensor_id, start, end
                )
            except Exception as e:
                # One failed sensor request leaves the data of the other sensors in the result.
                failed_sensors += 1
                logger.error(
                    f"PlumeLabs {resolution} were not retrieved for sensor {sensor_id}. "
                    f"{self._describe(e, token)}"
                )
                continue
            if not sensor_data:
                continue
            if resolution == "measures":
                records.append(
                    {
                        "device_number": sensor_id,
                        "device_id": sensor["device_id"],
                        "data": sensor_data,
                    }
                )
            else:
                records.append({"device_number": sensor_id, "positions": sensor_data})

        if sensors and failed_sensors == len(sensors):
            return Result(
                data={"records": records, "meta": {}}, error=self.FETCH_FAILED
            )
        return Result(
            data={"records": records, "meta": {}},
            error=None if records else self.NO_DATA,
        )

    @staticmethod
    def _describe(error: Exception, token: Optional[str]) -> str:
        """Describe a failed request for the log without the token, which PlumeLabs takes in the request address."""
        return f"{type(error).__name__}: {redact_secrets(str(error), [token])}"

    def _load_credentials(self) -> Tuple[str, str]:
        """Return the organisation id and its token from the first entry of the credentials file."""
        with open(self.config.extras["organisations_credentials"]) as file:
            credentials = json.load(file)
        return next(iter(credentials.items()))

    def _list_sensors(self, organisation_id: str, token: str) -> List[Dict[str, Any]]:
        base_url = self.config.url.rstrip("/")
        response = self.client.get_json(
            f"{base_url}/organizations/{organisation_id}/sensors/list",
            params={"token": token},
        )
        return response["sensors"]

    def _query_pages(
        self,
        kind: str,
        organisation_id: str,
        token: str,
        sensor_id: Any,
        start: int,
        end: int,
    ) -> List[Dict[str, Any]]:
        """Return every page of the measures or the positions of one sensor."""
        base_url = self.config.url.rstrip("/")
        url = f"{base_url}/organizations/{organisation_id}/sensors/{kind}"
        sensor_data: List[Dict[str, Any]] = []
        offset = None
        while True:
            params = {
                "token": token,
                "sensor_id": sensor_id,
                "start_date": start,
                "end_date": end,
            }
            if offset:
                params["offset"] = offset
            response = self.client.get_json(url, params=params)
            sensor_data.extend(response[kind])
            if not response["more"]:
                return sensor_data
            offset = response["offset"]


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.PLUMELABS, PlumeLabsAdapter)
