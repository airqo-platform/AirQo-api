import logging
from typing import List, Dict, Tuple, Any
from datetime import datetime

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..config_models import IntegrationConfig
from ..constants import DeviceNetwork
from ..utils import Result
from ..utils.auth import AuthHeaderBuilder

logger = logging.getLogger("airflow.task")


class AirGradientAdapter(DataSourceAdapter):
    def __init__(self) -> None:
        self.client = HttpClient()
        self.config = IntegrationConfig.from_mapping(
            configuration.INTEGRATION_DETAILS.get(DeviceNetwork.AIRGRADIENT.str)
        )

    def fetch(
        self,
        device: Dict[str, Any],
        dates: List[Tuple[str, str]] = None,
        resolution: Any = None,
    ) -> Result:
        """Fetch data from the AirGradient API for a specific device over date ranges.

        AirGradient exposes two endpoint types:

        * **raw** (``auth_required=True``): a historical endpoint that accepts
          explicit ``from``/``to`` date parameters and returns measurements for
          the given window. Because the API may cap the response size, the
          caller's date list is iterated and results are accumulated.

        * **current** (``auth_required`` falsy): a snapshot endpoint that
          returns only the device's latest reading. No date parameters are
          sent; instead, the response is validated against the overall date
          window derived from ``dates`` so stale readings outside the ETL
          window are discarded.

        Args:
            device (Dict[str, Any]): Device record containing:
                - ``device_number`` (str): Unique device identifier used in the
                  API URL path.
                - ``auth_required`` (bool, optional): When truthy, uses the
                  authenticated historical ("raw") endpoint.
                - ``device_id`` (str, optional): Used in error messages.
            dates (List[Tuple[str, str]]): List of ``(start_iso, end_iso)``
                tuples in ``"%Y-%m-%dT%H:%M:%SZ"`` format.
            resolution (Any): Unused; accepted for interface compatibility.

        Returns:
            Result: ``Result.data`` is a dict with:
                - ``records``: list of raw AirGradient measurement dicts
                - ``meta``: empty dict
            ``Result.error`` is ``None`` on success or an error string on
            failure.
        """
        base_url = self.config.url.rstrip("/")

        device_identifier = device.get("device_number")
        if not device_identifier:
            msg = f"Invalid api code for device: {device.get('device_id', 'unknown')}"
            return Result(data={"records": [], "meta": {"error": msg}}, error=msg)

        require_auth = device.get("auth_required")
        endpoint_key = "raw" if require_auth else "current"
        endpoint_template = self.config.endpoints.get(endpoint_key, "")
        url = f"{base_url}/{endpoint_template.format(id=device_identifier)}"
        params: Dict[str, Any] = {}
        # The current endpoint serves public devices, so only the raw endpoint gets the token.
        if require_auth:
            _, params = AuthHeaderBuilder.build(
                network=DeviceNetwork.AIRGRADIENT,
                integration=self.config,
                headers={},
                params={},
            )
        data: List[Dict[str, Any]] = []
        try:
            if require_auth:
                # Historical endpoint: supports explicit date ranges.
                # A fresh params dict is built per chunk so that each call
                # carries its own from/to window (mutating the base dict would
                # corrupt earlier iteration args).
                windows = dates or []
                failed_windows = 0
                for start, end in windows:
                    chunk_params = {
                        **params,
                        "from": datetime.strptime(start, "%Y-%m-%dT%H:%M:%SZ").strftime(
                            "%Y%m%d%H%M%SZ"
                        ),
                        "to": datetime.strptime(end, "%Y-%m-%dT%H:%M:%SZ").strftime(
                            "%Y%m%d%H%M%SZ"
                        ),
                    }
                    try:
                        api_data = self.client.get_json(url, params=chunk_params)
                    except Exception as e:
                        # One failed window leaves the records of the other windows in the result.
                        logger.warning(
                            f"AirGradient data was not retrieved for device {device_identifier} "
                            f"from {start} to {end}: {type(e).__name__}"
                        )
                        failed_windows += 1
                        continue
                    if api_data is not None:
                        data.extend(api_data)
                # A caller tells an outage from a device without data by the error of the result.
                if windows and failed_windows == len(windows):
                    return Result(
                        data={"records": [], "meta": {}}, error=self.FETCH_FAILED
                    )
            else:
                api_data = self.client.get_json(url, params=params)
                readings = [api_data] if isinstance(api_data, dict) else api_data or []
                # The current endpoint gives the latest reading, so a reading from before the time frame comes from a device that stopped sending.
                data, unreadable = self._filter_by_date_window(
                    readings, dates, open_end=True
                )
                stale = len(readings) - len(data) - unreadable
                if stale or unreadable:
                    logger.warning(
                        f"AirGradient device {device_identifier}: {stale} stale readings and "
                        f"{unreadable} readings without a readable time were left out."
                    )

        except Exception as e:
            # The message of a failed request can hold the token, so the log line holds the kind of the error only.
            logger.warning(
                f"AirGradient device {device_identifier}: the data was not retrieved: {type(e).__name__}"
            )
            return Result(data={"records": [], "meta": {}}, error=self.FETCH_FAILED)

        return Result(
            data={"records": data, "meta": {}},
            error=None if data else self.NO_DATA,
        )

# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.AIRGRADIENT, AirGradientAdapter)
