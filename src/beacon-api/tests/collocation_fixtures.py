"""Shared helpers for collocation tests: an in-memory SQLite database with the
tables collocation touches, and small factories for rows."""
import uuid
from datetime import datetime, timedelta, timezone

from sqlalchemy import create_engine, event
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.db.session import Base
from app.models.collocation import (
    CollocationDeviceResult,
    CollocationHourly,
    CollocationSession,
    CollocationSessionDevice,
    CollocationSessionReference,
    CollocationSessionResult,
)
from app.models.device_data import SyncDailyDeviceData, SyncHourlyDeviceData, SyncRawDeviceData
from app.models.device_schema import ComponentDefinition, ComponentRelationship, DeviceProfile, MetricDefinition
from app.models.health import DeviceDailyDiagnostic, DeviceDailyIssue
from app.models.status_codes import StatusCode, StatusCodeSet
from app.models.sync import (
    SyncCohort,
    SyncCohortDevice,
    SyncDevice,
    SyncGroup,
    SyncGroupCohort,
    SyncInlabBatch,
    SyncInlabBatchDevice,
    SyncSite,
    SyncSiteDevice,
)


@compiles(JSONB, "sqlite")
def _compile_jsonb_sqlite(type_, compiler, **kw):
    return "JSON"


TABLES = [
    SyncSite.__table__, SyncDevice.__table__, SyncSiteDevice.__table__, SyncGroup.__table__,
    SyncGroupCohort.__table__, SyncCohort.__table__, SyncCohortDevice.__table__,
    SyncInlabBatch.__table__, SyncInlabBatchDevice.__table__,
    SyncRawDeviceData.__table__, SyncHourlyDeviceData.__table__, SyncDailyDeviceData.__table__,
    DeviceProfile.__table__, ComponentDefinition.__table__, MetricDefinition.__table__,
    ComponentRelationship.__table__, StatusCodeSet.__table__, StatusCode.__table__,
    DeviceDailyDiagnostic.__table__, DeviceDailyIssue.__table__,
    CollocationSession.__table__, CollocationSessionDevice.__table__, CollocationSessionReference.__table__,
    CollocationHourly.__table__, CollocationSessionResult.__table__, CollocationDeviceResult.__table__,
]


def make_db():
    """(engine, SessionFactory) for an in-memory SQLite DB with foreign keys on."""
    engine = create_engine("sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool)

    @event.listens_for(engine, "connect")
    def _fk_on(dbapi_conn, _record):  # pragma: no cover - trivial
        dbapi_conn.execute("PRAGMA foreign_keys=ON")

    tables = [t for t in TABLES if t is not None]
    Base.metadata.create_all(bind=engine, tables=tables)
    return engine, sessionmaker(bind=engine, expire_on_commit=False)


UTC = timezone.utc


def utc(*args):
    return datetime(*args, tzinfo=UTC)


def add_device(db, device_id, name=None, category="lowcost", network="airqo", site_id=None, **kw):
    device = SyncDevice(
        device_id=device_id, device_name=name or device_id, category=category,
        network_id=network, site_id=site_id, **kw,
    )
    db.add(device)
    return device


def add_site(db, site_id, lat, lon, name=None):
    site = SyncSite(site_id=site_id, name=name or site_id, latitude=lat, longitude=lon)
    db.add(site)
    return site


def add_org(db, group_id, title, cohorts):
    """cohorts: {cohort_id: (visibility, [device_ids])}"""
    db.add(SyncGroup(group_id=group_id, grp_title=title))
    for cohort_id, (visible, devices) in cohorts.items():
        if db.get(SyncCohort, cohort_id) is None:
            db.add(SyncCohort(cohort_id=cohort_id, name=cohort_id, visibility=visible))
        db.add(SyncGroupCohort(group_id=group_id, cohort_id=cohort_id))
        for device_id in devices:
            db.add(SyncCohortDevice(cohort_id=cohort_id, device_id=device_id))


def add_session(db, owner="g-1", name=None, status="draft", **kw):
    session = CollocationSession(
        id=uuid.uuid4(), owner_group_id=owner, owner_group_title=kw.pop("owner_title", owner),
        name=name or f"session-{uuid.uuid4().hex[:6]}", status=status,
        targets=kw.pop("targets", {}), options=kw.pop("options", {}), **kw,
    )
    db.add(session)
    return session


def hours(start, count):
    return [start + timedelta(hours=i) for i in range(count)]
