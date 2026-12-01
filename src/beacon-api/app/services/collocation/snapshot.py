"""Copying a session's hourly readings into its own snapshot table.

Hourly readings are only kept 30 days (raw 14), while sessions run for
weeks, so each session keeps the hours it is judged on in
``collocation_hourly``. The nightly job revisits the last few days because
external and AirNow data arrive late.
"""
import logging
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Tuple

from sqlalchemy import bindparam, func, update
from sqlalchemy.orm import Session

from app.core.config import settings
from app.models.collocation import (
    CollocationHourly,
    CollocationSession,
    CollocationSessionDevice,
    CollocationSessionReference,
)
from app.models.device_data import SyncHourlyDeviceData, SyncRawDeviceData
from app.models.sync import SyncDevice
from app.services import status_codes
from app.services.collocation import constants as C
from app.services.collocation.alignment import HOUR, as_utc, floor_hour
from app.services.collocation.screening import is_valid, screen_member_hour, screen_reference_hour
from app.services.collocation.targets import merge_options
from app.services.diagnostics.seeds import BAM_TELEMETRY_MAPPINGS, LOWCOST_TELEMETRY_MAPPINGS
from app.services.manufacturer_profiles import default_external_telemetry_mappings, slot_map_from_mappings
from app.utils.field_mappings import ensure_dict
from app.utils.networks import AIRQO_NETWORK, device_source_key, normalize_network

logger = logging.getLogger(__name__)

UTC = timezone.utc
HOURLY_RETENTION_DAYS = 30
CHUNK = 200


@dataclass(frozen=True)
class DeviceLayout:
    sensor_layout: str                 # dual | single
    s1_slot: Optional[str]
    s2_slot: Optional[str]
    status_slot: Optional[str] = None
    status_code_set: Optional[str] = None
    humidity_slot: Optional[str] = None
    temperature_slot: Optional[str] = None


def _resolve_profile(db: Session, device: SyncDevice):
    # Same rule as the daily diagnosis: a device's own profile, or for AirQo
    # hardware the plain category profile.
    from app.services.diagnostics.daily import _resolve_device_profile
    return _resolve_device_profile(db, device)


def device_layout(db: Session, device: SyncDevice) -> DeviceLayout:
    """Which slots hold PM2.5 (one or two sensors), the status code and
    humidity/temperature, from the device's profile or the default layout."""
    profile = _resolve_profile(db, device)
    mappings = ensure_dict(getattr(profile, "telemetry_mappings", None)) if profile is not None else {}
    category = (device.category or "lowcost").lower()
    if not mappings:
        if normalize_network(device.network_id) in (None, AIRQO_NETWORK):
            mappings = BAM_TELEMETRY_MAPPINGS if category == "bam" else LOWCOST_TELEMETRY_MAPPINGS
        else:
            mappings = default_external_telemetry_mappings(category)
    slots = slot_map_from_mappings(mappings)
    status_slot = slots.get("device_status")
    code_set = None
    if status_slot:
        meta = mappings.get(status_slot)
        code_set = meta.get("status_code_set") if isinstance(meta, dict) else None
    extra = {
        "status_slot": status_slot if code_set else None,
        "status_code_set": code_set,
        "humidity_slot": slots.get("humidity"),
        "temperature_slot": slots.get("temperature"),
    }
    if "pm2_5_sensor1" in slots and "pm2_5_sensor2" in slots:
        return DeviceLayout("dual", slots["pm2_5_sensor1"], slots["pm2_5_sensor2"], **extra)
    single = slots.get("pm2_5_sensor1") or slots.get("pm2_5")
    if single:
        return DeviceLayout("single", single, None, **extra)
    if category == "bam":
        return DeviceLayout("single", "field3", None, **extra)
    return DeviceLayout("dual", "field1", "field3", **extra)


def source_key(device: SyncDevice) -> Optional[str]:
    return device_source_key(device.network_id, device.device_id, device.device_number)


def snapshot_range(session: CollocationSession, now: datetime, whole: bool = False) -> Optional[Tuple[datetime, datetime]]:
    """[since, until) to copy now: from the start (at most 29 days back) on
    the first run, then the last few days again because late data arrives.
    ``whole`` ignores what was copied before."""
    if session.start_at is None:
        return None
    now = as_utc(now)
    oldest = floor_hour(now - timedelta(days=HOURLY_RETENTION_DAYS - 1))
    start = max(floor_hour(session.start_at), oldest)
    if session.snapshot_through is not None and not whole:
        revisit = as_utc(session.snapshot_through) - timedelta(hours=settings.COLLOCATION_SNAPSHOT_REVISIT_HOURS)
        start = max(start, floor_hour(revisit))
    stop = session.ended_at or session.end_at
    until = floor_hour(now) if stop is None else min(floor_hour(now), floor_hour(stop))
    if until <= start:
        return None
    return start, until


def _chunks(items: List[str], size: int = CHUNK) -> Iterable[List[str]]:
    for i in range(0, len(items), size):
        yield items[i:i + size]


def _hourly(db: Session, keys: List[str], since: datetime, until: datetime) -> Dict[Tuple[str, datetime], SyncHourlyDeviceData]:
    out: Dict[Tuple[str, datetime], SyncHourlyDeviceData] = {}
    for chunk in _chunks(keys):
        rows = (
            db.query(SyncHourlyDeviceData)
            .filter(
                SyncHourlyDeviceData.channel_id.in_(chunk),
                SyncHourlyDeviceData.hour_start >= since,
                SyncHourlyDeviceData.hour_start < until,
            )
            .all()
        )
        for r in rows:
            out[(r.channel_id, floor_hour(r.hour_start))] = r
    return out


def _decoded_status(db: Session, key: str, slot: str, code_set_name: str, since: datetime, until: datetime) -> Dict[datetime, str]:
    """Worst decoded status per hour from raw readings (kept 14 days):
    "fault", "undecoded" or "ok"."""
    code_set = status_codes.get_code_set(db, code_set_name)
    if code_set is None:
        return {}
    column = getattr(SyncRawDeviceData, slot, None)
    if column is None:
        return {}
    rows = (
        db.query(SyncRawDeviceData.created_at_ts, column)
        .filter(
            SyncRawDeviceData.channel_id == key,
            SyncRawDeviceData.created_at_ts >= since,
            SyncRawDeviceData.created_at_ts < until,
        )
        .all()
    )
    rank = {"ok": 0, "undecoded": 1, "fault": 2}
    out: Dict[datetime, str] = {}
    for ts, value in rows:
        if value is None:
            continue
        decoded = status_codes.decode_value(code_set.decode_rule, code_set.codes, value)
        kind = decoded.get("status")
        state = "fault" if kind == "fault" else ("undecoded" if kind in ("unknown", "invalid") else "ok")
        hour = floor_hour(ts)
        previous = out.get(hour)
        if previous is None or rank[state] > rank[previous]:
            out[hour] = state
    return out


def _slot_value(row: Any, slot: Optional[str]) -> Optional[float]:
    if row is None or not slot:
        return None
    return getattr(row, f"{slot}_avg", None)


def _upsert(db: Session, rows: List[Dict[str, Any]]) -> None:
    if not rows:
        return
    dialect = db.get_bind().dialect.name
    if dialect == "postgresql":
        from sqlalchemy.dialects.postgresql import insert
    else:
        from sqlalchemy.dialects.sqlite import insert
    table = CollocationHourly.__table__
    update_cols = ["role", "s1", "s2", "value", "record_count", "humidity", "temperature",
                   "ref_status", "flags", "valid", "source", "captured_at"]
    for chunk_start in range(0, len(rows), 1000):
        chunk = rows[chunk_start:chunk_start + 1000]
        stmt = insert(table).values(chunk)
        stmt = stmt.on_conflict_do_update(
            index_elements=["session_id", "device_id", "hour_start"],
            set_={c: getattr(stmt.excluded, c) for c in update_cols},
        )
        db.execute(stmt)


def snapshot_session(db: Session, session: CollocationSession, now: Optional[datetime] = None,
                     since: Optional[datetime] = None, until: Optional[datetime] = None) -> Dict[str, Any]:
    """Copy the session's hours in [since, until) (default: snapshot_range).

    A reference with nothing copied yet (one added after the start) gets the
    whole window. A reference's range follows its time offset, so the source
    hours that line up with the window are copied, but only hours that have
    passed. Commits nothing; the caller commits."""
    now = as_utc(now or datetime.now(UTC))
    whole_since = None
    if since is None or until is None:
        rng = snapshot_range(session, now)
        if rng is None:
            return {"rows": 0, "since": None, "until": None}
        since, until = rng
        whole_since = snapshot_range(session, now, whole=True)[0]
    options = merge_options(session.options or {})

    members = db.query(CollocationSessionDevice).filter(CollocationSessionDevice.session_id == session.id).all()
    references = db.query(CollocationSessionReference).filter(CollocationSessionReference.session_id == session.id).all()
    member_ids = sorted({m.device_id for m in members})
    reference_ids = sorted({r.device_id for r in references})
    offsets = {r.device_id: int(r.time_offset_hours or 0) for r in references}
    devices = {
        d.device_id: d
        for d in db.query(SyncDevice).filter(SyncDevice.device_id.in_(member_ids + reference_ids or [""])).all()
    }
    copied_references = set()
    if whole_since is not None and whole_since < since and reference_ids:
        copied_references = {r[0] for r in db.query(CollocationHourly.device_id).filter(
            CollocationHourly.session_id == session.id, CollocationHourly.role == "reference",
            CollocationHourly.device_id.in_(reference_ids)).distinct()}
    passed = floor_hour(now)

    # (device_id, role, device, layout, key, lo, hi): each device's [lo, hi) of source hours.
    plan: List[Tuple[str, str, SyncDevice, DeviceLayout, str, datetime, datetime]] = []
    for device_id, role in [(d, "member") for d in member_ids] + [(d, "reference") for d in reference_ids]:
        device = devices.get(device_id)
        if device is None:
            continue
        key = source_key(device)
        if not key:
            continue
        lo, hi = since, until
        if role == "reference":
            if whole_since is not None and device_id not in copied_references:
                lo = min(lo, whole_since)
            shift = timedelta(hours=offsets.get(device_id, 0))
            lo, hi = min(lo, lo - shift), min(max(hi, hi - shift), passed)
        plan.append((device_id, role, device, device_layout(db, device), key, lo, hi))

    hourly: Dict[Tuple[str, datetime], SyncHourlyDeviceData] = {}
    ranges: Dict[Tuple[datetime, datetime], set] = {}
    for p in plan:
        ranges.setdefault((p[5], p[6]), set()).add(p[4])
    for (lo, hi), keys in ranges.items():
        hourly.update(_hourly(db, sorted(keys), lo, hi))
    captured = datetime.now(UTC)
    rows: List[Dict[str, Any]] = []
    for device_id, role, device, layout, key, lo, hi in plan:
        statuses: Dict[datetime, str] = {}
        if role == "reference" and layout.status_slot and layout.status_code_set:
            statuses = _decoded_status(db, key, layout.status_slot, layout.status_code_set, lo, hi)
        hour = lo
        while hour < hi:
            source_row = hourly.get((key, hour))
            if source_row is not None:
                humidity = _slot_value(source_row, layout.humidity_slot)
                temperature = _slot_value(source_row, layout.temperature_slot)
                if role == "reference":
                    raw_status = _slot_value(source_row, layout.status_slot)
                    status = statuses.get(hour)
                    if status is None and layout.status_slot:
                        # Raw rows are gone (older than 14 days): an hourly mean
                        # of a bitmask can't be decoded, so only a clean 0 is OK.
                        status = None if raw_status is None else ("ok" if raw_status == 0 else "undecoded")
                    value, flags = screen_reference_hour(_slot_value(source_row, layout.s1_slot), status, options)
                    s1 = s2 = None
                    ref_status = None if raw_status is None else int(round(raw_status))
                else:
                    s1 = _slot_value(source_row, layout.s1_slot)
                    s2 = _slot_value(source_row, layout.s2_slot)
                    value, flags = screen_member_hour(s1, s2, layout.sensor_layout, options)
                    ref_status = None
                rows.append({
                    "session_id": session.id, "device_id": device_id, "hour_start": hour, "role": role,
                    "s1": s1, "s2": s2, "value": value, "record_count": source_row.record_count,
                    "humidity": humidity, "temperature": temperature, "ref_status": ref_status,
                    "flags": int(flags), "valid": is_valid(flags, role), "source": "hourly", "captured_at": captured,
                })
            hour += HOUR

    _upsert(db, rows)
    if session.snapshot_through is None or as_utc(session.snapshot_through) < until:
        session.snapshot_through = until
    return {"rows": len(rows), "since": since, "until": until}


# The options the per-hour screening uses; changing any of them means the
# saved hours have to be screened again.
SCREENING_OPTIONS = ("value_min", "value_max", "sensor_split_abs", "sensor_split_rel",
                     "reference_value_min", "reference_value_max")


def rescreen_session(db: Session, session: CollocationSession) -> int:
    """Screen every saved hour again with the session's current options.

    Works from the saved readings (each sensor, or the reference's value and
    its status flags), since the source rows may be gone by now. Commits
    nothing; returns how many hours changed."""
    options = merge_options(session.options or {})
    rows = db.query(
        CollocationHourly.device_id, CollocationHourly.hour_start, CollocationHourly.role, CollocationHourly.s1,
        CollocationHourly.s2, CollocationHourly.value, CollocationHourly.flags, CollocationHourly.valid,
    ).filter(CollocationHourly.session_id == session.id).all()
    member_ids = sorted({r.device_id for r in rows if r.role != "reference"})
    layouts = {d.device_id: device_layout(db, d).sensor_layout
               for d in db.query(SyncDevice).filter(SyncDevice.device_id.in_(member_ids or [""])).all()}
    changed: List[Dict[str, Any]] = []
    for r in rows:
        old_flags = int(r.flags or 0)
        if r.role == "reference":
            status = "fault" if old_flags & C.REF_STATUS_FAULT else (
                "undecoded" if old_flags & C.REF_STATUS_UNDECODED else None)
            value, flags = screen_reference_hour(r.value, status, options)
        else:
            value, flags = screen_member_hour(r.s1, r.s2, layouts.get(r.device_id, "dual"), options)
        valid = is_valid(flags, r.role)
        if (value, int(flags), valid) != (r.value, old_flags, bool(r.valid)):
            changed.append({"b_device": r.device_id, "b_hour": r.hour_start, "b_value": value,
                            "b_flags": int(flags), "b_valid": valid})
    if changed:
        table = CollocationHourly.__table__
        stmt = (
            update(table)
            .where(table.c.session_id == session.id, table.c.device_id == bindparam("b_device"),
                   table.c.hour_start == bindparam("b_hour"))
            .values(value=bindparam("b_value"), flags=bindparam("b_flags"), valid=bindparam("b_valid"))
        )
        db.execute(stmt, changed)
    return len(changed)


def latest_snapshot_hour(db: Session, session_id) -> Optional[datetime]:
    value = db.query(func.max(CollocationHourly.hour_start)).filter(CollocationHourly.session_id == session_id).scalar()
    return as_utc(value) if value is not None else None
