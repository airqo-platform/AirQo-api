from sqlalchemy import Column, DateTime, String
from sqlalchemy.sql import func

from app.db.session import Base


class ScheduledJobRun(Base):
    """
    One row per run of a scheduled job, claimed by the replica that runs it.

    Every replica runs its own scheduler, so each one fires the nightly job.
    The first to insert ``(job_name, run_key)`` runs it and the rest skip.
    This doesn't depend on holding a database session open, as an advisory
    lock does.
    """
    __tablename__ = "scheduled_job_run"

    job_name = Column(String(64), primary_key=True)
    run_key = Column(String(32), primary_key=True)          # e.g. the night's date, 2026-12-14
    claimed_by = Column(String(255), nullable=True)          # hostname of the replica that ran it
    claimed_at = Column(DateTime(timezone=True), nullable=False, server_default=func.now())
