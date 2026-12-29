import asyncio
import unittest
from datetime import datetime
from unittest.mock import AsyncMock, MagicMock, patch

from sqlalchemy import create_engine, select
from sqlalchemy.pool import StaticPool

from app.db.locks import advisory_lock, claim_run
from app.models.scheduler import ScheduledJobRun
from app.services import scheduler_service


def _postgres_bind(acquired: bool):
    conn = MagicMock()
    conn.execute.return_value.scalar.return_value = acquired
    bind = MagicMock()
    bind.dialect.name = "postgresql"
    bind.connect.return_value = conn
    return bind, conn


def _executed_sql(conn):
    return [str(call.args[0]) for call in conn.execute.call_args_list]


class AdvisoryLockTests(unittest.TestCase):
    def test_non_postgres_databases_always_acquire(self):
        engine = create_engine("sqlite://")
        with advisory_lock(engine, 42) as acquired:
            self.assertTrue(acquired)

    def test_acquired_lock_is_released_and_connection_closed(self):
        bind, conn = _postgres_bind(acquired=True)
        with advisory_lock(bind, 42) as acquired:
            self.assertTrue(acquired)
        self.assertEqual(
            _executed_sql(conn),
            ["SELECT pg_try_advisory_lock(:key)", "SELECT pg_advisory_unlock(:key)"],
        )
        conn.close.assert_called_once()

    def test_lock_held_elsewhere_is_not_unlocked(self):
        bind, conn = _postgres_bind(acquired=False)
        with advisory_lock(bind, 42) as acquired:
            self.assertFalse(acquired)
        self.assertEqual(_executed_sql(conn), ["SELECT pg_try_advisory_lock(:key)"])
        conn.close.assert_called_once()

    def test_waiting_lock_blocks_until_free_then_releases(self):
        bind, conn = _postgres_bind(acquired=False)      # the try-result is ignored when waiting
        with advisory_lock(bind, 42, wait=True) as acquired:
            self.assertTrue(acquired)
        self.assertEqual(
            _executed_sql(conn),
            ["SELECT pg_advisory_lock(:key)", "SELECT pg_advisory_unlock(:key)"],
        )
        conn.close.assert_called_once()

    def test_lock_is_released_when_the_block_raises(self):
        bind, conn = _postgres_bind(acquired=True)
        with self.assertRaises(RuntimeError):
            with advisory_lock(bind, 42):
                raise RuntimeError("sync blew up")
        self.assertIn("SELECT pg_advisory_unlock(:key)", _executed_sql(conn))
        conn.close.assert_called_once()

    def test_failed_unlock_discards_the_connection_without_raising(self):
        bind, conn = _postgres_bind(acquired=True)
        conn.execute.side_effect = [conn.execute.return_value, RuntimeError("connection reset")]
        with self.assertLogs("app.db.locks", level="WARNING"):
            with advisory_lock(bind, 42) as acquired:
                self.assertTrue(acquired)
        conn.invalidate.assert_called_once()
        conn.close.assert_called_once()


class ClaimRunTests(unittest.TestCase):
    def setUp(self):
        self.engine = create_engine("sqlite://")
        ScheduledJobRun.__table__.create(self.engine)

    def test_first_claim_wins_and_later_claims_lose(self):
        self.assertTrue(claim_run(self.engine, "nightly_sync", "2026-12-14", "pod-a"))
        self.assertFalse(claim_run(self.engine, "nightly_sync", "2026-12-14", "pod-b"))
        self.assertFalse(claim_run(self.engine, "nightly_sync", "2026-12-14", "pod-a"))
        with self.engine.connect() as conn:
            owners = conn.execute(select(ScheduledJobRun.claimed_by)).scalars().all()
        self.assertEqual(owners, ["pod-a"])

    def test_each_night_and_each_job_is_claimed_separately(self):
        self.assertTrue(claim_run(self.engine, "nightly_sync", "2026-12-14"))
        self.assertTrue(claim_run(self.engine, "nightly_sync", "2026-12-15"))
        self.assertTrue(claim_run(self.engine, "other_job", "2026-12-14"))


class NightlySyncClaimTests(unittest.IsolatedAsyncioTestCase):
    def _claim(self, claimed=True, error=None):
        calls = []

        def fake_claim(bind, job_name, run_key, owner=None):
            calls.append((job_name, run_key, owner))
            if error:
                raise error
            return claimed
        return fake_claim, calls

    async def test_replica_that_claims_the_night_runs_the_sync(self):
        run = AsyncMock()
        claim, calls = self._claim(True)
        with patch.object(scheduler_service, "claim_run", claim), \
                patch.object(scheduler_service, "_run_nightly_sync", run):
            await scheduler_service.scheduled_thingspeak_sync()
        run.assert_awaited_once()
        self.assertEqual(len(calls), 1)
        job_name, run_key, owner = calls[0]
        self.assertEqual(job_name, scheduler_service.NIGHTLY_SYNC_JOB)
        self.assertEqual(run_key, datetime.now(scheduler_service.SCHEDULER_TIMEZONE).date().isoformat())
        self.assertTrue(owner)

    async def test_other_replicas_skip_the_sync(self):
        run = AsyncMock()
        claim, _ = self._claim(False)
        with patch.object(scheduler_service, "claim_run", claim), \
                patch.object(scheduler_service, "_run_nightly_sync", run):
            await scheduler_service.scheduled_thingspeak_sync()
        run.assert_not_awaited()

    async def test_a_failed_claim_skips_the_sync_and_logs_an_error(self):
        run = AsyncMock()
        claim, _ = self._claim(error=RuntimeError("database unreachable"))
        with patch.object(scheduler_service, "claim_run", claim), \
                patch.object(scheduler_service, "_run_nightly_sync", run), \
                self.assertLogs(scheduler_service.logger, level="ERROR"):
            await scheduler_service.scheduled_thingspeak_sync()
        run.assert_not_awaited()

    async def test_two_replicas_firing_together_run_the_sync_once(self):
        engine = create_engine("sqlite://", connect_args={"check_same_thread": False}, poolclass=StaticPool)
        ScheduledJobRun.__table__.create(engine)
        run = AsyncMock()
        with patch.object(scheduler_service, "engine", engine), \
                patch.object(scheduler_service, "_run_nightly_sync", run):
            await asyncio.gather(
                scheduler_service.scheduled_thingspeak_sync(),
                scheduler_service.scheduled_thingspeak_sync(),
            )
        run.assert_awaited_once()


if __name__ == "__main__":
    unittest.main()
