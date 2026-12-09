import logging
from typing import List, Dict, Tuple, Any

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..constants import DeviceNetwork
from ..utils import Result

logger = logging.getLogger("airflow.task")


class IQAirAdapter(DataSourceAdapter):
    def __init__(self) -> None:
        self.client = HttpClient()

    def fetch(
        self,
        device: Dict[str, Any],
        dates: List[Tuple[str, str]] = None,
        resolution: Any = "instant",
    ) -> Result:
        """Fetch data from the IQAir API for a specific device and resolution.

        Args:
            device (Dict[str, Any]): A dictionary containing device details, such as:
                - `api_code` (str): The base URL or endpoint for the API.
                - `serial_number` (str): The unique identifier for the device.
            dates (List[Tuple[str, str]]): The adapter keeps the historical readings whose `ts` falls inside the whole time frame of the dates. The current reading stays whatever the dates are.
            resolution (str | Any): The data resolution to retrieve. Common values include:
                - `current`, `instant`, `hourly`, `daily`, `monthly`.

        Returns:
            Result: `Result.data` is a dict with:
                - `records`: List[dict] of IQAir measurements
                - `meta`: dict (provider-specific metadata)
            `Result.error` contains an error message or `None` on success.

        Raises:
            requests.exceptions.RequestException: For HTTP errors when calling IQAir.
            ValueError: For invalid resolution or malformed response data.
            Exception: For other unexpected errors.
        """
        # The mapping names the IQAir list that each resolution of the pipelines reads.
        mapping = configuration.DATA_RESOLUTION_MAPPING.get("iqair", {})
        resolution_str = mapping.get(str(resolution), resolution)

        valid_resolutions = {"current", "instant", "hourly", "daily", "monthly"}
        historical_resolutions = {"instant", "hourly", "daily", "monthly"}

        data: List[Dict[str, Any]] = []
        meta: Dict[str, Any] = {}
        try:
            api_code = device.get("api_code")
            base_url = api_code.rstrip("/") if isinstance(api_code, str) else ""
            if base_url:
                url = base_url
                response = self.client.get_json(url)
                # legacy API nests historical resolutions under 'historical'
                api_resolution = (
                    "historical"
                    if resolution_str in historical_resolutions
                    else resolution_str
                )
                if response and api_resolution in response:
                    if api_resolution == "current":
                        # The pipeline takes the current reading whatever the time frame of the run is.
                        current = response.get("current")
                        data = [current] if current else []
                    else:
                        historical = response.get("historical", {})
                        # The IQAir endpoint takes no time filter, so the adapter keeps the readings of the requested time frame.
                        data, unreadable = self._filter_by_date_window(
                            historical.get(resolution_str, []), dates, ts_field="ts"
                        )
                        if unreadable:
                            logger.warning(
                                f"IQAir device {device.get('device_id')}: {unreadable} readings "
                                "without a readable time were left out."
                            )
        except Exception as e:
            # The message of a failed request can hold the device address with its key, so the log line holds the kind of the error only.
            logger.warning(
                f"IQAir device {device.get('device_id')}: the data was not retrieved: {type(e).__name__}"
            )
            return Result(data={"records": [], "meta": {}}, error=self.FETCH_FAILED)

        return Result(
            data={"records": data or [], "meta": meta or {}},
            error=None if data else self.NO_DATA,
        )


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.IQAIR, IQAirAdapter)
