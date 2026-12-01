import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from app.models.collocation import CollocationSession, CollocationSessionDevice
from app.models.sync import SyncGroup, SyncInlabBatch, SyncInlabBatchDevice
from app.scripts import migrate_inlab_batches as script
from app.services.collocation.legacy import migrate_inlab_batches
from tests.collocation_fixtures import add_device, add_session, make_db

UTC = timezone.utc
NOW = datetime(2026, 11, 30, 12, tzinfo=UTC)


class TestMoveBatches(unittest.TestCase):
    def setUp(self):
        self.engine, self.Session = make_db()
        self.db = self.Session()
        for n in range(1, 7):
            add_device(self.db, f"d{n}", name=f"aq_{n}", current_firmware="v2.4.1")
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def batch(self, name, start=None, end=None, devices=(), deleted=False, removed=(), created=None):
        b = SyncInlabBatch(id=uuid.uuid4(), name=name, start_date=start, end_date=end, is_deleted=deleted,
                           created_at=created or NOW - timedelta(days=20))
        self.db.add(b)
        self.db.flush()
        for d in devices:
            self.db.add(SyncInlabBatchDevice(id=uuid.uuid4(), batch_id=b.id, device_id=d, firmware_version="v2.3",
                                             is_removed=d in removed, created_at=NOW - timedelta(days=19)))
        self.db.commit()
        return b.id

    def move(self):
        with self.engine.begin() as conn:
            return migrate_inlab_batches(conn, now=NOW)

    def test_nothing_without_the_airqo_organisation(self):
        self.batch("Lonely", devices=["d1"])
        self.assertIn("skipped", self.move())
        self.assertEqual(self.db.query(CollocationSession).count(), 0)

    def test_batches_become_sessions(self):
        self.db.add(SyncGroup(group_id="sys", grp_title="AirQo"))
        self.db.commit()
        ended = self.batch("Kampala Jan", NOW - timedelta(days=15), NOW - timedelta(days=1), ["d1", "d2"])
        ongoing = self.batch("Client B", NOW - timedelta(days=5), NOW + timedelta(days=9), ["d3", "d4"], removed=["d4"])
        future = self.batch("Next month", NOW + timedelta(days=5), None, ["d5"])
        open_ended = self.batch("Undated", None, None, ["d6"])
        self.batch("Deleted", NOW - timedelta(days=5), None, [], deleted=True)
        add_session(self.db, owner="sys", name="client b")      # an existing session with the same name
        self.db.commit()

        summary = self.move()
        self.assertEqual((summary["sessions"], summary["memberships"]), (4, 5))

        def session(batch_id):
            return self.db.query(CollocationSession).filter_by(legacy_batch_id=batch_id).one()

        self.db.expire_all()
        s = session(ended)
        self.assertEqual((s.status, s.source, s.owner_group_id, s.same_location), ("completed", "inlab_batch", "sys", True))
        self.assertEqual(s.ended_at.replace(tzinfo=UTC), NOW - timedelta(days=1))
        self.assertEqual(s.targets["averaging"], "24h")
        members = self.db.query(CollocationSessionDevice).filter_by(session_id=s.id).all()
        self.assertEqual({m.device_id for m in members}, {"d1", "d2"})
        self.assertFalse(any(m.is_running for m in members))          # an ended batch frees its devices
        self.assertEqual(members[0].firmware_version, "v2.3")

        running = session(ongoing)
        self.assertEqual((running.status, running.name), ("running", "Client B (batch)"))
        member = self.db.query(CollocationSessionDevice).filter_by(session_id=running.id).one()
        self.assertEqual((member.device_id, member.is_running), ("d3", True))
        self.assertEqual(session(future).status, "draft")
        undated = session(open_ended)
        self.assertEqual(undated.status, "running")
        self.assertEqual(undated.start_at.replace(tzinfo=UTC), NOW - timedelta(days=19))   # first link added

        again = self.move()
        self.assertEqual((again["sessions"], again["already_moved"]), (0, 4))

    def test_script(self):
        with patch.object(script, "engine", self.engine), patch("builtins.print") as printed:
            script.main()
        self.assertIn("skipped", printed.call_args[0][0])

    def running_elsewhere(self, device_id, start):
        other = add_session(self.db, owner="g-9", name="Client run", status="running", start_at=start)
        self.db.flush()
        self.db.add(CollocationSessionDevice(id=uuid.uuid4(), session_id=other.id, device_id=device_id,
                                             joined_at=start, is_running=True))
        self.db.add(SyncGroup(group_id="sys", grp_title="AirQo"))
        self.db.commit()
        return other.id

    def running(self, batch_id, device_id):
        session = self.db.query(CollocationSession).filter_by(legacy_batch_id=batch_id).one()
        return self.db.query(CollocationSessionDevice).filter_by(session_id=session.id, device_id=device_id).one().is_running

    def test_a_device_running_elsewhere_stays_there(self):
        other = self.running_elsewhere("d1", NOW - timedelta(days=2))
        bench = self.batch("Bench", NOW - timedelta(days=5), NOW + timedelta(days=9), ["d1", "d2"])
        later = self.batch("Later bench", NOW - timedelta(days=4), NOW + timedelta(days=9), ["d3"])
        summary = self.move()
        self.assertEqual((summary["sessions"], summary["memberships"], summary["busy_devices"]), (2, 3, ["d1"]))
        self.db.expire_all()
        self.assertFalse(self.running(bench, "d1"))
        self.assertTrue(self.running(bench, "d2"))
        self.assertTrue(self.running(later, "d3"))
        kept = self.db.query(CollocationSessionDevice).filter_by(session_id=other, device_id="d1").one()
        self.assertTrue(kept.is_running)

    def test_the_migration_revision_runs_on_its_own(self):
        import importlib.util
        import os
        path = os.path.join(os.path.dirname(__file__), "..", "alembic", "versions",
                            "d6f2a8c1e947_move_inlab_batches_to_collocation_sessions.py")
        spec = importlib.util.spec_from_file_location("move_inlab_batches_revision", path)
        revision = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(revision)
        with open(path) as source:
            self.assertNotIn("from app.", source.read())

        now = datetime.now(UTC)
        self.running_elsewhere("d1", now - timedelta(days=2))
        bench = self.batch("Bench", now - timedelta(days=5), now + timedelta(days=9), ["d1", "d2"])
        ended = self.batch("Done", now - timedelta(days=15), now - timedelta(days=1), ["d3"])
        with self.engine.begin() as conn:
            revision._move_batches(conn)
        self.db.expire_all()
        s = self.db.query(CollocationSession).filter_by(legacy_batch_id=bench).one()
        self.assertEqual((s.status, s.source, s.owner_group_id, s.targets["averaging"]), ("running", "inlab_batch", "sys", "24h"))
        self.assertFalse(self.running(bench, "d1"))
        self.assertTrue(self.running(bench, "d2"))
        self.assertFalse(self.running(ended, "d3"))
        with self.engine.begin() as conn:
            revision._move_batches(conn)            # batches already moved are skipped
        self.assertEqual(self.db.query(CollocationSession).filter_by(source="inlab_batch").count(), 2)


if __name__ == "__main__":
    unittest.main()
