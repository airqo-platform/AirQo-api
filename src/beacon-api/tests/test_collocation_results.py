import math
import unittest
import uuid
from datetime import date, datetime, timedelta, timezone

import numpy as np

from app.models.collocation import (
    CollocationDeviceResult,
    CollocationHourly,
    CollocationSessionDevice,
    CollocationSessionReference,
    CollocationSessionResult,
)
from app.models.device_data import SyncHourlyDeviceData, SyncRawDeviceData
from app.models.health import DeviceDailyDiagnostic, DeviceDailyIssue
from app.models.status_codes import StatusCode, StatusCodeSet
from app.models.sync import SyncDevice
from app.services.collocation import constants as C
from app.services.collocation import diagnosis_link as DL
from app.services.collocation import findings as F
from app.services.collocation.results import compute_session_results
from app.core.config import settings
from app.services.collocation.snapshot import device_layout, rescreen_session, snapshot_range, snapshot_session
from app.services.collocation.targets import merge_options
from tests.collocation_fixtures import add_device, add_session, add_site, make_db

UTC = timezone.utc
START = datetime(2026, 11, 1, tzinfo=UTC)
DAYS = 10
NOW = START + timedelta(days=DAYS, hours=3)


def truth(h):
    return 25 + 12 * math.sin(2 * math.pi * h / 24) + 4 * math.sin(2 * math.pi * h / 97)


class ResultsCase(unittest.TestCase):
    """Four AirQo low-cost devices beside an AirQo BAM for ten days."""

    def setUp(self):
        self.engine, Session = make_db()
        self.db = Session()
        rng = np.random.default_rng(11)
        self.rng = rng
        cs = StatusCodeSet(id=uuid.uuid4(), name="bam-1020", decode_rule="bitmask")
        self.db.add(cs)
        self.db.add_all([
            StatusCode(id=uuid.uuid4(), code_set_id=cs.id, code=0, label="Functional", kind="ok"),
            StatusCode(id=uuid.uuid4(), code_set_id=cs.id, code=2, label="Flow out of range", kind="fault"),
        ])
        for n in range(1, 5):
            add_device(self.db, f"d{n}", name=f"aq_{n}", device_number=1000 + n)
        add_device(self.db, "bam", name="aq_bam", category="bam", device_number=2000)
        self.db.commit()

    def tearDown(self):
        self.db.close()
        self.engine.dispose()

    def hourly(self, channel, h, f1=None, f3=None, f6=None):
        self.db.add(SyncHourlyDeviceData(
            id=uuid.uuid4(), channel_id=str(channel), hour_start=START + timedelta(hours=h),
            field1_avg=f1, field3_avg=f3, field6_avg=f6, record_count=30, complete=True,
        ))

    def seed_readings(self, device=None, reference=None, skip=None):
        device = device or {}
        skip = skip or {}
        for h in range(DAYS * 24):
            x = truth(h)
            ref = reference(h, x) if reference else x
            self.hourly(2000, h, f3=ref, f6=0)
            for n in range(1, 5):
                if h in skip.get(n, ()):
                    continue
                s1, s2 = device.get(n, lambda h, x: (1.1 * x + 2, 1.1 * x + 2))(h, x)
                self.hourly(1000 + n, h, f1=s1 + self.rng.normal(0, 0.4), f3=s2 + self.rng.normal(0, 0.4))
        self.db.commit()

    def make_session(self, offset=0, **kw):
        session = add_session(self.db, name="Bench", status="running", start_at=START,
                              end_at=START + timedelta(days=DAYS), **kw)
        for n in range(1, 5):
            self.db.add(CollocationSessionDevice(
                id=uuid.uuid4(), session_id=session.id, device_id=f"d{n}", device_name=f"aq_{n}",
                sensor_layout="dual", joined_at=START, is_running=True,
            ))
        self.db.add(CollocationSessionReference(session_id=session.id, device_id="bam", device_name="aq_bam",
                                                is_primary=True, access="own", time_offset_hours=offset))
        self.db.commit()
        return session

    def run_all(self, session, **kw):
        snapshot_session(self.db, session, now=NOW)
        result = compute_session_results(self.db, session, now=NOW, **kw)
        self.db.commit()
        return result

    @staticmethod
    def by_name(result):
        return {d["device_name"]: d for d in result["devices"]}


class TestSnapshotAndResults(ResultsCase):
    def test_snapshot_is_idempotent_and_decodes_reference_status(self):
        self.seed_readings()
        for h in (5, 6):
            self.db.add(SyncRawDeviceData(id=uuid.uuid4(), channel_id="2000", entry_id=h,
                                          created_at_ts=START + timedelta(hours=h, minutes=10), field6=2))
        self.db.commit()
        session = self.make_session()
        first = snapshot_session(self.db, session, now=NOW)
        self.db.commit()
        self.assertEqual(first["rows"], 5 * DAYS * 24)
        self.assertEqual(first["until"], START + timedelta(days=DAYS))
        again = snapshot_session(self.db, session, now=NOW, since=first["since"], until=first["until"])
        self.db.commit()
        self.assertEqual(again["rows"], first["rows"])
        self.assertEqual(self.db.query(CollocationHourly).count(), 5 * DAYS * 24)
        fault = self.db.query(CollocationHourly).filter_by(device_id="bam", hour_start=START + timedelta(hours=5)).one()
        self.assertTrue(fault.flags & C.REF_STATUS_FAULT)
        self.assertFalse(fault.valid)
        ok = self.db.query(CollocationHourly).filter_by(device_id="bam", hour_start=START + timedelta(hours=7)).one()
        self.assertTrue(ok.valid)
        self.assertEqual(session.snapshot_through, START + timedelta(days=DAYS))

    def reference_hours(self, session):
        return sorted(r.hour_start.replace(tzinfo=UTC) for r in self.db.query(CollocationHourly).filter_by(
            session_id=session.id, device_id="bam"))

    def test_a_reference_added_later_is_copied_for_the_whole_window(self):
        self.seed_readings()
        session = self.make_session()
        reference = self.db.query(CollocationSessionReference).filter_by(session_id=session.id).one()
        self.db.delete(reference)
        self.db.commit()
        snapshot_session(self.db, session, now=NOW)
        self.db.commit()
        self.assertEqual(self.reference_hours(session), [])

        self.db.add(CollocationSessionReference(session_id=session.id, device_id="bam", device_name="aq_bam",
                                                is_primary=True, access="own", time_offset_hours=0))
        self.db.commit()
        snapshot_session(self.db, session, now=NOW)
        self.db.commit()
        hours = self.reference_hours(session)
        self.assertEqual((len(hours), hours[0]), (DAYS * 24, START))
        # Once copied, it is revisited like the others.
        third = snapshot_session(self.db, session, now=NOW)
        self.assertEqual(third["rows"], 5 * settings.COLLOCATION_SNAPSHOT_REVISIT_HOURS)

    def test_reference_hours_follow_its_offset(self):
        self.seed_readings()
        self.hourly(2000, DAYS * 24, f3=30.0, f6=0)     # the last hour's reading, stamped when it ended
        self.db.commit()
        session = self.make_session(offset=-1)
        snapshot_session(self.db, session, now=NOW)
        self.db.commit()
        end = START + timedelta(days=DAYS)
        self.assertEqual(self.reference_hours(session)[-1], end)
        self.assertEqual(self.db.query(CollocationHourly).filter_by(session_id=session.id, hour_start=end).count(), 1)
        result = compute_session_results(self.db, session, now=NOW)
        self.assertEqual(result["summary"]["reference"]["health"]["valid_hours"], DAYS * 24)

        # An hour still in progress is never copied, even when shifted into the window.
        open_ended = add_session(self.db, name="Open", status="running", start_at=START)
        self.db.add(CollocationSessionReference(session_id=open_ended.id, device_id="bam", is_primary=True,
                                                access="own", time_offset_hours=-1))
        self.db.commit()
        snapshot_session(self.db, open_ended, now=START + timedelta(days=2, minutes=30))
        self.assertEqual(self.reference_hours(open_ended)[-1], START + timedelta(days=2) - timedelta(hours=1))

    def test_new_screening_limits_apply_to_saved_hours(self):
        self.seed_readings()
        self.db.add(SyncRawDeviceData(id=uuid.uuid4(), channel_id="2000", entry_id=5,
                                      created_at_ts=START + timedelta(hours=5, minutes=10), field6=2))
        self.db.commit()
        session = self.make_session()
        snapshot_session(self.db, session, now=NOW)
        self.db.commit()

        def invalid(role):
            return self.db.query(CollocationHourly).filter_by(session_id=session.id, role=role, valid=False).count()

        self.assertEqual((invalid("member"), invalid("reference")), (0, 1))
        self.db.query(SyncHourlyDeviceData).delete()            # source rows are long gone
        self.db.commit()
        session.options = merge_options({"value_max": 30.0, "reference_value_max": 30.0})
        self.assertGreater(rescreen_session(self.db, session), 0)
        self.db.commit()
        both_high = self.db.query(CollocationHourly).filter(
            CollocationHourly.session_id == session.id, CollocationHourly.s1 > 30, CollocationHourly.s2 > 30).first()
        self.assertFalse(both_high.valid)
        self.assertIsNone(both_high.value)
        one_high = self.db.query(CollocationHourly).filter(
            CollocationHourly.session_id == session.id, CollocationHourly.s1 > 30, CollocationHourly.s2 <= 30).first()
        if one_high is not None:
            self.assertAlmostEqual(one_high.value, one_high.s2)
        high_ref = self.db.query(CollocationHourly).filter(
            CollocationHourly.session_id == session.id, CollocationHourly.role == "reference",
            CollocationHourly.value > 30).first()
        self.assertTrue(high_ref.flags & C.REF_RANGE)
        self.assertFalse(high_ref.valid)
        fault = self.db.query(CollocationHourly).filter_by(device_id="bam", hour_start=START + timedelta(hours=5)).one()
        self.assertTrue(fault.flags & C.REF_STATUS_FAULT)               # the decoded status is kept

        session.options = merge_options({})
        rescreen_session(self.db, session)
        self.db.commit()
        self.assertEqual((invalid("member"), invalid("reference")), (0, 1))

    def test_good_group_with_one_faulty_sensor(self):
        self.seed_readings(device={4: lambda h, x: (1.1 * x + 2, 2.4 * x + 15 + 8 * math.sin(h))})
        session = self.make_session(targets={"averaging": "1h"})
        result = self.run_all(session)
        devices = self.by_name(result)

        good = devices["aq_1"]
        self.assertIn(good["verdict"], (C.PASS, C.WARN))
        ref = good["metrics"]["reference"]
        self.assertAlmostEqual(ref["slope"], 1.1, delta=0.03)
        self.assertAlmostEqual(ref["intercept"], 2.0, delta=1.0)
        self.assertAlmostEqual(good["metrics"]["correction"]["b"], 1.1, delta=0.03)
        self.assertGreater(good["metrics"]["intra"]["correlation"], 0.95)
        self.assertEqual(good["metrics"]["completeness"]["pct"], 100.0)

        bad = devices["aq_4"]
        self.assertEqual(bad["verdict"], C.FAIL)
        codes = [f["cause_code"] for f in bad["findings"]]
        self.assertIn("COLLOCATION_SENSOR_FAULT:aq_4", codes)
        fault = next(f for f in bad["findings"] if f["cause_code"].startswith("COLLOCATION_SENSOR_FAULT"))
        self.assertIn("sensor 2", fault["title"])
        self.assertEqual(fault["category"], "HARDWARE_FAILURE")

        stored = self.db.get(CollocationSessionResult, session.id)
        self.assertEqual(stored.engine_version, C.ENGINE_VERSION)
        self.assertIsNotNone(stored.summary["precision"])
        self.assertEqual(stored.pairwise["device_ids"], ["d1", "d2", "d3", "d4"])
        self.assertEqual(self.db.query(CollocationDeviceResult).filter_by(session_id=session.id).count(), 4)
        self.assertIsNotNone(session.last_computed_at)

        # Recomputing replaces the device rows rather than adding more.
        compute_session_results(self.db, session, now=NOW, final=True)
        self.db.commit()
        self.assertEqual(self.db.query(CollocationDeviceResult).filter_by(session_id=session.id).count(), 4)
        self.assertTrue(self.db.get(CollocationSessionResult, session.id).is_final)

    def test_diagnosed_fault_days_are_set_aside(self):
        self.seed_readings()
        diag = DeviceDailyDiagnostic(id=uuid.uuid4(), device_id="d2", diagnosis_date=date(2026, 11, 3),
                                     overall_health_score=20.0, lifecycle_state="FAILED", subsystem_scores={},
                                     top_cause_code="COMPONENT_FAULT:pm_sensor_secondary")
        self.db.add(diag)
        self.db.add(DeviceDailyIssue(id=uuid.uuid4(), daily_diagnostic_id=diag.id, device_id="d2",
                                     diagnosis_date=date(2026, 11, 3), issue_code="METRIC_STUCK:pm_sensor_secondary",
                                     check_type="METRIC_STUCK", metric_key="pm2_5_sensor2", title="Sensor 2 stuck",
                                     subsystem="sensor", severity="HIGH", streak_start_date=date(2026, 11, 3)))
        self.db.add(DeviceDailyDiagnostic(id=uuid.uuid4(), device_id="d2", diagnosis_date=date(2026, 11, 4),
                                          overall_health_score=95.0, lifecycle_state="HEALTHY", subsystem_scores={}))
        self.db.commit()
        session = self.make_session(targets={"averaging": "1h"})
        result = self.run_all(session)
        d2 = self.by_name(result)["aq_2"]
        self.assertEqual(d2["metrics"]["completeness"]["excluded_hours"], 24)
        self.assertEqual(d2["metrics"]["completeness"]["valid_hours"], DAYS * 24 - 24)
        self.assertEqual(d2["diagnosis"]["days_excluded"], 1)
        self.assertEqual([day["class"] for day in d2["diagnosis"]["days"]], [DL.SENSOR_FAULT, DL.OK])
        self.assertIn("diagnosis_excluded", [r["code"] for r in d2["reasons"]])

    def test_diagnoses_only_count_days_the_device_was_in(self):
        self.seed_readings()
        session = self.make_session(targets={"averaging": "1h"})
        late = self.db.query(CollocationSessionDevice).filter_by(session_id=session.id, device_id="d2").one()
        late.joined_at = START + timedelta(days=3)
        diag = DeviceDailyDiagnostic(id=uuid.uuid4(), device_id="d2", diagnosis_date=date(2026, 11, 2),
                                     overall_health_score=20.0, lifecycle_state="FAILED", subsystem_scores={})
        self.db.add(diag)
        self.db.add(DeviceDailyIssue(id=uuid.uuid4(), daily_diagnostic_id=diag.id, device_id="d2",
                                     diagnosis_date=date(2026, 11, 2), issue_code="METRIC_STUCK:pm",
                                     check_type="METRIC_STUCK", metric_key="pm2_5_sensor1", title="Stuck",
                                     subsystem="sensor", severity="HIGH", streak_start_date=date(2026, 11, 2)))
        self.db.commit()
        d2 = self.by_name(self.run_all(session))["aq_2"]
        self.assertEqual((d2["diagnosis"]["days_diagnosed"], d2["diagnosis"]["days_excluded"]), (0, 0))
        self.assertNotIn("diagnosis_excluded", [r["code"] for r in d2["reasons"]])

    def test_an_unreliable_reference_keeps_a_final_result_provisional(self):
        self.seed_readings()
        self.db.query(SyncHourlyDeviceData).filter(
            SyncHourlyDeviceData.channel_id == "2000",
            SyncHourlyDeviceData.hour_start < START + timedelta(days=6),
        ).delete(synchronize_session=False)
        self.db.commit()
        session = self.make_session(targets={"averaging": "1h", "min_data": {"recommended_days": 1}})
        result = self.run_all(session, final=True)
        self.assertFalse(result["summary"]["reference"]["reliable"])
        self.assertTrue(result["summary"]["provisional"])

        session.same_location = False     # the reference only informs, so it can't make the result provisional
        self.assertFalse(compute_session_results(self.db, session, now=NOW, final=True)["summary"]["provisional"])

        session.options = {"exclude_engine_failing_days": False}
        result = compute_session_results(self.db, session, now=NOW)
        self.assertEqual(self.by_name(result)["aq_2"]["metrics"]["completeness"]["excluded_hours"], 0)

    def test_peer_offset_and_data_loss_findings(self):
        lost = {3: set(range(0, DAYS * 24, 2)) | set(range(1, 60))}
        self.seed_readings(device={2: lambda h, x: (1.6 * x + 2, 1.6 * x + 2)}, skip=lost)
        session = self.make_session(targets={"averaging": "1h"})
        devices = self.by_name(self.run_all(session))
        self.assertIn("COLLOCATION_PEER_OFFSET:aq_2", [f["cause_code"] for f in devices["aq_2"]["findings"]])
        offset = devices["aq_2"]["findings"][0]
        self.assertIn("above the other devices", offset["title"])
        loss = [f for f in devices["aq_3"]["findings"] if f["cause_code"] == "COLLOCATION_DATA_LOSS:aq_3"]
        self.assertEqual(len(loss), 1)
        self.assertEqual(loss[0]["category"], "CONNECTIVITY")

    def test_group_reference_bias_and_time_offset(self):
        def shifted_reference(h, x):
            return truth(h - 1) / 1.7 - 1      # group reads well above, and the BAM stamps one hour late
        self.seed_readings(reference=shifted_reference)
        session = self.make_session(targets={"averaging": "1h"})
        result = self.run_all(session)
        codes = [f["cause_code"] for f in result["findings"]]
        self.assertIn("COLLOCATION_GROUP_REFERENCE_BIAS:group", codes)
        self.assertIn("COLLOCATION_TIME_OFFSET:group", codes)
        self.assertEqual(result["summary"]["reference"]["best_lag_hours"], -1)
        self.assertIsNotNone(result["summary"]["group_correction"])

    def test_reference_not_shared_and_waiting_for_data(self):
        session = self.make_session()
        empty = compute_session_results(self.db, session, now=NOW)
        self.assertIn("Waiting for the first data sync.", empty["notes"])
        self.assertEqual(empty["verdict"], C.INSUFFICIENT)

        self.seed_readings()
        result = self.run_all(session, reference_allowed=False)
        self.assertIn("no longer shared", result["notes"][0])
        self.assertIsNone(result["summary"]["reference"])
        self.assertNotIn("reference", self.by_name(result)["aq_1"]["metrics"])

    def test_reference_unreliable_finding(self):
        self.seed_readings()
        self.db.query(SyncHourlyDeviceData).filter(
            SyncHourlyDeviceData.channel_id == "2000",
            SyncHourlyDeviceData.hour_start < START + timedelta(days=6),
        ).delete(synchronize_session=False)
        self.db.commit()
        session = self.make_session(targets={"averaging": "1h"})
        result = self.run_all(session)
        self.assertIn("COLLOCATION_REFERENCE_UNRELIABLE:aq_bam", [f["cause_code"] for f in result["findings"]])
        self.assertFalse(result["summary"]["reference"]["reliable"])


class TestPlacement(ResultsCase):
    def place(self, sites):
        for site_id, lat, lon in {(s, lat, lon) for s, lat, lon in sites.values()}:
            add_site(self.db, site_id, lat, lon, name=site_id.title())
        for device_id, (site_id, _, _) in sites.items():
            self.db.get(SyncDevice, device_id).site_id = site_id
        self.db.commit()

    def test_devices_registered_far_apart_are_flagged(self):
        self.place({"d1": ("kampala", 0.31, 32.58), "d2": ("kampala", 0.31, 32.58),
                    "d3": ("mbarara", -0.61, 30.65), "d4": ("mbarara", -0.61, 30.65)})
        self.seed_readings()
        session = self.make_session(targets={"averaging": "1h"})
        result = self.run_all(session)
        summary = result["summary"]
        self.assertTrue(summary["placement"]["apart"])
        self.assertGreater(summary["placement"]["max_km"], 200)
        self.assertIn("devices_apart", [r["code"] for r in summary["session_reasons"]])
        self.assertIn("COLLOCATION_NOT_TOGETHER:group", [f["cause_code"] for f in result["findings"]])
        self.assertTrue(any("registered up to" in n for n in result["notes"]))
        self.assertIn("sites up to", summary["why"]["headline"])
        stored = self.db.get(CollocationSessionResult, session.id)
        self.assertEqual(stored.summary["why"]["headline"], summary["why"]["headline"])

    def test_devices_at_one_site_are_not_flagged(self):
        self.place({f"d{n}": ("kampala", 0.31, 32.58) for n in range(1, 5)})
        self.seed_readings()
        result = self.run_all(self.make_session(targets={"averaging": "1h"}))
        self.assertFalse(result["summary"]["placement"]["apart"])
        self.assertEqual(result["summary"]["placement"]["max_km"], 0)
        self.assertNotIn("devices_apart", [r["code"] for r in result["summary"]["session_reasons"]])
        self.assertNotIn("COLLOCATION_NOT_TOGETHER:group", [f["cause_code"] for f in result["findings"]])


class TestLayoutAndRange(ResultsCase):
    def test_layouts(self):
        add_device(self.db, "ext", category="lowcost", network="airgradient")
        add_device(self.db, "metone", category="bam", network="metone")
        self.db.commit()
        dual = device_layout(self.db, self.db.get(SyncDevice, "d1"))
        self.assertEqual((dual.sensor_layout, dual.s1_slot, dual.s2_slot), ("dual", "field1", "field3"))
        ext = device_layout(self.db, self.db.get(SyncDevice, "ext"))
        self.assertEqual((ext.sensor_layout, ext.s1_slot, ext.s2_slot), ("single", "field1", None))
        bam = device_layout(self.db, self.db.get(SyncDevice, "bam"))
        self.assertEqual((bam.s1_slot, bam.status_slot, bam.status_code_set), ("field3", "field6", "bam-1020"))
        metone = device_layout(self.db, self.db.get(SyncDevice, "metone"))
        self.assertEqual((metone.s1_slot, metone.status_slot), ("field3", None))

    def test_snapshot_range(self):
        session = add_session(self.db, start_at=START)
        self.assertEqual(snapshot_range(session, NOW), (START, datetime(2026, 11, 11, 3, tzinfo=UTC)))
        session.snapshot_through = START + timedelta(days=9)
        since, until = snapshot_range(session, NOW)
        self.assertEqual(since, START + timedelta(days=6))
        old = add_session(self.db, start_at=START - timedelta(days=60), end_at=START + timedelta(days=2))
        since, until = snapshot_range(old, NOW)
        self.assertEqual(since, datetime(2026, 10, 13, 3, tzinfo=UTC))
        self.assertEqual(until, START + timedelta(days=2))
        self.assertIsNone(snapshot_range(add_session(self.db), NOW))
        self.assertIsNone(snapshot_range(add_session(self.db, start_at=NOW + timedelta(days=1)), NOW))


class TestDiagnosisLink(unittest.TestCase):
    def test_classify_day(self):
        # FAILED is the whole device's state; only PM evidence makes a sensor fault.
        self.assertEqual(DL.classify_day({"state": "FAILED", "issues": []}), DL.OK)
        flat = {"check_type": "METRIC_BELOW_MIN", "metric_key": "battery_voltage", "severity": "CRITICAL"}
        outage = {"check_type": "LOW_CHARGE_OUTAGE", "severity": "HIGH"}
        self.assertEqual(DL.classify_day({"state": "FAILED", "issues": [flat]}), DL.OK)
        self.assertEqual(DL.classify_day({"state": "FAILED", "issues": [flat, outage]}), DL.DATA_LOSS)
        pm = {"check_type": "METRIC_STUCK", "metric_key": "pm2_5_sensor2", "severity": "HIGH"}
        self.assertEqual(DL.classify_day({"state": "FAILED", "issues": [pm]}), DL.SENSOR_FAULT)
        self.assertEqual(DL.classify_day({"state": "SUSPICIOUS", "issues": [pm]}), DL.SENSOR_FAULT)
        self.assertEqual(DL.classify_day({"state": "SUSPICIOUS", "issues": [{**pm, "severity": "LOW"}]}), DL.OK)
        battery = {"check_type": "METRIC_BELOW_MIN", "metric_key": "battery_voltage", "severity": "CRITICAL"}
        self.assertEqual(DL.classify_day({"state": "DEGRADING", "issues": [battery]}), DL.OK)
        pair = {"check_type": "SENSOR_DISAGREEMENT", "metric_key": None, "severity": "CRITICAL"}
        self.assertEqual(DL.classify_day({"state": "DEGRADING", "issues": [pair]}), DL.SENSOR_FAULT)
        gaps = {"check_type": "DATA_GAPS", "severity": "MEDIUM"}
        self.assertEqual(DL.classify_day({"state": "DEGRADING", "issues": [gaps]}), DL.DATA_LOSS)

    def test_summary_and_data_loss_kind(self):
        days = {
            date(2026, 11, 1): {"date": date(2026, 11, 1), "score": 40, "state": "LIKELY_FAILURE",
                                "top_cause_code": "COMPONENT_FAULT:device_battery", "issues": [
                                    {"issue_code": "DATA_GAPS:device", "check_type": "DATA_GAPS", "severity": "HIGH"}],
                                "top_diagnosis": {"cause_code": "COMPONENT_FAULT:device_battery"}},
            date(2026, 11, 2): {"date": date(2026, 11, 2), "score": 90, "state": "HEALTHY", "issues": []},
        }
        summary = DL.summarize(days, excluded=True)
        self.assertEqual(summary["days_diagnosed"], 2)
        self.assertEqual(summary["data_loss_days"], 1)
        self.assertEqual(summary["worst_state"], "LIKELY_FAILURE")
        self.assertEqual(summary["latest_top_diagnosis"]["cause_code"], "COMPONENT_FAULT:device_battery")
        self.assertEqual(DL.data_loss_kind(summary), "power")
        self.assertEqual(DL.data_loss_kind({}), "connectivity")
        self.assertEqual(DL.summarize({}, True)["days"], [])

    def test_data_loss_advice_follows_the_gap_days(self):
        def day(n, cause, issues):
            return {"date": date(2026, 11, n), "score": 50, "state": "DEGRADING", "top_cause_code": cause, "issues": issues}
        gaps = [{"issue_code": "DATA_GAPS:device", "check_type": "DATA_GAPS", "severity": "HIGH"}]
        days = {date(2026, 11, n): day(n, "COMPONENT_FAULT:modem", gaps) for n in range(1, 9)}
        days[date(2026, 11, 9)] = day(9, "COMPONENT_FAULT:device_battery", [])     # a battery day without gaps
        summary = DL.summarize(days, excluded=True)
        self.assertEqual(summary["data_loss_causes"], [{"cause_code": "COMPONENT_FAULT:modem", "days": 8}])
        self.assertEqual(DL.data_loss_kind(summary), "connectivity")
        for n in range(1, 6):
            days[date(2026, 11, n)] = day(n, "COMPONENT_FAULT:device_battery", gaps)
        self.assertEqual(DL.data_loss_kind(DL.summarize(days, excluded=True)), "power")

    def test_a_day_and_its_issues_load_together(self):
        engine, Session = make_db()
        db = Session()
        try:
            add_device(db, "d1")
            db.commit()
            diag =DeviceDailyDiagnostic(id=uuid.uuid4(), device_id="d1", diagnosis_date=date(2026, 11, 3),
                                         overall_health_score=30.0, lifecycle_state="FAILED", subsystem_scores={})
            db.add(diag)
            db.add(DeviceDailyIssue(id=uuid.uuid4(), daily_diagnostic_id=diag.id, device_id="d1",
                                    diagnosis_date=date(2026, 11, 3), issue_code="METRIC_STUCK:pm",
                                    check_type="METRIC_STUCK", metric_key="pm2_5_sensor1", title="Stuck",
                                    subsystem="sensor", severity="HIGH", streak_start_date=date(2026, 11, 3)))
            db.add(DeviceDailyDiagnostic(id=uuid.uuid4(), device_id="d1", diagnosis_date=date(2026, 11, 4),
                                         overall_health_score=95.0, lifecycle_state="HEALTHY", subsystem_scores={}))
            db.commit()
            days = DL.load_diagnoses(db, ["d1"], date(2026, 11, 1), date(2026, 11, 5))["d1"]
        finally:
            db.close()
            engine.dispose()
        self.assertEqual([i["issue_code"] for i in days[date(2026, 11, 3)]["issues"]], ["METRIC_STUCK:pm"])
        self.assertEqual(days[date(2026, 11, 4)]["issues"], [])
        self.assertEqual(DL.classify_day(days[date(2026, 11, 3)]), DL.SENSOR_FAULT)


class TestFindingsShapes(unittest.TestCase):
    def test_titles_read_well_in_beacon(self):
        reasons = [{"code": "intra_sensor_r", "group": "intra_sensor", "status": C.FAIL}]
        found = F.device_findings("aq_9", {"intra": {"correlation": 0.3, "relative_error": 0.6}}, reasons, {"layout": "dual"})
        self.assertEqual(found[0]["title"], "aq_9 (sensor) fault: its two PM sensors disagree")
        self.assertIn("Inspect both PM sensors", found[0]["recommended_action"])
        self.assertIn(found[0]["severity"], ("LOW", "MEDIUM", "HIGH"))

    def test_sensor_fault_evidence_names_the_failed_check(self):
        reasons = [{"code": "intra_sensor_r", "group": "intra_sensor", "status": C.PASS, "message": "r fine"},
                   {"code": "intra_sensor_tolerance", "group": "intra_sensor", "status": C.FAIL,
                    "message": "Share of hours the two sensors agree 0.56 is below the target of 0.7."}]
        found = F.device_findings("aq_8", {"intra": {"correlation": 0.99, "bias": 9.1}}, reasons, {"layout": "dual"})
        evidence = [e["evidence"] for e in found[0]["supporting_evidence"]]
        self.assertIn("Share of hours the two sensors agree 0.56 is below the target of 0.7.", evidence)
        self.assertIn("Sensor 1 reads +9.1 µg/m³ against sensor 2 on average.", evidence)
        self.assertNotIn("r fine", " ".join(evidence))

    def test_decorrelated_device(self):
        reasons = [{"code": "intra_sensor_r", "group": "intra_sensor", "status": C.PASS},
                   {"code": "inter_device_r2", "group": "inter_device", "status": C.FAIL},
                   {"code": "reference_r2", "group": "reference", "status": C.FAIL}]
        found = F.device_findings("aq_7", {"intra": {"correlation": 0.99}, "peer": {"r2": 0.3}, "reference": {"r2": 0.2}},
                                  reasons, {"layout": "dual"})
        self.assertEqual(found[0]["cause_code"], "COLLOCATION_PEER_DECORRELATED:aq_7")
        self.assertEqual(len(found[0]["supporting_evidence"]), 2)

    def test_sensors_agree_only_when_compared(self):
        peer = {"relative_bias": 0.5, "r2": 0.9}
        offset = [{"code": "inter_device_r2", "group": "inter_device", "status": C.PASS},
                  {"code": "inter_device_bias", "group": "inter_device", "status": C.FAIL}]
        compared = [{"code": "intra_sensor_r", "group": "intra_sensor", "status": C.PASS}] + offset
        found = F.device_findings("aq_6", {"intra": {"paired_count": 400}, "peer": peer}, compared, {"layout": "dual"})
        evidence = [e["evidence"] for e in found[0]["supporting_evidence"]]
        self.assertIn("Its two sensors agree with each other, so both carry the same offset.", evidence)
        # Too few paired hours: the sensor comparison didn't run, so it can't be cited.
        too_few = [{"code": "intra_sensor", "group": "intra_sensor", "status": C.NA}] + offset
        self.assertEqual(F.device_findings("aq_6", {"intra": {"paired_count": 4}, "peer": peer}, too_few,
                                           {"layout": "dual"}), [])

    def test_group_bias_direction_follows_the_measured_bias(self):
        # device = 1.2 × reference − 5 over 10–20 µg/m³: a steep slope, a low
        # intercept, and readings below the reference throughout.
        members = [{"device_name": f"aq_{n}", "metrics": {"reference": {"slope": 1.2, "intercept": -5.0, "bias": -2.0}}}
                   for n in range(4)]
        targets = C.default_targets()
        targets["reference"].update({"slope_max": 1.1, "intercept_abs_max": 4.0})
        ctx = {"has_reference": True, "same_location": True, "precision_status": C.PASS}
        found = F.session_findings(members, ctx, targets)
        self.assertEqual([f["title"] for f in found], ["group (group) reads below the reference"])
        for m in members[:2]:
            m["metrics"]["reference"]["bias"] = 2.0                # no consistent direction
        self.assertEqual(F.session_findings(members, ctx, targets), [])

    def test_suspect_sensor_compares_the_same_hours(self):
        from app.services.collocation.results import _suspect_sensor
        truth = np.full(40, 20.0)
        s1 = truth + 1.0
        s2 = truth + 1.0
        s1[20:] = np.nan                        # sensor 2 also reported in hours where it read badly
        s2[20:] = 60.0
        self.assertIsNone(_suspect_sensor(s1, s2, truth, "reference"))
        s2[:20] = truth[:20] + 9.0
        self.assertEqual(_suspect_sensor(s1, s2, truth, "reference")["sensor"], 2)

    def test_no_session_findings_without_cause(self):
        self.assertEqual(F.session_findings([], {"has_reference": False}, C.default_targets()), [])


if __name__ == "__main__":
    unittest.main()
