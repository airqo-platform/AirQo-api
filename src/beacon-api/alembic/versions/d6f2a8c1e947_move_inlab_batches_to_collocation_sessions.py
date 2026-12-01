"""Move in-lab batches into collocation sessions

Each live in-lab batch becomes a session owned by the AirQo organisation;
its device links become memberships. The batch tables stay until a later
cleanup. If the AirQo organisation isn't synced yet nothing is moved; run
``python -m app.scripts.migrate_inlab_batches`` once it is.

The logic and its defaults are copied here from
``app/services/collocation/legacy.py`` as they were when this revision was
written, so later changes to the application can't change what it does.

Revision ID: d6f2a8c1e947
Revises: c4d1e7a90b35
Create Date: 2026-11-30 13:00:00.000000

"""
import uuid
from datetime import datetime, timezone
from typing import Optional, Sequence, Union

import sqlalchemy as sa
from alembic import op


# revision identifiers, used by Alembic.
revision: str = 'd6f2a8c1e947'
down_revision: Union[str, None] = 'c4d1e7a90b35'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

UTC = timezone.utc
SUPERGROUP_TITLES = ("airqo", "airqo_group")

# The default targets and options in force when this revision was written.
TARGETS = {
    "pollutant": "pm2_5",
    "averaging": "24h",
    "completeness_min_pct": 75.0,
    "reference": {"r2_min": 0.70, "slope_min": 0.65, "slope_max": 1.35, "intercept_abs_max": 5.0,
                  "rmse_max": 7.0, "nrmse_max_pct": 30.0},
    "precision": {"sd_max": 5.0, "cv_max_pct": 30.0},
    "intra_sensor": {"r_min": 0.65, "relative_error_max": 0.35, "within_tolerance_min": 0.70,
                     "tolerance_abs": 5.0, "tolerance_rel": 0.20, "min_pairs": 10},
    "inter_device": {"r2_min": 0.70, "relative_bias_max": 0.30},
    "min_data": {"valid_days": 7, "valid_hours": 72, "recommended_days": 30, "min_devices_for_precision": 3},
    "warn_margin": 0.10,
}
OPTIONS = {
    "exclude_engine_failing_days": True,
    "sensor_split_abs": 5.0,
    "sensor_split_rel": 0.70,
    "stuck_hours": 6,
    "value_min": 0.0,
    "value_max": 1000.0,
    "reference_value_min": -5.0,
    "reference_value_max": 985.0,
}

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


def _move_batches(conn) -> None:
    now = datetime.now(UTC)
    owner = conn.execute(
        sa.select(_group.c.group_id, _group.c.grp_title)
        .where(sa.func.lower(_group.c.grp_title).in_(SUPERGROUP_TITLES))
        .order_by(_group.c.grp_title)
    ).first()
    if owner is None:
        return

    moved = {r[0] for r in conn.execute(sa.select(_session.c.legacy_batch_id).where(_session.c.legacy_batch_id.isnot(None)))}
    taken = {r[0].lower() for r in conn.execute(
        sa.select(_session.c.name).where(_session.c.owner_group_id == owner.group_id, _session.c.is_deleted.is_(False)))}
    devices = {r.device_id: r for r in conn.execute(sa.select(_device))}
    running = {r[0] for r in conn.execute(sa.select(_member.c.device_id).where(_member.c.is_running.is_(True)))}
    batches = conn.execute(sa.select(_batch).where(_batch.c.is_deleted.is_(False)).order_by(_batch.c.created_at)).all()

    for batch in batches:
        if batch.id in moved:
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
            targets=TARGETS, options=OPTIONS, source="inlab_batch", legacy_batch_id=batch.id,
            compute_state="idle", is_deleted=False, created_at=_utc(batch.created_at) or now, updated_at=now,
        ))
        for link in links:
            device = devices.get(link.device_id)
            if device is None:
                continue
            left = _utc(link.end_date) or ended_at
            # One running session per device: a device already running elsewhere stays there.
            is_running = status == "running" and left is None and link.device_id not in running
            if is_running:
                running.add(link.device_id)
            conn.execute(_member.insert().values(
                id=uuid.uuid4(), session_id=session_id, device_id=link.device_id, device_name=device.device_name,
                category=device.category, network_id=device.network_id,
                firmware_version=link.firmware_version or device.current_firmware, sensor_layout="dual",
                joined_at=_utc(link.start_date) or start, left_at=left,
                is_running=is_running, created_at=_utc(link.created_at) or now,
            ))


def upgrade() -> None:
    _move_batches(op.get_bind())


def downgrade() -> None:
    # Memberships, snapshots and results go with their sessions (ON DELETE CASCADE).
    op.execute("DELETE FROM collocation_sessions WHERE source = 'inlab_batch'")
