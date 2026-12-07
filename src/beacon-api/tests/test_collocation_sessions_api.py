import base64
import json
import math
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient

from app.core.config import settings
from app.db.session import get_db
from app.models.collocation import CollocationHourly, CollocationSession, CollocationSessionDevice
from app.models.device_data import SyncHourlyDeviceData
from app.models.sync import SyncDevice
from app.services import org_access
from app.services.collocation import jobs
from main import app
from tests.collocation_fixtures import add_device, add_org, add_site, make_db

UTC = timezone.utc


def _jwt(user_id):
    def enc(obj):
        return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")
    return f"{enc({'alg': 'HS256'})}.{enc({'_id': user_id, 'exp': int(time.time()) + 3600})}.sig"


def _group(title, gid, perms=()):
    return {"_id": gid, "grp_title": title, "role": {"role_name": "r", "role_permissions": [{"permission": p} for p in perms]}}


PROFILES = {
    "manager": {"firstName": "Mo", "lastName": "Manager", "groups": [_group("riverside", "g-1", ["DEVICE_MAINTAIN"])]},
    "member": {"firstName": "Mia", "groups": [_group("riverside", "g-1", ["DATA_VIEW"])]},
    "lake": {"firstName": "Lee", "groups": [_group("lakeshore", "g-2", ["DEVICE_MAINTAIN"])]},
    "admin": {"firstName": "Ada", "groups": [_group("airqo", "g-sys", ["SUPER_ADMIN"])]},
    "staff": {"firstName": "Sam", "groups": [_group("airqo", "g-sys", ["DATA_VIEW"])]},
}


async def _fake_profile(user_id, token):
    return PROFILES[user_id]


class ApiCase(unittest.TestCase):
    def setUp(self):
        org_access.clear_cache()
        self.mode = settings.ORG_ACCESS_MODE
        settings.ORG_ACCESS_MODE = "platform"
        self.engine, self.Session = make_db()
        self.db = self.Session()
        db = self.db
        add_site(db, "s-1", 0.300, 32.500, "Bench site")
        add_site(db, "s-2", 0.310, 32.510, "Embassy")
        add_site(db, "s-3", 0.300, 32.501, "Lakeshore roof")
        add_site(db, "s-far", 1.5, 33.5, "Far away")
        for n in range(1, 5):
            add_device(db, f"d{n}", name=f"aq_{n}", device_number=100 + n, site_id="s-1")
        add_device(db, "d9", name="lake_9", device_number=109)
        add_device(db, "bam-own", name="bam_own", category="bam", device_number=201, site_id="s-1")
        add_device(db, "bam-pub", name="bam_pub", category="bam", network="metone", site_id="s-2")
        add_device(db, "bam-priv", name="bam_priv", category="bam", device_number=203, site_id="s-3")
        add_device(db, "bam-mixed", name="bam_mixed", category="bam", device_number=204, site_id="s-3")
        add_device(db, "bam-loose", name="bam_loose", category="bam", device_number=205, site_id="s-1")
        add_device(db, "bam-far", name="bam_far", category="bam", device_number=206, site_id="s-far")
        add_org(db, "g-1", "riverside", {"c-1": (False, ["d1", "d2", "d3", "d4", "bam-own"])})
        add_org(db, "g-2", "lakeshore", {"c-2": (False, ["d9", "bam-priv", "bam-mixed"])})
        add_org(db, "g-pub", "public-net", {"c-pub": (True, ["bam-pub", "bam-mixed", "bam-far"])})
        db.commit()

        def _request_db():
            request_db = self.Session()
            try:
                yield request_db
            finally:
                request_db.close()

        app.dependency_overrides[get_db] = _request_db
        self.client = TestClient(app)
        self.patches = [
            patch.object(org_access, "_fetch_user_profile", _fake_profile),
            patch.object(jobs, "update_session", self._update_with_test_db),
        ]
        for p in self.patches:
            p.start()
        self.updates = []

    def tearDown(self):
        for p in self.patches:
            p.stop()
        app.dependency_overrides.clear()
        settings.ORG_ACCESS_MODE = self.mode
        org_access.clear_cache()
        self.db.close()
        self.engine.dispose()

    _real_update = staticmethod(jobs.update_session)

    def _update_with_test_db(self, session_id, final=False, now=None):
        self.updates.append((session_id, final))
        return ApiCase._real_update(session_id, final=final, now=now, db_factory=self.Session)

    def call(self, method, path, user="manager", group="riverside", **kw):
        params = kw.pop("params", {})
        if group is not None:
            params["group"] = group
        headers = {"Authorization": f"JWT {_jwt(user)}"} if user else {}
        return self.client.request(method, f"/api/v1/collocation{path}", params=params, headers=headers, **kw)

    def create(self, user="manager", group="riverside", **body):
        payload = {"name": "Bench run", "device_ids": ["d1", "d2", "d3", "d4"], "reference_device_ids": ["bam-own"],
                   "location": {"site_id": "s-1"}}
        payload.update(body)
        return self.call("POST", "/sessions", user=user, group=group, json=payload)


class TestAccess(ApiCase):
    def test_permission_matrix(self):
        self.assertEqual(self.call("GET", "/sessions", user="member").status_code, 200)
        # Any member runs their organisation's collocations; the fleet-wide system
        # organisation still needs an admin or a device maintainer.
        self.assertEqual(self.create(user="member").status_code, 201)
        staff = self.create(name="Fleet run", user="staff", group="airqo")
        self.assertEqual(staff.status_code, 403)
        self.assertIn("system organisation", staff.json()["detail"])
        self.assertEqual(self.call("GET", "/sessions", user="lake").status_code, 403)
        self.assertEqual(self.call("GET", "/sessions", user=None).status_code, 422)
        self.assertEqual(self.call("GET", "/sessions", group=None).status_code, 422)
        self.assertEqual(self.call("GET", "/targets/defaults", user="member").json()["targets"]["averaging"], "24h")

    def test_other_organisations_sessions_are_not_found(self):
        sid = self.create().json()["session"]["id"]
        self.assertEqual(self.call("GET", f"/sessions/{sid}", user="lake", group="lakeshore").status_code, 404)
        self.assertEqual(self.call("GET", "/sessions/not-a-uuid").status_code, 404)
        self.assertEqual(self.call("GET", "/sessions", user="lake", group="lakeshore").json()["sessions"], [])


class TestCreate(ApiCase):
    def test_create_and_detail(self):
        resp = self.create()
        self.assertEqual(resp.status_code, 201, resp.text)
        s = resp.json()["session"]
        self.assertEqual(s["status"], "running")
        self.assertEqual(s["device_count"], 4)
        self.assertEqual(s["permissions"], {"can_manage": True})
        self.assertEqual(s["references"][0]["access"], "own")
        self.assertEqual(s["references"][0]["time_offset_hours"], -1)
        self.assertEqual(s["references"][0]["distance_m"], 0.0)
        self.assertEqual(s["location"]["name"], "Bench site")
        self.assertEqual(len(self.updates), 1)          # results computed in the background
        member_view = self.call("GET", f"/sessions/{s['id']}", user="member").json()["session"]
        self.assertEqual(member_view["permissions"], {"can_manage": True})
        self.assertIn("Waiting for the first data sync.", member_view["result"]["data_notes"])

    def test_validation(self):
        self.create()
        self.assertEqual(self.create(name="BENCH RUN").status_code, 409)
        bad = self.create(name="x2", device_ids=["d1", "d9"])
        self.assertEqual(bad.status_code, 422)
        self.assertEqual(bad.json()["detail"]["not_in_organisation"], ["d9"])
        self.assertEqual(self.create(name="x3", device_ids=["nope"]).json()["detail"]["not_found"], ["nope"])
        self.assertEqual(self.create(name="x4", device_ids=["bam-own"], reference_device_ids=[]).status_code, 422)
        self.assertEqual(self.create(name="x5", device_ids=[]).status_code, 400)
        old = (datetime.now(UTC) - timedelta(days=40)).isoformat()
        self.assertEqual(self.create(name="x6", start_at=old).status_code, 400)
        start = datetime.now(UTC) - timedelta(days=2)
        self.assertEqual(self.create(name="x7", start_at=start.isoformat(),
                                     end_at=(start - timedelta(hours=1)).isoformat()).status_code, 400)
        self.assertEqual(self.create(name="x8", targets={"reference": {"r2_min": 2}}).status_code, 400)
        self.assertEqual(self.create(name="x9", timezone="Mars/Olympus").status_code, 400)
        self.assertEqual(self.create(name="x10", location={"site_id": "nowhere"}).status_code, 422)
        self.assertEqual(self.create(name="x11", reference_device_ids=["bam-own", "bam-pub"],
                                     primary_reference_id="bam-far").status_code, 422)

    def test_reference_eligibility(self):
        for ref in ("bam-priv", "bam-mixed", "bam-loose"):
            resp = self.create(name=f"ref-{ref}", reference_device_ids=[ref])
            self.assertEqual(resp.status_code, 422, ref)
            self.assertEqual(resp.json()["detail"]["not_available"], [ref])
        ok = self.create(name="public", reference_device_ids=["bam-pub"])
        self.assertEqual(ok.status_code, 201)
        ref = ok.json()["session"]["references"][0]
        self.assertEqual((ref["access"], ref["time_offset_hours"]), ("public", 0))
        self.assertGreater(ref["distance_m"], 1000)
        self.assertEqual(self.create(name="many", device_ids=["d1"], reference_device_ids=["bam-own", "bam-pub", "bam-far", "bam-loose"]).status_code, 400)
        self.assertEqual(self.create(name="both", device_ids=["d1"], reference_device_ids=["d1"]).status_code, 422)

    def test_a_period_that_has_ended_is_analysed_straight_away(self):
        start = datetime.now(UTC) - timedelta(days=20)
        resp = self.create(name="Last fortnight", start_at=start.isoformat(), end_at=(start + timedelta(days=14)).isoformat())
        self.assertEqual(resp.status_code, 201, resp.text)
        s = resp.json()["session"]
        self.assertEqual(s["status"], "completed")
        self.assertIsNotNone(s["ended_at"])
        self.assertIn("past period", resp.json()["message"])
        self.assertEqual(self.updates[-1][1], True)                       # final results
        self.assertEqual(self.create(name="Now", device_ids=["d1"]).status_code, 201)   # devices stay free
        draft = self.create(name="Old draft", start_now=False, start_at=start.isoformat(),
                            end_at=(start + timedelta(days=1)).isoformat())
        self.assertEqual(draft.status_code, 400)

    def test_busy_devices(self):
        self.create(device_ids=["d1", "d2"])
        busy = self.create(name="Second", device_ids=["d1", "d3"])
        self.assertEqual(busy.status_code, 409)
        self.assertEqual(busy.json()["detail"]["busy"][0]["device_id"], "d1")
        self.assertEqual(busy.json()["detail"]["busy"][0]["session_name"], "Bench run")
        skipped = self.create(name="Second", device_ids=["d1", "d3"], skip_busy=True)
        self.assertEqual(skipped.status_code, 201)
        self.assertEqual([d["device_id"] for d in skipped.json()["session"]["devices"]], ["d3"])

    def test_no_session_when_every_device_is_busy(self):
        self.create(device_ids=["d1", "d2"])
        everyone_busy = self.create(name="Third", device_ids=["d1", "d2"], skip_busy=True)
        self.assertEqual(everyone_busy.status_code, 409)
        self.assertEqual({b["device_id"] for b in everyone_busy.json()["detail"]["busy"]}, {"d1", "d2"})
        self.assertEqual(self.call("GET", "/sessions", params={"search": "third"}).json()["meta"]["total"], 0)

        draft = self.create(name="Draft", device_ids=["d1"], start_now=False).json()["session"]
        started = self.call("POST", f"/sessions/{draft['id']}/start", json={"skip_busy": True})
        self.assertEqual(started.status_code, 409)
        after = self.call("GET", f"/sessions/{draft['id']}").json()["session"]
        self.assertEqual((after["status"], len(after["devices"])), ("draft", 1))

    def test_site_without_coordinates_is_still_shown(self):
        add_site(self.db, "s-nocoords", None, 32.6, "Rooftop")
        self.db.get(SyncDevice, "d4").site_id = "s-nocoords"
        self.db.commit()
        s = self.create(device_ids=["d3", "d4"]).json()["session"]
        site = {d["device_id"]: d["site"] for d in s["devices"]}["d4"]
        self.assertEqual((site["site_id"], site["name"], site["latitude"]), ("s-nocoords", "Rooftop", None))
        from app.services.collocation.reference_service import device_coordinates
        self.assertEqual(set(device_coordinates(self.db, ["d3", "d4"])), {"d3"})

    def test_all_devices_and_drafts(self):
        resp = self.create(name="Fleet", device_ids=[], all_devices=True, start_now=False, reference_device_ids=[])
        s = resp.json()["session"]
        self.assertEqual(s["status"], "draft")
        self.assertEqual(sorted(d["device_id"] for d in s["devices"]), ["d1", "d2", "d3", "d4"])
        site = s["devices"][0]["site"]
        self.assertEqual((site["site_id"], site["name"], site["latitude"], site["longitude"]), ("s-1", "Bench site", 0.3, 32.5))
        self.assertEqual(self.updates, [])
        none = self.create(name="None", device_ids=[], all_devices=True, device_filter={"network": "airgradient"})
        self.assertEqual(none.status_code, 400)

    def test_system_organisation_sees_every_device_as_its_own(self):
        resp = self.create(user="admin", group="airqo", name="Lab", device_ids=["d1", "d9"], reference_device_ids=["bam-priv"])
        self.assertEqual(resp.status_code, 201, resp.text)
        self.assertEqual(resp.json()["session"]["references"][0]["access"], "own")


class TestLifecycle(ApiCase):
    def setUp(self):
        super().setUp()
        self.sid = self.create(device_ids=["d1", "d2"]).json()["session"]["id"]

    def test_patch(self):
        resp = self.call("PATCH", f"/sessions/{self.sid}", json={
            "name": "Renamed", "notes": "bench 2", "add_device_ids": ["d3"], "remove_device_ids": ["d2"],
            "remove_reason": "dropped", "targets": {"averaging": "1h"},
        })
        self.assertEqual(resp.status_code, 200, resp.text)
        s = resp.json()["session"]
        self.assertEqual(s["name"], "Renamed")
        self.assertEqual(s["targets"]["averaging"], "1h")
        by_id = {d["device_id"]: d for d in s["devices"]}
        self.assertFalse(by_id["d2"]["is_active"])
        self.assertTrue(by_id["d3"]["is_active"])
        self.assertEqual(self.call("PATCH", f"/sessions/{self.sid}", json={"targets": {"bogus": 1}}).status_code, 400)
        self.assertEqual(self.call("PATCH", f"/sessions/{self.sid}", json={"start_at": datetime.now(UTC).isoformat()}).status_code, 409)
        self.assertEqual(self.call("PATCH", f"/sessions/{self.sid}", user="member", json={"notes": "Checked by Mia"}).status_code, 200)
        refs = self.call("PATCH", f"/sessions/{self.sid}", json={"reference_device_ids": ["bam-own", "bam-pub"],
                                                                 "primary_reference_id": "bam-pub",
                                                                 "reference_time_offsets": {"bam-own": 0}}).json()["session"]
        self.assertEqual([(r["device_id"], r["is_primary"], r["time_offset_hours"]) for r in refs["references"]],
                         [("bam-pub", True, 0), ("bam-own", False, 0)])
        cleared = self.call("PATCH", f"/sessions/{self.sid}", json={"reference_device_ids": []}).json()["session"]
        self.assertEqual(cleared["references"], [])

    def test_start_and_end_are_checked_together(self):
        now = datetime.now(UTC)
        draft = self.create(name="Later", device_ids=["d3"], start_now=False, start_at=(now + timedelta(days=1)).isoformat(),
                            end_at=(now + timedelta(days=3)).isoformat()).json()["session"]
        path = f"/sessions/{draft['id']}"
        self.assertEqual(self.call("PATCH", path, json={"start_at": (now + timedelta(days=4)).isoformat()}).status_code, 400)
        self.assertEqual(self.call("PATCH", path, json={"start_at": (now + timedelta(days=2)).isoformat()}).status_code, 200)

        # Started after its end, a draft without a start would begin too late.
        soon = self.create(name="Soon", device_ids=["d4"], start_now=False,
                           end_at=(now + timedelta(hours=1)).isoformat()).json()["session"]
        with patch("app.services.collocation.session_service._now", return_value=now + timedelta(hours=2)):
            late = self.call("POST", f"/sessions/{soon['id']}/start")
        self.assertEqual(late.status_code, 400)
        self.assertEqual(self.call("GET", f"/sessions/{soon['id']}").json()["session"]["status"], "draft")

    def test_device_limit_counts_the_whole_session(self):
        with patch.object(settings, "COLLOCATION_MAX_DEVICES", 2):
            self.assertEqual(self.call("PATCH", f"/sessions/{self.sid}", json={"add_device_ids": ["d3"]}).status_code, 400)
            swap = self.call("PATCH", f"/sessions/{self.sid}", json={"add_device_ids": ["d3"], "remove_device_ids": ["d2"]})
            self.assertEqual(swap.status_code, 200, swap.text)

    def test_new_screening_limits_rescreen_saved_hours(self):
        hour = datetime.now(UTC).replace(minute=0, second=0, microsecond=0) - timedelta(hours=1)
        self.db.add(CollocationHourly(session_id=uuid.UUID(self.sid), device_id="d1", hour_start=hour, role="member",
                                      s1=50.0, s2=52.0, value=51.0, flags=0, valid=True))
        self.db.commit()
        resp = self.call("PATCH", f"/sessions/{self.sid}", json={"options": {"value_max": 40}})
        self.assertEqual(resp.status_code, 200, resp.text)
        self.db.expire_all()
        row = self.db.query(CollocationHourly).filter_by(session_id=uuid.UUID(self.sid), device_id="d1").one()
        self.assertFalse(row.valid)
        self.assertIsNone(row.value)

    def test_complete_frees_devices_and_freezes(self):
        resp = self.call("POST", f"/sessions/{self.sid}/complete")
        self.assertEqual(resp.status_code, 202)
        self.assertEqual(resp.json()["session"]["status"], "completed")
        self.assertEqual(self.updates[-1][1], True)
        self.assertEqual(self.create(name="Next", device_ids=["d1"]).status_code, 201)
        self.assertEqual(self.call("PATCH", f"/sessions/{self.sid}", json={"targets": {"averaging": "1h"}}).status_code, 409)
        self.assertEqual(self.call("PATCH", f"/sessions/{self.sid}", json={"name": "Done"}).status_code, 200)
        self.assertEqual(self.call("POST", f"/sessions/{self.sid}/complete").status_code, 409)
        self.assertEqual(self.call("POST", f"/sessions/{self.sid}/cancel").status_code, 409)

    def test_draft_start_cancel_delete(self):
        draft = self.create(name="Draft", device_ids=["d1", "d3"], start_now=False).json()["session"]
        busy = self.call("POST", f"/sessions/{draft['id']}/start")
        self.assertEqual(busy.status_code, 409)
        started = self.call("POST", f"/sessions/{draft['id']}/start", json={"skip_busy": True})
        self.assertEqual(started.status_code, 200, started.text)
        self.assertEqual([d["device_id"] for d in started.json()["session"]["devices"]], ["d3"])
        self.assertEqual(self.call("POST", f"/sessions/{draft['id']}/start").status_code, 409)
        self.assertEqual(self.call("POST", f"/sessions/{draft['id']}/cancel").json()["session"]["status"], "cancelled")
        self.assertEqual(self.call("DELETE", f"/sessions/{self.sid}").status_code, 200)
        self.assertEqual(self.call("GET", f"/sessions/{self.sid}").status_code, 404)
        self.assertEqual(self.create(device_ids=["d1"]).status_code, 201)     # name and device are free again

    def test_refresh_is_rate_limited(self):
        first = self.call("POST", f"/sessions/{self.sid}/refresh", user="member")
        self.assertEqual(first.status_code, 202, first.text)
        second = self.call("POST", f"/sessions/{self.sid}/refresh", user="member")
        self.assertEqual(second.status_code, 429)
        self.assertGreater(int(second.headers["Retry-After"]), 0)
        draft = self.create(name="Draft", device_ids=["d3"], start_now=False).json()["session"]
        self.assertEqual(self.call("POST", f"/sessions/{draft['id']}/refresh").status_code, 409)

    def test_list_filters(self):
        self.create(name="Draft", device_ids=["d3"], start_now=False)
        listed = self.call("GET", "/sessions", params={"status": "draft"}).json()
        self.assertEqual([s["name"] for s in listed["sessions"]], ["Draft"])
        self.assertEqual(self.call("GET", "/sessions", params={"search": "bench"}).json()["meta"]["total"], 1)
        self.assertEqual(self.call("GET", "/sessions", params={"status": "weird"}).json()["sessions"], [])
        self.assertEqual(self.call("GET", "/sessions", params={"legacy_batch_id": "x"}).json()["sessions"], [])


class TestSetupEndpoints(ApiCase):
    def test_reference_monitors_nearby(self):
        resp = self.call("GET", "/reference-monitors", user="member", params={"site_id": "s-1", "radius_km": 5})
        data = resp.json()
        names = [m["device_name"] for m in data["monitors"]]
        self.assertEqual(names, ["bam_own", "bam_pub"])
        self.assertEqual([m["access"] for m in data["monitors"]], ["own", "public"])
        self.assertEqual(data["origin"]["source"], "site")
        wide = self.call("GET", "/reference-monitors", params={"device_ids": "d1,d2", "radius_km": 200}).json()
        self.assertIn("bam_far", [m["device_name"] for m in wide["monitors"]])
        self.assertEqual(wide["origin"]["source"], "devices")
        anywhere = self.call("GET", "/reference-monitors", params={"search": "bam"}).json()
        self.assertIsNone(anywhere["origin"])
        self.assertEqual(sorted(m["device_name"] for m in anywhere["monitors"]), ["bam_far", "bam_own", "bam_pub"])
        point = self.call("GET", "/reference-monitors", params={"latitude": 1.5, "longitude": 33.5, "radius_km": 1}).json()
        self.assertEqual([m["device_name"] for m in point["monitors"]], ["bam_far"])

    def test_reference_health_reads_the_monitors_own_slots(self):
        from types import SimpleNamespace
        from app.services.collocation import reference_service, snapshot
        device = add_device(self.db, "bam-f1", name="bam_f1", category="bam", device_number=207)
        self.db.commit()
        now = datetime.now(UTC)
        for h in range(1, 4):
            self.db.add(SyncHourlyDeviceData(id=uuid.uuid4(), channel_id="207", field1_avg=18.0, field3_avg=None,
                                             field6_avg=5, hour_start=now - timedelta(hours=h), record_count=1,
                                             complete=True))
            self.db.commit()
        field1_profile = SimpleNamespace(telemetry_mappings={"field1": {"key": "pm2_5"}})
        real = snapshot._resolve_profile
        with patch.object(snapshot, "_resolve_profile",
                          lambda db, d: field1_profile if d.device_id == "bam-f1" else real(db, d)):
            health = reference_service._health(self.db, [device, self.db.get(SyncDevice, "bam-own")], now)
        self.assertEqual(health["bam-f1"]["completeness_7d"], round(100.0 * 3 / 168, 1))
        self.assertIsNone(health["bam-f1"]["status_ok_rate_7d"])      # its profile has no status slot
        self.assertEqual(health["bam-own"]["completeness_7d"], 0.0)

    def test_every_reference_with_data(self):
        self.db.add(SyncHourlyDeviceData(id=uuid.uuid4(), channel_id="201", field3_avg=21.0, field6_avg=0,
                                         hour_start=datetime.now(timezone.utc) - timedelta(hours=2), record_count=1,
                                         complete=True))
        self.db.add(SyncHourlyDeviceData(id=uuid.uuid4(), channel_id="201", field3_avg=99999.0, field6_avg=1,
                                         hour_start=datetime.now(timezone.utc) - timedelta(hours=3), record_count=1,
                                         complete=True))
        self.db.commit()
        everyone = self.call("GET", "/reference-monitors", params={"site_id": "s-1", "radius_km": 5, "scope": "all"}).json()
        names = [m["device_name"] for m in everyone["monitors"]]
        self.assertEqual(names[:2], ["bam_own", "bam_pub"])        # nearest first
        self.assertEqual(names[-1], "bam_far")                     # out of the radius, still listed
        self.assertIsNotNone(everyone["monitors"][-1]["distance_m"])
        with_data = self.call("GET", "/reference-monitors", params={"site_id": "s-1", "scope": "all", "with_data": "true"}).json()
        self.assertEqual([m["device_name"] for m in with_data["monitors"]], ["bam_own"])
        self.assertGreater(with_data["monitors"][0]["completeness_7d"], 0)
        bad = self.call("GET", "/reference-monitors", params={"scope": "everywhere"})
        self.assertEqual(bad.status_code, 422)

    def test_candidates(self):
        self.create(device_ids=["d1"])
        devices = self.call("GET", "/sessions/candidates", user="member").json()["devices"]
        self.assertEqual([d["device_id"] for d in devices], ["d1", "d2", "d3", "d4"])
        self.assertEqual(devices[0]["busy"]["session_name"], "Bench run")
        self.assertIsNone(devices[1]["busy"])
        self.assertEqual(devices[0]["sensor_layout"], "dual")
        self.assertEqual(devices[0]["site"]["name"], "Bench site")
        searched = self.call("GET", "/sessions/candidates", params={"search": "aq_3"}).json()
        self.assertEqual(searched["meta"]["total"], 1)


class TestResultEndpoints(ApiCase):
    def test_series_diagnosis_report_and_export(self):
        start = datetime(2026, 11, 20, tzinfo=UTC)
        now = start + timedelta(days=8, hours=2)
        for h in range(8 * 24):
            x = 25 + 10 * math.sin(2 * math.pi * h / 24)
            hour = start + timedelta(hours=h)
            self.db.add(SyncHourlyDeviceData(id=uuid.uuid4(), channel_id="201", hour_start=hour + timedelta(hours=1),
                                             field3_avg=x, field6_avg=0, record_count=30, complete=True))
            for n in range(1, 5):
                self.db.add(SyncHourlyDeviceData(id=uuid.uuid4(), channel_id=str(100 + n), hour_start=hour,
                                                 field1_avg=1.1 * x + n, field3_avg=1.1 * x + n + 0.5,
                                                 record_count=30, complete=True))
        self.db.commit()
        with patch("app.services.collocation.session_service._now", return_value=now):
            sid = self.create(start_at=start.isoformat(), targets={"averaging": "1h"}).json()["session"]["id"]
        jobs.update_session(uuid.UUID(sid), now=now)

        detail = self.call("GET", f"/sessions/{sid}").json()["session"]
        self.assertIsNotNone(detail["result"])
        self.assertEqual(len(detail["devices"]), 4)
        self.assertAlmostEqual(detail["devices"][0]["result"]["reference"]["slope"], 1.1, delta=0.01)

        series = self.call("GET", f"/sessions/{sid}/series", params={"fields": "value,s1,s2,flags"}).json()["series"]
        self.assertEqual(len(series["times"]), 8 * 24)
        self.assertEqual(len(series["devices"]), 4)
        self.assertEqual(set(series["devices"][0]), {"device_id", "device_name", "values", "s1", "s2", "flags"})
        # the reference row stamped an hour late lines up with the devices (offset -1)
        self.assertAlmostEqual(series["reference"]["values"][5], 25 + 10 * math.sin(2 * math.pi * 5 / 24), places=2)
        daily = self.call("GET", f"/sessions/{sid}/series", params={"averaging": "24h", "device_ids": "d2"}).json()["series"]
        self.assertEqual(len(daily["times"]), 8)
        self.assertEqual([d["device_id"] for d in daily["devices"]], ["d2"])
        self.assertEqual(self.call("GET", f"/sessions/{sid}/series", params={"averaging": "2h"}).status_code, 422)

        diag = self.call("GET", f"/sessions/{sid}/diagnosis").json()
        self.assertEqual(len(diag["devices"]), 4)
        self.assertTrue(diag["exclude_engine_failing_days"])
        report = self.call("GET", f"/sessions/{sid}/report").json()["report"]
        self.assertEqual(len(report["series_24h"]["times"]), 8)

        csv_resp = self.call("GET", f"/sessions/{sid}/export.csv")
        self.assertEqual(csv_resp.status_code, 200)
        lines = csv_resp.text.strip().splitlines()
        self.assertTrue(lines[0].startswith("hour_start_utc,device_id"))
        self.assertEqual(len(lines), 1 + 5 * 8 * 24)
        self.assertIn('attachment; filename="Bench_run_hourly.csv"', csv_resp.headers["content-disposition"])
        self.assertNotIn("filename*", csv_resp.headers["content-disposition"])

    def test_export_leaves_out_a_reference_that_went_private(self):
        sid = self.create(name="测试 run", reference_device_ids=["bam-pub"]).json()["session"]["id"]
        hour = datetime(2026, 11, 20, tzinfo=UTC)
        for device_id, role in (("d1", "member"), ("bam-pub", "reference")):
            self.db.add(CollocationHourly(session_id=uuid.UUID(sid), device_id=device_id, hour_start=hour, role=role,
                                          value=20.0, flags=0, valid=True))
            self.db.commit()

        def exported():
            resp = self.call("GET", f"/sessions/{sid}/export.csv")
            self.assertEqual(resp.status_code, 200)
            return resp, [line.split(",")[1] for line in resp.text.strip().splitlines()[1:]]

        resp, devices = exported()
        self.assertEqual(sorted(devices), ["bam-pub", "d1"])
        disposition = resp.headers["content-disposition"]
        self.assertIn('filename="___run_hourly.csv"', disposition)
        self.assertIn("filename*=UTF-8''%E6%B5%8B%E8%AF%95_run_hourly.csv", disposition)

        from app.models.sync import SyncCohort
        self.db.expire_all()
        self.db.get(SyncCohort, "c-pub").visibility = False
        self.db.commit()
        self.assertEqual(exported()[1], ["d1"])

    def test_private_reference_stops_being_used(self):
        sid = self.create(reference_device_ids=["bam-pub"]).json()["session"]["id"]
        from app.models.sync import SyncCohort
        self.db.expire_all()
        self.db.get(SyncCohort, "c-pub").visibility = False
        self.db.commit()
        jobs.update_session(uuid.UUID(sid))
        detail = self.call("GET", f"/sessions/{sid}").json()["session"]
        self.assertFalse(detail["references"][0]["eligible"])
        self.assertIn("no longer shared", " ".join(detail["result"]["data_notes"]))
        self.assertIsNone(self.call("GET", f"/sessions/{sid}/series").json()["series"]["reference"])

    def test_failed_update_is_recorded(self):
        sid = self.create().json()["session"]["id"]
        with patch("app.services.collocation.jobs.compute_session_results", side_effect=RuntimeError("boom")):
            out = jobs.update_session(uuid.UUID(sid))
        self.assertEqual(out["error"], "boom")
        detail = self.call("GET", f"/sessions/{sid}").json()["session"]
        self.assertEqual(detail["refresh"]["state"], "failed")
        self.assertEqual(detail["refresh"]["error"], "boom")
        self.assertEqual(jobs.update_session(uuid.uuid4()), {"skipped": True})


if __name__ == "__main__":
    unittest.main()
