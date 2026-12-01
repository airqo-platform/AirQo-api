"""
Suggested Next Step for a Diagnosed Issue
─────────────────────────────────────────
Each issue gets an ``action``, the maintenance step that usually clears it, and an
``impact``, what the finding can mean for the device's data:

- ``accuracy``: the measured values may be off, so check them before relying on them
  (findings on a sensor).
- ``gaps``: the main effect is missing hours of data (findings on power, charging or the
  connection, and readings that never arrived).
- ``other``: neither of the above, e.g. a cooling unit running warm.

Both are fixed templates over the issue's check type and its component type (the profile's
``subsystem``), so they work for issues stored before this module existed and need no
migration. Unknown check or component types get a general wording rather than an error.
"""
from typing import Optional, Tuple

IMPACT_ACCURACY = "accuracy"
IMPACT_GAPS = "gaps"
IMPACT_OTHER = "other"

# Paired-reading checks are about the values themselves, whatever the component type.
_PAIR_CHECKS = {"SENSOR_DISAGREEMENT", "SENSOR_ERROR_MARGIN"}
# Checks whose finding is about readings that never arrived.
_GAP_CHECKS = {"DATA_GAPS", "LOW_CHARGE_OUTAGE", "METRIC_MISSING"}
# Component types whose other findings (low, high, fast-changing values) lead to missing hours.
_GAP_SUBSYSTEMS = {"battery", "power", "solar", "connectivity", "communication", "modem"}

_ACTIONS = {
    ("battery", "METRIC_BELOW_MIN"): "Check the charging (solar panel, charger and wiring), then the battery; replace the pack if it can't last the night.",
    ("battery", "METRIC_ABOVE_MAX"): "Check the charge controller; the battery is being charged above its safe level.",
    ("battery", "METRIC_RATE_EXCEEDED"): "Test the battery's capacity and plan a replacement if it drains faster than a healthy pack.",
    ("battery", "LOW_CHARGE_OUTAGE"): "Clean the solar panel and make sure nothing shades it, then check the charger, so the battery lasts the night.",
    ("connectivity", "METRIC_BELOW_MIN"): "Move or reorient the antenna, or check the network operator's coverage at the site.",
    ("connectivity", "DATA_GAPS"): "Check the SIM's data balance and the signal at the site; restart the device if it stays offline.",
    ("sensor", "SENSOR_DISAGREEMENT"): "Clean both sensor inlets, then compare them with a reference; recalibrate or swap the one that drifts.",
    ("sensor", "SENSOR_ERROR_MARGIN"): "Clean both sensor inlets, then compare them with a reference; recalibrate or swap the one that drifts.",
    ("sensor", "METRIC_STUCK"): "Restart the device; if the reading stays flat, reseat or replace the sensor.",
    ("sensor", "METRIC_MISSING"): "Check the sensor's cable and connector; the device is reporting without this reading.",
    ("sensor", "METRIC_ABOVE_MAX"): "Check the sensor inlet for dust or insects, and compare with a nearby device.",
    ("sensor", "METRIC_BELOW_MIN"): "Check that the sensor is powered and its inlet is clear, and compare with a nearby device.",
    ("sensor", "METRIC_RATE_EXCEEDED"): "Look for a loose connection or a source right next to the device, and compare with a nearby device.",
}

# Any component type, by check.
_CHECK_ACTIONS = {
    "DEGRADING_TREND": "Getting worse over the last days but still within limits: plan a check of the {part} before it reaches its limit.",
    "DATA_GAPS": "Check power and the network at the site; the device was offline for part of the day.",
    "LOW_CHARGE_OUTAGE": "Check the charging so the battery lasts the night.",
    "METRIC_MISSING": "Check the {part}'s connection; the device is reporting without this reading.",
    "METRIC_STUCK": "Restart the device; if the reading stays flat, check the {part}'s connection.",
    "SENSOR_DISAGREEMENT": "Compare the paired readings with a reference; recalibrate or swap the one that drifts.",
    "SENSOR_ERROR_MARGIN": "Compare the paired readings with a reference; recalibrate or swap the one that drifts.",
}

_PARTS = {"battery": "battery", "sensor": "sensor", "connectivity": "connection"}


def _key(value: Optional[str]) -> str:
    return (value or "").strip().lower()


def _part(subsystem: str, component_name: Optional[str]) -> str:
    if subsystem in _PARTS:
        return _PARTS[subsystem]
    if subsystem and subsystem != "unknown":
        return subsystem.replace("_", " ")
    return (component_name or "component").replace("_", " ")


def check_from_code(issue_code: Optional[str]) -> str:
    """``"METRIC_BELOW_MIN:device_battery.battery_voltage"`` → ``"METRIC_BELOW_MIN"``."""
    return (issue_code or "").split(":", 1)[0]


def issue_impact(check_type: Optional[str], subsystem: Optional[str]) -> str:
    check, kind = (check_type or "").strip().upper(), _key(subsystem)
    if "sensor" in kind:
        return IMPACT_GAPS if check in _GAP_CHECKS else IMPACT_ACCURACY
    if check in _GAP_CHECKS:
        return IMPACT_GAPS
    if check in _PAIR_CHECKS:
        return IMPACT_ACCURACY
    # A stuck battery or signal reading says nothing about the data's completeness.
    if kind in _GAP_SUBSYSTEMS and check != "METRIC_STUCK":
        return IMPACT_GAPS
    return IMPACT_OTHER


def issue_action(check_type: Optional[str], subsystem: Optional[str], component_name: Optional[str] = None) -> str:
    check, kind = (check_type or "").strip().upper(), _key(subsystem)
    part = _part(kind, component_name)
    if (kind, check) in _ACTIONS:
        return _ACTIONS[(kind, check)]
    if check in _CHECK_ACTIONS:
        return _CHECK_ACTIONS[check].format(part=part)
    return f"Look at the {part} on the next visit and compare with the device's recent days."


def issue_guidance(
    check_type: Optional[str], subsystem: Optional[str], component_name: Optional[str] = None
) -> Tuple[str, str]:
    """(action, impact) for one issue."""
    return issue_action(check_type, subsystem, component_name), issue_impact(check_type, subsystem)
