import unittest
import uuid

from sqlalchemy.exc import IntegrityError

from app.models.collocation import CollocationSessionDevice, CollocationSessionReference
from tests.collocation_fixtures import add_device, add_session, make_db, utc


class TestCollocationModels(unittest.TestCase):
    def setUp(self):
        self.engine, Session = make_db()
        self.db = Session()
        for d in ("d-1", "d-2", "bam-1"):
            add_device(self.db, d)
        self.a = add_session(self.db, name="Lab A", status="running")
        self.b = add_session(self.db, name="Lab B", status="running")
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def member(self, session, device_id, running=True, left_at=None):
        row = CollocationSessionDevice(
            id=uuid.uuid4(), session_id=session.id, device_id=device_id,
            joined_at=utc(2026, 11, 1), left_at=left_at, is_running=running,
        )
        self.db.add(row)
        return row

    def test_a_device_runs_in_one_session_at_a_time(self):
        self.member(self.a, "d-1")
        self.db.commit()
        self.member(self.b, "d-1")
        with self.assertRaises(IntegrityError):
            self.db.commit()
        self.db.rollback()

    def test_a_device_can_leave_and_join_another_session(self):
        row = self.member(self.a, "d-1")
        self.db.commit()
        row.is_running = False
        row.left_at = utc(2026, 11, 5)
        self.db.commit()
        self.member(self.b, "d-1")
        self.db.commit()
        # ...and rejoin the first one as a new membership
        self.member(self.a, "d-1", running=False)
        self.db.commit()
        self.assertEqual(self.db.query(CollocationSessionDevice).filter_by(device_id="d-1").count(), 3)

    def test_one_open_membership_per_session_and_device(self):
        self.member(self.a, "d-2", running=False)
        self.db.commit()
        self.member(self.a, "d-2", running=False)
        with self.assertRaises(IntegrityError):
            self.db.commit()
        self.db.rollback()

    def test_names_are_unique_per_organisation_among_live_sessions(self):
        add_session(self.db, name="lab a")
        with self.assertRaises(IntegrityError):
            self.db.commit()
        self.db.rollback()

        add_session(self.db, owner="g-2", name="Lab A")
        self.db.commit()

        self.a.is_deleted = True
        self.db.commit()
        add_session(self.db, name="LAB A")
        self.db.commit()

    def test_one_primary_reference(self):
        self.db.add(CollocationSessionReference(session_id=self.a.id, device_id="bam-1", is_primary=True))
        self.db.add(CollocationSessionReference(session_id=self.a.id, device_id="d-2", is_primary=False))
        self.db.commit()
        with self.assertRaises(IntegrityError):
            self.db.query(CollocationSessionReference).filter_by(device_id="d-2").update({"is_primary": True})
            self.db.commit()
        self.db.rollback()

    def test_status_is_checked(self):
        add_session(self.db, status="paused")
        with self.assertRaises(IntegrityError):
            self.db.commit()
        self.db.rollback()


if __name__ == "__main__":
    unittest.main()
