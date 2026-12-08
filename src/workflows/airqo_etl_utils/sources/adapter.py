import logging
from abc import ABC
from typing import List, Dict, Tuple, Optional, Any

import pandas as pd

from ..utils import Result

logger = logging.getLogger("airflow.task")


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
            except Exception as e:
                # One failed window leaves the records of the other windows in the result.
                failed_windows += 1
                # The message of a failed request can hold a key, so the log line holds the kind of the error only.
                logger.warning(
                    f"{type(self).__name__}: the data from {start} to {end} "
                    f"was not retrieved: {type(e).__name__}"
                )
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
        open_end: bool = False,
    ) -> Tuple[List[Dict[str, Any]], int]:
        """Return the records whose time falls inside the whole time frame of ``dates``, and the number of entries without a readable time, which are left out.

        ``open_end`` also keeps every record after the end of the time frame, and every record stays when ``dates`` is empty.
        """
        if not dates or not records:
            return records, 0

        # The comparison uses instants in UTC, so that times with different UTC offsets compare correctly.
        window_start = min(pd.Timestamp(start).value for start, _ in dates)
        window_end = max(pd.Timestamp(end).value for _, end in dates)

        kept: List[Dict[str, Any]] = []
        unreadable = 0
        for record in records:
            try:
                moment = pd.Timestamp(record.get(ts_field))
            except Exception:
                moment = pd.NaT
            if pd.isna(moment):
                unreadable += 1
            elif window_start <= moment.value and (
                open_end or moment.value <= window_end
            ):
                kept.append(record)
        return kept, unreadable
