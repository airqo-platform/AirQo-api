"""Turning collocation metrics into verdicts with reasons.

Each check yields a reason:

    {code, group, label, title, short, message, metric, value, limit, status}

``label`` names the check ("Data completeness"); ``title`` says what the
result means ("Too little data" when it fails); ``short`` is the number
against its target ("66% of hours, needs 75%"); ``message`` explains it in a
sentence or two, with what usually causes it.

A device fails when any check fails; it has insufficient data when a
required check couldn't run; it warns when a value sits within the warn
margin of its limit; otherwise it passes. Checks that only inform (reference
comparisons for devices that aren't together) never decide.
"""
from typing import Any, Dict, List, Optional

from app.services.collocation import constants as C

# A session fails when this share of its devices fail, or precision fails.
FAILED_SHARE_FAILS_SESSION = 0.25


def _num(value: Any, places: int = 2) -> str:
    """A number as people read it: 0.21, 66, 0.002, +3.4."""
    if value is None:
        return "?"
    v = float(value)
    if v != 0 and abs(v) < 10 ** -places:
        return f"{v:.1g}"
    text = f"{v:.{places}f}".rstrip("0").rstrip(".")
    return "0" if text in ("-0", "") else text


def _share(fraction: Any) -> str:
    return "?" if fraction is None else f"{float(fraction) * 100:.0f}%"


def _beside(value: Any, limit: Any, places: int = 1) -> str:
    """A value with enough decimals that it doesn't read as the limit it misses: 30.05 beside 30, not 30."""
    if value is None or limit is None or float(value) == float(limit):
        return _num(value, places)
    for p in range(places, 4):
        if _num(value, p) != _num(limit, p):
            return _num(value, p)
    return _num(value, 4)


def _pct(value: Any, limit: Any = None) -> str:
    return "?" if value is None else f"{_beside(value, limit)}%"


def _reason(code: str, group: str, status: str, label: str, title: str, short: str, message: str,
            metric: Optional[str] = None, value: Any = None, limit: Any = None) -> Dict[str, Any]:
    return {"code": code, "group": group, "label": label, "title": title, "short": short, "message": message,
            "metric": metric, "value": value, "limit": limit, "status": status}


def _near(value: float, limit: float, margin: float) -> bool:
    return abs(value - limit) <= margin * max(abs(limit), 1e-9)


def _status_min(value: Optional[float], limit: float, margin: float) -> str:
    if value is None:
        return C.NA
    if value < limit:
        return C.FAIL
    return C.WARN if _near(value, limit, margin) else C.PASS


def _status_max(value: Optional[float], limit: float, margin: float) -> str:
    if value is None:
        return C.NA
    if value > limit:
        return C.FAIL
    return C.WARN if _near(value, limit, margin) else C.PASS


def _either_status(a: str, b: str) -> str:
    """EPA alternatives (RMSE or NRMSE, SD or CV): the better of the two."""
    for status in (C.PASS, C.WARN, C.FAIL):
        if status in (a, b):
            return status
    return C.NA


def _title(status: str, label: str, problem: str) -> str:
    if status == C.FAIL:
        return problem
    if status == C.WARN:
        return f"{label} close to the limit"
    if status == C.NA:
        return f"{label} couldn't be checked"
    return label


def _as_info(reason: Dict[str, Any]) -> Dict[str, Any]:
    if reason["status"] in (C.PASS, C.WARN, C.FAIL):
        return {**reason, "status": C.INFO}
    return reason


# ── Device checks ─────────────────────────────────────────────────────────────

def _completeness(comp: Dict[str, Any], limit: float, margin: float) -> Dict[str, Any]:
    label = "Data completeness"
    pct, valid, elapsed = comp.get("pct"), comp.get("valid_hours"), comp.get("elapsed_hours")
    status = _status_min(pct, limit, margin)
    said = f"It sent usable readings in {valid} of {elapsed} hours ({_pct(pct, limit)})"
    if status == C.FAIL:
        message = (f"{said}; at least {limit:g}% is needed to judge it fairly. Missing hours usually mean power or "
                   "network outages; hours with faulty readings, or on days the diagnosis found a sensor fault, "
                   "count as missing too.")
    elif status == C.NA:
        message = "Its completeness couldn't be worked out."
    else:
        message = f"{said}; the target is at least {limit:g}%."
    return _reason("completeness", "completeness", status, label, _title(status, label, "Too little data"),
                   f"{_pct(pct, limit)} of hours, needs {limit:g}%", message, "pct", pct, limit)


def _intra(intra: Dict[str, Any], lim: Dict[str, Any], margin: float) -> List[Dict[str, Any]]:
    out = []
    r, r_min = intra.get("correlation"), float(lim["r_min"])
    label = "Sensor 1 vs sensor 2 correlation"
    status = _status_min(r, r_min, margin)
    if status == C.FAIL:
        message = (f"Its two PM sensors rise and fall together with a correlation of only {_num(r)} (at least "
                   f"{_num(r_min)} is needed). Both sensors breathe the same air, so at least one of them is faulty, "
                   "dirty or blocked.")
    else:
        message = f"Its two PM sensors rise and fall together (correlation {_num(r)}; at least {_num(r_min)} is needed)."
    out.append(_reason("intra_sensor_r", "intra_sensor", status, label,
                       _title(status, label, "Its two sensors disagree"),
                       f"r {_num(r)}, needs {_num(r_min)}", message, "correlation", r, r_min))

    err, err_max = intra.get("relative_error"), float(lim["relative_error_max"])
    label = "Sensor 1 vs sensor 2 difference"
    status = _status_max(err, err_max, margin)
    if status == C.FAIL:
        message = (f"Its two PM sensors differ by {_share(err)} of their level on average (at most {_share(err_max)} "
                   "is allowed), so one of them reads high or low.")
    else:
        message = f"Its two PM sensors differ by {_share(err)} of their level on average (at most {_share(err_max)})."
    out.append(_reason("intra_sensor_error", "intra_sensor", status, label,
                       _title(status, label, "Its two sensors read different levels"),
                       f"{_share(err)} apart, at most {_share(err_max)}", message, "relative_error", err, err_max))

    rate = intra.get("within_tolerance_rate")
    if rate is not None:
        rate_min = float(lim["within_tolerance_min"])
        band = f"within {float(lim['tolerance_abs']):g} µg/m³ or {_share(lim['tolerance_rel'])}"
        label = "Hours the two sensors agree"
        status = _status_min(rate, rate_min, margin)
        if status == C.FAIL:
            message = (f"Its two PM sensors agreed ({band}) in only {_share(rate)} of hours; at least {_share(rate_min)} "
                       "is needed.")
        else:
            message = f"Its two PM sensors agreed ({band}) in {_share(rate)} of hours; at least {_share(rate_min)} is needed."
        out.append(_reason("intra_sensor_tolerance", "intra_sensor", status, label,
                           _title(status, label, "Its two sensors seldom agree"),
                           f"{_share(rate)} of hours, needs {_share(rate_min)}", message, "within_tolerance_rate",
                           rate, rate_min))
    return out


def _peer(peer: Dict[str, Any], lim: Dict[str, Any], margin: float) -> List[Dict[str, Any]]:
    out = []
    r2, r2_min = peer.get("r2"), float(lim["r2_min"])
    label = "Tracking the other devices (R²)"
    status = _status_min(r2, r2_min, margin)
    if status == C.FAIL:
        message = (f"Its readings follow the other devices with R² {_num(r2)} (at least {_num(r2_min)} is needed). "
                   "Devices side by side should rise and fall together, so it is sampling different air (it isn't "
                   "at the same place, or sits near a local source) or it is faulty.")
    else:
        message = f"Its readings follow the other devices with R² {_num(r2)} (at least {_num(r2_min)} is needed)."
    out.append(_reason("inter_device_r2", "inter_device", status, label,
                       _title(status, label, "Doesn't follow the other devices"),
                       f"R² {_num(r2)}, needs {_num(r2_min)}", message, "r2", r2, r2_min))

    rel, rel_max = peer.get("relative_bias"), float(lim["relative_bias_max"])
    size = None if rel is None else abs(rel)
    direction = "above" if (rel or 0) > 0 else "below"
    label = "Level against the other devices"
    status = _status_max(size, rel_max, margin)
    if status == C.FAIL:
        problem = "Reads higher than the other devices" if direction == "above" else "Reads lower than the other devices"
        message = (f"It reads {_share(size)} {direction} the other devices on average (at most {_share(rel_max)} either "
                   "way). When its own two sensors agree, this points to calibration or a blocked inlet rather than a "
                   "broken sensor.")
    else:
        problem = ""
        message = f"It reads {_share(size)} {direction} the other devices on average (at most {_share(rel_max)} either way)."
    signed = "?" if rel is None else f"{'+' if rel > 0 else '−' if rel < 0 else ''}{_share(size)}"
    out.append(_reason("inter_device_bias", "inter_device", status, label, _title(status, label, problem),
                       f"{signed} vs the others, at most ±{_share(rel_max)}", message, "relative_bias", size, rel_max))
    return out


def _reference(ref: Dict[str, Any], lim: Dict[str, Any], margin: float, averaging: str) -> List[Dict[str, Any]]:
    out = []
    avg = "daily" if averaging == "24h" else "hourly"

    r2, r2_min = ref.get("r2"), float(lim["r2_min"])
    label = "Tracking the reference (R²)"
    status = _status_min(r2, r2_min, margin)
    if status == C.FAIL:
        message = (f"Its {avg} averages follow the reference monitor with R² {_num(r2)} (at least {_num(r2_min)} is "
                   "needed), so its readings don't rise and fall with the true level.")
    else:
        message = f"Its {avg} averages follow the reference monitor with R² {_num(r2)} (at least {_num(r2_min)} is needed)."
    out.append(_reason("reference_r2", "reference", status, label, _title(status, label, "Doesn't follow the reference"),
                       f"R² {_num(r2)}, needs {_num(r2_min)}", message, "r2", r2, r2_min))

    slope, lo, hi = ref.get("slope"), float(lim["slope_min"]), float(lim["slope_max"])
    label = "Response to changes (slope)"
    allowed = f"{_num(lo)} to {_num(hi)}"
    if slope is None:
        out.append(_reason("reference_slope", "reference", C.NA, label, _title(C.NA, label, ""), "slope unknown",
                           "The slope couldn't be worked out.", "slope", None, [lo, hi]))
    else:
        rises = f"When the reference rises by 10 µg/m³ it rises by {_num(slope * 10, 1)}"
        if slope < lo or slope > hi:
            over = slope > hi
            status = C.FAIL
            problem = "Over-reads as pollution rises" if over else "Under-reads as pollution rises"
            message = (f"{rises} (slope {_num(slope)}; {allowed} is allowed), so it "
                       f"{'over' if over else 'under'}-reads more the dirtier the air gets.")
        else:
            status = C.WARN if (_near(slope, lo, margin) or _near(slope, hi, margin)) else C.PASS
            problem = ""
            message = f"{rises} (slope {_num(slope)}; {allowed} is allowed)."
        out.append(_reason("reference_slope", "reference", status, label, _title(status, label, problem),
                           f"slope {_num(slope)}, allowed {allowed}", message, "slope", slope, [lo, hi]))

    intercept, b_max = ref.get("intercept"), float(lim["intercept_abs_max"])
    size = None if intercept is None else abs(intercept)
    label = "Offset in clean air (intercept)"
    status = _status_max(size, b_max, margin)
    signed = "?" if intercept is None else f"{intercept:+.1f}"
    if status == C.FAIL:
        problem = "Reads too high in clean air" if intercept > 0 else "Reads too low in clean air"
        message = (f"Its fit against the reference starts {signed} µg/m³ off (at most ±{b_max:g} µg/m³ is allowed): a "
                   "constant offset added to every reading.")
    else:
        problem = ""
        message = f"Its fit against the reference starts {signed} µg/m³ off (at most ±{b_max:g} µg/m³ is allowed)."
    out.append(_reason("reference_intercept", "reference", status, label, _title(status, label, problem),
                       f"{signed} µg/m³, at most ±{b_max:g}", message, "intercept", size, b_max))

    rmse, nrmse = ref.get("rmse"), ref.get("nrmse_pct")
    rmse_max, nrmse_max = float(lim["rmse_max"]), float(lim["nrmse_max_pct"])
    s_rmse, s_nrmse = _status_max(rmse, rmse_max, margin), _status_max(nrmse, nrmse_max, margin)
    status = _either_status(s_rmse, s_nrmse)
    label = "Error against the reference"
    if status == C.NA:
        message = "The error against the reference couldn't be worked out."
    else:
        message = (f"Its {avg} averages are {_beside(rmse, rmse_max)} µg/m³ from the reference (RMSE), {_pct(nrmse, nrmse_max)} of the "
                   f"reference level (NRMSE). It passes if RMSE is at most {rmse_max:g} µg/m³ or NRMSE at most "
                   f"{nrmse_max:g}%.")
    use_nrmse = status in (C.PASS, C.WARN) and s_nrmse == status and s_rmse != status
    out.append(_reason("reference_error", "reference", status, label, _title(status, label, "Too far from the reference"),
                       f"RMSE {_beside(rmse, rmse_max)} µg/m³ / NRMSE {_pct(nrmse, nrmse_max)}, at most {rmse_max:g} or {nrmse_max:g}%",
                       message, "nrmse_pct" if use_nrmse else "rmse", nrmse if use_nrmse else rmse,
                       nrmse_max if use_nrmse else rmse_max))
    return out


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
        reasons.append(_reason("completeness", "completeness", C.NA, "Data completeness", "No hours have passed yet",
                               "no hours yet", "No hours have passed for this device yet.", "pct"))
        required_na = True
    else:
        reasons.append(_completeness(comp, float(targets["completeness_min_pct"]), margin))

    if ctx.get("layout") == "dual":
        intra = metrics.get("intra")
        lim = targets["intra_sensor"]
        if not intra or intra.get("paired_count", 0) < int(lim["min_pairs"]):
            have = (intra or {}).get("paired_count", 0)
            reasons.append(_reason("intra_sensor", "intra_sensor", C.NA, "Sensor 1 vs sensor 2",
                                   "Not enough readings from both sensors", f"{have} paired hours, needs {lim['min_pairs']}",
                                   f"Only {have} hours had readings from both sensors; at least {lim['min_pairs']} are "
                                   "needed to compare them.", "correlation"))
            required_na = True
        else:
            reasons.extend(_intra(intra, lim, margin))

    peers_apply = ctx.get("same_location") and int(ctx.get("device_count", 0)) >= C.MIN_DEVICES_FOR_PEERS
    if peers_apply:
        peer = metrics.get("peer")
        needed = int(min_data["valid_hours"])
        if not peer or peer.get("n", 0) < needed:
            have = (peer or {}).get("n", 0)
            reasons.append(_reason("inter_device", "inter_device", C.NA, "Agreement with the other devices",
                                   "Not enough overlap with the other devices", f"{have} shared hours, needs {needed}",
                                   f"Only {have} of its hours overlap with readings from the other devices; at least "
                                   f"{needed} are needed.", "r2"))
            required_na = True
        else:
            reasons.extend(_peer(peer, targets["inter_device"], margin))

    if ctx.get("has_reference"):
        ref = metrics.get("reference")
        averaging = targets["averaging"]
        needed = int(min_data["valid_days"]) if averaging == "24h" else int(min_data["valid_hours"])
        unit = "days" if averaging == "24h" else "hours"
        decides = bool(ctx.get("same_location"))
        group_reasons: List[Dict[str, Any]] = []
        if not ref or ref.get("n", 0) < needed:
            have = (ref or {}).get("n", 0)
            group_reasons.append(_reason("reference", "reference", C.NA, "Comparison with the reference",
                                         "Not enough time alongside the reference", f"{have} {unit}, needs {needed}",
                                         f"It has {have} valid {unit} overlapping with the reference; {needed} are "
                                         "needed.", "r2"))
            if decides:
                required_na = True
        else:
            group_reasons.extend(_reference(ref, targets["reference"], margin, averaging))
            # A reference without variation gives no fit to judge the device on.
            if decides and any(ref.get(k) is None for k in ("r2", "slope", "intercept")):
                required_na = True
        if not decides:
            group_reasons = [_as_info(r) for r in group_reasons]
            group_reasons.append(_reason("reference_not_together", "reference", C.INFO, "Reference comparison",
                                         "For information only", "not deciding",
                                         "The devices aren't together, so the reference comparison is for "
                                         "information only."))
        reasons.extend(group_reasons)
        if decides and ctx.get("reference_reliable") is False:
            reasons.append(_reason("reference_unreliable", "reference", C.WARN, "Reference data",
                                   "The reference itself is unreliable", "patchy or faulty",
                                   "The reference's own data is patchy or faulty, so these results are provisional."))
        if decides and ref and averaging == "24h" and 0 < ref.get("n", 0) < int(min_data["recommended_days"]):
            rec = int(min_data["recommended_days"])
            reasons.append(_reason("provisional", "reference", C.WARN, "Days with the reference",
                                   "Fewer days than recommended", f"{ref['n']} days, {rec} recommended",
                                   f"Only {ref['n']} valid days with the reference; {rec} are recommended before "
                                   "trusting the result.", "n", ref["n"], rec))

    diagnosed = int(metrics.get("diagnosed_days") or 0)
    excluded = int(metrics.get("excluded_days") or 0)
    if excluded:
        share = excluded / max(diagnosed, 1)
        status = C.WARN if share > 0.2 else C.INFO
        days = f"{excluded} day{'s' if excluded != 1 else ''}"
        reasons.append(_reason("diagnosis_excluded", "diagnosis", status, "Days set aside by the diagnosis",
                               "Many days set aside as faulty" if status == C.WARN else "Days set aside by the diagnosis",
                               f"{days} of {diagnosed}",
                               f"{days} set aside because the daily diagnosis found a PM sensor fault; they count "
                               "as missing data.", "excluded_days", excluded))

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


# ── Session checks ────────────────────────────────────────────────────────────

def _precision(precision: Optional[Dict[str, Any]], targets: Dict[str, Any], margin: float) -> Dict[str, Any]:
    label = "Agreement between devices (precision)"
    averaging = targets["averaging"]
    needed = int(targets["min_data"]["valid_days"]) if averaging == "24h" else int(targets["min_data"]["valid_hours"])
    unit = "days" if averaging == "24h" else "hours"
    if not precision or precision.get("n_points", 0) < needed:
        have = (precision or {}).get("n_points", 0)
        return _reason("precision", "precision", C.NA, label, "Not enough overlapping data across devices",
                       f"{have} {unit}, needs {needed}",
                       f"Only {have} {unit} had enough devices reporting at once; {needed} are needed.", "sd")
    lim = targets["precision"]
    sd, cv = precision.get("sd"), precision.get("cv_pct")
    sd_max, cv_max = float(lim["sd_max"]), float(lim["cv_max_pct"])
    s_sd, s_cv = _status_max(sd, sd_max, margin), _status_max(cv, cv_max, margin)
    status = _either_status(s_sd, s_cv)
    when = "day" if averaging == "24h" else "hour"
    message = (f"In the same {when} the devices' readings spread by {_beside(sd, sd_max)} µg/m³ (SD), {_pct(cv, cv_max)} of the "
               f"group's level (CV). It passes if SD is at most {sd_max:g} µg/m³ or CV at most {cv_max:g}%.")
    if status == C.FAIL:
        message += " Devices side by side should read alike, so some of them read differently from the rest."
    use_cv = status in (C.PASS, C.WARN) and s_cv == status and s_sd != status
    return _reason("precision", "precision", status, label, _title(status, label, "Devices read too differently"),
                   f"SD {_beside(sd, sd_max)} µg/m³ / CV {_pct(cv, cv_max)}, at most {sd_max:g} or {cv_max:g}%", message,
                   "cv_pct" if use_cv else "sd", cv if use_cv else sd, cv_max if use_cv else sd_max)


def _failed_devices(counts: Dict[str, int], total: int) -> Dict[str, Any]:
    failed = counts.get(C.FAIL, 0)
    label = "Devices that failed"
    limit = FAILED_SHARE_FAILS_SESSION
    short = f"{failed} of {total}"
    if failed and failed / total >= limit:
        return _reason("failed_devices", "devices", C.FAIL, label, "Too many devices failed", short,
                       f"{failed} of {total} devices failed their checks; a session fails when a quarter or more do.",
                       "share", round(failed / total, 4), limit)
    if failed:
        return _reason("failed_devices", "devices", C.WARN, label, "Some devices failed", short,
                       f"{failed} of {total} devices failed their checks; a session fails only when a quarter or more "
                       "do.", "share", round(failed / total, 4), limit)
    return _reason("failed_devices", "devices", C.PASS, label, "No device failed", short,
                   f"None of the {total} devices failed.", "share", 0.0, limit)


def evaluate_session(device_verdicts: List[str], precision: Optional[Dict[str, Any]], ctx: Dict[str, Any],
                     targets: Dict[str, Any]) -> Dict[str, Any]:
    """{verdict, counts, precision_status, reasons} for the whole session."""
    margin = float(targets.get("warn_margin", 0.1))
    counts = {v: device_verdicts.count(v) for v in C.VERDICTS}
    reasons: List[Dict[str, Any]] = []
    precision_status = None
    min_devices = int(targets["min_data"]["min_devices_for_precision"])
    if ctx.get("same_location") and len(device_verdicts) >= min_devices:
        reason = _precision(precision, targets, margin)
        reasons.append(reason)
        precision_status = reason["status"]

    total = len(device_verdicts)
    if total:
        reasons.append(_failed_devices(counts, total))
    failed_share = counts[C.FAIL] / total if total else 0.0
    if precision_status == C.FAIL or (total and failed_share >= FAILED_SHARE_FAILS_SESSION):
        verdict = C.FAIL
    elif total == 0 or counts[C.INSUFFICIENT] == total or precision_status == C.NA:
        verdict = C.INSUFFICIENT
    elif counts[C.FAIL] or counts[C.WARN] or counts[C.INSUFFICIENT] or precision_status == C.WARN:
        verdict = C.WARN
    else:
        verdict = C.PASS
    return {"verdict": verdict, "counts": counts, "precision_status": precision_status, "reasons": reasons}
