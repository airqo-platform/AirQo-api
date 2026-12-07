"""Per-hour quality control for collocation data.

Screening decides which hours are trustworthy; the statistics only use
those. It never changes the stored raw values (s1, s2), only the derived
``value`` and the ``flags`` that explain why an hour was set aside.
"""
import math
from typing import Any, Dict, Optional, Sequence, Tuple

import numpy as np

from app.services.collocation import constants as C


def _number(value: Any) -> Optional[float]:
    if value is None or isinstance(value, bool):
        return None
    try:
        v = float(value)
    except (TypeError, ValueError):
        return None
    return None if math.isnan(v) or math.isinf(v) else v


def screen_member_hour(s1: Any, s2: Any, layout: str, opts: Dict[str, Any]) -> Tuple[Optional[float], int]:
    """(value, flags) for one low-cost device hour.

    Dual-sensor devices average their valid sensors. An hour whose two
    sensors disagree by more than ``sensor_split_abs`` µg/m³ AND more than
    ``sensor_split_rel`` of their mean is flagged as split and set aside:
    neither sensor can be trusted on its own (the dual-channel screen EPA
    used for PurpleAir data).
    """
    lo, hi = float(opts["value_min"]), float(opts["value_max"])
    flags = 0
    a = _number(s1)
    a_ok = a is not None and lo <= a <= hi
    if a is None:
        flags |= C.S1_MISSING
    elif not a_ok:
        flags |= C.S1_RANGE

    if layout != "dual":
        if not a_ok:
            return None, flags | C.NO_VALUE
        return a, flags

    b = _number(s2)
    b_ok = b is not None and lo <= b <= hi
    if b is None:
        flags |= C.S2_MISSING
    elif not b_ok:
        flags |= C.S2_RANGE

    if a_ok and b_ok:
        mean = (a + b) / 2.0
        gap = abs(a - b)
        if gap > float(opts["sensor_split_abs"]) and gap > float(opts["sensor_split_rel"]) * max(abs(mean), 1e-9):
            flags |= C.SENSOR_SPLIT
        return mean, flags
    if a_ok:
        return a, flags
    if b_ok:
        return b, flags
    return None, flags | C.NO_VALUE


def screen_reference_hour(value: Any, status: Optional[str], opts: Dict[str, Any]) -> Tuple[Optional[float], int]:
    """(value, flags) for one reference-monitor hour.

    ``status`` is "ok", "fault" (a decoded fault or maintenance code),
    "undecoded" (a non-zero status nobody could decode) or None (the
    reference reports no status, e.g. Met One BAMs via AirNow).
    """
    v = _number(value)
    if v is None:
        return None, C.NO_VALUE
    flags = 0
    if not (float(opts["reference_value_min"]) <= v <= float(opts["reference_value_max"])):
        flags |= C.REF_RANGE
    if status == "fault":
        flags |= C.REF_STATUS_FAULT
    elif status == "undecoded":
        flags |= C.REF_STATUS_UNDECODED
    return v, flags


def flag_stuck(values: Sequence[Optional[float]], run: int) -> np.ndarray:
    """True for hours inside a run of at least ``run`` identical consecutive
    hourly values (rounded to 2 decimals). Missing hours break a run."""
    arr = np.array([np.nan if v is None else float(v) for v in values], dtype=float)
    out = np.zeros(len(arr), dtype=bool)
    start = 0
    while start < len(arr):
        if np.isnan(arr[start]):
            start += 1
            continue
        end = start + 1
        key = round(arr[start], 2)
        while end < len(arr) and not np.isnan(arr[end]) and round(arr[end], 2) == key:
            end += 1
        if end - start >= run:
            out[start:end] = True
        start = end
    return out


def is_valid(flags: int, role: str) -> bool:
    mask = C.REFERENCE_INVALIDATING if role == "reference" else C.MEMBER_INVALIDATING
    return not (int(flags) & mask)


def flag_names(flags: int):
    return [name for bit, name in C.FLAG_NAMES.items() if int(flags) & bit]
