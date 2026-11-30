"""Background work for collocation sessions: snapshot and recompute one
session (after a change, a refresh or completion), and the nightly pass
over every running session."""
import logging
from datetime import datetime, timezone
from typing import Any, Callable, Dict, Optional

from app.db.session import SessionLocal
from app.models.collocation import CollocationSession
from app.services.collocation.reference_service import access_for
from app.services.collocation.results import compute_session_results
from app.services.collocation.snapshot import snapshot_session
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
    from app.models.collocation import CollocationSessionReference
    refs = db.query(CollocationSessionReference.device_id).filter(CollocationSessionReference.session_id == session.id).all()
    if not refs:
        return True
    allowed = access_for(db, owner_context(session), [r.device_id for r in refs])
    return all(r.device_id in allowed for r in refs)


def update_session(session_id, final: bool = False, now: Optional[datetime] = None,
                   db_factory: Callable = SessionLocal) -> Dict[str, Any]:
    """Snapshot and recompute one session in its own database session."""
    db = db_factory()
    try:
        session = db.get(CollocationSession, session_id)
        if session is None or session.is_deleted:
            return {"skipped": True}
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
        db.rollback()
        logger.exception("Collocation session %s could not be updated", session_id)
        session = db.get(CollocationSession, session_id)
        if session is not None:
            session.compute_state = "failed"
            session.compute_error = str(exc)[:500]
            db.commit()
        return {"error": str(exc)}
    finally:
        db.close()
