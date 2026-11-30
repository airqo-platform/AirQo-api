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


if __name__ == "__main__":
    unittest.main()
