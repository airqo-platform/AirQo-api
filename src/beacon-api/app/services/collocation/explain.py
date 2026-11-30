"""Saying why a session got its verdict.

``placement`` checks whether devices marked as together are registered at
the same place. ``why`` groups the failing checks across devices into
causes, so a reader sees "3 of 5 devices don't follow the other devices"
with each device's number, instead of a bare verdict.
"""
from typing import Any, Dict, List, Optional, Tuple

from app.services.collocation import constants as C
from app.utils.geo import haversine_distance

# Devices registered further apart than this aren't side by side.
APART_KM = 1.0
MAX_SITES_NAMED = 6

# Checks that tell the same story share a cause.
CAUSES: Dict[str, Dict[str, Any]] = {
    "too_little_data": {
        "codes": ("completeness",),
        "title": "Too little data",
        "meaning": "With too many missing hours there isn't enough data to judge a device fairly.",
        "action": "Check each device's power and network; the Diagnosis tab shows which days had outages.",
    },
    "sensors_disagree": {
        "codes": ("intra_sensor_r", "intra_sensor_error", "intra_sensor_tolerance"),
        "title": "The two sensors inside a device disagree",
        "meaning": "A device's two PM sensors breathe the same air, so when they disagree at least one is faulty, "
                   "dirty or blocked.",
        "action": "Clean or replace the PM sensor that reads unlike the others, then collocate the device again.",
    },
    "not_following_peers": {
        "codes": ("inter_device_r2",),
        "title": "Doesn't follow the other devices",
        "meaning": "Devices side by side should rise and fall together. A device that doesn't is sampling different "
                   "air (it isn't at the same place, or sits near a local source) or is faulty.",
        "action": "Confirm each device is physically with the others, then check its inlet and sensors.",
    },
    "offset_from_peers": {
        "codes": ("inter_device_bias",),
        "title": "Reads above or below the other devices",
        "meaning": "It follows the other devices' ups and downs but at a different level, which usually points to "
                   "calibration or a blocked inlet.",
        "action": "Check the inlet and flow, then apply a correction or recalibrate.",
    },
    "not_following_reference": {
        "codes": ("reference_r2",),
        "title": "Doesn't follow the reference",
        "meaning": "Its readings don't rise and fall with the reference monitor's, so they don't track the true "
                   "level.",
        "action": "Check the device's placement next to the reference, its sensors and its clock.",
    },
    "reference_slope": {
        "codes": ("reference_slope",),
        "title": "Over- or under-reads as pollution rises",
        "meaning": "The size of its response to a change in pollution differs from the reference's.",
        "action": "Apply the suggested correction, or recalibrate against the reference.",
    },
    "reference_intercept": {
        "codes": ("reference_intercept",),
        "title": "Constant offset from the reference",
        "meaning": "It reads a fixed amount above or below the reference at every level.",
        "action": "Apply the suggested correction, or recalibrate against the reference.",
    },
    "far_from_reference": {
        "codes": ("reference_error",),
        "title": "Too far from the reference",
        "meaning": "Its readings are on average too far from the reference's, in µg/m³ and as a share of the level.",
        "action": "Apply the suggested correction, or recalibrate against the reference.",
    },
    "not_enough_paired": {
        "codes": ("intra_sensor",),
        "title": "Not enough readings from both sensors",
        "meaning": "The two sensors can't be compared without enough hours from both.",
        "action": "Check that both PM sensors report; one may be disconnected or dead.",
    },
    "not_enough_overlap": {
        "codes": ("inter_device",),
        "title": "Not enough overlap with the other devices",
        "meaning": "A device can only be compared with the others over hours they all reported.",
        "action": "Wait for more data, or check the devices' power and network.",
    },
    "not_enough_reference": {
        "codes": ("reference",),
        "title": "Not enough time alongside the reference",
        "meaning": "A device can only be judged against the reference over enough shared valid days.",
        "action": "Extend the session, or check the reference's own data.",
    },
}
_CAUSE_OF = {code: key for key, cause in CAUSES.items() for code in cause["codes"]}


def km_text(km: float) -> str:
    return f"{km:.0f} km" if km >= 10 else f"{km:.1f} km"


_km = km_text


# ── Placement ─────────────────────────────────────────────────────────────────

def placement(coords: Dict[str, Tuple[float, float, Optional[str], Optional[str]]],
              names: Dict[str, str], device_ids: List[str]) -> Optional[Dict[str, Any]]:
    """Where the devices are registered and how far apart.

    ``coords``: {device_id: (lat, lon, site_id, site_name)}. Returns None
    when fewer than two devices have a registered site.
    """
    located = [d for d in device_ids if d in coords]
    if len(located) < 2:
        return None
    sites: Dict[str, Dict[str, Any]] = {}
    for d in located:
        lat, lon, site_id, site_name = coords[d]
        key = site_id or f"{lat:.5f},{lon:.5f}"
        site = sites.setdefault(key, {"site_id": site_id, "site_name": site_name or key, "latitude": lat,
                                      "longitude": lon, "devices": []})
        site["devices"].append(names.get(d, d))
    per_device: Dict[str, Dict[str, Any]] = {}
    max_km = 0.0
    for d in located:
        lat, lon, _, site_name = coords[d]
        dists = [haversine_distance(lat, lon, coords[o][0], coords[o][1]) for o in located if o != d]
        far = max(dists)
        max_km = max(max_km, far)
        per_device[d] = {"site_name": site_name, "nearest_km": round(min(dists), 2), "farthest_km": round(far, 2)}
    ordered = sorted(sites.values(), key=lambda s: (-len(s["devices"]), s["site_name"] or ""))
    return {
        "apart": max_km > APART_KM,
        "max_km": round(max_km, 2),
        "located": len(located),
        "devices": len(device_ids),
        "sites": [{**s, "devices": sorted(s["devices"])} for s in ordered],
        "per_device": per_device,
    }


def placement_reason(place: Dict[str, Any]) -> Dict[str, Any]:
    sites = place["sites"]
    named = "; ".join(f"{s['site_name']} ({', '.join(s['devices'])})" for s in sites[:MAX_SITES_NAMED])
    if len(sites) > MAX_SITES_NAMED:
        named += f"; and {len(sites) - MAX_SITES_NAMED} more"
    unlocated = place["devices"] - place["located"]
    tail = f" {unlocated} device{'s have' if unlocated != 1 else ' has'} no registered site." if unlocated else ""
    message = (f"The devices are registered at {len(sites)} sites up to {_km(place['max_km'])} apart: {named}. "
               "Devices compared with each other must sit side by side. If they really are together (in a lab, say), "
               "their registered sites are out of date; if not, the checks against the other devices are expected "
               f"to fail.{tail}")
    return {"code": "devices_apart", "group": "placement", "label": "Device placement",
            "title": "Devices are registered at different places",
            "short": f"{len(sites)} sites up to {_km(place['max_km'])} apart", "message": message,
            "metric": "max_km", "value": place["max_km"], "limit": APART_KM, "status": C.WARN}


def note_placement(reasons: List[Dict[str, Any]], where: Optional[Dict[str, Any]]) -> None:
    """Adds where a device is registered to its failed checks against the others."""
    if not where:
        return
    site = where.get("site_name") or "its registered site"
    near, far = where["nearest_km"], where["farthest_km"]
    text = (f" It is registered at {site}; the nearest other device is {_km(near)} away and the farthest "
            f"{_km(far)}." if far > APART_KM else "")
    if not text:
        return
    for r in reasons:
        if r["group"] == "inter_device" and r["status"] == C.FAIL:
            r["message"] = r["message"] + text


# ── Why ───────────────────────────────────────────────────────────────────────

def _causes(device_results: List[Dict[str, Any]], statuses: Tuple[str, ...]) -> List[Dict[str, Any]]:
    grouped: Dict[str, Dict[str, Any]] = {}
    for d in device_results:
        hits: Dict[str, List[Dict[str, Any]]] = {}
        for r in d.get("reasons") or []:
            key = _CAUSE_OF.get(r["code"])
            if key and r["status"] in statuses:
                hits.setdefault(key, []).append(r)
        for key, reasons in hits.items():
            cause = grouped.setdefault(key, {"key": key, "title": CAUSES[key]["title"],
                                             "meaning": CAUSES[key]["meaning"], "action": CAUSES[key]["action"],
                                             "devices": []})
            cause["devices"].append({
                "device_id": d["device_id"], "device_name": d["device_name"],
                "title": reasons[0].get("title"),
                "short": "; ".join(r.get("short") or "" for r in reasons),
                "message": " ".join(r.get("message") or "" for r in reasons),
                "codes": [r["code"] for r in reasons],
            })
    order = list(CAUSES)
    out = sorted(grouped.values(), key=lambda c: (-len(c["devices"]), order.index(c["key"])))
    for c in out:
        c["count"] = len(c["devices"])
    return out


def _plural(n: int, one: str, many: str) -> str:
    return one if n == 1 else many


def why(verdict: str, device_results: List[Dict[str, Any]], session_reasons: List[Dict[str, Any]],
        place: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """{headline, causes, warnings, not_checked, session_reasons} for the session."""
    total = len(device_results)
    failing = _causes(device_results, (C.FAIL,))
    warnings = _causes(device_results, (C.WARN,))
    not_checked = _causes(device_results, (C.NA,))
    by_code = {r["code"]: r for r in session_reasons}
    failed = by_code.get("failed_devices") or {}
    precision = by_code.get("precision") or {}
    failed_count = sum(1 for d in device_results if d.get("verdict") == C.FAIL)

    sentences: List[str] = []
    if verdict == C.FAIL:
        parts = []
        if failed.get("status") == C.FAIL:
            parts.append(f"{failed_count} of {total} devices failed their checks (a quarter or more fails a session)")
        if precision.get("status") == C.FAIL:
            parts.append(f"the devices read too differently from each other ({precision.get('short')})")
        sentences.append("Failed because " + " and ".join(parts) + "." if parts else "Failed.")
        if failing:
            top = failing[0]
            sentences.append(f"Most common cause: {top['title'].lower()} ({top['count']} of {total} "
                             f"{_plural(total, 'device', 'devices')}).")
    elif verdict == C.WARN:
        if failed_count:
            sentences.append(f"Passed with warnings: {failed_count} of {total} {_plural(total, 'device', 'devices')} "
                             "failed, fewer than the quarter that fails a session.")
        elif warnings:
            top = warnings[0]
            sentences.append(f"Passed with warnings: {top['count']} of {total} "
                             f"{_plural(total, 'device', 'devices')} {_plural(top['count'], 'is', 'are')} close to a "
                             f"limit ({top['title'].lower()}).")
        else:
            sentences.append("Passed with warnings.")
    elif verdict == C.INSUFFICIENT:
        if not_checked:
            top = not_checked[0]
            sentences.append(f"Not enough data to judge yet: {top['title'].lower()} for {top['count']} of {total} "
                             f"{_plural(total, 'device', 'devices')}.")
        elif precision.get("status") == C.NA:
            sentences.append(f"Not enough data to judge yet: {precision.get('title', '').lower()}.")
        else:
            sentences.append("Not enough data to judge yet.")
    else:
        sentences.append("Passed: every device met its targets.")
    if place and place.get("apart"):
        sentences.append(f"The devices are registered at {len(place['sites'])} sites up to {_km(place['max_km'])} "
                         "apart, so they may not have been side by side.")

    shown = [r for r in session_reasons if r["status"] in (C.FAIL, C.WARN, C.NA)]
    return {"verdict": verdict, "headline": " ".join(sentences), "causes": failing, "warnings": warnings,
            "not_checked": not_checked, "session_reasons": shown}
