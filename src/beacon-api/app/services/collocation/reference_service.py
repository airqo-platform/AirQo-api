"""Which reference monitors an organisation may use, and which are nearby.

An organisation may compare against its own reference monitors and against
public ones. Public follows the map rule: the monitor is in at least one
cohort, and every cohort it is in is visible. Another client's private
monitor is never listed or used.
"""
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

from fastapi import HTTPException
from sqlalchemy import and_, exists, func, literal, select
from sqlalchemy.orm import Session

from app.models.device_data import SyncHourlyDeviceData
from app.models.sync import SyncCohort, SyncCohortDevice, SyncDevice, SyncSite, SyncSiteDevice
from app.services.collocation import constants as C
from app.services.collocation.snapshot import device_layout
from app.services.org_access import OrgContext, owned_device_select
from app.utils.geo import haversine_distance
from app.utils.networks import AIRQO_NETWORK, device_source_key, normalize_network

UTC = timezone.utc
REFERENCE_MIN = C.DEFAULT_OPTIONS["reference_value_min"]
REFERENCE_MAX = C.DEFAULT_OPTIONS["reference_value_max"]


def _public_clause():
    """The device is in at least one cohort, and every cohort it is in is
    known and visible (an unsynced cohort counts as private)."""
    link = SyncCohortDevice.__table__.alias("public_link")
    visible = exists().where(and_(SyncCohort.cohort_id == link.c.cohort_id, SyncCohort.visibility.is_(True)))
    in_some_cohort = exists().where(SyncCohortDevice.device_id == SyncDevice.device_id)
    in_hidden_cohort = exists(select(link.c.device_id).where(and_(link.c.device_id == SyncDevice.device_id, ~visible)))
    return and_(in_some_cohort, ~in_hidden_cohort)


def access_for(db: Session, ctx: OrgContext, device_ids: Iterable[str]) -> Dict[str, str]:
    """{device_id: "own" | "public"} for the eligible reference monitors among
    ``device_ids``; ineligible ones are left out."""
    ids = [d for d in dict.fromkeys(device_ids) if d]
    if not ids:
        return {}
    bams = db.query(SyncDevice.device_id).filter(SyncDevice.device_id.in_(ids), SyncDevice.category == "bam")
    owned = owned_device_select(db, ctx)
    out: Dict[str, str] = {}
    if owned is None:
        return {d.device_id: "own" for d in bams.all()}
    own_ids = {r[0] for r in db.execute(owned.where(SyncCohortDevice.device_id.in_(ids))).all()}
    public_ids = {r.device_id for r in bams.filter(_public_clause()).all()}
    for (device_id,) in bams.all():
        if device_id in own_ids:
            out[device_id] = "own"
        elif device_id in public_ids:
            out[device_id] = "public"
    return out


def require_references(db: Session, ctx: OrgContext, device_ids: List[str]) -> Dict[str, str]:
    """Like :func:`access_for` but refuses (422) any monitor that isn't eligible."""
    if len(set(device_ids)) > C.MAX_REFERENCES:
        raise HTTPException(status_code=400, detail=f"A session can have at most {C.MAX_REFERENCES} reference monitors.")
    access = access_for(db, ctx, device_ids)
    missing = [d for d in dict.fromkeys(device_ids) if d not in access]
    if missing:
        raise HTTPException(status_code=422, detail={
            "message": "These reference monitors aren't available to this organisation.",
            "not_available": missing,
        })
    return access


def _has_coordinates(site: Optional[Dict[str, Any]]) -> bool:
    return site is not None and site["latitude"] is not None and site["longitude"] is not None


def device_sites(db: Session, device_ids: Iterable[str]) -> Dict[str, Dict[str, Any]]:
    """{device_id: {site_id, name, city, region, latitude, longitude}} from the
    device's deployed site, or its active site link. A site with coordinates
    is preferred; one without them is still given (its coordinates None).
    Devices without a site are left out."""
    ids = list(dict.fromkeys(device_ids))
    if not ids:
        return {}
    out: Dict[str, Dict[str, Any]] = {}

    def keep(rows) -> None:
        for device_id, site_id, name, city, region, lat, lon in rows:
            site = {"site_id": site_id, "name": name, "city": city, "region": region, "latitude": lat, "longitude": lon}
            if device_id not in out or (not _has_coordinates(out[device_id]) and _has_coordinates(site)):
                out[device_id] = site

    keep(
        db.query(SyncDevice.device_id, SyncSite.site_id, SyncSite.name, SyncSite.city, SyncSite.region, SyncSite.latitude,
                 SyncSite.longitude)
        .join(SyncSite, SyncSite.site_id == SyncDevice.site_id)
        .filter(SyncDevice.device_id.in_(ids))
        .all()
    )
    missing = [d for d in ids if not _has_coordinates(out.get(d))]
    if missing:
        keep(
            db.query(SyncSiteDevice.device_id, SyncSite.site_id, SyncSite.name, SyncSite.city, SyncSite.region,
                     SyncSite.latitude, SyncSite.longitude)
            .join(SyncSite, SyncSite.site_id == SyncSiteDevice.site_id)
            .filter(SyncSiteDevice.device_id.in_(missing), SyncSiteDevice.is_active.is_(True))
            .all()
        )
    return out


def device_coordinates(db: Session, device_ids: Iterable[str]) -> Dict[str, Tuple[float, float, Optional[str], Optional[str]]]:
    """{device_id: (lat, lon, site_id, site_name)} for devices whose site has
    both coordinates: see device_sites."""
    return {d: (s["latitude"], s["longitude"], s["site_id"], s["name"])
            for d, s in device_sites(db, device_ids).items() if _has_coordinates(s)}


def resolve_origin(db: Session, latitude: Optional[float], longitude: Optional[float], site_id: Optional[str],
                   device_ids: Optional[List[str]]) -> Optional[Dict[str, Any]]:
    if latitude is not None and longitude is not None:
        return {"latitude": latitude, "longitude": longitude, "source": "point"}
    if site_id:
        site = db.get(SyncSite, site_id)
        if site is not None and site.latitude is not None and site.longitude is not None:
            return {"latitude": site.latitude, "longitude": site.longitude, "source": "site", "site_id": site_id}
    coords = list(device_coordinates(db, device_ids or []).values())
    if coords:
        return {
            "latitude": sum(c[0] for c in coords) / len(coords),
            "longitude": sum(c[1] for c in coords) / len(coords),
            "source": "devices",
        }
    return None


def default_time_offset(device: SyncDevice) -> int:
    """AirQo BAMs stamp an hour's concentration when the hour ends, so their
    bucket is moved back one hour; other monitors (AirNow) use hour-beginning
    times. The session's lag scan flags a wrong offset."""
    return -1 if normalize_network(device.network_id) in (None, AIRQO_NETWORK) else 0


def _health(db: Session, devices: List[SyncDevice], now: datetime) -> Dict[str, Dict[str, Any]]:
    keys: Dict[str, str] = {}
    slots: Dict[Tuple[str, Optional[str]], List[str]] = {}   # (PM2.5 slot, status slot) -> channels
    for d in devices:
        key = device_source_key(d.network_id, d.device_id, d.device_number)
        if not key:
            continue
        keys[key] = d.device_id
        # The same slots the analysis reads, from the monitor's profile.
        layout = device_layout(db, d)
        slots.setdefault((layout.s1_slot or "field3", layout.status_slot), []).append(key)
    if not keys:
        return {}
    since = now - timedelta(days=7)
    latest = dict(
        db.query(SyncHourlyDeviceData.channel_id, func.max(SyncHourlyDeviceData.hour_start))
        .filter(SyncHourlyDeviceData.channel_id.in_(list(keys)))
        .group_by(SyncHourlyDeviceData.channel_id)
        .all()
    )
    recent = []
    for (value_slot, status_slot), channels in slots.items():
        value_col = getattr(SyncHourlyDeviceData, f"{value_slot}_avg", None)
        if value_col is None:
            continue
        status_col = getattr(SyncHourlyDeviceData, f"{status_slot}_avg", None) if status_slot else None
        recent += (
            db.query(SyncHourlyDeviceData.channel_id, value_col,
                     status_col if status_col is not None else literal(None))
            .filter(SyncHourlyDeviceData.channel_id.in_(channels), SyncHourlyDeviceData.hour_start >= since)
            .all()
        )
    counts: Dict[str, List[int]] = {}
    for channel, value, status in recent:
        c = counts.setdefault(channel, [0, 0, 0])   # hours with a plausible value, with a status, with status 0
        # BAMs report 99999 (and similar) when a reading is invalid, so only
        # values a reference can really measure count.
        if value is not None and REFERENCE_MIN <= value <= REFERENCE_MAX:
            c[0] += 1
        if status is not None:
            c[1] += 1
            c[2] += 1 if status == 0 else 0
    out: Dict[str, Dict[str, Any]] = {}
    for key, device_id in keys.items():
        c = counts.get(key, [0, 0, 0])
        last = latest.get(key)
        if last is not None and last.tzinfo is None:
            last = last.replace(tzinfo=UTC)
        out[device_id] = {
            "last_reading_at": last.isoformat() if last else None,
            "completeness_7d": round(100.0 * c[0] / 168, 1),
            "status_ok_rate_7d": round(c[2] / c[1], 3) if c[1] else None,
        }
    return out


def list_reference_monitors(
    db: Session,
    ctx: OrgContext,
    latitude: Optional[float] = None,
    longitude: Optional[float] = None,
    site_id: Optional[str] = None,
    device_ids: Optional[List[str]] = None,
    radius_km: float = 10.0,
    limit: int = 20,
    search: Optional[str] = None,
    now: Optional[datetime] = None,
    scope: str = "near",
    with_data: bool = False,
) -> Dict[str, Any]:
    """Eligible reference monitors, nearest first when there is an origin.

    ``scope`` "near" keeps those within ``radius_km`` of the origin (all of
    them when there is no origin); "all" keeps every one, with its distance
    when both ends are known. ``with_data`` keeps only monitors with a
    plausible reading in the last 7 days.
    """
    now = now or datetime.now(UTC)
    query = db.query(SyncDevice).filter(SyncDevice.category == "bam")
    if search:
        query = query.filter(func.lower(SyncDevice.device_name).contains(search.strip().lower()))
    owned = owned_device_select(db, ctx)
    if owned is not None:
        query = query.filter(SyncDevice.device_id.in_(owned) | _public_clause())
    candidates = query.all()
    access = access_for(db, ctx, [d.device_id for d in candidates])
    candidates = [d for d in candidates if d.device_id in access]

    origin = resolve_origin(db, latitude, longitude, site_id, device_ids)
    coords = device_coordinates(db, [d.device_id for d in candidates])
    listed = []
    for device in candidates:
        c = coords.get(device.device_id)
        distance_m = None
        if origin and c:
            distance_m = round(haversine_distance(origin["latitude"], origin["longitude"], c[0], c[1]) * 1000.0, 1)
        if scope != "all" and origin and (distance_m is None or distance_m > radius_km * 1000.0):
            continue      # out of range, or nothing to measure from
        listed.append((device, c, distance_m))
    health = None
    if with_data:
        health = _health(db, [x[0] for x in listed], now)
        listed = [x for x in listed if (health.get(x[0].device_id) or {}).get("completeness_7d", 0) > 0]
    listed.sort(key=lambda x: (x[2] is None, x[2] or 0.0, (x[0].device_name or x[0].device_id).lower()))
    listed = listed[: max(1, min(int(limit), 100))]
    if health is None:
        health = _health(db, [x[0] for x in listed], now)
    monitors = []
    for device, c, distance_m in listed:
        monitors.append({
            "device_id": device.device_id,
            "device_name": device.device_name,
            "network": device.network_id,
            "access": access[device.device_id],
            "site": {"id": c[2], "name": c[3], "latitude": c[0], "longitude": c[1]} if c else None,
            "distance_m": distance_m,
            "default_time_offset_hours": default_time_offset(device),
            **health.get(device.device_id, {"last_reading_at": None, "completeness_7d": 0.0, "status_ok_rate_7d": None}),
        })
    return {"origin": origin, "radius_km": radius_km, "scope": scope, "with_data": with_data, "monitors": monitors}
