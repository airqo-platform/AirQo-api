"""Turning collocation metrics into verdicts with reasons.

Each check yields a reason: {code, group, metric, value, limit, status,
message}. A device fails when any check fails; it has insufficient data
when a required check couldn't run; it warns when a value sits within the
warn margin of its limit; otherwise it passes. Checks that only inform
(reference comparisons for devices that aren't together) never decide.
"""
from typing import Any, Dict, List, Optional

from app.services.collocation import constants as C


def _reason(code: str, group: str, status: str, message: str, metric: Optional[str] = None,
            value: Any = None, limit: Any = None) -> Dict[str, Any]:
    return {"code": code, "group": group, "metric": metric, "value": value, "limit": limit,
            "status": status, "message": message}


def _near(value: float, limit: float, margin: float) -> bool:
    return abs(value - limit) <= margin * max(abs(limit), 1e-9)


def _at_least(code, group, metric, value, limit, margin, label, unit="") -> Dict[str, Any]:
    if value is None:
        return _reason(code, group, C.NA, f"{label} couldn't be worked out.", metric, None, limit)
    if value < limit:
        return _reason(code, group, C.FAIL, f"{label} {value:g}{unit} is below the target of {limit:g}{unit}.", metric, value, limit)
    status = C.WARN if _near(value, limit, margin) else C.PASS
    return _reason(code, group, status, f"{label} {value:g}{unit} meets the target of {limit:g}{unit}.", metric, value, limit)


def _at_most(code, group, metric, value, limit, margin, label, unit="") -> Dict[str, Any]:
    if value is None:
        return _reason(code, group, C.NA, f"{label} couldn't be worked out.", metric, None, limit)
    if value > limit:
        return _reason(code, group, C.FAIL, f"{label} {value:g}{unit} is above the limit of {limit:g}{unit}.", metric, value, limit)
    status = C.WARN if _near(value, limit, margin) else C.PASS
    return _reason(code, group, status, f"{label} {value:g}{unit} is within the limit of {limit:g}{unit}.", metric, value, limit)


def _either(code, group, first: Dict[str, Any], second: Dict[str, Any], label: str) -> Dict[str, Any]:
    """Passes when either alternative passes (EPA: RMSE or NRMSE, SD or CV)."""
    statuses = {first["status"], second["status"]}
    for status in (C.PASS, C.WARN):
        if status in statuses:
            chosen = first if first["status"] == status else second
            return {**chosen, "code": code, "group": group,
                    "message": f"{label}: {chosen['message']}"}
    if C.FAIL in statuses:
        return {**first, "code": code, "group": group, "status": C.FAIL,
                "message": f"{label}: {first['message']} {second['message']}"}
    return _reason(code, group, C.NA, f"{label} couldn't be worked out.", first["metric"])


def _as_info(reason: Dict[str, Any]) -> Dict[str, Any]:
    if reason["status"] in (C.PASS, C.WARN, C.FAIL):
        return {**reason, "status": C.INFO}
    return reason


def evaluate_device(metrics: Dict[str, Any], ctx: Dict[str, Any], targets: Dict[str, Any]) -> Dict[str, Any]:
    """{verdict, reasons} for one member device.

    ``metrics``: completeness, intra (or None), peer (or None), reference (or
    None), excluded_days, diagnosed_days.
    ``ctx``: layout, same_location, has_reference, device_count,
    reference_reliable.
    """
    margin = float(targets.get("warn_margin", 0.1))
    min_data = targets["min_data"]
    reasons: List[Dict[str, Any]] = []
    required_na = False

    comp = metrics.get("completeness") or {}
    if not comp.get("elapsed_hours"):
        reasons.append(_reason("completeness", "completeness", C.NA,
                               "No hours have passed for this device yet.", "pct"))
        required_na = True
    else:
        r = _at_least("completeness", "completeness", "pct", comp.get("pct"),
                      float(targets["completeness_min_pct"]), margin, "Data completeness", "%")
        reasons.append(r)

    if ctx.get("layout") == "dual":
        intra = metrics.get("intra")
        lim = targets["intra_sensor"]
        if not intra or intra.get("paired_count", 0) < int(lim["min_pairs"]):
            reasons.append(_reason("intra_sensor", "intra_sensor", C.NA,
                                   "Too few hours with both sensors to compare them.", "correlation"))
            required_na = True
        else:
            reasons.append(_at_least("intra_sensor_r", "intra_sensor", "correlation", intra.get("correlation"),
                                     float(lim["r_min"]), margin, "Sensor 1 vs sensor 2 correlation"))
            reasons.append(_at_most("intra_sensor_error", "intra_sensor", "relative_error", intra.get("relative_error"),
                                    float(lim["relative_error_max"]), margin, "Sensor 1 vs sensor 2 relative error"))
            if intra.get("within_tolerance_rate") is not None:
                reasons.append(_at_least("intra_sensor_tolerance", "intra_sensor", "within_tolerance_rate",
                                         intra["within_tolerance_rate"], float(lim["within_tolerance_min"]), margin,
                                         "Share of hours the two sensors agree"))

    peers_apply = ctx.get("same_location") and int(ctx.get("device_count", 0)) >= C.MIN_DEVICES_FOR_PEERS
    if peers_apply:
        peer = metrics.get("peer")
        lim = targets["inter_device"]
        if not peer or peer.get("n", 0) < int(min_data["valid_hours"]):
            reasons.append(_reason("inter_device", "inter_device", C.NA,
                                   "Too few hours overlapping with the other devices.", "r2"))
            required_na = True
        else:
            reasons.append(_at_least("inter_device_r2", "inter_device", "r2", peer.get("r2"),
                                     float(lim["r2_min"]), margin, "R² against the other devices"))
            rel = peer.get("relative_bias")
            reasons.append(_at_most("inter_device_bias", "inter_device", "relative_bias",
                                    None if rel is None else abs(rel), float(lim["relative_bias_max"]), margin,
                                    "Offset from the other devices (share of their level)"))

    if ctx.get("has_reference"):
        ref = metrics.get("reference")
        lim = targets["reference"]
        averaging = targets["averaging"]
        needed = int(min_data["valid_days"]) if averaging == "24h" else int(min_data["valid_hours"])
        unit = "days" if averaging == "24h" else "hours"
        decides = bool(ctx.get("same_location"))
        group_reasons: List[Dict[str, Any]] = []
        if not ref or ref.get("n", 0) < needed:
            have = (ref or {}).get("n", 0)
            group_reasons.append(_reason("reference", "reference", C.NA,
                                         f"{have} valid {unit} with the reference; {needed} are needed.", "r2"))
            if decides:
                required_na = True
        else:
            group_reasons.append(_at_least("reference_r2", "reference", "r2", ref.get("r2"), float(lim["r2_min"]),
                                           margin, "R² against the reference"))
            slope = ref.get("slope")
            if slope is None:
                group_reasons.append(_reason("reference_slope", "reference", C.NA, "Slope couldn't be worked out.", "slope"))
            elif slope < lim["slope_min"] or slope > lim["slope_max"]:
                group_reasons.append(_reason("reference_slope", "reference", C.FAIL,
                                             f"Slope {slope:g} is outside {lim['slope_min']:g} to {lim['slope_max']:g}.",
                                             "slope", slope, [lim["slope_min"], lim["slope_max"]]))
            else:
                near = _near(slope, lim["slope_min"], margin) or _near(slope, lim["slope_max"], margin)
                group_reasons.append(_reason("reference_slope", "reference", C.WARN if near else C.PASS,
                                             f"Slope {slope:g} is within {lim['slope_min']:g} to {lim['slope_max']:g}.",
                                             "slope", slope, [lim["slope_min"], lim["slope_max"]]))
            intercept = ref.get("intercept")
            group_reasons.append(_at_most("reference_intercept", "reference", "intercept",
                                          None if intercept is None else abs(intercept),
                                          float(lim["intercept_abs_max"]), margin, "Intercept size", " µg/m³"))
            group_reasons.append(_either(
                "reference_error", "reference",
                _at_most("reference_rmse", "reference", "rmse", ref.get("rmse"), float(lim["rmse_max"]), margin, "RMSE", " µg/m³"),
                _at_most("reference_nrmse", "reference", "nrmse_pct", ref.get("nrmse_pct"), float(lim["nrmse_max_pct"]), margin, "NRMSE", "%"),
                "Error against the reference",
            ))
        if not decides:
            group_reasons = [_as_info(r) for r in group_reasons]
            group_reasons.append(_reason("reference_not_together", "reference", C.INFO,
                                         "The devices aren't together, so the reference comparison is for information only."))
        reasons.extend(group_reasons)
        if decides and ctx.get("reference_reliable") is False:
            reasons.append(_reason("reference_unreliable", "reference", C.WARN,
                                   "The reference's own data is patchy or faulty, so these results are provisional."))
        if decides and ref and averaging == "24h" and 0 < ref.get("n", 0) < int(min_data["recommended_days"]):
            reasons.append(_reason("provisional", "reference", C.WARN,
                                   f"Only {ref['n']} valid days with the reference; {min_data['recommended_days']} are recommended.",
                                   "n", ref["n"], min_data["recommended_days"]))

    diagnosed = int(metrics.get("diagnosed_days") or 0)
    excluded = int(metrics.get("excluded_days") or 0)
    if excluded:
        share = excluded / max(diagnosed, 1)
        status = C.WARN if share > 0.2 else C.INFO
        reasons.append(_reason("diagnosis_excluded", "diagnosis", status,
                               f"{excluded} day{'s' if excluded != 1 else ''} set aside because the diagnosis found a PM sensor fault.",
                               "excluded_days", excluded))

    statuses = [r["status"] for r in reasons]
    if C.FAIL in statuses:
        verdict = C.FAIL
    elif required_na:
        verdict = C.INSUFFICIENT
    elif C.WARN in statuses:
        verdict = C.WARN
    else:
        verdict = C.PASS
    return {"verdict": verdict, "reasons": reasons}


def evaluate_session(device_verdicts: List[str], precision: Optional[Dict[str, Any]], ctx: Dict[str, Any],
                     targets: Dict[str, Any]) -> Dict[str, Any]:
    """{verdict, counts, precision_status, reasons} for the whole session."""
    margin = float(targets.get("warn_margin", 0.1))
    counts = {v: device_verdicts.count(v) for v in C.VERDICTS}
    reasons: List[Dict[str, Any]] = []
    precision_status = None
    min_devices = int(targets["min_data"]["min_devices_for_precision"])
    if ctx.get("same_location") and len(device_verdicts) >= min_devices:
        lim = targets["precision"]
        if not precision or precision.get("n_points", 0) < (
            int(targets["min_data"]["valid_days"]) if targets["averaging"] == "24h" else int(targets["min_data"]["valid_hours"])
        ):
            reason = _reason("precision", "precision", C.NA, "Too few time points with enough devices reporting.", "sd")
        else:
            reason = _either(
                "precision", "precision",
                _at_most("precision_sd", "precision", "sd", precision.get("sd"), float(lim["sd_max"]), margin,
                         "Between-device SD", " µg/m³"),
                _at_most("precision_cv", "precision", "cv_pct", precision.get("cv_pct"), float(lim["cv_max_pct"]), margin,
                         "Between-device CV", "%"),
                "Precision",
            )
        reasons.append(reason)
        precision_status = reason["status"]

    total = len(device_verdicts)
    failed_share = counts[C.FAIL] / total if total else 0.0
    if precision_status == C.FAIL or (total and failed_share >= 0.25):
        verdict = C.FAIL
    elif total == 0 or counts[C.INSUFFICIENT] == total or precision_status == C.NA:
        verdict = C.INSUFFICIENT
    elif counts[C.FAIL] or counts[C.WARN] or counts[C.INSUFFICIENT] or precision_status == C.WARN:
        verdict = C.WARN
    else:
        verdict = C.PASS
    return {"verdict": verdict, "counts": counts, "precision_status": precision_status, "reasons": reasons}
