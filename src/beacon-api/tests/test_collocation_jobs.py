import asyncio
import contextlib
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, MagicMock, patch

from app.core.config import settings
from app.models.collocation import (
    CollocationHourly,
    CollocationSession,
    CollocationSessionDevice,
    CollocationSessionResult,
)
from app.models.device_data import SyncHourlyDeviceData
from app.services import scheduler_service
from app.services.collocation import jobs
from tests.collocation_fixtures import add_device, add_session, make_db

UTC = timezone.utc
START = datetime(2026, 11, 20, tzinfo=UTC)
NOW = START + timedelta(days=5, hours=1)


class TestNightly(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = make_db()
        self.db = self.Session()
        for n in (1, 2, 3):
            add_device(self.db, f"d{n}", device_number=n)
        for h in range(5 * 24):
            for n in (1, 2, 3):
                self.db.add(SyncHourlyDeviceData(id=uuid.uuid4(), channel_id=str(n), hour_start=START + timedelta(hours=h),
                                                 field1_avg=10.0 + n + h % 7, field3_avg=10.5 + n + h % 7,
                                                 record_count=30, complete=True))
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def session(self, name, device, **kw):
        s = add_session(self.db, name=name, status=kw.pop("status", "running"), start_at=START, **kw)
        self.db.add(CollocationSessionDevice(id=uuid.uuid4(), session_id=s.id, device_id=device, device_name=device,
                                             sensor_layout="dual", joined_at=START, is_running=s.status == "running"))
        self.db.commit()
        return s.id

    def nightly(self, **kw):
        return jobs.run_nightly(now=NOW, db_factory=self.Session, bind=self.engine, **kw)

    def test_updates_completes_finishes_and_purges(self):
        running = self.session("Open", "d1")
        ending = self.session("Ending", "d2", end_at=START + timedelta(days=3))
        finished = self.session("Done", "d3", status="completed", ended_at=START + timedelta(days=2))
        gone = self.session("Gone", "d3", status="cancelled", is_deleted=True, deleted_at=NOW - timedelta(days=40))
        self.db.add(CollocationHourly(session_id=gone, device_id="d3", hour_start=START, value=1.0))
        self.db.commit()

        summary = self.nightly()
        self.assertEqual(summary["updated"], 3)
        self.assertEqual(summary["completed"], 1)
        self.assertEqual(summary["failed"], 0)
        self.assertEqual(summary["purged_rows"], 1)

        self.db.expire_all()
        self.assertEqual(self.db.get(CollocationSession, running).status, "running")
        self.assertFalse(self.db.get(CollocationSessionResult, running).is_final)
        end = self.db.get(CollocationSession, ending)
        self.assertEqual(end.status, "completed")
        self.assertEqual(end.ended_at.replace(tzinfo=UTC), START + timedelta(days=3))
        self.assertTrue(self.db.get(CollocationSessionResult, ending).is_final)
        self.assertFalse(self.db.query(CollocationSessionDevice).filter_by(session_id=ending).one().is_running)
        self.assertTrue(self.db.get(CollocationSessionResult, finished).is_final)
        self.assertEqual(self.db.query(CollocationHourly).filter_by(session_id=gone).count(), 0)

        # A second night: the finished session is no longer picked up.
        self.assertEqual(self.nightly()["updated"], 1)

    def test_one_failure_doesnt_stop_the_rest(self):
        self.session("A", "d1")
        self.session("B", "d2")
        real = jobs.compute_session_results
        calls = []

        def flaky(db, session, **kw):
            calls.append(session.name)
            if session.name == "A":
                raise RuntimeError("bad data")
            return real(db, session, **kw)

        with patch.object(jobs, "compute_session_results", flaky):
            summary = self.nightly()
        self.assertEqual(sorted(calls), ["A", "B"])
        self.assertEqual((summary["updated"], summary["failed"]), (1, 1))

    def test_lagging_session_is_counted(self):
        sid = self.session("Stale", "d1")
        late = NOW + timedelta(days=4)
        summary = jobs.run_nightly(now=late, db_factory=self.Session, bind=self.engine)
        self.assertEqual(summary["lagging"], 1)
        self.db.expire_all()
        self.assertIsNotNone(self.db.get(CollocationSession, sid).snapshot_through)

    def test_skips_when_another_replica_holds_the_lock(self):
        @contextlib.contextmanager
        def held(bind, key):
            yield False

        with patch("app.db.locks.advisory_lock", held):
            self.assertTrue(self.nightly()["skipped_locked"])

    def test_a_failure_after_the_update_counts_once_and_the_rest_go_on(self):
        a = self.session("A", "d1")
        self.session("B", "d2")
        gone = self.session("Gone", "d3", status="cancelled", is_deleted=True, deleted_at=NOW - timedelta(days=40))
        self.db.add(CollocationHourly(session_id=gone, device_id="d3", hour_start=START, value=1.0))
        self.db.commit()
        real_update, real_newest = jobs.update_session, jobs.latest_snapshot_hour

        def update(session_id, **kw):
            return {"error": "boom"} if session_id == a else real_update(session_id, **kw)

        def newest(db, session_id):
            if session_id == a:
                raise RuntimeError("lag lookup failed")
            return real_newest(db, session_id)

        with patch.object(jobs, "update_session", update), patch.object(jobs, "latest_snapshot_hour", newest):
            summary = self.nightly()
        self.assertEqual((summary["failed"], summary["updated"], summary["purged_rows"]), (1, 1, 1))

    def test_a_skipped_session_is_not_counted_as_updated(self):
        self.session("A", "d1")
        with patch.object(jobs, "update_session", return_value={"skipped": True}):
            summary = self.nightly()
        self.assertEqual((summary["updated"], summary["skipped"], summary["failed"]), (0, 1, 0))

    def test_recording_a_failure_never_raises(self):
        db = MagicMock()
        db.commit.side_effect = RuntimeError("database gone")
        jobs._record_failure(db, uuid.uuid4(), RuntimeError("bad data"))
        self.assertEqual(db.rollback.call_count, 2)

    def test_final_result_is_redone_while_data_catches_up(self):
        end = START + timedelta(days=5)
        sid = self.session("Late", "d1", status="completed", end_at=end, ended_at=end)
        last_day = self.db.query(SyncHourlyDeviceData).filter(
            SyncHourlyDeviceData.channel_id == "1", SyncHourlyDeviceData.hour_start >= START + timedelta(days=4))
        saved = [(r.hour_start, r.field1_avg, r.field3_avg) for r in last_day]
        last_day.delete(synchronize_session=False)
        self.db.commit()

        def window_end():
            self.db.expire_all()
            result = self.db.get(CollocationSessionResult, sid)
            self.assertTrue(result.is_final)
            return result.window_end.replace(tzinfo=UTC)

        self.assertEqual(self.nightly()["updated"], 1)
        self.assertEqual(window_end(), START + timedelta(days=4))
        self.assertEqual(self.nightly()["updated"], 1)            # its last day is still missing: tried again

        for hour, f1, f3 in saved:                                # the last day syncs
            self.db.add(SyncHourlyDeviceData(id=uuid.uuid4(), channel_id="1", hour_start=hour, field1_avg=f1,
                                             field3_avg=f3, record_count=30, complete=True))
        self.db.commit()
        self.assertEqual(self.nightly()["updated"], 1)
        self.assertEqual(window_end(), end)
        self.assertEqual(self.nightly()["updated"], 0)            # complete: left alone

        # A gap that never fills is retried only until the grace period ends.
        self.db.query(SyncHourlyDeviceData).filter(
            SyncHourlyDeviceData.channel_id == "2", SyncHourlyDeviceData.hour_start >= START + timedelta(days=4),
        ).delete(synchronize_session=False)
        self.session("Gap", "d2", status="completed", end_at=end, ended_at=end)
        self.assertEqual(self.nightly()["updated"], 1)
        self.assertEqual(self.nightly()["updated"], 1)
        later = end + jobs.FINAL_DATA_GRACE + timedelta(hours=1)
        self.assertEqual(jobs.run_nightly(now=later, db_factory=self.Session, bind=self.engine)["updated"], 0)

    def test_a_refresh_never_replaces_the_final_result(self):
        sid = self.session("Done", "d1", status="completed", end_at=START + timedelta(days=3),
                           ended_at=START + timedelta(days=3))
        self.assertNotIn("error", jobs.update_session(sid, final=True, now=NOW, db_factory=self.Session))
        self.db.expire_all()
        computed = self.db.get(CollocationSessionResult, sid).computed_at
        late = jobs.update_session(sid, final=False, now=NOW, db_factory=self.Session)
        self.assertTrue(late["skipped"])
        self.db.expire_all()
        stored = self.db.get(CollocationSessionResult, sid)
        self.assertTrue(stored.is_final)
        self.assertEqual(stored.computed_at, computed)
        self.assertEqual(self.db.get(CollocationSession, sid).compute_state, "idle")

    def test_each_update_holds_its_sessions_lock(self):
        sid = self.session("A", "d1")
        taken = []

        @contextlib.contextmanager
        def lock(bind, key, wait=False):
            taken.append((key, wait))
            yield True

        with patch("app.db.locks.advisory_lock", lock):
            jobs.update_session(sid, now=NOW, db_factory=self.Session)
        self.assertEqual(taken, [(jobs.session_lock_key(sid), True)])
        self.assertEqual(jobs.session_lock_key(str(sid)), jobs.session_lock_key(sid))
        self.assertLess(abs(jobs.session_lock_key(sid)), 2 ** 63)

    def test_only_the_primary_reference_decides_access(self):
        from tests.collocation_fixtures import add_org
        from app.models.collocation import CollocationSessionReference
        add_device(self.db, "bam-pub", category="bam")
        add_device(self.db, "bam-gone", category="bam")
        add_org(self.db, "g-pub", "public", {"c-pub": (True, ["bam-pub"]), "c-hidden": (False, ["bam-gone"])})
        sid = self.session("Refs", "d1")
        self.db.add_all([
            CollocationSessionReference(session_id=sid, device_id="bam-pub", is_primary=True),
            CollocationSessionReference(session_id=sid, device_id="bam-gone", is_primary=False),
        ])
        self.db.commit()
        session = self.db.get(CollocationSession, sid)
        self.assertTrue(jobs._primary_reference_allowed(self.db, session))   # a secondary going private doesn't matter
        self.db.query(CollocationSessionReference).filter_by(session_id=sid).update({"is_primary": False})
        self.db.query(CollocationSessionReference).filter_by(session_id=sid, device_id="bam-gone").update({"is_primary": True})
        self.db.commit()
        self.assertFalse(jobs._primary_reference_allowed(self.db, session))


class TestScheduler(unittest.TestCase):
    def test_collocation_runs_after_diagnostics_even_when_they_are_off(self):
        order = []
        diag_before = settings.DAILY_DIAGNOSTICS_ENABLED
        colloc_before = settings.COLLOCATION_JOBS_ENABLED
        try:
            settings.DAILY_DIAGNOSTICS_ENABLED = False
            settings.COLLOCATION_JOBS_ENABLED = True
            with patch.object(scheduler_service, "sync_device_data", AsyncMock(side_effect=lambda: order.append("sync"))), \
                 patch.object(scheduler_service, "sync_external_device_data", AsyncMock(side_effect=lambda: order.append("external"))), \
                 patch("app.services.collocation.jobs.run_nightly", side_effect=lambda: order.append("collocation") or {}):
                asyncio.run(scheduler_service._run_nightly_sync())
            self.assertEqual(order[0], "sync")
            self.assertEqual(order[-1], "collocation")

            settings.COLLOCATION_JOBS_ENABLED = False
            order.clear()
            with patch.object(scheduler_service, "sync_device_data", AsyncMock(return_value={})), \
                 patch.object(scheduler_service, "sync_external_device_data", AsyncMock(return_value={})), \
                 patch("app.services.collocation.jobs.run_nightly", side_effect=lambda: order.append("collocation")):
                asyncio.run(scheduler_service._run_nightly_sync())
            self.assertEqual(order, [])
        finally:
            settings.DAILY_DIAGNOSTICS_ENABLED = diag_before
            settings.COLLOCATION_JOBS_ENABLED = colloc_before

    def test_a_failing_collocation_update_is_logged(self):
        with patch("app.services.collocation.jobs.run_nightly", side_effect=RuntimeError("down")):
            asyncio.run(scheduler_service.scheduled_collocation_update())   # doesn't raise


if __name__ == "__main__":
    unittest.main()
