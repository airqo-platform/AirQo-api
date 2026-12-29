import logging
from contextlib import contextmanager
from typing import Iterator, Optional

from sqlalchemy import insert, text
from sqlalchemy.engine import Engine
from sqlalchemy.exc import IntegrityError

logger = logging.getLogger(__name__)


def claim_run(bind: Engine, job_name: str, run_key: str, owner: Optional[str] = None) -> bool:
    """
    Claim run ``run_key`` of ``job_name``, e.g. one night's sync. True for the one caller
    whose row lands, on whichever replica; False for every caller after it.

    It is a single INSERT in its own transaction and holds nothing afterwards. A
    session-level advisory lock is only as good as the session it lives on: behind a
    transaction-pooling proxy such as PgBouncer the server session goes to the next
    client once the lock's transaction ends, and that client can take the same lock
    again. In November 2026 production ran the nightly sync on two or three replicas at
    once while it was guarded by ``advisory_lock``.
    """
    from app.models.scheduler import ScheduledJobRun

    table = ScheduledJobRun.__table__
    values = {"job_name": job_name, "run_key": run_key, "claimed_by": owner}
    dialect = bind.dialect.name
    if dialect in ("postgresql", "sqlite"):
        if dialect == "postgresql":
            from sqlalchemy.dialects.postgresql import insert as dialect_insert
        else:
            from sqlalchemy.dialects.sqlite import insert as dialect_insert
        stmt = dialect_insert(table).values(**values).on_conflict_do_nothing(
            index_elements=["job_name", "run_key"]
        )
        with bind.begin() as conn:
            return conn.execute(stmt).rowcount == 1
    try:
        with bind.begin() as conn:
            conn.execute(insert(table).values(**values))
        return True
    except IntegrityError:
        return False


@contextmanager
def advisory_lock(bind: Engine, key: int, wait: bool = False) -> Iterator[bool]:
    """
    Hold a session-level PostgreSQL advisory lock for the duration of the block.
    Uses a dedicated connection, because an ORM session hands its connection back to
    the pool after every commit. Yields False when another connection holds the lock,
    or with ``wait`` waits for it to be released and yields True.
    No-op (always yields True) on databases without advisory locks.
    """
    if bind.dialect.name != "postgresql":
        yield True
        return

    conn = bind.connect()
    try:
        if wait:
            conn.execute(text("SELECT pg_advisory_lock(:key)"), {"key": key})
            acquired = True
        else:
            acquired = bool(conn.execute(text("SELECT pg_try_advisory_lock(:key)"), {"key": key}).scalar())
        conn.commit()  # the lock is session-level; don't leave the connection idle in a transaction
        try:
            yield acquired
        finally:
            if acquired:
                try:
                    conn.execute(text("SELECT pg_advisory_unlock(:key)"), {"key": key})
                    conn.commit()
                except Exception:
                    # A pool reset only rolls back, which keeps a session-level lock held;
                    # drop the connection instead so ending the backend session releases it.
                    logger.warning(f"Could not release advisory lock {key}; discarding connection", exc_info=True)
                    conn.invalidate()
    finally:
        conn.close()
