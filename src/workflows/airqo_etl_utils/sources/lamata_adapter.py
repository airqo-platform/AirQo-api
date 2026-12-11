import logging
import threading
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Tuple

import pandas as pd

from .adapter import DataSourceAdapter
from .http_client import HttpClient
from ..config import configuration
from ..config_models import IntegrationConfig
from ..constants import DeviceNetwork
from ..utils import Result

logger = logging.getLogger("airflow.task")


class LamataSignInFailed(Exception):
    """The sign-in of this run failed, so the run sends no Lamata request."""


class LamataAdapter(DataSourceAdapter):
    """Read the measurements and the device list of the Lamata API with one bearer token, which the devices of a run and the runs of one hour share."""

    # Airflow hides a Variable whose name holds "token" in its interface.
    TOKEN_VARIABLE = "lamata_access_token"
    # Lamata gives its times in the local time of Lagos.
    TIME_ZONE = "Africa/Lagos"
    # A token that ends within this time is replaced, so that it serves every request of the run.
    TOKEN_MARGIN = timedelta(minutes=5)
    # The history endpoint takes one of these ranges, and each range ends at the time of the request.
    RANGES = (
        ("24h", timedelta(hours=24)),
        ("7d", timedelta(days=7)),
        ("1m", timedelta(days=30)),
    )
    # Lamata returns at most this number of rows for one request.
    MAX_ROWS = 5000

    _lock = threading.Lock()
    _token: Optional[str] = None
    _token_end: Optional[datetime] = None
    _sign_in_failed = False

    def __init__(self) -> None:
        # Lamata counts each request against an hourly limit, so each request goes out once.
        self.client = HttpClient(retries=0)
        self.config = IntegrationConfig.from_mapping(
            configuration.INTEGRATION_DETAILS.get(DeviceNetwork.LAMATA.str)
        )

    def fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]] = None,
        resolution: Any = None,
    ) -> Result:
        """Fetch the readings of one Lamata device with their times in UTC: the current reading, or the history of the whole time frame of ``dates``.

        ``device`` holds the Lamata device identifier as ``device_number``. ``resolution`` selects the endpoint through ``DATA_RESOLUTION_MAPPING``, and a resolution without an entry reads the history.
        """
        device_identifier = device.get("device_number")
        if not device_identifier:
            msg = f"Invalid api code for device: {device.get('device_id', 'unknown')}"
            return Result(data={"records": [], "meta": {"error": msg}}, error=msg)

        endpoint = configuration.DATA_RESOLUTION_MAPPING.get(
            DeviceNetwork.LAMATA.str, {}
        ).get(str(resolution), "history")
        if endpoint == "details":
            return self._fetch_current(device_identifier)

        try:
            history_range = self._range(dates)
            if history_range is None:
                # The widest range of the history endpoint is 30 days.
                return Result(data={"records": [], "meta": {}}, error=self.NO_DATA)
            params = {"device_id": int(device_identifier), "range": history_range}
            if history_range != self.RANGES[0][0]:
                params["limit"] = self.MAX_ROWS
            payload = self._get("history", params)
        except Exception as e:
            return self._failed(f"device {device_identifier}", e)

        history = ((payload or {}).get("data") or {}).get("history") or []
        # The history endpoint takes a range and no dates, so the adapter keeps the readings of the requested time frame.
        data, unreadable = self._filter_by_date_window(
            [self._in_utc(reading) for reading in history], dates
        )
        if unreadable:
            logger.warning(
                f"Lamata device {device_identifier}: {unreadable} readings "
                "without a readable time were left out."
            )
        return Result(
            data={"records": data, "meta": {}},
            error=None if data else self.NO_DATA,
        )

    def _fetch_current(self, device_identifier: Any) -> Result:
        """Fetch the current reading of one Lamata device, with the time of the reply as its time."""
        try:
            payload = self._get("details", {"device_id": int(device_identifier)})
        except Exception as e:
            return self._failed(f"device {device_identifier}", e)

        payload = payload or {}
        readings = ((payload.get("data") or {}).get("device") or {}).get("readings")
        if not readings:
            return Result(data={"records": [], "meta": {}}, error=self.NO_DATA)
        # The readings carry no time of their own, so the reply time is the time of the reading.
        reading = self._in_utc({**readings, "timestamp": payload.get("timestamp")})
        return Result(data={"records": [reading], "meta": {}}, error=None)

    def fetch_devices(self) -> Result:
        """Fetch the devices that Lamata lists, as the Lamata API gives them."""
        try:
            payload = self._get("devices")
        except Exception as e:
            return self._failed("device list", e)

        devices = ((payload or {}).get("data") or {}).get("devices") or []
        return Result(
            data={"records": devices, "meta": {}},
            error=None if devices else self.NO_DATA,
        )

    def _get(self, endpoint: str, params: Optional[Dict[str, Any]] = None) -> Any:
        """Send one request with the bearer token, and send it once more with another token when Lamata refuses the first token."""
        url = f"{self.config.url.rstrip('/')}/{self.config.endpoints.get(endpoint, '')}"
        token = self._bearer()
        try:
            return self.client.get_json(url, params=params, headers=self._headers(token))
        except Exception as e:
            if self._status(e) != 401:
                raise
        token = self._bearer(refused=token)
        try:
            return self.client.get_json(url, params=params, headers=self._headers(token))
        except Exception as e:
            if self._status(e) == 401:
                # Lamata allows 5 sign-ins in 15 minutes, so a refused new token ends the Lamata requests of the run.
                LamataAdapter._sign_in_failed = True
            raise

    def _bearer(self, refused: Optional[str] = None) -> str:
        """Return the bearer token from the memory of the process, from the Airflow Variable or from a sign-in, in that order.

        ``refused`` is a token that Lamata answered with the status 401.

        Raises:
            LamataSignInFailed: If the sign-in of this run failed.
        """
        # Lamata allows 5 sign-ins in 15 minutes, so the devices that a run fetches together wait here for one sign-in.
        with LamataAdapter._lock:
            if LamataAdapter._sign_in_failed:
                raise LamataSignInFailed()
            now = self._now()
            if self._usable(
                LamataAdapter._token, LamataAdapter._token_end, now, refused
            ):
                return LamataAdapter._token
            token, token_end = self._stored_token()
            if not self._usable(token, token_end, now, refused):
                token, token_end = self._sign_in(now)
            self._mask(token)
            LamataAdapter._token, LamataAdapter._token_end = token, token_end
            return token

    def _sign_in(self, now: datetime) -> Tuple[str, datetime]:
        """Exchange the API key for a bearer token, store the token for the next runs, and return it with its end time."""
        key = self.config.secret_plain().get("api_key")
        try:
            if not key:
                raise ValueError("The Lamata API key is not set.")
            self._mask(key)
            reply = self.client.post(
                f"{self.config.url.rstrip('/')}/{self.config.endpoints.get('token', '')}",
                json={"api_key": key},
            )
            token = reply["data"]["access_token"]
            token_end = now + timedelta(seconds=int(reply["data"]["expires_in"]))
        except Exception as e:
            # Lamata locks a client out after repeated failed sign-ins, so a run tries the sign-in once.
            LamataAdapter._sign_in_failed = True
            logger.warning(
                "Lamata: the sign-in failed, so the Lamata devices of this run are left out: "
                f"{type(e).__name__}, status {self._status(e)}"
            )
            # The failed request holds the API key, so the new error carries no link to it.
            raise LamataSignInFailed() from None

        try:
            from airflow.models import Variable

            Variable.set(
                self.TOKEN_VARIABLE,
                {"access_token": token, "expires_at": token_end.isoformat()},
                serialize_json=True,
            )
        except Exception as e:
            logger.warning(
                f"Lamata: the token was not stored for the next runs: {type(e).__name__}"
            )
        return token, token_end

    def _stored_token(self) -> Tuple[Optional[str], Optional[datetime]]:
        """Return the token that a sign-in stored in the Airflow Variable, with its end time."""
        try:
            from airflow.models import Variable

            stored = Variable.get(
                self.TOKEN_VARIABLE, default_var=None, deserialize_json=True
            )
            if not stored:
                return None, None
            return stored["access_token"], datetime.fromisoformat(stored["expires_at"])
        except Exception as e:
            logger.warning(
                f"Lamata: the stored token was not read: {type(e).__name__}"
            )
            return None, None

    def _usable(
        self,
        token: Optional[str],
        token_end: Optional[datetime],
        now: datetime,
        refused: Optional[str],
    ) -> bool:
        return (
            bool(token)
            and token_end is not None
            and token != refused
            and token_end - self.TOKEN_MARGIN > now
        )

    def _range(self, dates: Optional[List[Tuple[str, str]]]) -> Optional[str]:
        """Return the shortest range of the history endpoint that holds the start of the time frame, or ``None`` for an earlier start."""
        if not dates:
            return self.RANGES[0][0]
        start = min(pd.to_datetime(start, utc=True) for start, _ in dates)
        age = self._now() - start
        return next((name for name, length in self.RANGES if age <= length), None)

    def _in_utc(self, reading: Dict[str, Any]) -> Dict[str, Any]:
        """Return the reading with its Lagos time as UTC text, and a reading without a readable time as it is."""
        try:
            moment = pd.Timestamp(reading["timestamp"], tz=self.TIME_ZONE)
            return {
                **reading,
                "timestamp": moment.tz_convert("UTC").strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
        except Exception:
            return reading

    def _failed(self, source: str, error: Exception) -> Result:
        # The failed sign-in of a run has its own line in the log.
        if not isinstance(error, LamataSignInFailed):
            # The message of a failed request can hold the token, so the log line holds the kind of the error only.
            logger.warning(
                f"Lamata {source}: the data was not retrieved: "
                f"{type(error).__name__}, status {self._status(error)}"
            )
        return Result(data={"records": [], "meta": {}}, error=self.FETCH_FAILED)

    @staticmethod
    def _headers(token: str) -> Dict[str, str]:
        return {"Authorization": f"Bearer {token}"}

    @staticmethod
    def _status(error: Exception) -> Optional[int]:
        return getattr(getattr(error, "response", None), "status_code", None)

    @staticmethod
    def _mask(secret: str) -> None:
        """Register a secret with the log masking of Airflow, which hides it in the task logs."""
        try:
            from airflow.sdk.log import mask_secret

            mask_secret(secret)
        except Exception as e:
            logger.warning(f"Lamata: a secret was not masked: {type(e).__name__}")

    @staticmethod
    def _now() -> datetime:
        return datetime.now(timezone.utc)


# Self-register with the adapter registry
from .registry import register_adapter  # noqa: E402

register_adapter(DeviceNetwork.LAMATA, LamataAdapter)
