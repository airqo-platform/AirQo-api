"""Computing and storing a session's results.

Reads the session's snapshot, lines it up, sets aside stuck hours and the
days the diagnosis found a sensor fault on, computes each device's metrics,
judges them against the session's targets, adds findings, and writes one
result row for the session and one per device.
"""
import logging
import warnings
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

import numpy as np
from sqlalchemy import func
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.collocation import (
    CollocationDeviceResult,
    CollocationHourly,
    CollocationSession,
    CollocationSessionDevice,
    CollocationSessionReference,
    CollocationSessionResult,
)
from app.services.collocation import constants as C
from app.services.collocation import diagnosis_link as DL
from app.services.collocation import explain as EX
from app.services.collocation import reference_service as refs
from app.services.collocation import stats as ST
from app.services.collocation.alignment import (
    Window,
    analysis_window,
    as_utc,
    build_frame,
    completeness,
    daily_means,
    reference_completeness,
)
from app.services.collocation.evaluate import evaluate_device, evaluate_session
from app.services.collocation.findings import device_findings, session_findings
from app.services.collocation.screening import flag_stuck
from app.services.collocation.snapshot import latest_snapshot_hour
from app.services.collocation.targets import merge_options, merge_targets

logger = logging.getLogger(__name__)
UTC = timezone.utc


def _masked(row: np.ndarray, in_window: np.ndarray) -> np.ndarray:
    out = row.copy()
    out[~in_window] = np.nan
    return out


def _in_range(row: np.ndarray, lo: float, hi: float) -> np.ndarray:
    out = row.copy()
    out[(out < lo) | (out > hi)] = np.nan
    return out


def _suspect_sensor(s1: np.ndarray, s2: np.ndarray, truth: Optional[np.ndarray], against: str) -> Optional[Dict[str, Any]]:
    if truth is None:
        return None
    # Both sensors are compared over the same hours, so neither is blamed for
    # hours only it reported in.
    shared = ~(np.isnan(s1) | np.isnan(s2) | np.isnan(truth))
    e1 = ST.error_metrics(s1[shared], truth[shared])
    e2 = ST.error_metrics(s2[shared], truth[shared])
    if not e1 or not e2 or e1["n"] < 10 or e2["n"] < 10:
        return None
    if abs(e1["mae"] - e2["mae"]) < 0.2 * max(e1["mae"], e2["mae"], 1e-9):
        return None
    worse, better = (1, 2) if e1["mae"] > e2["mae"] else (2, 1)
    return {
        "sensor": worse, "against": against,
        "mae_suspect": e1["mae"] if worse == 1 else e2["mae"],
        "mae_other": e2["mae"] if worse == 1 else e1["mae"],
    }


def _median(values: List[float]) -> Optional[float]:
    vals = [v for v in values if v is not None]
    return round(float(np.median(vals)), 4) if vals else None


def primary_reference(db: Session, session_id) -> Optional[CollocationSessionReference]:
    """The reference a session's results use: the primary, else the first added."""
    return (
        db.query(CollocationSessionReference)
        .filter(CollocationSessionReference.session_id == session_id)
        .order_by(CollocationSessionReference.is_primary.desc(), CollocationSessionReference.added_at)
        .first()
    )


def compute_session_results(
    db: Session,
    session: CollocationSession,
    now: Optional[datetime] = None,
    final: bool = False,
    reference_allowed: bool = True,
) -> Dict[str, Any]:
    """Compute and store the session's results. Commits nothing."""
    now = as_utc(now or datetime.now(UTC))
    targets = merge_targets(session.targets or {})
    options = merge_options(session.options or {})
    notes: List[str] = []

    members = (
        db.query(CollocationSessionDevice)
        .filter(CollocationSessionDevice.session_id == session.id)
        .order_by(CollocationSessionDevice.device_name, CollocationSessionDevice.joined_at)
        .all()
    )
    member_windows: Dict[str, list] = {}
    layouts: Dict[str, str] = {}
    names: Dict[str, str] = {}
    for m in members:
        member_windows.setdefault(m.device_id, []).append((m.joined_at, m.left_at))
        layouts[m.device_id] = m.sensor_layout or "dual"
        names[m.device_id] = m.device_name or m.device_id

    primary = primary_reference(db, session.id)
    if primary is not None and not reference_allowed:
        notes.append("The reference monitor is no longer shared with this organisation, so it isn't used.")
        primary = None
    has_reference = primary is not None

    latest = latest_snapshot_hour(db, session.id)
    window = analysis_window(session.start_at, session.end_at, session.ended_at, now, latest)
    if window is None or window.waiting_for_data:
        notes.append("Waiting for the first data sync." if window else "The session hasn't started.")

    if window is not None and window.hours:
        oldest = db.query(func.min(CollocationHourly.hour_start)).filter(
            CollocationHourly.session_id == session.id).scalar()
        if oldest is not None and as_utc(oldest) > window.start:
            notes.append(f"Hourly data before {as_utc(oldest).isoformat()} is no longer available.")

    rows: List[Dict[str, Any]] = []
    if window is not None and window.hours:
        # A reference offset moves its hours, so read a little either side.
        margin = timedelta(hours=abs(int(primary.time_offset_hours or 0)) + 1 if primary else 1)
        q = db.query(CollocationHourly).filter(
            CollocationHourly.session_id == session.id,
            CollocationHourly.hour_start >= window.start - margin,
            CollocationHourly.hour_start < window.end + margin,
        )
        rows = [
            {"device_id": r.device_id, "hour_start": r.hour_start, "role": r.role, "s1": r.s1, "s2": r.s2,
             "value": r.value, "flags": r.flags, "valid": r.valid}
            for r in q.all()
        ]

    win = window if (window is not None and window.hours) else Window(start=now, end=now, horizon=now)
    frame = build_frame(win, member_windows, rows,
                        reference_id=primary.device_id if primary else None,
                        reference_offset_hours=primary.time_offset_hours if primary else 0)

    # Stuck runs are found on the full lined-up series, across snapshot boundaries.
    run = int(options["stuck_hours"])
    for i in range(len(frame.device_ids)):
        stuck = flag_stuck(list(frame.values[i]), run)
        frame.values[i][stuck] = np.nan
        frame.flags[i][stuck] |= C.STUCK
    if frame.reference is not None:
        stuck = flag_stuck(list(frame.reference), run)
        frame.reference[stuck] = np.nan
        frame.reference_flags[stuck] |= C.STUCK

    # The diagnosis engine's days.
    diagnoses: Dict[str, Dict[Any, Dict[str, Any]]] = {}
    if frame.hours:
        diagnoses = DL.load_diagnoses(db, frame.device_ids, frame.hours[0].date(), frame.hours[-1].date())
    classes = {d: {day: DL.classify_day(v) for day, v in days.items()} for d, days in diagnoses.items()}
    exclude = bool(options["exclude_engine_failing_days"])
    work = frame.with_exclusions(DL.exclusion_mask(frame, classes)) if exclude else frame

    same_location = bool(session.same_location)
    D = len(work.device_ids)
    peers = ST.loo_median(work.values) if same_location and D >= C.MIN_DEVICES_FOR_PEERS else None
    daily = daily_means(work, session.timezone or "UTC") if work.hours else None
    ref_health = reference_completeness(work) if has_reference else {}
    reference_reliable = None
    if has_reference:
        reference_reliable = (ref_health.get("pct") or 0) >= 75 and (ref_health.get("status_fault_rate") or 0) <= 0.10
    lo, hi = float(options["value_min"]), float(options["value_max"])

    # Devices marked as together should be registered at the same place.
    place = EX.placement(refs.device_coordinates(db, work.device_ids), names, work.device_ids) \
        if same_location and D >= 2 else None
    apart = bool(place and place["apart"])

    device_results: List[Dict[str, Any]] = []
    for i, device_id in enumerate(work.device_ids):
        layout = layouts.get(device_id, "dual")
        in_win = work.in_window[i]
        metrics: Dict[str, Any] = {"completeness": completeness(work, i)}
        if daily is not None:
            metrics["completeness"]["valid_days"] = int((~np.isnan(daily.values[i])).sum())
        s1 = _in_range(_masked(frame.s1[i], in_win), lo, hi)
        s2 = _in_range(_masked(frame.s2[i], in_win), lo, hi)
        if layout == "dual":
            tol = targets["intra_sensor"]
            metrics["intra"] = ST.intra_sensor(s1, s2, float(tol["tolerance_abs"]), float(tol["tolerance_rel"]))
        if peers is not None:
            metrics["peer"] = ST.peer_metrics(work.values[i], peers[i])
        if has_reference and work.reference is not None:
            if targets["averaging"] == "24h" and daily is not None and daily.reference is not None:
                acc = ST.accuracy(daily.values[i], daily.reference)
            else:
                acc = ST.accuracy(work.values[i], work.reference)
            if acc:
                acc["averaging"] = targets["averaging"]
            metrics["reference"] = acc
            hourly_fit = ST.ols(work.reference, work.values[i])
            metrics["correction"] = ST.suggest_correction(hourly_fit)
            metrics["reference_lag"] = ST.lag_scan(work.values[i], work.reference)
        if layout == "dual":
            truth, against = (peers[i], "other devices") if peers is not None else (
                (work.reference, "reference") if work.reference is not None else (None, ""))
            metrics["suspect_sensor"] = _suspect_sensor(s1, s2, truth, against)
        # Only the (UTC) days the device was in the session.
        member_dates = {h.date() for h, member in zip(work.hours, in_win) if member}
        own_days = {day: v for day, v in diagnoses.get(device_id, {}).items() if day in member_dates}
        diag_summary = DL.summarize(own_days, exclude)
        metrics["diagnosed_days"] = diag_summary["days_diagnosed"]
        metrics["excluded_days"] = diag_summary["days_excluded"]

        ctx = {"layout": layout, "same_location": same_location, "has_reference": has_reference,
               "device_count": D, "reference_reliable": reference_reliable}
        judged = evaluate_device(metrics, ctx, targets)
        if apart:
            EX.note_placement(judged["reasons"], place["per_device"].get(device_id))
        metrics["diagnosis"] = {k: diag_summary[k] for k in ("sensor_fault_days", "data_loss_days", "top_causes",
                                                             "data_loss_causes")}
        findings = device_findings(names.get(device_id, device_id), metrics, judged["reasons"], ctx)
        metrics.pop("diagnosis", None)
        device_results.append({
            "device_id": device_id, "device_name": names.get(device_id, device_id), "layout": layout,
            "verdict": judged["verdict"], "reasons": judged["reasons"], "metrics": metrics,
            "diagnosis": diag_summary, "findings": findings,
        })

    # Session level.
    if same_location and D >= int(targets["min_data"]["min_devices_for_precision"]):
        values = daily.values if (targets["averaging"] == "24h" and daily is not None) else work.values
        precision = ST.precision(values, min_devices=int(targets["min_data"]["min_devices_for_precision"]))
        if precision:
            precision["averaging"] = targets["averaging"]
    else:
        precision = None
    session_eval = evaluate_session([d["verdict"] for d in device_results], precision,
                                    {"same_location": same_location}, targets)
    if apart:
        session_eval["reasons"].append(EX.placement_reason(place))
        notes.append(f"The devices are registered up to {EX.km_text(place['max_km'])} apart; if they were side by side, "
                     "update their registered sites.")

    group_lag = None
    group_correction = None
    if has_reference and work.reference is not None and D:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore", category=RuntimeWarning)   # hours nobody reported in
            group_median = np.nanmedian(np.where(work.in_window, work.values, np.nan), axis=0)
        group_lag = ST.lag_scan(group_median, work.reference)
        fits = [d["metrics"].get("correction") for d in device_results if d["metrics"].get("correction")]
        if fits:
            group_correction = {"a": _median([f["a"] for f in fits]), "b": _median([f["b"] for f in fits]),
                                "devices": len(fits), "formula": "corrected = (raw - a) / b"}

    session_ctx = {
        "has_reference": has_reference, "same_location": same_location,
        "reference_name": (primary.device_name or primary.device_id) if primary else None,
        "reference_health": ref_health, "reference_offset_hours": primary.time_offset_hours if primary else 0,
        "group_lag": group_lag, "precision_status": session_eval["precision_status"],
        "group_correction": group_correction, "placement": place if apart else None,
        "peer_failures": sum(1 for d in device_results
                             if any(r["code"] == "inter_device_r2" and r["status"] == C.FAIL for r in d["reasons"])),
        "peer_checked": sum(1 for d in device_results if any(r["code"] == "inter_device_r2" for r in d["reasons"])),
    }
    s_findings = session_findings(device_results, session_ctx, targets)
    pairwise = ST.pairwise_r(work.values, work.device_ids, max_devices=settings.COLLOCATION_MATRIX_MAX_DEVICES) if D else \
        {"device_ids": [], "r": [], "n": [], "truncated": False}

    valid_days = [d["metrics"]["completeness"].get("valid_days") or 0 for d in device_results]
    short_of_days = has_reference and (_median(valid_days) or 0) < int(targets["min_data"]["recommended_days"])
    # When the reference decides, an unreliable one makes the results provisional,
    # as the device reasons already say.
    reference_doubtful = has_reference and same_location and reference_reliable is False
    summary = {
        "devices": D,
        "verdict_counts": session_eval["counts"],
        "precision": precision,
        "precision_status": session_eval["precision_status"],
        "session_reasons": session_eval["reasons"],
        "reference": {
            "device_id": primary.device_id if primary else None,
            "health": ref_health,
            "reliable": reference_reliable,
            "best_lag_hours": group_lag.get("best_lag") if group_lag else None,
            "configured_offset_hours": primary.time_offset_hours if primary else None,
        } if has_reference else None,
        "group_correction": group_correction,
        "median_valid_days": _median(valid_days),
        "provisional": (not final) or bool(short_of_days) or bool(reference_doubtful),
        "elapsed_hours": win.hours if window is not None else 0,
        "stuck_hours_set_aside": int(((frame.flags & C.STUCK) != 0).sum()),
        "placement": {k: v for k, v in place.items() if k != "per_device"} if place else None,
        "why": EX.why(session_eval["verdict"], device_results, session_eval["reasons"], place),
    }

    computed_at = datetime.now(UTC)
    result = db.get(CollocationSessionResult, session.id) or CollocationSessionResult(session_id=session.id)
    result.computed_at = computed_at
    result.engine_version = C.ENGINE_VERSION
    result.is_final = bool(final)
    result.window_start = window.start if window is not None else None
    result.window_end = window.end if window is not None else None
    result.data_horizon = window.horizon if window is not None else None
    result.targets = targets
    result.verdict = session_eval["verdict"]
    result.summary = summary
    result.pairwise = pairwise
    result.findings = s_findings
    result.data_notes = notes
    db.add(result)

    db.query(CollocationDeviceResult).filter(CollocationDeviceResult.session_id == session.id).delete(synchronize_session=False)
    for d in device_results:
        db.add(CollocationDeviceResult(
            session_id=session.id, device_id=d["device_id"], role="member", verdict=d["verdict"],
            reasons=d["reasons"], metrics=d["metrics"], diagnosis=d["diagnosis"], findings=d["findings"],
            computed_at=computed_at,
        ))
    session.last_computed_at = computed_at
    return {"verdict": session_eval["verdict"], "devices": device_results, "summary": summary,
            "findings": s_findings, "notes": notes}
