"""Collocation sessions: creating, changing and reading them for one
organisation. Every function takes the caller's OrgContext; a session that
belongs to another organisation is reported as not found."""
import csv
import io
import logging
import uuid
import warnings
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple

import numpy as np
from fastapi import HTTPException
from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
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
from app.models.sync import SyncCohortDevice, SyncDevice, SyncGroup, SyncSite
from app.schemas.collocation_session import CollocationSessionCreate, CollocationSessionUpdate
from app.services.collocation import constants as C
from app.services.collocation.alignment import (
    HOUR,
    Window,
    as_utc,
    build_frame,
    ceil_hour,
    daily_means,
    floor_hour,
    safe_zone,
)
from app.services.collocation.reference_service import (
    access_for,
    default_time_offset,
    device_coordinates,
    device_sites,
    require_references,
)
from app.services.collocation.screening import flag_names
from app.services.collocation.snapshot import SCREENING_OPTIONS, device_layout, rescreen_session
from app.services.collocation.targets import TargetsError, merge_options, merge_targets
from app.services.org_access import OrgContext, devices_not_owned, owned_device_select
from app.utils.geo import haversine_distance

logger = logging.getLogger(__name__)
UTC = timezone.utc
BACKFILL_DAYS = 29
VERDICT_ORDER = {C.FAIL: 0, C.WARN: 1, C.INSUFFICIENT: 2, C.PASS: 3, None: 4}
C_STATUSES = {"draft", "running", "completed", "cancelled"}


def can_run_collocation(ctx: OrgContext) -> bool:
    """Whether the caller may create, change, start, end and delete sessions.

    Any member runs their own organisation's collocations. The system
    organisation spans the whole fleet, so there it still takes an admin or a
    device maintainer, as Beacon's other fleet tools do."""
    return ctx.can_manage or not ctx.is_system_group


def _now() -> datetime:
    return datetime.now(UTC)


def _iso(dt: Optional[datetime]) -> Optional[str]:
    return as_utc(dt).isoformat() if dt else None


# ── Lookups ───────────────────────────────────────────────────────────────────

def get_session(db: Session, ctx: OrgContext, session_id: str) -> CollocationSession:
    try:
        sid = uuid.UUID(str(session_id))
    except ValueError:
        raise HTTPException(status_code=404, detail="Collocation session not found.")
    session = db.get(CollocationSession, sid)
    if session is None or session.is_deleted or session.owner_group_id != ctx.group_id:
        raise HTTPException(status_code=404, detail="Collocation session not found.")
    return session


def _busy(db: Session, device_ids: List[str], ctx: OrgContext, exclude_session=None) -> Dict[str, Dict[str, Any]]:
    """{device_id: busy info} for devices running in another session."""
    if not device_ids:
        return {}
    q = (
        db.query(CollocationSessionDevice.device_id, CollocationSession.id, CollocationSession.name,
                 CollocationSession.owner_group_id)
        .join(CollocationSession, CollocationSession.id == CollocationSessionDevice.session_id)
        .filter(CollocationSessionDevice.device_id.in_(device_ids), CollocationSessionDevice.is_running.is_(True))
    )
    if exclude_session is not None:
        q = q.filter(CollocationSession.id != exclude_session)
    out = {}
    for device_id, sid, name, owner in q.all():
        out[device_id] = ({"session_id": str(sid), "session_name": name} if owner == ctx.group_id
                          else {"other_organisation": True})
    return out


def _group_timezone(db: Session, group_id: str) -> str:
    group = db.get(SyncGroup, group_id)
    return (group.grp_timezone if group and group.grp_timezone else None) or "UTC"


def _valid_timezone(name: Optional[str]) -> Optional[str]:
    if not name:
        return None
    if safe_zone(name) is UTC and name.upper() != "UTC":
        raise HTTPException(status_code=400, detail=f"Unknown time zone '{name}'.")
    return name


def _merge_settings(targets: Optional[Dict[str, Any]], options: Optional[Dict[str, Any]],
                    base_targets=None, base_options=None) -> Tuple[Dict[str, Any], Dict[str, Any]]:
    try:
        return (merge_targets(targets or {}, base=base_targets), merge_options(options or {}, base=base_options))
    except TargetsError as exc:
        raise HTTPException(status_code=400, detail=str(exc))


def _check_name(db: Session, ctx: OrgContext, name: str, exclude=None) -> None:
    q = db.query(CollocationSession.id).filter(
        CollocationSession.owner_group_id == ctx.group_id,
        CollocationSession.is_deleted.is_(False),
        func.lower(CollocationSession.name) == name.lower(),
    )
    if exclude is not None:
        q = q.filter(CollocationSession.id != exclude)
    if q.first():
        raise HTTPException(status_code=409, detail=f"A collocation session named '{name}' already exists.")


def _check_location(db: Session, location) -> None:
    if location and location.site_id and db.get(SyncSite, location.site_id) is None:
        raise HTTPException(status_code=422, detail="That site doesn't exist.")


def _resolve_members(db: Session, ctx: OrgContext, device_ids: List[str], all_devices: bool, device_filter) -> List[SyncDevice]:
    if all_devices:
        q = db.query(SyncDevice).filter(or_(SyncDevice.category.is_(None), SyncDevice.category != "bam"))
        owned = owned_device_select(db, ctx)
        if owned is not None:
            q = q.filter(SyncDevice.device_id.in_(owned))
        if device_filter is not None:
            if device_filter.network:
                q = q.filter(func.lower(SyncDevice.network_id) == device_filter.network.lower())
            if device_filter.category:
                q = q.filter(SyncDevice.category == device_filter.category)
            if device_filter.cohort_id:
                q = q.filter(SyncDevice.device_id.in_(
                    db.query(SyncCohortDevice.device_id).filter(SyncCohortDevice.cohort_id == device_filter.cohort_id)))
        devices = q.order_by(SyncDevice.device_name).all()
    else:
        ids = list(dict.fromkeys(d for d in device_ids if d))
        devices = db.query(SyncDevice).filter(SyncDevice.device_id.in_(ids or [""])).all()
        unknown = sorted(set(ids) - {d.device_id for d in devices})
        if unknown:
            raise HTTPException(status_code=422, detail={"message": "These devices weren't found.", "not_found": unknown})
        not_owned = devices_not_owned(db, ctx, ids)
        if not_owned:
            raise HTTPException(status_code=422, detail={
                "message": "These devices don't belong to this organisation.", "not_in_organisation": not_owned})
    bams = [d.device_id for d in devices if (d.category or "").lower() == "bam"]
    if bams:
        raise HTTPException(status_code=422, detail={
            "message": "Reference monitors can't be collocated as members; add them as references.", "reference_monitors": bams})
    if len(devices) > settings.COLLOCATION_MAX_DEVICES:
        raise HTTPException(status_code=400, detail=f"A session can have at most {settings.COLLOCATION_MAX_DEVICES} devices.")
    return devices


def _add_members(db: Session, ctx: OrgContext, session: CollocationSession, devices: List[SyncDevice],
                 joined_at: datetime, skip_busy: bool) -> List[str]:
    """Add memberships; returns the device IDs skipped as busy (409 unless
    ``skip_busy``)."""
    running = session.status == "running"
    busy = _busy(db, [d.device_id for d in devices], ctx, exclude_session=session.id) if running else {}
    if busy and not skip_busy:
        raise HTTPException(status_code=409, detail={
            "message": "Some devices are already running in another collocation session.",
            "busy": [{"device_id": d, **info} for d, info in busy.items()],
        })
    open_ids = {
        r.device_id for r in db.query(CollocationSessionDevice.device_id).filter(
            CollocationSessionDevice.session_id == session.id, CollocationSessionDevice.left_at.is_(None))
    }
    skipped = []
    for device in devices:
        if device.device_id in busy:
            skipped.append(device.device_id)
            continue
        if device.device_id in open_ids:
            continue
        layout = device_layout(db, device)
        row = CollocationSessionDevice(
            id=uuid.uuid4(), session_id=session.id, device_id=device.device_id, device_name=device.device_name,
            category=device.category, network_id=device.network_id, firmware_version=device.current_firmware,
            sensor_layout=layout.sensor_layout, joined_at=joined_at, is_running=running, added_by=ctx.user_id,
        )
        try:
            with db.begin_nested():
                db.add(row)
                db.flush()
        except IntegrityError:
            if not skip_busy:
                raise HTTPException(status_code=409, detail={
                    "message": "A device was added to another session at the same time. Try again.",
                    "busy": [{"device_id": device.device_id}],
                })
            skipped.append(device.device_id)
    return skipped


def _set_references(db: Session, ctx: OrgContext, session: CollocationSession, device_ids: List[str],
                    primary_id: Optional[str], offsets: Dict[str, int], member_ids: Iterable[str]) -> None:
    ids = list(dict.fromkeys(d for d in device_ids if d))
    overlap = sorted(set(ids) & set(member_ids))
    if overlap:
        raise HTTPException(status_code=422, detail={"message": "A device can't be both a member and a reference.",
                                                     "devices": overlap})
    access = require_references(db, ctx, ids)
    if primary_id and primary_id not in ids:
        raise HTTPException(status_code=422, detail="The primary reference must be one of the session's references.")
    for existing in db.query(CollocationSessionReference).filter(CollocationSessionReference.session_id == session.id).all():
        db.delete(existing)
    db.flush()
    if not ids:
        return
    primary_id = primary_id or ids[0]
    devices = {d.device_id: d for d in db.query(SyncDevice).filter(SyncDevice.device_id.in_(ids)).all()}
    origin = None
    if session.location_latitude is not None and session.location_longitude is not None:
        origin = (session.location_latitude, session.location_longitude)
    elif session.location_site_id:
        site = db.get(SyncSite, session.location_site_id)
        if site and site.latitude is not None and site.longitude is not None:
            origin = (site.latitude, site.longitude)
    coords = device_coordinates(db, ids)
    for device_id in ids:
        device = devices[device_id]
        c = coords.get(device_id)
        distance = round(haversine_distance(origin[0], origin[1], c[0], c[1]) * 1000.0, 1) if origin and c else None
        db.add(CollocationSessionReference(
            session_id=session.id, device_id=device_id, device_name=device.device_name, network_id=device.network_id,
            is_primary=device_id == primary_id, access=access[device_id], distance_m=distance,
            time_offset_hours=int(offsets.get(device_id, default_time_offset(device))),
        ))
    db.flush()


def _apply_location(session: CollocationSession, location) -> None:
    session.location_site_id = location.site_id if location else None
    session.location_latitude = location.latitude if location else None
    session.location_longitude = location.longitude if location else None
    session.location_label = location.label if location else None


# ── Create / change ───────────────────────────────────────────────────────────

def create_session(db: Session, ctx: OrgContext, body: CollocationSessionCreate, now: Optional[datetime] = None) -> CollocationSession:
    now = as_utc(now or _now())
    _check_name(db, ctx, body.name)
    _check_location(db, body.location)
    targets, options = _merge_settings(body.targets, body.options)
    if not body.all_devices and not body.device_ids:
        raise HTTPException(status_code=400, detail="Choose at least one device, or all of the organisation's devices.")

    start_at = as_utc(body.start_at) if body.start_at else (now if body.start_now else None)
    end_at = as_utc(body.end_at) if body.end_at else None
    if start_at is not None and start_at < now - timedelta(days=BACKFILL_DAYS):
        raise HTTPException(status_code=400, detail=f"A session can start at most {BACKFILL_DAYS} days ago, while hourly data is still kept.")
    if end_at is not None and start_at is not None and end_at <= start_at:
        raise HTTPException(status_code=400, detail="The end must be after the start.")
    # A period that has already ended (a backfill of devices collocated last
    # week, say) is analysed and completed straight away; its devices stay free.
    ended_already = end_at is not None and end_at <= now
    if ended_already and not body.start_now:
        raise HTTPException(status_code=400, detail="That period has already ended; start the session to analyse it.")
    status = ("completed" if ended_already else "running") if body.start_now else "draft"

    devices = _resolve_members(db, ctx, body.device_ids, body.all_devices, body.device_filter)
    if not devices:
        raise HTTPException(status_code=400, detail="No devices match.")
    # Check the references before anything is written, so a bad one is
    # reported as such rather than as a side effect of busy devices.
    member_ids = {d.device_id for d in devices}
    overlap = sorted(member_ids & set(body.reference_device_ids))
    if overlap:
        raise HTTPException(status_code=422, detail={"message": "A device can't be both a member and a reference.",
                                                     "devices": overlap})
    require_references(db, ctx, body.reference_device_ids)
    if body.primary_reference_id and body.primary_reference_id not in body.reference_device_ids:
        raise HTTPException(status_code=422, detail="The primary reference must be one of the session's references.")

    session = CollocationSession(
        id=uuid.uuid4(), owner_group_id=ctx.group_id, owner_group_title=ctx.group_title, name=body.name,
        notes=body.notes, status=status, start_at=start_at, end_at=end_at,
        ended_at=end_at if status == "completed" else None,
        same_location=body.same_location, timezone=_valid_timezone(body.timezone) or _group_timezone(db, ctx.group_id),
        targets=targets, options=options, created_by=ctx.user_id, created_by_name=ctx.user_name, updated_by=ctx.user_id,
    )
    _apply_location(session, body.location)
    db.add(session)
    db.flush()
    skipped = _add_members(db, ctx, session, devices, start_at or now, body.skip_busy)
    if len(set(skipped)) >= len(devices):
        raise HTTPException(status_code=409, detail={
            "message": "Every chosen device is already running in another collocation session.",
            "busy": [{"device_id": d} for d in skipped],
        })
    _set_references(db, ctx, session, body.reference_device_ids, body.primary_reference_id,
                    body.reference_time_offsets, [d.device_id for d in devices])
    return session


def update_session(db: Session, ctx: OrgContext, session: CollocationSession, body: CollocationSessionUpdate,
                   now: Optional[datetime] = None) -> bool:
    """Apply a change; returns True when the results need recomputing."""
    now = as_utc(now or _now())
    finished = session.status in ("completed", "cancelled")
    fields = body.model_fields_set
    analysis_fields = {"start_at", "end_at", "clear_end_at", "same_location", "location", "add_device_ids",
                       "remove_device_ids", "reference_device_ids", "primary_reference_id", "reference_time_offsets",
                       "targets", "options", "timezone"}
    if finished and fields & analysis_fields:
        raise HTTPException(status_code=409, detail="A finished session can only be renamed or have its notes changed.")
    recompute = False

    if "name" in fields and body.name and body.name != session.name:
        _check_name(db, ctx, body.name, exclude=session.id)
        session.name = body.name
    if "notes" in fields:
        session.notes = body.notes
    if "start_at" in fields and body.start_at is not None:
        if session.status != "draft":
            raise HTTPException(status_code=409, detail="The start can only be changed before the session starts.")
        session.start_at = as_utc(body.start_at)
    if body.clear_end_at:
        session.end_at = None
        recompute = True
    elif "end_at" in fields and body.end_at is not None:
        session.end_at = as_utc(body.end_at)
        recompute = True
    # Check the start and end together, whichever of them changed.
    if fields & {"start_at", "end_at"} and session.start_at is not None and session.end_at is not None \
            and as_utc(session.end_at) <= as_utc(session.start_at):
        raise HTTPException(status_code=400, detail="The end must be after the start.")
    if "same_location" in fields and body.same_location is not None:
        session.same_location = body.same_location
        recompute = True
    if "location" in fields:
        _check_location(db, body.location)
        _apply_location(session, body.location)
        recompute = True
    if "timezone" in fields and body.timezone:
        session.timezone = _valid_timezone(body.timezone)
        recompute = True
    if "targets" in fields or "options" in fields:
        before = merge_options(session.options or {})
        session.targets, session.options = _merge_settings(
            body.targets if "targets" in fields else None, body.options if "options" in fields else None,
            base_targets=session.targets or None, base_options=session.options or None)
        if any(before[k] != session.options[k] for k in SCREENING_OPTIONS):
            # Hours already saved were screened with the old limits.
            rescreen_session(db, session)
        recompute = True

    if body.remove_device_ids:
        rows = db.query(CollocationSessionDevice).filter(
            CollocationSessionDevice.session_id == session.id,
            CollocationSessionDevice.device_id.in_(body.remove_device_ids),
            CollocationSessionDevice.left_at.is_(None),
        ).all()
        for row in rows:
            if session.status == "draft":
                db.delete(row)
            else:
                row.left_at = now
                row.is_running = False
                row.removed_by = ctx.user_id
                row.remove_reason = body.remove_reason
        recompute = True
    if body.add_device_ids:
        devices = _resolve_members(db, ctx, body.add_device_ids, False, None)
        # The limit is on the session as it will be, after this change's removals.
        db.flush()
        current = {r.device_id for r in db.query(CollocationSessionDevice.device_id).filter(
            CollocationSessionDevice.session_id == session.id, CollocationSessionDevice.left_at.is_(None))}
        if len(current | {d.device_id for d in devices}) > settings.COLLOCATION_MAX_DEVICES:
            raise HTTPException(status_code=400,
                                detail=f"A session can have at most {settings.COLLOCATION_MAX_DEVICES} devices.")
        joined = now if session.status == "running" else (session.start_at or now)
        _add_members(db, ctx, session, devices, joined, body.skip_busy)
        recompute = True

    if body.reference_device_ids is not None or body.reference_time_offsets is not None or "primary_reference_id" in fields:
        current = db.query(CollocationSessionReference).filter(CollocationSessionReference.session_id == session.id).all()
        ids = body.reference_device_ids if body.reference_device_ids is not None else [r.device_id for r in current]
        offsets = {r.device_id: r.time_offset_hours for r in current}
        offsets.update(body.reference_time_offsets or {})
        primary = body.primary_reference_id if "primary_reference_id" in fields else next(
            (r.device_id for r in current if r.is_primary and r.device_id in ids), None)
        members = [r.device_id for r in db.query(CollocationSessionDevice.device_id).filter(
            CollocationSessionDevice.session_id == session.id, CollocationSessionDevice.left_at.is_(None))]
        _set_references(db, ctx, session, ids, primary, offsets, members)
        recompute = True

    session.updated_by = ctx.user_id
    db.flush()
    return recompute


def start_session(db: Session, ctx: OrgContext, session: CollocationSession, skip_busy: bool,
                  now: Optional[datetime] = None) -> None:
    now = as_utc(now or _now())
    if session.status != "draft":
        raise HTTPException(status_code=409, detail="Only a draft session can be started.")
    start = as_utc(session.start_at) if session.start_at is not None else now
    if start < now - timedelta(days=BACKFILL_DAYS):
        raise HTTPException(status_code=400, detail=f"A session can start at most {BACKFILL_DAYS} days ago.")
    if session.end_at is not None and as_utc(session.end_at) <= start:
        raise HTTPException(status_code=400, detail="The session's end is before its start; change the end first.")
    rows = db.query(CollocationSessionDevice).filter(
        CollocationSessionDevice.session_id == session.id, CollocationSessionDevice.left_at.is_(None)).all()
    if not rows:
        raise HTTPException(status_code=400, detail="Add at least one device before starting.")
    busy = _busy(db, [r.device_id for r in rows], ctx, exclude_session=session.id)
    if busy and (not skip_busy or all(r.device_id in busy for r in rows)):
        message = ("Every device is already running in another collocation session." if skip_busy
                   else "Some devices are already running in another collocation session.")
        raise HTTPException(status_code=409, detail={
            "message": message,
            "busy": [{"device_id": d, **info} for d, info in busy.items()],
        })
    session.start_at = start
    session.status = "running"
    for row in rows:
        if row.device_id in busy:
            db.delete(row)
            continue
        row.joined_at = as_utc(session.start_at)
        row.is_running = True
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail="A device was started in another session at the same time. Try again.")


def _release(db: Session, session: CollocationSession) -> None:
    db.query(CollocationSessionDevice).filter(CollocationSessionDevice.session_id == session.id).update(
        {"is_running": False}, synchronize_session=False)


def end_session(db: Session, session: CollocationSession, status: str, now: Optional[datetime] = None) -> None:
    """Complete or cancel; frees the devices. Targets freeze on completion."""
    now = as_utc(now or _now())
    if status == "completed" and session.status != "running":
        raise HTTPException(status_code=409, detail="Only a running session can be completed.")
    if status == "cancelled" and session.status not in ("draft", "running"):
        raise HTTPException(status_code=409, detail="This session has already ended.")
    session.status = status
    session.ended_at = now if session.end_at is None or as_utc(session.end_at) > now else as_utc(session.end_at)
    _release(db, session)
    db.flush()


def delete_session(db: Session, session: CollocationSession, now: Optional[datetime] = None) -> None:
    session.is_deleted = True
    session.deleted_at = as_utc(now or _now())
    _release(db, session)
    db.flush()


def schedule_readings_refresh(db: Session, background_tasks, session: CollocationSession, limit: int) -> int:
    """Queue a readings refresh for stale member devices and references, so a
    manual refresh sees data the nightly sync hasn't brought yet. Returns how
    many were queued."""
    from app.services import device_readings_service as readings
    ids = [r.device_id for r in db.query(CollocationSessionDevice.device_id).filter(
        CollocationSessionDevice.session_id == session.id, CollocationSessionDevice.left_at.is_(None)).limit(limit)]
    ids += [r.device_id for r in db.query(CollocationSessionReference.device_id).filter(
        CollocationSessionReference.session_id == session.id)]
    started = 0
    for device in db.query(SyncDevice).filter(SyncDevice.device_id.in_(ids or [""])).all():
        if readings.refresh_if_stale(db, background_tasks, device) == readings.REFRESH_STARTED:
            started += 1
    return started


def claim_refresh(db: Session, session: CollocationSession, now: Optional[datetime] = None) -> Optional[int]:
    """Claim the session's refresh slot. Returns None when claimed, else the
    seconds to wait. Safe across replicas: a conditional UPDATE."""
    now = as_utc(now or _now())
    expires = now + timedelta(seconds=settings.COLLOCATION_REFRESH_COOLDOWN_SECONDS)
    claimed = db.query(CollocationSession).filter(
        CollocationSession.id == session.id,
        or_(CollocationSession.refresh_expires_at.is_(None), CollocationSession.refresh_expires_at < now),
    ).update({"refresh_expires_at": expires, "compute_state": "running"}, synchronize_session=False)
    db.flush()
    if claimed:
        return None
    db.refresh(session)
    return max(1, int((as_utc(session.refresh_expires_at) - now).total_seconds()))


# ── Read ──────────────────────────────────────────────────────────────────────

def _references(db: Session, ctx: OrgContext, session: CollocationSession) -> List[Dict[str, Any]]:
    refs = db.query(CollocationSessionReference).filter(CollocationSessionReference.session_id == session.id).order_by(
        CollocationSessionReference.is_primary.desc(), CollocationSessionReference.added_at).all()
    eligible = access_for(db, ctx, [r.device_id for r in refs])
    return [{
        "device_id": r.device_id, "device_name": r.device_name, "network": r.network_id, "access": r.access,
        "is_primary": r.is_primary, "distance_m": r.distance_m, "time_offset_hours": r.time_offset_hours,
        "eligible": r.device_id in eligible,
    } for r in refs]


def _location(db: Session, session: CollocationSession) -> Optional[Dict[str, Any]]:
    if not (session.location_site_id or session.location_latitude is not None or session.location_label):
        return None
    site = db.get(SyncSite, session.location_site_id) if session.location_site_id else None
    return {
        "site_id": session.location_site_id, "name": site.name if site else None,
        "latitude": session.location_latitude if session.location_latitude is not None else (site.latitude if site else None),
        "longitude": session.location_longitude if session.location_longitude is not None else (site.longitude if site else None),
        "label": session.location_label,
    }


def _list_item(db: Session, ctx: OrgContext, session: CollocationSession, result: Optional[CollocationSessionResult],
               device_count: int, references: Optional[List[Dict[str, Any]]] = None) -> Dict[str, Any]:
    refs = references if references is not None else _references(db, ctx, session)
    primary = next((r for r in refs if r["is_primary"]), refs[0] if refs else None)
    summary = (result.summary or {}) if result else {}
    return {
        "id": str(session.id), "name": session.name, "status": session.status,
        "start_at": _iso(session.start_at), "end_at": _iso(session.end_at), "ended_at": _iso(session.ended_at),
        "same_location": session.same_location, "location": _location(db, session),
        "device_count": device_count,
        "reference": {k: primary[k] for k in ("device_id", "device_name", "access", "distance_m")} if primary else None,
        "session_verdict": result.verdict if result else None,
        "verdict_counts": summary.get("verdict_counts") or {v: 0 for v in C.VERDICTS},
        "provisional": summary.get("provisional", True) if result else True,
        "elapsed_hours": summary.get("elapsed_hours", 0),
        "last_computed_at": _iso(session.last_computed_at),
        "source": session.source, "created_by_name": session.created_by_name, "created_at": _iso(session.created_at),
    }


def list_sessions(db: Session, ctx: OrgContext, status: Optional[str] = None, search: Optional[str] = None,
                  skip: int = 0, limit: int = 20, legacy_batch_id: Optional[str] = None) -> Dict[str, Any]:
    q = db.query(CollocationSession).filter(CollocationSession.owner_group_id == ctx.group_id,
                                            CollocationSession.is_deleted.is_(False))
    if status:
        wanted = [s for s in status.split(",") if s in C_STATUSES]
        q = q.filter(CollocationSession.status.in_(wanted or ["none"]))
    if search:
        q = q.filter(func.lower(CollocationSession.name).contains(search.strip().lower()))
    if legacy_batch_id:
        try:
            q = q.filter(CollocationSession.legacy_batch_id == uuid.UUID(legacy_batch_id))
        except ValueError:
            q = q.filter(CollocationSession.id.is_(None))
    total = q.count()
    sessions = q.order_by(CollocationSession.created_at.desc(), CollocationSession.name).offset(max(0, skip)).limit(
        max(1, min(limit, 100))).all()
    ids = [s.id for s in sessions]
    results = {r.session_id: r for r in db.query(CollocationSessionResult).filter(
        CollocationSessionResult.session_id.in_(ids or [uuid.uuid4()])).all()}
    counts = dict(db.query(CollocationSessionDevice.session_id, func.count(func.distinct(CollocationSessionDevice.device_id)))
                  .filter(CollocationSessionDevice.session_id.in_(ids or [uuid.uuid4()]))
                  .group_by(CollocationSessionDevice.session_id).all())
    items = [_list_item(db, ctx, s, results.get(s.id), int(counts.get(s.id, 0))) for s in sessions]
    return {"sessions": items, "meta": {"total": total, "skip": skip, "limit": limit}}


def session_detail(db: Session, ctx: OrgContext, session: CollocationSession, now: Optional[datetime] = None) -> Dict[str, Any]:
    now = as_utc(now or _now())
    refs = _references(db, ctx, session)
    memberships = db.query(CollocationSessionDevice).filter(CollocationSessionDevice.session_id == session.id).order_by(
        CollocationSessionDevice.device_name, CollocationSessionDevice.joined_at).all()
    device_results = {r.device_id: r for r in db.query(CollocationDeviceResult).filter(
        CollocationDeviceResult.session_id == session.id).all()}
    result = db.get(CollocationSessionResult, session.id)

    # One row per device: its open membership, else its latest one.
    latest: Dict[str, CollocationSessionDevice] = {}
    for m in sorted(memberships, key=lambda m: (m.left_at is None, as_utc(m.joined_at))):
        latest[m.device_id] = m
    sites = device_sites(db, latest.keys())
    devices = []
    for device_id, m in latest.items():
        r = device_results.get(device_id)
        metrics = (r.metrics or {}) if r else {}
        diag = (r.diagnosis or {}) if r else {}
        devices.append({
            "device_id": device_id, "device_name": m.device_name, "category": m.category, "network_id": m.network_id,
            "sensor_layout": m.sensor_layout, "firmware_version": m.firmware_version,
            "joined_at": _iso(m.joined_at), "left_at": _iso(m.left_at), "is_active": m.left_at is None,
            "site": sites.get(device_id),
            "result": {
                "verdict": r.verdict, "reasons": r.reasons or [], "completeness": metrics.get("completeness"),
                "intra": metrics.get("intra"), "peer": metrics.get("peer"), "reference": metrics.get("reference"),
                "correction": metrics.get("correction"), "reference_lag": metrics.get("reference_lag"),
                "suspect_sensor": metrics.get("suspect_sensor"),
                "diagnosis": {k: diag.get(k) for k in ("days_diagnosed", "days_excluded", "worst_state", "worst_score",
                                                      "latest_top_diagnosis")},
                "findings": r.findings or [],
            } if r else None,
        })
    devices.sort(key=lambda d: (VERDICT_ORDER.get((d["result"] or {}).get("verdict")), d["device_name"] or ""))

    item = _list_item(db, ctx, session, result, len(latest), refs)
    remaining = None
    if session.refresh_expires_at is not None and as_utc(session.refresh_expires_at) > now:
        remaining = _iso(session.refresh_expires_at)
    summary = (result.summary or {}) if result else {}
    item.update({
        "notes": session.notes, "timezone": session.timezone, "targets": session.targets, "options": session.options,
        "permissions": {"can_manage": can_run_collocation(ctx)},
        "refresh": {"state": session.compute_state, "available_at": remaining, "error": session.compute_error},
        "references": refs, "devices": devices,
        "result": {
            "verdict": result.verdict, "is_final": result.is_final, "computed_at": _iso(result.computed_at),
            "engine_version": result.engine_version,
            "window": {"start": _iso(result.window_start), "end": _iso(result.window_end), "horizon": _iso(result.data_horizon)},
            "precision": summary.get("precision"), "precision_status": summary.get("precision_status"),
            "session_reasons": summary.get("session_reasons") or [],
            "why": summary.get("why"), "placement": summary.get("placement"),
            "reference_health": summary.get("reference"), "group_correction": summary.get("group_correction"),
            "median_valid_days": summary.get("median_valid_days"),
            "pairwise": result.pairwise, "findings": result.findings or [], "data_notes": result.data_notes or [],
        } if result else None,
    })
    return item


def candidates(db: Session, ctx: OrgContext, search: Optional[str] = None, network: Optional[str] = None,
               category: Optional[str] = None, cohort_id: Optional[str] = None, skip: int = 0, limit: int = 50,
               exclude_session=None) -> Dict[str, Any]:
    q = db.query(SyncDevice).filter(or_(SyncDevice.category.is_(None), SyncDevice.category != "bam"))
    owned = owned_device_select(db, ctx)
    if owned is not None:
        q = q.filter(SyncDevice.device_id.in_(owned))
    if search:
        q = q.filter(func.lower(SyncDevice.device_name).contains(search.strip().lower()))
    if network:
        q = q.filter(func.lower(SyncDevice.network_id) == network.lower())
    if category:
        q = q.filter(SyncDevice.category == category)
    if cohort_id:
        q = q.filter(SyncDevice.device_id.in_(db.query(SyncCohortDevice.device_id).filter(SyncCohortDevice.cohort_id == cohort_id)))
    total = q.count()
    devices = q.order_by(SyncDevice.device_name).offset(max(0, skip)).limit(max(1, min(limit, 200))).all()
    ids = [d.device_id for d in devices]
    busy = _busy(db, ids, ctx, exclude_session=exclude_session)
    coords = device_coordinates(db, ids)
    out = []
    for d in devices:
        c = coords.get(d.device_id)
        out.append({
            "device_id": d.device_id, "device_name": d.device_name, "category": d.category, "network_id": d.network_id,
            "sensor_layout": device_layout(db, d).sensor_layout,
            "site": {"id": c[2], "name": c[3], "latitude": c[0], "longitude": c[1]} if c else None,
            "busy": busy.get(d.device_id),
        })
    return {"devices": out, "meta": {"total": total, "skip": skip, "limit": limit}}


def _series_frame(db: Session, session: CollocationSession, start: Optional[datetime], end: Optional[datetime],
                  reference: Optional[CollocationSessionReference]):
    memberships = db.query(CollocationSessionDevice).filter(CollocationSessionDevice.session_id == session.id).all()
    windows: Dict[str, list] = {}
    names: Dict[str, str] = {}
    for m in sorted(memberships, key=lambda m: m.device_name or m.device_id):
        windows.setdefault(m.device_id, []).append((m.joined_at, m.left_at))
        names[m.device_id] = m.device_name or m.device_id
    bounds = db.query(func.min(CollocationHourly.hour_start), func.max(CollocationHourly.hour_start)).filter(
        CollocationHourly.session_id == session.id, CollocationHourly.role == "member").one()
    if bounds[0] is None:
        return None, names
    lo = max(floor_hour(start), floor_hour(bounds[0])) if start else floor_hour(bounds[0])
    hi = min(ceil_hour(end), floor_hour(bounds[1]) + HOUR) if end else floor_hour(bounds[1]) + HOUR
    if session.start_at:
        lo = max(lo, ceil_hour(session.start_at))
    if hi <= lo:
        return None, names
    window = Window(start=lo, end=hi, horizon=hi)
    rows = [{"device_id": r.device_id, "hour_start": r.hour_start, "role": r.role, "s1": r.s1, "s2": r.s2,
             "value": r.value, "flags": r.flags, "valid": r.valid}
            for r in db.query(CollocationHourly).filter(
                CollocationHourly.session_id == session.id,
                CollocationHourly.hour_start >= lo - timedelta(hours=7),
                CollocationHourly.hour_start < hi + timedelta(hours=7)).all()]
    frame = build_frame(window, windows, rows,
                        reference_id=reference.device_id if reference else None,
                        reference_offset_hours=reference.time_offset_hours if reference else 0)
    return frame, names


def _nanmedian(values: np.ndarray, axis: int) -> np.ndarray:
    """Median ignoring gaps; an hour nobody reported in is simply NaN."""
    if not values.size:
        return np.array([])
    with warnings.catch_warnings():
        warnings.simplefilter("ignore", category=RuntimeWarning)
        return np.nanmedian(values, axis=axis)


def _clean(values) -> List[Optional[float]]:
    return [None if v is None or (isinstance(v, float) and np.isnan(v)) else round(float(v), 3) for v in values]


def series(db: Session, ctx: OrgContext, session: CollocationSession, device_ids: Optional[List[str]] = None,
           start: Optional[datetime] = None, end: Optional[datetime] = None, averaging: str = "1h",
           fields: Optional[List[str]] = None, max_devices: int = 20) -> Dict[str, Any]:
    if averaging not in ("1h", "24h"):
        raise HTTPException(status_code=400, detail="averaging must be '1h' or '24h'.")
    fields = [f for f in (fields or ["value"]) if f in ("value", "s1", "s2", "flags")] or ["value"]
    refs = db.query(CollocationSessionReference).filter(CollocationSessionReference.session_id == session.id).order_by(
        CollocationSessionReference.is_primary.desc()).all()
    primary = refs[0] if refs else None
    if primary is not None and primary.device_id not in access_for(db, ctx, [primary.device_id]):
        primary = None
    frame, names = _series_frame(db, session, start, end, primary)
    if frame is None:
        return {"averaging": averaging, "timezone": session.timezone, "times": [], "reference": None,
                "peer_median": [], "devices": [], "truncated": False}

    group = np.where(frame.in_window, frame.values, np.nan)
    if device_ids:
        chosen = [d for d in device_ids if d in frame.index]
    else:
        verdicts = {r.device_id: r.verdict for r in db.query(CollocationDeviceResult).filter(
            CollocationDeviceResult.session_id == session.id).all()}
        chosen = sorted(frame.device_ids, key=lambda d: (VERDICT_ORDER.get(verdicts.get(d)), names.get(d, d)))
    truncated = len(chosen) > max_devices
    chosen = chosen[:max_devices]

    if averaging == "24h":
        daily = daily_means(frame, session.timezone or "UTC")
        times = [d.isoformat() for d in daily.dates]
        peer = _nanmedian(daily.values, axis=0)
        devices = [{"device_id": d, "device_name": names.get(d, d), "values": _clean(daily.values[frame.index[d]])}
                   for d in chosen]
        reference = {"device_id": primary.device_id, "values": _clean(daily.reference)} if primary and daily.reference is not None else None
    else:
        times = [h.isoformat() for h in frame.hours]
        peer = _nanmedian(group, axis=0)
        devices = []
        for d in chosen:
            i = frame.index[d]
            entry = {"device_id": d, "device_name": names.get(d, d)}
            if "value" in fields:
                entry["values"] = _clean(frame.values[i])
            if "s1" in fields:
                entry["s1"] = _clean(np.where(frame.in_window[i], frame.s1[i], np.nan))
            if "s2" in fields:
                entry["s2"] = _clean(np.where(frame.in_window[i], frame.s2[i], np.nan))
            if "flags" in fields:
                entry["flags"] = [int(f) for f in frame.flags[i]]
            devices.append(entry)
        reference = {"device_id": primary.device_id, "values": _clean(frame.reference)} if primary and frame.reference is not None else None
    return {"averaging": averaging, "timezone": session.timezone, "times": times, "reference": reference,
            "peer_median": _clean(peer), "devices": devices, "truncated": truncated}


def diagnosis_view(db: Session, session: CollocationSession) -> Dict[str, Any]:
    rows = db.query(CollocationDeviceResult).filter(CollocationDeviceResult.session_id == session.id).all()
    names = {m.device_id: m.device_name for m in db.query(CollocationSessionDevice).filter(
        CollocationSessionDevice.session_id == session.id)}
    result = db.get(CollocationSessionResult, session.id)
    devices = [{
        "device_id": r.device_id, "device_name": names.get(r.device_id, r.device_id), "verdict": r.verdict,
        "diagnosis": r.diagnosis or {}, "findings": r.findings or [],
    } for r in rows]
    devices.sort(key=lambda d: (VERDICT_ORDER.get(d["verdict"]), d["device_name"] or ""))
    return {"devices": devices, "findings": (result.findings or []) if result else [],
            "exclude_engine_failing_days": bool((session.options or {}).get("exclude_engine_failing_days", True))}


def report(db: Session, ctx: OrgContext, session: CollocationSession) -> Dict[str, Any]:
    detail = session_detail(db, ctx, session)
    detail["series_24h"] = series(db, ctx, session, averaging="24h", max_devices=settings.COLLOCATION_MATRIX_MAX_DEVICES)
    return {"report": detail}


def export_csv(db: Session, ctx: OrgContext, session: CollocationSession) -> Iterable[str]:
    """The session's saved hours as CSV. A reference's readings are left out
    once the organisation can no longer use it, as in the series."""
    names = {m.device_id: m.device_name for m in db.query(CollocationSessionDevice).filter(
        CollocationSessionDevice.session_id == session.id)}
    references = db.query(CollocationSessionReference).filter(CollocationSessionReference.session_id == session.id).all()
    names.update({r.device_id: r.device_name for r in references})
    allowed = list(access_for(db, ctx, [r.device_id for r in references]))
    buffer = io.StringIO()
    writer = csv.writer(buffer)
    writer.writerow(["hour_start_utc", "device_id", "device_name", "role", "pm2_5_sensor1", "pm2_5_sensor2",
                     "pm2_5", "valid", "flags"])
    yield buffer.getvalue()
    q = db.query(CollocationHourly).filter(
        CollocationHourly.session_id == session.id,
        or_(CollocationHourly.role != "reference", CollocationHourly.device_id.in_(allowed or [""])),
    ).order_by(CollocationHourly.hour_start, CollocationHourly.role, CollocationHourly.device_id)
    for row in q.yield_per(2000):
        buffer.seek(0)
        buffer.truncate(0)
        writer.writerow([_iso(row.hour_start), row.device_id, names.get(row.device_id, row.device_id), row.role,
                         row.s1, row.s2, row.value, row.valid, ";".join(flag_names(row.flags or 0))])
        yield buffer.getvalue()
