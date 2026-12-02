"""Collocation sessions.

An organisation runs a session over some of its devices for a period, says
whether they share a location and which reference monitors (BAMs) sit beside
them, and gets agreement, accuracy and a verdict per device. Sessions replace
the AirQo in-lab batches (``sync_inlab_batch``), which are migrated into them.

Readings are kept only 14 days raw and 30 days hourly, while sessions run for
weeks, so each session keeps its own hourly copy in ``collocation_hourly``.
"""
import uuid

import sqlalchemy as sa
from sqlalchemy import (
    Boolean, CheckConstraint, Column, DateTime, Float, ForeignKey, Index, Integer,
    SmallInteger, String, Text,
)
from sqlalchemy.dialects.postgresql import JSONB, UUID
from sqlalchemy.sql import func

from app.db.session import Base

SESSION_STATUSES = ("draft", "running", "completed", "cancelled")


class CollocationSession(Base):
    __tablename__ = "collocation_sessions"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    owner_group_id = Column(String(100), nullable=False, index=True)  # platform group _id
    owner_group_title = Column(String(255))
    name = Column(String(255), nullable=False)
    notes = Column(Text)
    status = Column(String(20), nullable=False, default="draft", server_default="draft")

    start_at = Column(DateTime(timezone=True))
    end_at = Column(DateTime(timezone=True))      # planned end; NULL means open-ended
    ended_at = Column(DateTime(timezone=True))    # actual end (completed or cancelled)

    same_location = Column(Boolean, nullable=False, default=True, server_default=sa.true())
    location_site_id = Column(String(100), ForeignKey("sync_site.site_id", ondelete="SET NULL"))
    location_latitude = Column(Float)
    location_longitude = Column(Float)
    location_label = Column(String(255))
    timezone = Column(String(64), nullable=False, default="UTC", server_default="UTC")

    targets = Column(JSONB, nullable=False, default=dict)
    options = Column(JSONB, nullable=False, default=dict)

    source = Column(String(20), nullable=False, default="session", server_default="session")
    legacy_batch_id = Column(UUID(as_uuid=True), unique=True)

    created_by = Column(String(100))
    created_by_name = Column(String(255))
    updated_by = Column(String(100))

    snapshot_through = Column(DateTime(timezone=True))
    last_computed_at = Column(DateTime(timezone=True))
    compute_state = Column(String(20), nullable=False, default="idle", server_default="idle")
    compute_error = Column(Text)
    refresh_expires_at = Column(DateTime(timezone=True))

    is_deleted = Column(Boolean, nullable=False, default=False, server_default=sa.false())
    deleted_at = Column(DateTime(timezone=True))
    created_at = Column(DateTime(timezone=True), server_default=func.now())
    updated_at = Column(DateTime(timezone=True), server_default=func.now(), onupdate=func.now())

    __table_args__ = (
        CheckConstraint(
            "status IN ('draft', 'running', 'completed', 'cancelled')",
            name="ck_collocation_session_status",
        ),
        Index("ix_collocation_session_owner_status", "owner_group_id", "status"),
    )


# Names are unique per organisation among sessions that aren't deleted, so a
# deleted session's name can be reused (the old batches refused that with a 500).
Index(
    "uq_collocation_session_owner_name",
    CollocationSession.owner_group_id,
    func.lower(CollocationSession.name),
    unique=True,
    postgresql_where=CollocationSession.is_deleted.is_(False),
    sqlite_where=CollocationSession.is_deleted.is_(False),
)


class CollocationSessionDevice(Base):
    """A device's membership of a session. A device that leaves and rejoins
    gets a new row, so its windows stay exact."""
    __tablename__ = "collocation_session_devices"

    id = Column(UUID(as_uuid=True), primary_key=True, default=uuid.uuid4)
    session_id = Column(UUID(as_uuid=True), ForeignKey("collocation_sessions.id", ondelete="CASCADE"), nullable=False, index=True)
    device_id = Column(String(100), ForeignKey("sync_device.device_id", ondelete="CASCADE"), nullable=False, index=True)

    device_name = Column(String(255))
    category = Column(String(50))
    network_id = Column(String(100))
    firmware_version = Column(String(100))
    sensor_layout = Column(String(10), nullable=False, default="dual", server_default="dual")  # dual | single

    joined_at = Column(DateTime(timezone=True), nullable=False)
    left_at = Column(DateTime(timezone=True))
    # True only while the device is in a running session and hasn't left. The
    # partial unique index below allows one running session per device.
    is_running = Column(Boolean, nullable=False, default=False, server_default=sa.false())

    added_by = Column(String(100))
    removed_by = Column(String(100))
    remove_reason = Column(String(255))
    created_at = Column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index(
            "uq_collocation_device_running",
            "device_id",
            unique=True,
            postgresql_where=sa.text("is_running = true"),
            sqlite_where=sa.text("is_running = 1"),
        ),
        Index(
            "uq_collocation_session_device_open",
            "session_id", "device_id",
            unique=True,
            postgresql_where=sa.text("left_at IS NULL"),
            sqlite_where=sa.text("left_at IS NULL"),
        ),
    )


class CollocationSessionReference(Base):
    """A reference monitor (BAM) used as ground truth for a session."""
    __tablename__ = "collocation_session_references"

    session_id = Column(UUID(as_uuid=True), ForeignKey("collocation_sessions.id", ondelete="CASCADE"), primary_key=True)
    device_id = Column(String(100), ForeignKey("sync_device.device_id", ondelete="CASCADE"), primary_key=True)
    device_name = Column(String(255))
    network_id = Column(String(100))
    is_primary = Column(Boolean, nullable=False, default=False, server_default=sa.false())
    access = Column(String(10), nullable=False, default="public", server_default="public")  # own | public
    distance_m = Column(Float)
    # Hours added to the reference's hour bucket so it lines up with the
    # low-cost devices (e.g. -1 when the BAM stamps an hour at its end).
    time_offset_hours = Column(SmallInteger, nullable=False, default=0, server_default="0")
    added_at = Column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index(
            "uq_collocation_reference_primary",
            "session_id",
            unique=True,
            postgresql_where=sa.text("is_primary = true"),
            sqlite_where=sa.text("is_primary = 1"),
        ),
    )


class CollocationHourly(Base):
    """The session's own copy of the hourly readings it is judged on."""
    __tablename__ = "collocation_hourly"

    session_id = Column(UUID(as_uuid=True), ForeignKey("collocation_sessions.id", ondelete="CASCADE"), primary_key=True)
    device_id = Column(String(100), primary_key=True)
    hour_start = Column(DateTime(timezone=True), primary_key=True)  # UTC source bucket

    role = Column(String(10), nullable=False, default="member", server_default="member")  # member | reference
    s1 = Column(Float)
    s2 = Column(Float)
    value = Column(Float)          # device mean of valid sensors, or the reference's PM2.5
    record_count = Column(Integer)
    humidity = Column(Float)
    temperature = Column(Float)
    ref_status = Column(Integer)
    flags = Column(Integer, nullable=False, default=0, server_default="0")
    valid = Column(Boolean, nullable=False, default=True, server_default=sa.true())
    source = Column(String(10), nullable=False, default="hourly", server_default="hourly")
    captured_at = Column(DateTime(timezone=True), server_default=func.now())

    __table_args__ = (
        Index("ix_collocation_hourly_session_hour", "session_id", "hour_start"),
    )


class CollocationSessionResult(Base):
    """The latest computed result for a session."""
    __tablename__ = "collocation_session_results"

    session_id = Column(UUID(as_uuid=True), ForeignKey("collocation_sessions.id", ondelete="CASCADE"), primary_key=True)
    computed_at = Column(DateTime(timezone=True), nullable=False)
    engine_version = Column(String(30), nullable=False)
    is_final = Column(Boolean, nullable=False, default=False, server_default=sa.false())
    window_start = Column(DateTime(timezone=True))
    window_end = Column(DateTime(timezone=True))
    data_horizon = Column(DateTime(timezone=True))
    targets = Column(JSONB)
    verdict = Column(String(20))
    summary = Column(JSONB)
    pairwise = Column(JSONB)
    findings = Column(JSONB)
    data_notes = Column(JSONB)


class CollocationDeviceResult(Base):
    """The latest computed result for one device (or reference) in a session."""
    __tablename__ = "collocation_device_results"

    session_id = Column(UUID(as_uuid=True), ForeignKey("collocation_sessions.id", ondelete="CASCADE"), primary_key=True)
    device_id = Column(String(100), primary_key=True)
    role = Column(String(10), nullable=False, default="member", server_default="member")
    verdict = Column(String(20))
    reasons = Column(JSONB)
    metrics = Column(JSONB)
    diagnosis = Column(JSONB)
    findings = Column(JSONB)
    computed_at = Column(DateTime(timezone=True))
