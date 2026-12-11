"""
Target firmware: PATCH /devices/{id}/firmware sets it for one device, PATCH
/devices/firmware for several, and GET /firmware/{id}/devices lists the devices
that run a version or are waiting to install it. All three act for an
organisation (?group=) that the platform confirms the caller belongs to; the
two writes also need an admin or device maintainer, and only touch the
organisation's own devices. Device responses carry the target back as
beacon_data.target_firmware.
"""
import base64
import json
import time
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import settings
from app.db.session import Base, get_db
from app.models.device_data import SyncRawDeviceData
from app.models.firmware import Firmware, FirmwareType
from app.models.sync import SyncDevice, SyncGrid, SyncGridSite
from app.services import device_service, org_access
from main import app
from tests.collocation_fixtures import add_device, add_org, add_site


@compiles(JSONB, "sqlite")
def compile_jsonb_sqlite(type_, compiler, **kw):
    return "JSON"


def _jwt(user_id):
    def enc(obj):
        return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")
    return f"{enc({'alg': 'HS256'})}.{enc({'_id': user_id, 'exp': int(time.time()) + 3600})}.sig"


def _group(title, gid, perms=()):
    return {"_id": gid, "grp_title": title, "role": {"role_name": "r", "role_permissions": [{"permission": p} for p in perms]}}


PROFILES = {
    "admin": {"firstName": "Ada", "groups": [_group("airqo", "g-sys", ["SUPER_ADMIN"])]},
    "staff": {"firstName": "Sam", "groups": [_group("airqo", "g-sys", ["DATA_VIEW"])]},
    "manager": {"firstName": "Mo", "groups": [_group("riverside", "g-1", ["DEVICE_MAINTAIN"])]},
}


async def _fake_profile(user_id, token):
    return PROFILES[user_id]


V74, V75, OLD = "lcv42.74", "lcv42.75", "lcv42.70"


class _Case(unittest.TestCase):
    def setUp(self):
        org_access.clear_cache()
        self.mode = settings.ORG_ACCESS_MODE
        settings.ORG_ACCESS_MODE = "platform"
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        db = self.Session()
        # aq_1 runs 74; aq_2 runs 70 and waits for 74; aq_3 runs 74 and moves to 75;
        # aq_4 knows no firmware and waits for 74; aq_5 runs 74 but belongs to another org.
        add_device(db, "aq_1", name="airqo_g001", current_firmware=V74, status="deployed")
        add_device(db, "aq_2", name="airqo_g002", current_firmware=OLD, target_firmware=V74, status="deployed")
        add_device(db, "aq_3", name="airqo_g003", current_firmware=V74, target_firmware=V75, status="deployed")
        add_device(db, "aq_4", name="airqo_g004", target_firmware=V74, status="not deployed")
        add_device(db, "aq_5", name="lake_g005", current_firmware=V74, status="deployed")
        add_device(db, "aq_6", name="airqo_g006", current_firmware=OLD, status="deployed")
        add_org(db, "g-1", "riverside", {"c-1": (False, ["aq_1", "aq_2", "aq_3", "aq_4", "aq_6"])})
        add_org(db, "g-2", "lakeshore", {"c-2": (False, ["aq_5"])})
        self.firmware = {}
        for version, kind in ((V74, FirmwareType.stable), (V75, FirmwareType.beta), (OLD, FirmwareType.legacy)):
            fw = Firmware(id=uuid.uuid4(), firmware_version=version,
                          firmware_string=f"firmware/{version}.bin", firmware_type=kind)
            db.add(fw)
            self.firmware[version] = str(fw.id)
        now = datetime.now(timezone.utc)
        db.add(SyncRawDeviceData(id=uuid.uuid4(), channel_id="1", device_id="aq_1", entry_id=1,
                                 created_at_ts=now - timedelta(hours=1)))
        db.add(SyncRawDeviceData(id=uuid.uuid4(), channel_id="2", device_id="aq_2", entry_id=1,
                                 created_at_ts=now - timedelta(days=5)))
        db.commit()
        db.close()

        def override_get_db():
            session = self.Session()
            try:
                yield session
            finally:
                session.close()

        app.dependency_overrides[get_db] = override_get_db
        self.profile_patch = patch.object(org_access, "_fetch_user_profile", _fake_profile)
        self.profile_patch.start()
        self.client = TestClient(app)

    def tearDown(self):
        self.profile_patch.stop()
        app.dependency_overrides.pop(get_db, None)
        settings.ORG_ACCESS_MODE = self.mode
        org_access.clear_cache()
        self.engine.dispose()

    def device(self, device_id):
        db = self.Session()
        try:
            return db.query(SyncDevice).filter(SyncDevice.device_id == device_id).one()
        finally:
            db.close()

    def call(self, method, path, user="admin", group="airqo", **kw):
        params = kw.pop("params", {})
        if group is not None:
            params["group"] = group
        headers = {"Authorization": f"JWT {_jwt(user)}"} if user else {}
        return self.client.request(method, f"/api/v1{path}", params=params, headers=headers, **kw)


class TestSingleDevice(_Case):
    def patch_one(self, device_id, body, **kw):
        return self.call("PATCH", f"/devices/{device_id}/firmware", json=body, **kw)

    def test_sets_target_to_an_uploaded_version(self):
        resp = self.patch_one("aq_1", {"target_firmware": V75})
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["data"]["target_firmware"], V75)
        self.assertEqual(body["data"]["current_firmware"], V74)
        self.assertEqual(self.device("aq_1").target_firmware, V75)

    def test_finds_the_device_by_name_too(self):
        resp = self.patch_one("airqo_g001", {"target_firmware": f" {V75} "})
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertEqual(self.device("aq_1").target_firmware, V75)

    def test_null_clears_the_target(self):
        resp = self.patch_one("aq_2", {"target_firmware": None})
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertIn("cancelled", resp.json()["message"])
        self.assertIsNone(self.device("aq_2").target_firmware)

    def test_rejects_a_version_that_was_never_uploaded(self):
        resp = self.patch_one("aq_1", {"target_firmware": "lcv99.99"})
        self.assertEqual(resp.status_code, 400)
        self.assertIn("lcv99.99", resp.json()["detail"])
        self.assertIsNone(self.device("aq_1").target_firmware)

    def test_unknown_device_is_404(self):
        self.assertEqual(self.patch_one("nope", {"target_firmware": V74}).status_code, 404)

    def test_network_id_is_not_editable_here(self):
        # Device sync overwrites network_id from the platform, so it is changed in Vertex.
        resp = self.patch_one("aq_1", {"target_firmware": V75, "network_id": "airgradient"})
        self.assertEqual(resp.status_code, 422)
        self.assertEqual(self.device("aq_1").network_id, "airqo")
        self.assertIsNone(self.device("aq_1").target_firmware)

    def test_body_must_name_the_target(self):
        self.assertEqual(self.patch_one("aq_1", {}).status_code, 422)

    def test_only_admins_and_maintainers_of_the_owning_org(self):
        self.assertEqual(self.patch_one("aq_1", {"target_firmware": V75}, user="staff").status_code, 403)
        self.assertEqual(self.patch_one("aq_1", {"target_firmware": V75}, group=None).status_code, 422)
        self.assertEqual(self.patch_one("aq_1", {"target_firmware": V75}, user=None).status_code, 422)
        # A riverside maintainer can't touch lakeshore's device
        resp = self.patch_one("aq_5", {"target_firmware": V75}, user="manager", group="riverside")
        self.assertEqual(resp.status_code, 422)
        self.assertEqual(resp.json()["detail"]["not_in_organisation"], ["aq_5"])
        self.assertIsNone(self.device("aq_5").target_firmware)
        # ...but can touch their own
        resp = self.patch_one("aq_1", {"target_firmware": V75}, user="manager", group="riverside")
        self.assertEqual(resp.status_code, 200, resp.text)

    def test_device_responses_carry_the_target(self):
        beacon_data = device_service._serialize_synced_device(self.device("aq_2"))["beacon_data"]
        self.assertEqual(beacon_data["target_firmware"], V74)
        self.assertEqual(beacon_data["current_firmware"], OLD)
        self.assertIsNone(device_service._beacon_data_from_platform({}, None)["target_firmware"])


class TestBulk(_Case):
    def bulk(self, device_ids, target, **kw):
        return self.call("PATCH", "/devices/firmware",
                         json={"device_ids": device_ids, "target_firmware": target}, **kw)

    def test_sets_every_device_at_once(self):
        resp = self.bulk(["aq_1", "aq_6", "aq_1"], V75)
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["updated"], 2)
        self.assertEqual({d["device_id"] for d in body["data"]}, {"aq_1", "aq_6"})
        self.assertEqual(self.device("aq_1").target_firmware, V75)
        self.assertEqual(self.device("aq_6").target_firmware, V75)

    def test_null_cancels_pending_updates(self):
        resp = self.bulk(["aq_2", "aq_4"], None)
        self.assertEqual(resp.status_code, 200, resp.text)
        self.assertIsNone(self.device("aq_2").target_firmware)
        self.assertIsNone(self.device("aq_4").target_firmware)

    def test_all_or_nothing(self):
        missing = self.bulk(["aq_1", "ghost"], V75)
        self.assertEqual(missing.status_code, 404)
        self.assertEqual(missing.json()["detail"]["not_found"], ["ghost"])
        unknown_version = self.bulk(["aq_1", "aq_6"], "lcv99")
        self.assertEqual(unknown_version.status_code, 400)
        not_owned = self.bulk(["aq_1", "aq_5"], V75, user="manager", group="riverside")
        self.assertEqual(not_owned.status_code, 422)
        self.assertEqual(not_owned.json()["detail"]["not_in_organisation"], ["aq_5"])
        for device_id in ("aq_1", "aq_5", "aq_6"):
            self.assertIsNone(self.device(device_id).target_firmware, device_id)

    def test_needs_a_manager(self):
        self.assertEqual(self.bulk(["aq_1"], V75, user="staff").status_code, 403)
        self.assertIsNone(self.device("aq_1").target_firmware)

    def test_body_limits(self):
        self.assertEqual(self.bulk([], V75).status_code, 422)
        self.assertEqual(self.bulk([f"d{i}" for i in range(501)], V75).status_code, 422)
        resp = self.call("PATCH", "/devices/firmware", json={"device_ids": ["aq_1"], "target_firmware": V75, "x": 1})
        self.assertEqual(resp.status_code, 422)


class TestFirmwareDevices(_Case):
    def devices(self, version, **params):
        user = params.pop("user", "admin")
        group = params.pop("group", "airqo")
        return self.call("GET", f"/firmware/{self.firmware[version]}/devices", user=user, group=group, params=params)

    def test_lists_devices_that_run_it_or_wait_for_it(self):
        resp = self.devices(V74)
        self.assertEqual(resp.status_code, 200, resp.text)
        body = resp.json()
        self.assertEqual(body["firmware"]["firmware_version"], V74)
        self.assertEqual(body["meta"]["counts"], {"all": 5, "installed": 3, "pending": 2})
        states = {d["device_id"]: d["firmware_state"] for d in body["devices"]}
        self.assertEqual(states, {"aq_1": "installed", "aq_2": "pending", "aq_3": "moving",
                                  "aq_4": "pending", "aq_5": "installed"})
        by_id = {d["device_id"]: d for d in body["devices"]}
        self.assertTrue(by_id["aq_1"]["is_online"])
        self.assertFalse(by_id["aq_2"]["is_online"])
        self.assertIsNotNone(by_id["aq_2"]["last_seen_at"])
        self.assertIsNone(by_id["aq_4"]["last_seen_at"])

    def test_state_narrows_the_page_but_not_the_counts(self):
        pending = self.devices(V74, state="pending").json()
        self.assertEqual([d["device_id"] for d in pending["devices"]], ["aq_2", "aq_4"])
        self.assertEqual(pending["meta"]["total"], 2)
        self.assertEqual(pending["meta"]["counts"]["all"], 5)
        installed = self.devices(V74, state="installed").json()
        self.assertEqual([d["device_id"] for d in installed["devices"]], ["aq_1", "aq_3", "aq_5"])
        page = self.devices(V74, skip=1, limit=2).json()
        self.assertEqual([d["device_id"] for d in page["devices"]], ["aq_2", "aq_3"])
        self.assertEqual(self.devices(V74, state="bogus").status_code, 422)

    def test_search_narrows_the_list_and_the_counts(self):
        found = self.devices(V74, search="g004").json()
        self.assertEqual([d["device_id"] for d in found["devices"]], ["aq_4"])
        self.assertEqual(found["meta"]["total"], 1)
        self.assertEqual(found["meta"]["counts"], {"all": 1, "installed": 0, "pending": 1})
        # the tab counts follow the search whichever tab is open
        self.assertEqual(self.devices(V74, state="installed", search="g004").json()["meta"]["counts"]["all"], 1)
        self.assertEqual(self.devices(V74, search="nothing-like-this").json()["meta"]["counts"],
                         {"all": 0, "installed": 0, "pending": 0})

    def test_search_finds_devices_by_their_site_name(self):
        db = self.Session()
        add_site(db, "s-9", 0.3, 32.5, name="Market Square")
        db.query(SyncDevice).filter(SyncDevice.device_id.in_(["aq_1", "aq_6"])).update(
            {SyncDevice.site_id: "s-9"}, synchronize_session=False)
        db.commit()
        db.close()
        at_market = self.devices(V74, search="market sq").json()
        self.assertEqual([d["device_id"] for d in at_market["devices"]], ["aq_1"])
        self.assertEqual(at_market["meta"]["counts"], {"all": 1, "installed": 1, "pending": 0})
        available = self.devices(V74, state="available", search="Market").json()
        self.assertEqual([d["device_id"] for d in available["devices"]], ["aq_6"])
        self.assertEqual([d["device_id"] for d in self.devices(V74, search="s-9").json()["devices"]], ["aq_1"])

    def test_available_lists_the_other_devices_to_give_it_to(self):
        # 75: aq_3 waits for it; everyone else is available, aq_5 only to the system org
        body = self.devices(V75, state="available").json()
        self.assertEqual([d["device_id"] for d in body["devices"]], ["aq_1", "aq_2", "aq_4", "aq_6", "aq_5"])  # by name
        self.assertTrue(all(d["firmware_state"] == "other" for d in body["devices"]))
        self.assertEqual(body["meta"]["total"], 5)
        self.assertEqual(body["meta"]["counts"], {"all": 1, "installed": 0, "pending": 1})
        riverside = self.devices(V75, state="available", user="manager", group="riverside").json()
        self.assertNotIn("aq_5", [d["device_id"] for d in riverside["devices"]])
        # Picked devices are given it through the bulk route, then wait for it
        resp = self.call("PATCH", "/devices/firmware", user="manager", group="riverside",
                         json={"device_ids": ["aq_1", "aq_4"], "target_firmware": V75})
        self.assertEqual(resp.status_code, 200, resp.text)
        after = self.devices(V75, state="available").json()
        self.assertEqual([d["device_id"] for d in after["devices"]], ["aq_2", "aq_6", "aq_5"])
        self.assertEqual(self.devices(V75, state="pending").json()["meta"]["counts"]["pending"], 3)  # + aq_3
        searched = self.devices(V75, state="available", search="g006").json()
        self.assertEqual([d["device_id"] for d in searched["devices"]], ["aq_6"])

    def test_manufacturer_filter_narrows_the_list_and_the_counts(self):
        db = self.Session()
        add_device(db, "ag_7", name="ag_g007", network="AirGradient", current_firmware=V74)
        add_device(db, "ag_8", name="ag_g008", network="airgradient")
        db.commit()
        db.close()
        everyone = self.devices(V74).json()["meta"]["counts"]
        self.assertEqual(everyone, {"all": 6, "installed": 4, "pending": 2})
        ag = self.devices(V74, network="airgradient").json()
        self.assertEqual([d["device_id"] for d in ag["devices"]], ["ag_7"])
        self.assertEqual(ag["meta"]["counts"], {"all": 1, "installed": 1, "pending": 0})
        both = self.devices(V74, network="airqo, AIRGRADIENT").json()
        self.assertEqual(both["meta"]["counts"]["all"], 6)
        available = self.devices(V74, state="available", network="airgradient").json()
        self.assertEqual([d["device_id"] for d in available["devices"]], ["ag_8"])
        self.assertEqual(self.devices(V74, network="nobody").json()["meta"]["total"], 0)

    def test_grid_and_cohort_filters_match_the_map(self):
        db = self.Session()
        add_site(db, "s-1", 0.3, 32.5)
        add_site(db, "s-2", 0.4, 32.6)
        db.add(SyncGrid(grid_id="gr-1", name="kampala", admin_level="city"))
        db.flush()
        db.add(SyncGridSite(grid_id="gr-1", site_id="s-1", is_active=True))
        db.add(SyncGridSite(grid_id="gr-1", site_id="s-2", is_active=False))  # not linked on the map either
        db.query(SyncDevice).filter(SyncDevice.device_id.in_(["aq_1", "aq_4", "aq_6"])).update(
            {SyncDevice.site_id: "s-1"}, synchronize_session=False)
        db.query(SyncDevice).filter(SyncDevice.device_id == "aq_2").update(
            {SyncDevice.site_id: "s-2"}, synchronize_session=False)
        db.commit()
        db.close()

        in_grid = self.devices(V74, grid_id="gr-1").json()
        self.assertEqual([d["device_id"] for d in in_grid["devices"]], ["aq_1", "aq_4"])
        self.assertEqual(in_grid["meta"]["counts"], {"all": 2, "installed": 1, "pending": 1})
        available = self.devices(V74, state="available", grid_id="gr-1").json()
        self.assertEqual([d["device_id"] for d in available["devices"]], ["aq_6"])

        lakeshore = self.devices(V74, cohort_id="c-2").json()
        self.assertEqual([d["device_id"] for d in lakeshore["devices"]], ["aq_5"])
        both = self.devices(V74, cohort_id="c-1", grid_id="gr-1").json()
        self.assertEqual(both["meta"]["counts"]["all"], 2)
        self.assertEqual(self.devices(V74, cohort_id="nope").json()["meta"]["total"], 0)

    def test_an_organisation_sees_only_its_own_devices(self):
        body = self.devices(V74, user="manager", group="riverside").json()
        self.assertNotIn("aq_5", {d["device_id"] for d in body["devices"]})
        self.assertEqual(body["meta"]["counts"]["all"], 4)

    def test_needs_membership(self):
        self.assertEqual(self.devices(V74, user="manager", group="lakeshore").status_code, 403)
        self.assertEqual(self.devices(V74, user=None).status_code, 422)

    def test_unknown_firmware(self):
        resp = self.call("GET", f"/firmware/{uuid.uuid4()}/devices")
        self.assertEqual(resp.status_code, 404)
        self.assertEqual(self.call("GET", "/firmware/not-a-uuid/devices").status_code, 400)


class TestOtaDownloadRoute(_Case):
    def test_download_by_version_is_not_taken_by_the_id_route(self):
        # Devices download over the air from /firmware/download?...; it used to be
        # answered by GET /firmware/{firmware_id} with "Invalid firmware_id format".
        with patch.object(settings, "ORG_TOKEN", "org-secret"):
            resp = self.client.get("/api/v1/firmware/download",
                                   params={"org_token": "wrong", "file_type": "bin", "firmware_version": V74})
        self.assertEqual(resp.status_code, 403)
        self.assertEqual(resp.json()["detail"], "Invalid organization token.")


if __name__ == "__main__":
    unittest.main()
