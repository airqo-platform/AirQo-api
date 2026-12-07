"""Collocation findings: likely causes in the diagnosis engine's shape.

Comparing devices with each other and with a reference explains failures
the engine can't see from one device alone. For example, a device whose two
sensors agree but which reads well above its peers points to calibration or
placement, not a broken sensor. Titles follow the engine's
"<name> (<kind>) <what>" form so Beacon shows them as "Kind what".
"""
from typing import Any, Dict, List, Optional

from app.services.collocation import constants as C
from app.services.collocation.diagnosis_link import data_loss_kind
from app.services.diagnostics.root_cause import build_diagnosis

# A shift must raise the group's correlation with the reference by this much
# before it is reported: a smooth daily cycle changes little over one hour.
LAG_IMPROVEMENT = 0.02


def _status(reasons: List[Dict[str, Any]], code: str) -> Optional[str]:
    return next((r["status"] for r in reasons if r["code"] == code), None)


def _group_failed(reasons: List[Dict[str, Any]], group: str) -> bool:
    return any(r["group"] == group and r["status"] == C.FAIL for r in reasons)


def _severity(confidence: float) -> str:
    return "HIGH" if confidence >= 80 else "MEDIUM" if confidence >= 50 else "LOW"


def _finish(diagnosis: Dict[str, Any]) -> Dict[str, Any]:
    diagnosis["severity"] = _severity(diagnosis["confidence_percentage"])
    return diagnosis


def device_findings(name: str, metrics: Dict[str, Any], reasons: List[Dict[str, Any]],
                    ctx: Dict[str, Any]) -> List[Dict[str, Any]]:
    findings: List[Dict[str, Any]] = []
    intra = metrics.get("intra") or {}
    peer = metrics.get("peer") or {}
    ref = metrics.get("reference") or {}
    diag = metrics.get("diagnosis") or {}
    intra_failed = _group_failed(reasons, "intra_sensor")
    # The two sensors only "agree" when their comparison actually ran.
    intra_checked = any(r["group"] == "intra_sensor" and r["status"] in (C.PASS, C.WARN) for r in reasons)
    intra_ok = ctx.get("layout") == "dual" and intra_checked and not intra_failed
    single = ctx.get("layout") != "dual"

    if intra_failed:
        suspect = metrics.get("suspect_sensor") or {}
        which = suspect.get("sensor")
        failed = [r.get("message", "") for r in reasons if r["group"] == "intra_sensor" and r["status"] == C.FAIL]
        evidence = [(" ".join(failed) or "Sensor 1 and sensor 2 disagree.", 0.6)]
        bias = intra.get("bias")
        if isinstance(bias, (int, float)) and abs(bias) >= 1:
            evidence.append((f"Sensor 1 reads {bias:+.1f} µg/m³ against sensor 2 on average.", 0.2))
        if suspect:
            other = 1 if which == 2 else 2
            evidence.append((f"Sensor {which} is {suspect.get('mae_suspect')} µg/m³ from the {suspect.get('against')} on "
                             f"average; sensor {other} is {suspect.get('mae_other')}.", 0.25))
        if diag.get("sensor_fault_days"):
            evidence.append((f"The daily diagnosis found a PM sensor fault on {diag['sensor_fault_days']} day(s).",
                             min(0.3, 0.1 * diag["sensor_fault_days"])))
        what = f"fault: sensor {which} reads unlike the {suspect.get('against')}" if which else "fault: its two PM sensors disagree"
        action = (f"Clean or replace PM sensor {which} on {name}, then collocate it again." if which
                  else f"Inspect both PM sensors and their inlets on {name}, then collocate it again.")
        findings.append(_finish(build_diagnosis(
            f"COLLOCATION_SENSOR_FAULT:{name}", f"{name} (sensor) {what}", name, [name], evidence, action,
            category="HARDWARE_FAILURE")))

    if (intra_ok or single) and _status(reasons, "inter_device_bias") == C.FAIL and _status(reasons, "inter_device_r2") in (C.PASS, C.WARN):
        bias = peer.get("relative_bias") or 0.0
        direction = "above" if bias > 0 else "below"
        evidence = [(f"It reads {abs(bias) * 100:.0f}% {direction} the other devices while following their ups and downs "
                     f"(R² {peer.get('r2')}).", 0.7)]
        if intra_ok:
            evidence.append(("Its two sensors agree with each other, so both carry the same offset.", 0.25))
        findings.append(_finish(build_diagnosis(
            f"COLLOCATION_PEER_OFFSET:{name}", f"{name} (calibration) offset: reads {abs(bias) * 100:.0f}% {direction} the other devices",
            name, [name], evidence,
            f"Check {name}'s inlet and flow, then apply the suggested correction or recalibrate it.",
            category="CALIBRATION")))

    if (intra_ok or single) and _status(reasons, "inter_device_r2") == C.FAIL:
        ref_r2_status = _status(reasons, "reference_r2")
        if ref_r2_status in (None, C.NA, C.FAIL, C.INFO):
            evidence = [(f"Its readings track the other devices with R² {peer.get('r2')} only.", 0.6)]
            if ref_r2_status == C.FAIL:
                evidence.append((f"It also tracks the reference poorly (R² {ref.get('r2')}).", 0.25))
            findings.append(_finish(build_diagnosis(
                f"COLLOCATION_PEER_DECORRELATED:{name}", f"{name} (readings) don't follow the other devices",
                name, [name], evidence,
                f"Confirm {name} is physically at the session location and is the device you think it is; "
                "check its inlet for an obstruction or a nearby local source.",
                category="ENVIRONMENTAL")))

    if _status(reasons, "completeness") == C.FAIL:
        comp = metrics.get("completeness") or {}
        kind = data_loss_kind(diag)
        evidence = [(f"It reported in {comp.get('valid_hours')} of {comp.get('elapsed_hours')} hours ({comp.get('pct')}%).", 0.6)]
        if diag.get("data_loss_days"):
            evidence.append((f"The daily diagnosis found data gaps or outages on {diag['data_loss_days']} day(s).",
                             min(0.3, 0.1 * diag["data_loss_days"])))
        action = (f"Check {name}'s power supply, battery and charging." if kind == "power"
                  else f"Check {name}'s network signal, SIM and data plan.")
        findings.append(_finish(build_diagnosis(
            f"COLLOCATION_DATA_LOSS:{name}", f"{name} ({kind}) gaps left data for {comp.get('pct')}% of hours",
            name, [name], evidence, action,
            category="RESOURCE_DEPLETION" if kind == "power" else "CONNECTIVITY")))
    return findings


def session_findings(device_results: List[Dict[str, Any]], session_ctx: Dict[str, Any],
                     targets: Dict[str, Any]) -> List[Dict[str, Any]]:
    """Findings about the whole group or the reference."""
    findings: List[Dict[str, Any]] = []
    ref_name = session_ctx.get("reference_name") or "reference"
    health = session_ctx.get("reference_health") or {}

    if session_ctx.get("has_reference"):
        pct = health.get("pct")
        fault_rate = health.get("status_fault_rate")
        if (pct is not None and pct < 75) or (fault_rate is not None and fault_rate > 0.10):
            evidence = []
            if pct is not None and pct < 75:
                evidence.append((f"The reference has valid data for {pct}% of hours.", 0.6))
            if fault_rate is not None and fault_rate > 0.10:
                evidence.append((f"It reported a fault status in {fault_rate * 100:.0f}% of hours.", 0.5))
            findings.append(_finish(build_diagnosis(
                f"COLLOCATION_REFERENCE_UNRELIABLE:{ref_name}", f"{ref_name} (reference) data is too patchy to judge against",
                ref_name, [ref_name], evidence,
                f"Check {ref_name}'s status, filter tape and data logger; results against it are provisional until it recovers.",
                category="HARDWARE_FAILURE")))

    lag = session_ctx.get("group_lag") or {}
    offset = int(session_ctx.get("reference_offset_hours") or 0)
    if lag.get("best_lag") not in (None, 0) and lag.get("best_r") is not None and lag.get("r_at_zero") is not None \
            and lag["best_r"] - lag["r_at_zero"] > LAG_IMPROVEMENT:
        findings.append(_finish(build_diagnosis(
            "COLLOCATION_TIME_OFFSET:group", f"group (clock) offset: readings line up best {lag['best_lag']:+d} h from the reference",
            "group", [ref_name], [(f"Shifting by {lag['best_lag']:+d} h raises the group's correlation with the reference "
                                    f"from {lag['r_at_zero']} to {lag['best_r']}.", 0.6)],
            f"Set the reference time offset to {offset + int(lag['best_lag'])} h, or check the device and reference clocks.",
            category="CONFIGURATION")))

    place = session_ctx.get("placement")
    if place:
        evidence = [(f"The devices are registered at {len(place['sites'])} sites up to {place['max_km']:.0f} km apart.", 0.6)]
        checked, failed = session_ctx.get("peer_checked") or 0, session_ctx.get("peer_failures") or 0
        if checked and failed:
            evidence.append((f"{failed} of {checked} devices don't follow the other devices.", min(0.35, 0.35 * failed / checked)))
        findings.append(_finish(build_diagnosis(
            "COLLOCATION_NOT_TOGETHER:group", f"group (placement) devices are registered {place['max_km']:.0f} km apart",
            "group", [n for s in place["sites"] for n in s["devices"]], evidence,
            "If the devices are side by side, update their registered sites. If they aren't, collocate them again "
            "with 'in different places' chosen, so they aren't judged against each other.",
            category="CONFIGURATION")))

    members = [d for d in device_results if (d.get("metrics") or {}).get("reference")]
    precision_ok = session_ctx.get("precision_status") in (C.PASS, C.WARN)
    if session_ctx.get("has_reference") and session_ctx.get("same_location") and precision_ok and len(members) >= 3:
        lim = targets["reference"]
        # A device fails the fit when its slope or intercept is out of range;
        # which way it is off comes from its measured bias, since a steep slope
        # and a negative intercept can point opposite ways.
        high = low = 0
        for d in members:
            ref = d["metrics"]["reference"]
            s, b, bias = ref.get("slope"), ref.get("intercept"), ref.get("bias")
            off = (s is not None and not (lim["slope_min"] <= s <= lim["slope_max"])) or \
                (b is not None and abs(b) > lim["intercept_abs_max"])
            if off and bias is not None and bias > 0:
                high += 1
            elif off and bias is not None and bias < 0:
                low += 1
        share = max(high, low) / len(members)
        if share >= 0.75:
            correction = session_ctx.get("group_correction") or {}
            direction = "above" if high > low else "below"
            findings.append(_finish(build_diagnosis(
                "COLLOCATION_GROUP_REFERENCE_BIAS:group", f"group (group) reads {direction} the reference",
                "group", [d["device_name"] for d in members],
                [(f"{max(high, low)} of {len(members)} devices fail the slope or intercept target in the same direction "
                  "while agreeing closely with each other.", 0.7)],
                (f"Apply the group correction corrected = (raw - {correction.get('a')}) / {correction.get('b')}; "
                 "also check the reference's status and distance, and humidity.") if correction else
                "Check the reference's status and distance, and humidity, then recalibrate the group.",
                category="CALIBRATION")))
    return findings
