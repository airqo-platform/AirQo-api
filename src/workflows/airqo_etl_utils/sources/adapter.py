from abc import ABC
from typing import List, Dict, Tuple, Optional, Any

import pandas as pd

from ..utils import Result


class DataSourceAdapter(ABC):
    """Base class of the data-source adapters.

    An adapter that reads one date window at a time implements ``_fetch_page``, and any other adapter overrides ``fetch``.
    """

    # A caller tells a failed fetch from an empty one by these two values of ``Result.error``.
    FETCH_FAILED = "An unexpected error occurred"
    NO_DATA = "No data retrieved"

    def fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]] = None,
        resolution: Any = None,
    ) -> Result:
        """Fetch the records of each date window and return them in one ``Result``.

        Args:
            device (Dict[str, Any]): Device metadata dictionary. Expected keys include:
                - `device_number` (int) or `serial_number` (str)
                - `api_code` (str) or other provider-specific identifiers
            dates (List[Tuple[str, str]]): List of (start_iso, end_iso) tuples defining ranges to fetch.
            resolution (Any): Optional resolution hint (provider-specific).

        Returns:
            Result: A `Result` object whose `data` is a dict with keys:
                - `records`: List[Dict[str, Any]] (the series records)
                - `meta`: Dict[str, Any] (optional provider metadata)
            The `error` field is an optional error message string.
        """
        records: List[Dict[str, Any]] = []
        meta: Dict[str, Any] = {}
        windows = dates or []
        failed_windows = 0
        try:
            early_result = self._pre_fetch(device, dates, resolution)
            if early_result is not None:
                return early_result
        except Exception:
            return Result(
                data={"records": records, "meta": meta},
                error=self.FETCH_FAILED,
            )

        for start, end in windows:
            try:
                window_meta = self._fetch_page(device, start, end, resolution, records)
            except Exception:
                # One failed window leaves the records of the other windows in the result.
                failed_windows += 1
                continue
            if window_meta:
                meta = window_meta

        # A caller fails its task only when every window of the fetch failed.
        if windows and failed_windows == len(windows):
            return Result(
                data={"records": records, "meta": meta},
                error=self.FETCH_FAILED,
            )
        return Result(
            data={"records": records, "meta": meta},
            error=None if records else self.NO_DATA,
        )

    def _pre_fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]],
        resolution: Any,
    ) -> Optional[Result]:
        """Check the inputs once before the first window; a returned ``Result`` ends the fetch."""
        return None

    def _fetch_page(
        self,
        device: Dict[str, Any],
        start: str,
        end: str,
        resolution: Any,
        records: List[Dict[str, Any]],
    ) -> Optional[Dict[str, Any]]:
        """Add the records of one date window to ``records`` and return the provider metadata, if any.

        The records that a window adds before it fails stay in the result.
        """
        raise NotImplementedError()

    @staticmethod
    def _filter_by_date_window(
        records: List[Dict[str, Any]],
        dates: Optional[List[Tuple[str, str]]],
        ts_field: str = "timestamp",
    ) -> List[Dict[str, Any]]:
        """Keep the records whose time falls inside the whole time frame of ``dates``.

        A record without a readable time stays, and so does every record when ``dates`` is empty.
        """
        if not dates or not records:
            return records

        # Use .value (nanoseconds since Unix epoch, always UTC internally) so
        # that timezone-representation differences between window bounds and
        # record timestamps — e.g. pytz.UTC vs datetime.timezone.utc vs
        # FixedOffset(0) — never cause a mis-comparison or TypeError.
        window_start = pd.Timestamp(min(s for s, _ in dates)).value
        window_end = pd.Timestamp(max(e for _, e in dates)).value

        result = []
        for record in records:
            ts_raw = record.get(ts_field)
            if ts_raw is None:
                result.append(record)
                continue
            try:
                if window_start <= pd.Timestamp(ts_raw).value <= window_end:
                    result.append(record)
            except Exception:
                result.append(record)
        return result
