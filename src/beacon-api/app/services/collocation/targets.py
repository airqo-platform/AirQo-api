"""Merging and validating a session's targets and options.

A session stores the full set in force (defaults merged with its overrides),
so later changes to the defaults never change a finished session's verdict.
"""
import copy
import math
from typing import Any, Dict, Optional

from app.services.collocation.constants import DEFAULT_OPTIONS, DEFAULT_TARGETS

_AVERAGING = {"1h", "24h"}
_STRING_KEYS = {"pollutant", "averaging"}
_PCT_KEYS = {"completeness_min_pct", "nrmse_max_pct", "cv_max_pct"}
_FRACTION_KEYS = {"r2_min", "r_min", "within_tolerance_min", "warn_margin", "relative_error_max",
                  "relative_bias_max", "tolerance_rel", "sensor_split_rel"}
_INT_KEYS = {"valid_days", "valid_hours", "recommended_days", "min_devices_for_precision", "min_pairs", "stuck_hours"}


class TargetsError(ValueError):
    pass


def _merge(base: Dict[str, Any], overrides: Dict[str, Any], path: str = "") -> Dict[str, Any]:
    merged = copy.deepcopy(base)
    for key, value in (overrides or {}).items():
        where = f"{path}{key}"
        if key not in base:
            raise TargetsError(f"Unknown setting '{where}'.")
        if isinstance(base[key], dict):
            if not isinstance(value, dict):
                raise TargetsError(f"'{where}' must be an object.")
            merged[key] = _merge(base[key], value, f"{where}.")
        else:
            merged[key] = _coerce(where, key, value, base[key])
    return merged


def _coerce(where: str, key: str, value: Any, default: Any) -> Any:
    if key in _STRING_KEYS:
        if not isinstance(value, str) or not value.strip():
            raise TargetsError(f"'{where}' must be text.")
        return value.strip()
    if isinstance(default, bool):
        if not isinstance(value, bool):
            raise TargetsError(f"'{where}' must be true or false.")
        return value
    if isinstance(value, bool) or not isinstance(value, (int, float)) or math.isnan(value) or math.isinf(value):
        raise TargetsError(f"'{where}' must be a number.")
    if key in _INT_KEYS:
        if int(value) != value or value < 1:
            raise TargetsError(f"'{where}' must be a whole number of at least 1.")
        return int(value)
    return float(value)


def _check_range(where: str, value: float, low: float, high: float) -> None:
    if not (low <= value <= high):
        raise TargetsError(f"'{where}' must be between {low:g} and {high:g}.")


def merge_targets(overrides: Optional[Dict[str, Any]] = None, base: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    """Defaults (or ``base``) with ``overrides`` applied, validated."""
    targets = _merge(base or DEFAULT_TARGETS, overrides or {})
    if targets["averaging"] not in _AVERAGING:
        raise TargetsError("'averaging' must be '1h' or '24h'.")
    if targets["pollutant"] != "pm2_5":
        raise TargetsError("Only PM2.5 collocation is supported.")
    for key in ("completeness_min_pct",):
        _check_range(key, targets[key], 0, 100)
    _check_range("warn_margin", targets["warn_margin"], 0, 0.5)
    ref = targets["reference"]
    _check_range("reference.r2_min", ref["r2_min"], 0, 1)
    if not (0 < ref["slope_min"] < ref["slope_max"]):
        raise TargetsError("'reference.slope_min' must be above 0 and below 'reference.slope_max'.")
    for key in ("intercept_abs_max", "rmse_max"):
        if ref[key] <= 0:
            raise TargetsError(f"'reference.{key}' must be above 0.")
    _check_range("reference.nrmse_max_pct", ref["nrmse_max_pct"], 0, 1000)
    prec = targets["precision"]
    if prec["sd_max"] <= 0:
        raise TargetsError("'precision.sd_max' must be above 0.")
    _check_range("precision.cv_max_pct", prec["cv_max_pct"], 0, 1000)
    intra = targets["intra_sensor"]
    _check_range("intra_sensor.r_min", intra["r_min"], -1, 1)
    _check_range("intra_sensor.within_tolerance_min", intra["within_tolerance_min"], 0, 1)
    if intra["relative_error_max"] <= 0 or intra["tolerance_abs"] < 0 or intra["tolerance_rel"] < 0:
        raise TargetsError("'intra_sensor' limits must be positive.")
    inter = targets["inter_device"]
    _check_range("inter_device.r2_min", inter["r2_min"], 0, 1)
    if inter["relative_bias_max"] <= 0:
        raise TargetsError("'inter_device.relative_bias_max' must be above 0.")
    if targets["min_data"]["min_devices_for_precision"] < 2:
        raise TargetsError("'min_data.min_devices_for_precision' must be at least 2.")
    return targets


def merge_options(overrides: Optional[Dict[str, Any]] = None, base: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
    options = _merge(base or DEFAULT_OPTIONS, overrides or {})
    if options["value_min"] >= options["value_max"]:
        raise TargetsError("'value_min' must be below 'value_max'.")
    if options["reference_value_min"] >= options["reference_value_max"]:
        raise TargetsError("'reference_value_min' must be below 'reference_value_max'.")
    if options["sensor_split_abs"] < 0 or options["sensor_split_rel"] < 0:
        raise TargetsError("Sensor split limits must not be negative.")
    if options["stuck_hours"] < 2:
        raise TargetsError("'stuck_hours' must be at least 2.")
    return options
