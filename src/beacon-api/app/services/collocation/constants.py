"""Constants shared by the collocation analysis."""
import copy
from typing import Any, Dict

ENGINE_VERSION = "collocation-1.0.0"

# ── Hour flags (bitmask stored in collocation_hourly.flags) ──────────────────
S1_MISSING = 1
S2_MISSING = 2
S1_RANGE = 4
S2_RANGE = 8
SENSOR_SPLIT = 16          # the two sensors disagree too much to trust either
STUCK = 32                 # the same value for too many hours in a row
LOW_COUNT = 64             # informational: fewer readings than expected in the hour
REF_STATUS_FAULT = 128     # the reference reported a fault status
REF_RANGE = 256            # the reference value is out of range
REF_STATUS_UNDECODED = 512 # the reference reported a status that could not be decoded
NO_VALUE = 1024            # no usable value at all

MEMBER_INVALIDATING = SENSOR_SPLIT | STUCK | NO_VALUE
REFERENCE_INVALIDATING = REF_STATUS_FAULT | REF_RANGE | REF_STATUS_UNDECODED | STUCK | NO_VALUE

FLAG_NAMES = {
    S1_MISSING: "sensor_1_missing",
    S2_MISSING: "sensor_2_missing",
    S1_RANGE: "sensor_1_out_of_range",
    S2_RANGE: "sensor_2_out_of_range",
    SENSOR_SPLIT: "sensors_split",
    STUCK: "stuck",
    LOW_COUNT: "few_readings",
    REF_STATUS_FAULT: "reference_fault",
    REF_RANGE: "reference_out_of_range",
    REF_STATUS_UNDECODED: "reference_status_unknown",
    NO_VALUE: "no_value",
}

# ── Verdicts ──────────────────────────────────────────────────────────────────
PASS = "pass"
WARN = "warn"
FAIL = "fail"
INSUFFICIENT = "insufficient_data"
NA = "na"
INFO = "info"
VERDICTS = (PASS, WARN, FAIL, INSUFFICIENT)

MAX_REFERENCES = 3
MIN_DEVICES_FOR_PEERS = 3

# US EPA PM2.5 sensor performance targets (base testing), with the
# intra-sensor thresholds the diagnosis engine already uses. Every value can
# be overridden per session; the set in force is frozen when a session ends.
DEFAULT_TARGETS: Dict[str, Any] = {
    "pollutant": "pm2_5",
    "averaging": "24h",
    "completeness_min_pct": 75.0,
    "reference": {
        "r2_min": 0.70,
        "slope_min": 0.65,
        "slope_max": 1.35,
        "intercept_abs_max": 5.0,
        "rmse_max": 7.0,
        "nrmse_max_pct": 30.0,
    },
    "precision": {
        "sd_max": 5.0,
        "cv_max_pct": 30.0,
    },
    "intra_sensor": {
        "r_min": 0.65,
        "relative_error_max": 0.35,
        "within_tolerance_min": 0.70,
        "tolerance_abs": 5.0,
        "tolerance_rel": 0.20,
        "min_pairs": 10,
    },
    "inter_device": {
        "r2_min": 0.70,
        "relative_bias_max": 0.30,
    },
    "min_data": {
        "valid_days": 7,
        "valid_hours": 72,
        "recommended_days": 30,
        "min_devices_for_precision": 3,
    },
    "warn_margin": 0.10,
}

DEFAULT_OPTIONS: Dict[str, Any] = {
    "exclude_engine_failing_days": True,
    "sensor_split_abs": 5.0,
    "sensor_split_rel": 0.70,
    "stuck_hours": 6,
    "value_min": 0.0,
    "value_max": 1000.0,
    "reference_value_min": -5.0,
    "reference_value_max": 985.0,
}


def default_targets() -> Dict[str, Any]:
    return copy.deepcopy(DEFAULT_TARGETS)


def default_options() -> Dict[str, Any]:
    return copy.deepcopy(DEFAULT_OPTIONS)
