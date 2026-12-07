"""Lining up a session's hourly data into arrays the statistics can use.

Only hours that have passed count: a session's window ends at the data
horizon (the newest hour the nightly sync has delivered), so neither future
hours nor today's not-yet-synced hours count against a device.
"""
import math
from dataclasses import dataclass, field
from datetime import date, datetime, time, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Sequence, Tuple

import numpy as np

from app.services.collocation import constants as C

try:  # Python 3.9+
    from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
except ImportError:  # pragma: no cover
    ZoneInfo = None  # type: ignore
    ZoneInfoNotFoundError = Exception  # type: ignore

UTC = timezone.utc
HOUR = timedelta(hours=1)


def as_utc(dt: datetime) -> datetime:
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def floor_hour(dt: datetime) -> datetime:
    return as_utc(dt).replace(minute=0, second=0, microsecond=0)


def ceil_hour(dt: datetime) -> datetime:
    floored = floor_hour(dt)
    return floored if floored == as_utc(dt) else floored + HOUR


def safe_zone(name: Optional[str]):
    if not name or ZoneInfo is None:
        return UTC
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError):
        return UTC


@dataclass
class Window:
    start: datetime
    end: datetime           # exclusive
    horizon: datetime
    waiting_for_data: bool = False

    @property
    def hours(self) -> int:
        return max(0, int((self.end - self.start) / HOUR))


def analysis_window(
    start_at: Optional[datetime],
    end_at: Optional[datetime],
    ended_at: Optional[datetime],
    now: datetime,
    latest_source_hour: Optional[datetime],
) -> Optional[Window]:
    """The hours a session is judged on, or None before it starts."""
    if start_at is None:
        return None
    start = ceil_hour(start_at)
    now_floor = floor_hour(now)
    if latest_source_hour is None:
        return Window(start=start, end=start, horizon=start, waiting_for_data=True)
    horizon = min(now_floor, floor_hour(latest_source_hour) + HOUR)
    stop = ended_at or end_at
    end = horizon if stop is None else min(floor_hour(stop), horizon)
    if end < start:
        end = start
    return Window(start=start, end=end, horizon=horizon, waiting_for_data=False)


@dataclass
class HourlyFrame:
    hours: List[datetime]
    device_ids: List[str]
    values: np.ndarray          # (D, H) screened valid values; NaN otherwise
    s1: np.ndarray              # (D, H) raw sensor 1
    s2: np.ndarray              # (D, H) raw sensor 2
    flags: np.ndarray           # (D, H) int
    present: np.ndarray         # (D, H) a row existed
    in_window: np.ndarray       # (D, H) the device was a member at that hour
    reference: Optional[np.ndarray] = None          # (H,) valid primary-reference values
    reference_present: Optional[np.ndarray] = None  # (H,)
    reference_flags: Optional[np.ndarray] = None    # (H,)
    excluded: np.ndarray = field(default=None)      # (D, H) set aside because the diagnosis found a fault

    def __post_init__(self):
        if self.excluded is None:
            self.excluded = np.zeros(self.values.shape, dtype=bool)

    @property
    def index(self) -> Dict[str, int]:
        return {d: i for i, d in enumerate(self.device_ids)}

    def with_exclusions(self, mask: np.ndarray) -> "HourlyFrame":
        """A copy whose excluded hours are no longer valid values."""
        mask = mask & self.in_window
        values = self.values.copy()
        values[mask] = np.nan
        return HourlyFrame(
            hours=self.hours, device_ids=self.device_ids, values=values, s1=self.s1, s2=self.s2,
            flags=self.flags, present=self.present, in_window=self.in_window,
            reference=self.reference, reference_present=self.reference_present,
            reference_flags=self.reference_flags, excluded=mask,
        )


def _in_windows(hours: Sequence[datetime], windows: Iterable[Tuple[datetime, Optional[datetime]]]) -> np.ndarray:
    mask = np.zeros(len(hours), dtype=bool)
    if not hours:
        return mask
    first = hours[0]
    for joined, left in windows:
        lo = ceil_hour(joined)
        hi = floor_hour(left) if left is not None else hours[-1] + HOUR
        i0 = max(0, int(math.ceil((lo - first) / HOUR)))
        i1 = min(len(hours), int((hi - first) / HOUR))
        if i1 > i0:
            mask[i0:i1] = True
    return mask


def build_frame(
    window: Window,
    member_windows: Dict[str, List[Tuple[datetime, Optional[datetime]]]],
    rows: Iterable[Dict[str, Any]],
    reference_id: Optional[str] = None,
    reference_offset_hours: int = 0,
) -> HourlyFrame:
    """Arrays for every member device (in ``member_windows`` order) over the
    window, plus the primary reference shifted by its offset.

    ``rows`` are snapshot rows: device_id, hour_start, role, s1, s2, value,
    flags, valid.
    """
    hours = [window.start + i * HOUR for i in range(window.hours)]
    device_ids = list(member_windows.keys())
    D, H = len(device_ids), len(hours)
    pos = {d: i for i, d in enumerate(device_ids)}
    values = np.full((D, H), np.nan)
    s1 = np.full((D, H), np.nan)
    s2 = np.full((D, H), np.nan)
    flags = np.zeros((D, H), dtype=np.int64)
    present = np.zeros((D, H), dtype=bool)
    in_window = np.zeros((D, H), dtype=bool)
    for d, i in pos.items():
        in_window[i] = _in_windows(hours, member_windows[d])

    ref = ref_present = ref_flags = None
    if reference_id:
        ref = np.full(H, np.nan)
        ref_present = np.zeros(H, dtype=bool)
        ref_flags = np.zeros(H, dtype=np.int64)

    shift = timedelta(hours=int(reference_offset_hours or 0))
    for row in rows:
        device_id = row["device_id"]
        role = row.get("role") or "member"
        if role == "reference":
            if device_id != reference_id or ref is None:
                continue
            h = as_utc(row["hour_start"]) + shift
        else:
            if device_id not in pos:
                continue
            h = as_utc(row["hour_start"])
        if H == 0 or h < window.start or h >= window.end:
            continue
        j = int((h - window.start) / HOUR)
        if role == "reference":
            ref_present[j] = True
            ref_flags[j] = int(row.get("flags") or 0)
            if row.get("valid", True) and row.get("value") is not None:
                ref[j] = float(row["value"])
            continue
        i = pos[device_id]
        present[i, j] = True
        flags[i, j] = int(row.get("flags") or 0)
        if row.get("s1") is not None:
            s1[i, j] = float(row["s1"])
        if row.get("s2") is not None:
            s2[i, j] = float(row["s2"])
        if row.get("valid", True) and row.get("value") is not None and in_window[i, j]:
            values[i, j] = float(row["value"])

    return HourlyFrame(
        hours=hours, device_ids=device_ids, values=values, s1=s1, s2=s2, flags=flags,
        present=present, in_window=in_window, reference=ref, reference_present=ref_present,
        reference_flags=ref_flags,
    )


def completeness(frame: HourlyFrame, i: int) -> Dict[str, Any]:
    elapsed = int(frame.in_window[i].sum())
    valid = int((frame.in_window[i] & ~np.isnan(frame.values[i])).sum())
    return {
        "elapsed_hours": elapsed,
        "valid_hours": valid,
        "excluded_hours": int(frame.excluded[i].sum()),
        "pct": round(100.0 * valid / elapsed, 2) if elapsed else None,
    }


def reference_completeness(frame: HourlyFrame) -> Dict[str, Any]:
    if frame.reference is None:
        return {}
    H = len(frame.hours)
    valid = int((~np.isnan(frame.reference)).sum())
    status_bits = C.REF_STATUS_FAULT | C.REF_STATUS_UNDECODED
    faults = int(((frame.reference_flags & status_bits) != 0).sum()) if frame.reference_flags is not None else 0
    return {
        "elapsed_hours": H,
        "valid_hours": valid,
        "pct": round(100.0 * valid / H, 2) if H else None,
        "status_fault_hours": faults,
        "status_fault_rate": round(faults / H, 4) if H else None,
    }


@dataclass
class DailyFrame:
    dates: List[date]
    values: np.ndarray                  # (D, N) mean of valid hours; NaN for days under the 75% rule
    reference: Optional[np.ndarray]     # (N,)


def _hours_in_local_day(day: date, tz) -> float:
    start = datetime.combine(day, time(0), tzinfo=tz).astimezone(UTC)
    end = datetime.combine(day + timedelta(days=1), time(0), tzinfo=tz).astimezone(UTC)
    return (end - start) / HOUR


def daily_means(frame: HourlyFrame, tz_name: Optional[str] = "UTC", min_fraction: float = 0.75) -> DailyFrame:
    """24-hour means per local day. A day counts only when at least 75% of
    its hours (18 of 24, adjusted on DST days) are valid, for devices and the
    reference alike, so partial first and last days drop out."""
    tz = safe_zone(tz_name)
    local_dates = [h.astimezone(tz).date() for h in frame.hours]
    dates = sorted(set(local_dates))
    di = {d: k for k, d in enumerate(dates)}
    cols = np.array([di[d] for d in local_dates], dtype=int) if local_dates else np.zeros(0, dtype=int)
    need = np.array([math.ceil(min_fraction * _hours_in_local_day(d, tz) - 1e-9) for d in dates])

    def reduce(arr: np.ndarray) -> np.ndarray:
        # arr: (R, H) -> (R, N)
        R = arr.shape[0]
        sums = np.zeros((R, len(dates)))
        counts = np.zeros((R, len(dates)))
        ok = ~np.isnan(arr)
        for k in range(len(dates)):
            sel = cols == k
            sums[:, k] = np.where(ok[:, sel], arr[:, sel], 0.0).sum(axis=1)
            counts[:, k] = ok[:, sel].sum(axis=1)
        with np.errstate(invalid="ignore", divide="ignore"):
            means = sums / counts
        means[counts < need[None, :]] = np.nan
        return means

    values = reduce(frame.values) if frame.values.size else np.full((len(frame.device_ids), len(dates)), np.nan)
    ref = reduce(frame.reference[None, :])[0] if frame.reference is not None and len(dates) else None
    return DailyFrame(dates=dates, values=values, reference=ref)
