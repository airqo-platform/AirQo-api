"""Bringing the daily diagnosis engine into a collocation session.

Each member device-day the engine diagnosed is classified. Days it found a
PM sensor fault on are set aside from the accuracy and agreement statistics
(they still count against completeness, and the reasons say so), and the
per-day health feeds the session's diagnosis grid and its findings.
"""
from collections import Counter
from datetime import date
from typing import Any, Dict, Iterable, List, Optional

import numpy as np
from sqlalchemy.orm import Session

from app.models.health import DeviceDailyDiagnostic, DeviceDailyIssue
from app.services.collocation.alignment import HourlyFrame

SENSOR_FAULT = "sensor_fault"
DATA_LOSS = "data_loss"
OK = "ok"

PM_CHECKS = {
    "METRIC_STUCK", "METRIC_ABOVE_MAX", "METRIC_BELOW_MIN", "METRIC_RATE_EXCEEDED", "METRIC_MISSING",
}
PAIR_CHECKS = {"SENSOR_DISAGREEMENT", "SENSOR_ERROR_MARGIN"}
DATA_LOSS_CHECKS = {"DATA_GAPS", "LOW_CHARGE_OUTAGE"}
SERIOUS = {"HIGH", "CRITICAL"}
POWER_HINTS = ("power", "battery", "charge", "solar")


def load_diagnoses(db: Session, device_ids: Iterable[str], start: date, end: date) -> Dict[str, Dict[date, Dict[str, Any]]]:
    """{device_id: {date: day}} for the engine's daily diagnoses in [start, end].

    Each day and its issues come from one query, so a diagnosis rewritten
    while this runs is never mixed with the issues of another run."""
    ids = list(device_ids)
    if not ids:
        return {}
    rows = (
        db.query(DeviceDailyDiagnostic, DeviceDailyIssue)
        .outerjoin(DeviceDailyIssue, DeviceDailyIssue.daily_diagnostic_id == DeviceDailyDiagnostic.id)
        .filter(
            DeviceDailyDiagnostic.device_id.in_(ids),
            DeviceDailyDiagnostic.diagnosis_date >= start,
            DeviceDailyDiagnostic.diagnosis_date <= end,
        )
        .all()
    )
    out: Dict[str, Dict[date, Dict[str, Any]]] = {}
    for d, issue in rows:
        day = out.setdefault(d.device_id, {}).get(d.diagnosis_date)
        if day is None:
            top = (d.top_diagnoses or [None])[0] if isinstance(d.top_diagnoses, list) and d.top_diagnoses else None
            day = out[d.device_id][d.diagnosis_date] = {
                "date": d.diagnosis_date,
                "score": d.overall_health_score,
                "state": d.lifecycle_state,
                "top_cause_code": d.top_cause_code,
                "max_severity": d.max_severity,
                "headline": d.headline,
                "top_diagnosis": top,
                "issues": [],
            }
        if issue is not None:
            day["issues"].append({
                "issue_code": issue.issue_code, "check_type": issue.check_type, "metric_key": issue.metric_key,
                "component_name": issue.component_name, "severity": issue.severity, "title": issue.title,
            })
    return out


def _is_pm_issue(issue: Dict[str, Any]) -> bool:
    check = issue.get("check_type")
    if check in PAIR_CHECKS:
        return True
    return check in PM_CHECKS and str(issue.get("metric_key") or "").startswith("pm2_5")


def classify_day(day: Dict[str, Any]) -> str:
    """sensor_fault, data_loss or ok for one diagnosed device-day.

    Only a serious PM issue makes a sensor fault. A FAILED day without one
    (a flat battery, say) is judged by its other issues like any other day."""
    issues = day.get("issues") or []
    if any(_is_pm_issue(i) and i.get("severity") in SERIOUS for i in issues):
        return SENSOR_FAULT
    if any(i.get("check_type") in DATA_LOSS_CHECKS for i in issues):
        return DATA_LOSS
    return OK


def exclusion_mask(frame: HourlyFrame, classes: Dict[str, Dict[date, str]]) -> np.ndarray:
    """True for every hour of a device's sensor-fault days (UTC dates, as the
    engine diagnoses UTC days)."""
    mask = np.zeros(frame.values.shape, dtype=bool)
    if not frame.hours:
        return mask
    hour_dates = [h.date() for h in frame.hours]
    for i, device_id in enumerate(frame.device_ids):
        bad = {d for d, c in (classes.get(device_id) or {}).items() if c == SENSOR_FAULT}
        if not bad:
            continue
        mask[i] = [d in bad for d in hour_dates]
    return mask & frame.in_window


def summarize(days: Dict[date, Dict[str, Any]], excluded: bool) -> Dict[str, Any]:
    """The device's diagnosis over the session, for its result row."""
    rows = []
    classes = Counter()
    causes = Counter()
    loss_causes = Counter()
    worst_state, worst_score = None, None
    for day in sorted(days.values(), key=lambda d: d["date"]):
        cls = classify_day(day)
        classes[cls] += 1
        if day.get("top_cause_code"):
            causes[day["top_cause_code"]] += 1
            if cls == DATA_LOSS:
                loss_causes[day["top_cause_code"]] += 1
        score = day.get("score")
        if score is not None and (worst_score is None or score < worst_score):
            worst_score, worst_state = score, day.get("state")
        rows.append({
            "date": day["date"].isoformat(),
            "score": score,
            "state": day.get("state"),
            "top_cause_code": day.get("top_cause_code"),
            "max_severity": day.get("max_severity"),
            "headline": day.get("headline"),
            "issue_codes": [i["issue_code"] for i in day.get("issues") or []],
            "class": cls,
            "excluded": bool(excluded and cls == SENSOR_FAULT),
        })
    latest = next((d.get("top_diagnosis") for d in sorted(days.values(), key=lambda d: d["date"], reverse=True)
                   if d.get("top_diagnosis")), None)
    return {
        "days": rows,
        "days_diagnosed": len(rows),
        "days_excluded": sum(1 for r in rows if r["excluded"]),
        "sensor_fault_days": classes[SENSOR_FAULT],
        "data_loss_days": classes[DATA_LOSS],
        "worst_state": worst_state,
        "worst_score": worst_score,
        "top_causes": [{"cause_code": c, "days": n} for c, n in causes.most_common(3)],
        "data_loss_causes": [{"cause_code": c, "days": n} for c, n in loss_causes.most_common()],
        "latest_top_diagnosis": latest,
    }


def data_loss_kind(summary: Optional[Dict[str, Any]]) -> str:
    """"power" when the engine blamed power for most of the device's
    data-loss days, else "connectivity"."""
    power = other = 0
    for cause in (summary or {}).get("data_loss_causes") or []:
        code = str(cause.get("cause_code") or "").lower()
        days = int(cause.get("days") or 0)
        if any(h in code for h in POWER_HINTS):
            power += days
        else:
            other += days
    return "power" if power > other else "connectivity"
