"""Moving the AirQo in-lab batches into collocation sessions.

Each live batch becomes a session owned by the AirQo organisation (same
location, no reference, default targets, ``source = 'inlab_batch'``) and its
device links become memberships. A batch that has ended frees its devices,
which the old model never did. Running it again skips batches already moved
(``legacy_batch_id``). Used by ``python -m app.scripts.migrate_inlab_batches``;
the Alembic revision d6f2a8c1e947 keeps its own copy of this logic.

Tables are described here with lightweight ``sa.table`` definitions so later
model changes can't break the script.
"""
import json
import logging
import uuid
from datetime import datetime, timezone
from typing import Any, Dict, Optional

import sqlalchemy as sa
from sqlalchemy.engine import Connection

from app.services.collocation.constants import default_options, default_targets

logger = logging.getLogger(__name__)
UTC = timezone.utc
SUPERGROUP_TITLES = ("airqo", "airqo_group")

_group = sa.table("sync_group", sa.column("group_id", sa.String), sa.column("grp_title", sa.String))
_device = sa.table(
    "sync_device", sa.column("device_id", sa.String), sa.column("device_name", sa.String),
    sa.column("category", sa.String), sa.column("network_id", sa.String), sa.column("current_firmware", sa.String),
)
_batch = sa.table(
    "sync_inlab_batch", sa.column("id", sa.Uuid), sa.column("name", sa.String), sa.column("start_date", sa.DateTime(timezone=True)),
    sa.column("end_date", sa.DateTime(timezone=True)), sa.column("is_deleted", sa.Boolean),
    sa.column("created_at", sa.DateTime(timezone=True)),
)
_link = sa.table(
    "sync_inlab_batch_device", sa.column("batch_id", sa.Uuid), sa.column("device_id", sa.String),
    sa.column("firmware_version", sa.String), sa.column("start_date", sa.DateTime(timezone=True)),
    sa.column("end_date", sa.DateTime(timezone=True)), sa.column("is_removed", sa.Boolean),
    sa.column("created_at", sa.DateTime(timezone=True)),
)
_session = sa.table(
    "collocation_sessions", sa.column("id", sa.Uuid), sa.column("owner_group_id", sa.String),
    sa.column("owner_group_title", sa.String), sa.column("name", sa.String), sa.column("notes", sa.Text),
    sa.column("status", sa.String), sa.column("start_at", sa.DateTime(timezone=True)),
    sa.column("end_at", sa.DateTime(timezone=True)), sa.column("ended_at", sa.DateTime(timezone=True)),
    sa.column("same_location", sa.Boolean), sa.column("timezone", sa.String), sa.column("targets", sa.JSON),
    sa.column("options", sa.JSON), sa.column("source", sa.String), sa.column("legacy_batch_id", sa.Uuid),
    sa.column("compute_state", sa.String), sa.column("is_deleted", sa.Boolean),
    sa.column("created_at", sa.DateTime(timezone=True)), sa.column("updated_at", sa.DateTime(timezone=True)),
)
_member = sa.table(
    "collocation_session_devices", sa.column("id", sa.Uuid), sa.column("session_id", sa.Uuid),
    sa.column("device_id", sa.String), sa.column("device_name", sa.String), sa.column("category", sa.String),
    sa.column("network_id", sa.String), sa.column("firmware_version", sa.String), sa.column("sensor_layout", sa.String),
    sa.column("joined_at", sa.DateTime(timezone=True)), sa.column("left_at", sa.DateTime(timezone=True)),
    sa.column("is_running", sa.Boolean), sa.column("created_at", sa.DateTime(timezone=True)),
)


def _utc(dt: Optional[datetime]) -> Optional[datetime]:
    if dt is None:
        return None
    return dt.replace(tzinfo=UTC) if dt.tzinfo is None else dt.astimezone(UTC)


def _free_name(name: str, taken: set) -> str:
    candidate, n = name, 1
    while candidate.lower() in taken:
        candidate = f"{name} (batch)" if n == 1 else f"{name} (batch {n})"
        n += 1
    taken.add(candidate.lower())
    return candidate


def migrate_inlab_batches(conn: Connection, now: Optional[datetime] = None) -> Dict[str, Any]:
    """Move every live in-lab batch not moved yet. Doesn't commit.

    A device already running in a collocation session (one started before
    this ran) stays there: its batch membership is moved but not running,
    and the device is listed under ``busy_devices``."""
    now = _utc(now or datetime.now(UTC))
    summary: Dict[str, Any] = {"sessions": 0, "memberships": 0, "already_moved": 0, "busy_devices": []}
    owner = conn.execute(
        sa.select(_group.c.group_id, _group.c.grp_title)
        .where(sa.func.lower(_group.c.grp_title).in_(SUPERGROUP_TITLES))
        .order_by(_group.c.grp_title)
    ).first()
    if owner is None:
        summary["skipped"] = "No AirQo organisation is synced yet; nothing was moved."
        logger.warning("In-lab batch migration: %s", summary["skipped"])
        return summary

    moved = {r[0] for r in conn.execute(sa.select(_session.c.legacy_batch_id).where(_session.c.legacy_batch_id.isnot(None)))}
    taken = {r[0].lower() for r in conn.execute(
        sa.select(_session.c.name).where(_session.c.owner_group_id == owner.group_id, _session.c.is_deleted.is_(False)))}
    devices = {r.device_id: r for r in conn.execute(sa.select(_device))}
    running = {r[0] for r in conn.execute(sa.select(_member.c.device_id).where(_member.c.is_running.is_(True)))}
    batches = conn.execute(sa.select(_batch).where(_batch.c.is_deleted.is_(False)).order_by(_batch.c.created_at)).all()
    targets, options = json.loads(json.dumps(default_targets())), json.loads(json.dumps(default_options()))

    for batch in batches:
        if batch.id in moved:
            summary["already_moved"] += 1
            continue
        links = conn.execute(sa.select(_link).where(_link.c.batch_id == batch.id, _link.c.is_removed.is_(False))).all()
        first_link = min((_utc(l.created_at) for l in links if l.created_at), default=None)
        start = _utc(batch.start_date) or first_link or _utc(batch.created_at) or now
        end = _utc(batch.end_date)
        if end is not None and end < now:
            status, ended_at = "completed", end
        elif start <= now:
            status, ended_at = "running", None
        else:
            status, ended_at = "draft", None
        session_id = uuid.uuid4()
        conn.execute(_session.insert().values(
            id=session_id, owner_group_id=owner.group_id, owner_group_title=owner.grp_title,
            name=_free_name(batch.name, taken), notes="Moved from an in-lab batch.", status=status,
            start_at=start, end_at=end, ended_at=ended_at, same_location=True, timezone="UTC",
            targets=targets, options=options, source="inlab_batch", legacy_batch_id=batch.id,
            compute_state="idle", is_deleted=False, created_at=_utc(batch.created_at) or now, updated_at=now,
        ))
        summary["sessions"] += 1
        for link in links:
            device = devices.get(link.device_id)
            if device is None:
                continue
            left = _utc(link.end_date) or ended_at
            is_running = status == "running" and left is None
            if is_running and link.device_id in running:
                is_running = False      # one running session per device: the other one keeps it
                summary["busy_devices"].append(link.device_id)
            elif is_running:
                running.add(link.device_id)
            conn.execute(_member.insert().values(
                id=uuid.uuid4(), session_id=session_id, device_id=link.device_id, device_name=device.device_name,
                category=device.category, network_id=device.network_id,
                firmware_version=link.firmware_version or device.current_firmware, sensor_layout="dual",
                joined_at=_utc(link.start_date) or start, left_at=left,
                is_running=is_running, created_at=_utc(link.created_at) or now,
            ))
            summary["memberships"] += 1
    return summary
