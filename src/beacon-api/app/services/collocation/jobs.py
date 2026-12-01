"""Background work for collocation sessions: snapshot and recompute one
session (after a change, a refresh or completion), and the nightly pass
over every running session."""
import logging
import uuid
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional

from sqlalchemy import or_

from app.db import locks
from app.db.session import SessionLocal
from app.models.collocation import CollocationSession, CollocationSessionResult
from app.services.collocation.reference_service import access_for
from app.services.collocation.results import compute_session_results, primary_reference
from app.services.collocation.snapshot import latest_snapshot_hour, snapshot_session
from app.services.group_filter import SUPERGROUP_TITLES
from app.services.org_access import OrgContext

logger = logging.getLogger(__name__)
UTC = timezone.utc


def owner_context(session: CollocationSession) -> OrgContext:
    """The session owner's view, for checks that run without a caller (is the
    reference still shared with them?)."""
    title = session.owner_group_title or session.owner_group_id
    return OrgContext(
        user_id="system", group_id=session.owner_group_id, group_title=title, role_name=None,
        permissions=frozenset(), is_system_group=(title or "").lower() in SUPERGROUP_TITLES, can_manage=False,
    )


def _primary_reference_allowed(db, session: CollocationSession) -> bool:
    """Is the reference the results use still available to the owner? Other
    references losing access doesn't matter here."""
    primary = primary_reference(db, session.id)
    if primary is None:
        return True
    return primary.device_id in access_for(db, owner_context(session), [primary.device_id])


def session_lock_key(session_id) -> int:
    """The advisory lock key for one session: the first 8 bytes of its UUID."""
    return int.from_bytes(uuid.UUID(str(session_id)).bytes[:8], "big", signed=True)


def _record_failure(db, session_id, exc: Exception) -> None:
    try:
        db.rollback()
        session = db.get(CollocationSession, session_id)
        if session is not None:
            session.compute_state = "failed"
            session.compute_error = str(exc)[:500]
            db.commit()
    except Exception:
        db.rollback()
        logger.exception("Collocation session %s: could not record the failure", session_id)


def update_session(session_id, final: bool = False, now: Optional[datetime] = None,
                   db_factory: Callable = SessionLocal) -> Dict[str, Any]:
    """Snapshot and recompute one session in its own database session.

    One run per session at a time (a per-session advisory lock held through
    the result commit), so a refresh and the final run never interleave. A run
    that isn't final never replaces a final result. Never raises."""
    db = db_factory()
    try:
        with locks.advisory_lock(db.get_bind(), session_lock_key(session_id), wait=True):
            try:
                session = db.get(CollocationSession, session_id)
                if session is None or session.is_deleted:
                    return {"skipped": True}
                current = db.get(CollocationSessionResult, session_id)
                if not final and current is not None and current.is_final:
                    session.compute_state = "idle"
                    db.commit()
                    return {"skipped": True, "reason": "final result already saved"}
                session.compute_state = "running"
                session.compute_error = None
                db.commit()
                snap = snapshot_session(db, session, now=now)
                result = compute_session_results(db, session, now=now, final=final,
                                                 reference_allowed=_primary_reference_allowed(db, session))
                session.compute_state = "idle"
                db.commit()
                return {"rows": snap["rows"], "verdict": result["verdict"]}
            except Exception as exc:
                logger.exception("Collocation session %s could not be updated", session_id)
                _record_failure(db, session_id, exc)
                return {"error": str(exc)}
    except Exception as exc:
        logger.exception("Collocation session %s could not be locked for an update", session_id)
        return {"error": str(exc)}
    finally:
        db.close()


# ── Nightly ───────────────────────────────────────────────────────────────────

# PostgreSQL advisory lock for the nightly collocation pass, so only one
# replica runs it.
NIGHTLY_LOCK_KEY = 820261130001
SNAPSHOT_LAG_WARNING = timedelta(hours=48)
# A final result saved before the source data caught up is worked out again
# each night until its last hour is in, or this long after the session ended.
FINAL_DATA_GRACE = timedelta(days=2)


def _sessions_to_update(db, now: datetime) -> List:
    from app.services.collocation.alignment import as_utc, floor_hour
    running = db.query(CollocationSession.id).filter(
        CollocationSession.is_deleted.is_(False), CollocationSession.status == "running").all()
    unfinished = (
        db.query(CollocationSession.id)
        .outerjoin(CollocationSessionResult, CollocationSessionResult.session_id == CollocationSession.id)
        .filter(
            CollocationSession.is_deleted.is_(False),
            CollocationSession.status == "completed",
            or_(CollocationSessionResult.session_id.is_(None), CollocationSessionResult.is_final.is_(False)),
        )
        .all()
    )
    recent_finals = (
        db.query(CollocationSession.id, CollocationSession.ended_at, CollocationSessionResult.window_end)
        .join(CollocationSessionResult, CollocationSessionResult.session_id == CollocationSession.id)
        .filter(
            CollocationSession.is_deleted.is_(False),
            CollocationSession.status == "completed",
            CollocationSessionResult.is_final.is_(True),
            CollocationSession.ended_at.isnot(None),
            CollocationSession.ended_at >= now - FINAL_DATA_GRACE,
        )
        .all()
    )
    catching_up = [r.id for r in recent_finals
                   if r.window_end is None or as_utc(r.window_end) < floor_hour(r.ended_at)]
    return [r.id for r in running] + [r.id for r in unfinished] + catching_up


def purge_deleted(db, now: datetime) -> int:
    """Drop the hourly copies and results of sessions deleted long ago."""
    from app.core.config import settings
    from app.models.collocation import CollocationDeviceResult, CollocationHourly
    cutoff = now - timedelta(days=settings.COLLOCATION_SOFT_DELETE_PURGE_DAYS)
    ids = [r.id for r in db.query(CollocationSession.id).filter(
        CollocationSession.is_deleted.is_(True), CollocationSession.deleted_at < cutoff).all()]
    if not ids:
        return 0
    removed = db.query(CollocationHourly).filter(CollocationHourly.session_id.in_(ids)).delete(synchronize_session=False)
    db.query(CollocationDeviceResult).filter(CollocationDeviceResult.session_id.in_(ids)).delete(synchronize_session=False)
    db.query(CollocationSessionResult).filter(CollocationSessionResult.session_id.in_(ids)).delete(synchronize_session=False)
    db.commit()
    return int(removed or 0)


def run_nightly(now: Optional[datetime] = None, db_factory: Callable = SessionLocal, bind=None) -> Dict[str, Any]:
    """Snapshot and recompute every running session, complete the ones whose
    end has passed, finish completed ones whose final result is missing or
    still waiting for data, and purge sessions deleted long ago. One failing
    session never stops the rest."""
    from app.db.session import engine
    from app.services.collocation.alignment import as_utc
    from app.services.collocation.session_service import end_session

    now = as_utc(now or datetime.now(UTC))
    summary: Dict[str, Any] = {"updated": 0, "completed": 0, "failed": 0, "skipped": 0, "purged_rows": 0, "lagging": 0}
    with locks.advisory_lock(bind or engine, NIGHTLY_LOCK_KEY) as acquired:
        if not acquired:
            summary["skipped_locked"] = True
            return summary
        db = db_factory()
        try:
            for session_id in _sessions_to_update(db, now):
                failed = False
                try:
                    session = db.get(CollocationSession, session_id)
                    if session is None:
                        continue
                    if session.status == "running" and session.end_at is not None and as_utc(session.end_at) <= now:
                        end_session(db, session, "completed", now=now)
                        db.commit()
                        summary["completed"] += 1
                    final = session.status == "completed"
                    outcome = update_session(session_id, final=final, now=now, db_factory=db_factory)
                    if "error" in outcome:
                        failed = True
                    elif outcome.get("skipped"):
                        summary["skipped"] += 1
                    else:
                        summary["updated"] += 1
                    db.expire_all()
                    session = db.get(CollocationSession, session_id)
                    if session is not None and session.status == "running" and session.start_at is not None \
                            and as_utc(session.start_at) < now - SNAPSHOT_LAG_WARNING:
                        newest = latest_snapshot_hour(db, session_id)
                        if newest is None or now - newest > SNAPSHOT_LAG_WARNING:
                            summary["lagging"] += 1
                            logger.warning("Collocation session %s has no data after %s", session_id, newest)
                except Exception:
                    db.rollback()
                    logger.exception("Collocation session %s could not be processed", session_id)
                    failed = True
                if failed:
                    summary["failed"] += 1
            summary["purged_rows"] = purge_deleted(db, now)
        finally:
            db.close()
    return summary
