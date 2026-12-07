"""Collocation sessions for any organisation.

Every route takes ``?group=<organisation>`` and confirms with the platform
that the caller belongs to it. Any member can read and refresh their
organisation's sessions, and create, change, start, complete, cancel and delete
them. In the system organisation, which spans the whole fleet, those changes
take an admin or a device maintainer; reading and refreshing don't.
"""
from datetime import datetime
from typing import List, Optional
from urllib.parse import quote

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query
from fastapi.responses import JSONResponse, StreamingResponse
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import get_db
from app.schemas.collocation_session import (
    CollocationSessionCreate,
    CollocationSessionStart,
    CollocationSessionUpdate,
)
from app.services.collocation import constants as C
from app.services.collocation import jobs
from app.services.collocation import reference_service as refs
from app.services.collocation import session_service as svc
from app.services.org_access import OrgContext, org_member

router = APIRouter()


async def collocation_editor(ctx: OrgContext = Depends(org_member)) -> OrgContext:
    """FastAPI dependency: the caller may run this organisation's collocation sessions."""
    if not svc.can_run_collocation(ctx):
        raise HTTPException(status_code=403, detail="In the system organisation, only admins and device maintainers "
                                                    "can run collocation sessions.")
    return ctx


def _ok(message: str, status_code: int = 200, **payload) -> JSONResponse:
    return JSONResponse(status_code=status_code, content={"success": True, "message": message, **payload})


def _csv(value: Optional[str]) -> List[str]:
    return [v.strip() for v in (value or "").split(",") if v.strip()]


def _schedule_update(background_tasks: BackgroundTasks, session, final: bool = False) -> None:
    background_tasks.add_task(jobs.update_session, session.id, final)


# ── Setup ─────────────────────────────────────────────────────────────────────

@router.get("/targets/defaults")
async def target_defaults(ctx: OrgContext = Depends(org_member)):
    return _ok("Default targets", targets=C.default_targets(), options=C.default_options())


@router.get("/reference-monitors")
async def reference_monitors(
    latitude: Optional[float] = Query(None, ge=-90, le=90),
    longitude: Optional[float] = Query(None, ge=-180, le=180),
    site_id: Optional[str] = None,
    device_ids: Optional[str] = Query(None, description="Comma-separated device IDs; their sites are the origin"),
    radius_km: float = Query(10.0, gt=0, le=200),
    limit: int = Query(20, ge=1, le=100),
    search: Optional[str] = None,
    scope: str = Query("near", pattern="^(near|all)$", description="near: within radius_km; all: every one, nearest first"),
    with_data: bool = Query(False, description="Only monitors with a plausible reading in the last 7 days"),
    ctx: OrgContext = Depends(org_member),
    db: Session = Depends(get_db),
):
    data = refs.list_reference_monitors(db, ctx, latitude, longitude, site_id, _csv(device_ids), radius_km, limit, search,
                                        scope=scope, with_data=with_data)
    return _ok("Reference monitors", **data)


@router.get("/sessions/candidates")
async def session_candidates(
    search: Optional[str] = None,
    network: Optional[str] = None,
    category: Optional[str] = None,
    cohort_id: Optional[str] = None,
    session_id: Optional[str] = Query(None, description="Ignore this session when marking busy devices"),
    skip: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    ctx: OrgContext = Depends(org_member),
    db: Session = Depends(get_db),
):
    exclude = svc.get_session(db, ctx, session_id).id if session_id else None
    return _ok("Devices", **svc.candidates(db, ctx, search, network, category, cohort_id, skip, limit, exclude))


# ── Sessions ──────────────────────────────────────────────────────────────────

@router.get("/sessions")
async def list_sessions(
    status: Optional[str] = Query(None, description="Comma-separated: draft, running, completed, cancelled"),
    search: Optional[str] = None,
    legacy_batch_id: Optional[str] = None,
    skip: int = Query(0, ge=0),
    limit: int = Query(20, ge=1, le=100),
    ctx: OrgContext = Depends(org_member),
    db: Session = Depends(get_db),
):
    return _ok("Collocation sessions", **svc.list_sessions(db, ctx, status, search, skip, limit, legacy_batch_id))


@router.post("/sessions")
async def create_session(
    body: CollocationSessionCreate,
    background_tasks: BackgroundTasks,
    ctx: OrgContext = Depends(collocation_editor),
    db: Session = Depends(get_db),
):
    session = svc.create_session(db, ctx, body)
    db.commit()
    if session.status in ("running", "completed"):
        # A period that has already ended gets its final result straight away.
        _schedule_update(background_tasks, session, final=session.status == "completed")
    message = ("Collocation session created for a past period; its final results are being worked out"
               if session.status == "completed" else "Collocation session created")
    return _ok(message, status_code=201, session=svc.session_detail(db, ctx, session))


@router.get("/sessions/{session_id}")
async def get_session(session_id: str, ctx: OrgContext = Depends(org_member), db: Session = Depends(get_db)):
    session = svc.get_session(db, ctx, session_id)
    return _ok("Collocation session", session=svc.session_detail(db, ctx, session))


@router.patch("/sessions/{session_id}")
async def update_session(
    session_id: str,
    body: CollocationSessionUpdate,
    background_tasks: BackgroundTasks,
    ctx: OrgContext = Depends(collocation_editor),
    db: Session = Depends(get_db),
):
    session = svc.get_session(db, ctx, session_id)
    recompute = svc.update_session(db, ctx, session, body)
    db.commit()
    if recompute and session.status == "running":
        _schedule_update(background_tasks, session)
    return _ok("Collocation session updated", session=svc.session_detail(db, ctx, session))


@router.post("/sessions/{session_id}/start")
async def start_session(
    session_id: str,
    background_tasks: BackgroundTasks,
    body: Optional[CollocationSessionStart] = None,
    ctx: OrgContext = Depends(collocation_editor),
    db: Session = Depends(get_db),
):
    session = svc.get_session(db, ctx, session_id)
    svc.start_session(db, ctx, session, bool(body and body.skip_busy))
    db.commit()
    _schedule_update(background_tasks, session)
    return _ok("Collocation session started", session=svc.session_detail(db, ctx, session))


@router.post("/sessions/{session_id}/complete")
async def complete_session(
    session_id: str,
    background_tasks: BackgroundTasks,
    ctx: OrgContext = Depends(collocation_editor),
    db: Session = Depends(get_db),
):
    session = svc.get_session(db, ctx, session_id)
    svc.end_session(db, session, "completed")
    db.commit()
    _schedule_update(background_tasks, session, final=True)
    return _ok("Collocation session completed; the final results are being worked out", status_code=202,
               session=svc.session_detail(db, ctx, session))


@router.post("/sessions/{session_id}/cancel")
async def cancel_session(session_id: str, ctx: OrgContext = Depends(collocation_editor), db: Session = Depends(get_db)):
    session = svc.get_session(db, ctx, session_id)
    svc.end_session(db, session, "cancelled")
    db.commit()
    return _ok("Collocation session cancelled", session=svc.session_detail(db, ctx, session))


@router.delete("/sessions/{session_id}")
async def delete_session(session_id: str, ctx: OrgContext = Depends(collocation_editor), db: Session = Depends(get_db)):
    session = svc.get_session(db, ctx, session_id)
    svc.delete_session(db, session)
    db.commit()
    return _ok("Collocation session deleted")


@router.post("/sessions/{session_id}/refresh")
async def refresh_session(
    session_id: str,
    background_tasks: BackgroundTasks,
    ctx: OrgContext = Depends(org_member),
    db: Session = Depends(get_db),
):
    session = svc.get_session(db, ctx, session_id)
    if session.status not in ("running", "completed"):
        raise HTTPException(status_code=409, detail="Only a running or completed session can be refreshed.")
    wait = svc.claim_refresh(db, session)
    if wait is not None:
        db.rollback()
        return JSONResponse(status_code=429, headers={"Retry-After": str(wait)}, content={
            "success": False, "message": f"This session was refreshed recently. Try again in {wait} seconds.",
            "retry_after": wait,
        })
    db.commit()
    queued = 0
    if session.status == "running":
        queued = svc.schedule_readings_refresh(db, background_tasks, session, settings.COLLOCATION_REFRESH_MAX_READINGS_DEVICES)
    _schedule_update(background_tasks, session, final=session.status == "completed")
    return _ok("Refreshing the session's results", status_code=202, readings_refreshing=queued)


# ── Results ───────────────────────────────────────────────────────────────────

@router.get("/sessions/{session_id}/series")
async def session_series(
    session_id: str,
    device_ids: Optional[str] = None,
    start: Optional[datetime] = None,
    end: Optional[datetime] = None,
    averaging: str = Query("1h", pattern="^(1h|24h)$"),
    fields: Optional[str] = Query(None, description="Comma-separated: value, s1, s2, flags"),
    max_devices: int = Query(20, ge=1, le=60),
    ctx: OrgContext = Depends(org_member),
    db: Session = Depends(get_db),
):
    session = svc.get_session(db, ctx, session_id)
    data = svc.series(db, ctx, session, _csv(device_ids) or None, start, end, averaging, _csv(fields) or None, max_devices)
    return _ok("Series", series=data)


@router.get("/sessions/{session_id}/diagnosis")
async def session_diagnosis(session_id: str, ctx: OrgContext = Depends(org_member), db: Session = Depends(get_db)):
    session = svc.get_session(db, ctx, session_id)
    return _ok("Diagnosis", **svc.diagnosis_view(db, session))


@router.get("/sessions/{session_id}/report")
async def session_report(session_id: str, ctx: OrgContext = Depends(org_member), db: Session = Depends(get_db)):
    session = svc.get_session(db, ctx, session_id)
    return _ok("Report", **svc.report(db, ctx, session))


@router.get("/sessions/{session_id}/export.csv")
async def session_export(session_id: str, ctx: OrgContext = Depends(org_member), db: Session = Depends(get_db)):
    session = svc.get_session(db, ctx, session_id)
    return StreamingResponse(svc.export_csv(db, ctx, session), media_type="text/csv",
                             headers={"Content-Disposition": _attachment(session.name)})


def _attachment(name: str) -> str:
    """A Content-Disposition header for the CSV. Headers must be Latin-1, so a
    name with other letters gets an ASCII fallback plus a UTF-8 ``filename*``."""
    safe = "".join(c if c.isalnum() or c in "-_" else "_" for c in name)[:80] or "collocation"
    plain = "".join(c if c.isascii() else "_" for c in safe)
    if plain.strip("_") == "":
        plain = "collocation"
    header = f'attachment; filename="{plain}_hourly.csv"'
    if plain != safe:
        header += f"; filename*=UTF-8''{quote(safe + '_hourly.csv')}"
    return header
