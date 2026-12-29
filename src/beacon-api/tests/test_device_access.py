"""
Device access: devices call /device-access/... with their number and read key
(X-Device-Number, X-Device-Key) instead of a person's sign-in. They learn the
firmware Beacon assigned to them, download it, and report the version they run.
Wrong keys are rate-limited per device number and per address. Sending data has
its own tests (test_device_data.py).
"""
import unittest
import uuid
from types import SimpleNamespace
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.v1 import device_access
from app.core.config import settings
from app.db.session import Base, get_db
from app.models.firmware import Firmware, FirmwareType
from app.models.sync import SyncDevice
from app.services import device_service
from main import app
from tests.collocation_fixtures import add_device


@compiles(JSONB, "sqlite")
def compile_jsonb_sqlite(type_, compiler, **kw):
    return "JSON"


V1, V2 = "esp32-ota-sample-1", "esp32-ota-sample-2"
KEY_A, KEY_B, KEY_C = "AAAAAAAAAAAAAAA1", "BBBBBBBBBBBBBBB2", "CCCCCCCCCCCCCCC3"
FILE = bytes(range(256)) * 8  # 2048 bytes


class FakeBucket:
    """Stands in for the storage bucket: every path holds FILE. Records each read.

    As in google-cloud-storage, download_as_bytes includes the end byte.
    """

    def __init__(self):
        self.reads = []

    def blob(self, path):
        def download_as_bytes(start=None, end=None):
            self.reads.append((start, end))
            return FILE[start or 0:len(FILE) if end is None else end + 1]

        return SimpleNamespace(name=path, size=len(FILE), reload=lambda: None, download_as_bytes=download_as_bytes)


class DeviceAccessTest(unittest.TestCase):
    def setUp(self):
        device_access.reset_failures()
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        db = self.Session()
        # aq_a runs V1 and is assigned V2; aq_b has nothing assigned; aq_c shares aq_a's
        # number on another network; aq_d has no read key.
        add_device(db, "aq_a", device_number=1001, readKey=KEY_A, current_firmware=V1, target_firmware=V2)
        add_device(db, "aq_b", device_number=1002, readKey=KEY_B, current_firmware=V1)
        add_device(db, "aq_c", device_number=1001, readKey=KEY_C, network="partner", target_firmware=V1)
        add_device(db, "aq_d", device_number=1004, readKey=None, target_firmware=V2)
        for version in (V1, V2):
            db.add(Firmware(id=uuid.uuid4(), firmware_version=version, firmware_string=f"firmware/{version}.bin",
                            firmware_type=FirmwareType.beta, crc32="0a1b2c3d", firmware_bin_size=len(FILE)))
        db.commit()
        db.close()

        def override_get_db():
            session = self.Session()
            try:
                yield session
            finally:
                session.close()

        app.dependency_overrides[get_db] = override_get_db
        self.bucket = FakeBucket()
        client = SimpleNamespace(bucket=lambda name: self.bucket)
        for target, value in (("storage.Client", lambda credentials: client), ("load_gcp_credentials", object)):
            patcher = patch(f"app.crud.crud_firmware.{target}", value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = TestClient(app)

    def tearDown(self):
        app.dependency_overrides.pop(get_db, None)
        device_access.reset_failures()
        self.engine.dispose()

    def get(self, path, number=None, key=None, **kw):
        headers = kw.pop("headers", {})
        if number is not None:
            headers["X-Device-Number"] = str(number)
        if key is not None:
            headers["X-Device-Key"] = key
        return self.client.get(path, headers=headers, **kw)

    def report(self, version, number=1001, key=KEY_A, **body):
        return self.client.post("/device-access/firmware", json={"firmware_version": version, **body},
                                headers={"X-Device-Number": str(number), "X-Device-Key": key})

    def saved(self, device_id="aq_a"):
        """What Beacon has on record: the version running now, the one before, and the assigned one."""
        with self.Session() as db:
            device = db.get(SyncDevice, device_id)
            return device.current_firmware, device.previous_firmware, device.target_firmware

    def devices_in_state(self, state, version=V2):
        with self.Session() as db:
            return [d["device_id"] for d in device_service.list_firmware_devices(db, version, state=state)["devices"]]

    # --- who gets in -------------------------------------------------------

    def test_a_device_without_its_key_is_turned_away(self):
        self.assertEqual(self.get("/device-access/firmware").status_code, 401)
        self.assertEqual(self.get("/device-access/firmware", number=1001).status_code, 401)
        self.assertEqual(self.get("/device-access/firmware", key=KEY_A).status_code, 401)

    def test_a_wrong_key_and_an_unknown_device_get_the_same_answer(self):
        wrong = self.get("/device-access/firmware", number=1001, key=KEY_B)
        unknown = self.get("/device-access/firmware", number=9999, key=KEY_A)
        self.assertEqual(wrong.status_code, 401)
        self.assertEqual(unknown.status_code, 401)
        self.assertEqual(wrong.json(), unknown.json())

    def test_a_device_with_no_read_key_cannot_get_in(self):
        self.assertEqual(self.get("/device-access/firmware", number=1004, key="").status_code, 401)
        self.assertEqual(self.get("/device-access/firmware", number=1004, key="None").status_code, 401)

    def test_numbers_no_device_can_have_are_turned_away_before_the_database(self):
        for number in (2**31, "9" * 40, -1, 0, "abc", "1e3"):
            with patch("sqlalchemy.orm.Session.query", side_effect=AssertionError("queried")):
                response = self.get("/device-access/firmware", number=number, key=KEY_A)
            self.assertEqual(response.status_code, 401, number)

    def test_two_devices_sharing_a_number_each_get_their_own_answer(self):
        a = self.get("/device-access/firmware", number=1001, key=KEY_A).json()
        c = self.get("/device-access/firmware", number=1001, key=KEY_C).json()
        self.assertEqual(a["target_firmware"], V2)
        self.assertEqual(c["target_firmware"], V1)

    def test_every_device_access_route_needs_the_key(self):
        paths = sorted({
            (route.path, method)
            for route in app.routes
            if "/device-access" in getattr(route, "path", "")
            for method in getattr(route, "methods", ())
        })
        self.assertTrue(paths)
        for path, method in paths:
            response = self.client.request(method, path)
            self.assertEqual(response.status_code, 401, f"{method} {path} answered without a key")

    def test_the_gateway_path_works_too(self):
        response = self.get("/api/v1/device-access/firmware", number=1001, key=KEY_A)
        self.assertEqual(response.status_code, 200)

    # --- what it learns ------------------------------------------------------

    def test_a_device_learns_its_assigned_firmware(self):
        body = self.get("/device-access/firmware", number=1001, key=KEY_A).json()
        self.assertEqual(body["device_number"], 1001)
        self.assertEqual(body["current_firmware"], V1)
        self.assertEqual(body["target_firmware"], V2)
        self.assertEqual(body["firmware_bin_size"], len(FILE))
        self.assertEqual(body["crc32"], "0a1b2c3d")
        self.assertTrue(body["has_bin"])
        self.assertFalse(body["has_hex"])
        self.assertTrue(body["firmware_id"])

    def test_a_device_with_nothing_assigned_is_told_so(self):
        body = self.get("/device-access/firmware", number=1002, key=KEY_B).json()
        self.assertIsNone(body["target_firmware"])
        self.assertIsNone(body["firmware_id"])

    # --- downloading ---------------------------------------------------------

    def test_a_device_downloads_its_assigned_firmware(self):
        response = self.get("/device-access/firmware/download", number=1001, key=KEY_A,
                            params={"firmware_version": V2})
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.content, FILE)
        self.assertEqual(self.bucket.reads, [(None, None)])

    def test_a_device_can_download_in_parts(self):
        parts = []
        for start in range(0, len(FILE), 512):
            response = self.get("/device-access/firmware/download", number=1001, key=KEY_A,
                                headers={"Range": f"bytes={start}-{start + 511}"})
            self.assertEqual(response.status_code, 206)
            self.assertEqual(response.headers["content-range"], f"bytes {start}-{start + 511}/{len(FILE)}")
            self.assertEqual(len(response.content), 512)
            parts.append(response.content)
        self.assertEqual(b"".join(parts), FILE)
        # Only the parts were read from storage, never the whole file as well.
        self.assertEqual(self.bucket.reads, [(0, 511), (512, 1023), (1024, 1535), (1536, 2047)])

    def test_the_other_firmware_downloads_send_exact_parts_too(self):
        firmware_id = self.get("/device-access/firmware", number=1001, key=KEY_A).json()["firmware_id"]
        token = {"org_token": "test", "file_type": "bin"}
        with patch.object(settings, "ORG_TOKEN", "test"):
            for path, params in (
                (f"/firmware/{firmware_id}/download/bin", {}),
                ("/firmware/download", {**token, "firmware_version": V2}),
                ("/firmware/download", {**token, "firmware_id": firmware_id}),
            ):
                for asked, start, end in (("0-1023", 0, 1023), ("1024-", 1024, 2047), ("-100", 1948, 2047)):
                    self.bucket.reads.clear()
                    response = self.get(path, params=params, headers={"Range": f"bytes={asked}"})
                    self.assertEqual(response.status_code, 206, path)
                    self.assertEqual(response.content, FILE[start:end + 1], path)
                    self.assertEqual(response.headers["content-range"], f"bytes {start}-{end}/{len(FILE)}")
                    self.assertEqual(self.bucket.reads, [(start, end)], path)
                self.assertEqual(self.get(path, params=params).content, FILE, path)

    def test_a_part_outside_the_file_is_refused_without_reading_it(self):
        response = self.get("/device-access/firmware/download", number=1001, key=KEY_A,
                            headers={"Range": "bytes=4096-5000"})
        self.assertEqual(response.status_code, 416)
        self.assertEqual(self.bucket.reads, [])

    def test_a_device_with_nothing_assigned_has_nothing_to_download(self):
        response = self.get("/device-access/firmware/download", number=1002, key=KEY_B)
        self.assertEqual(response.status_code, 404)

    def test_a_device_told_an_older_assignment_is_asked_to_check_again(self):
        response = self.get("/device-access/firmware/download", number=1001, key=KEY_A,
                            params={"firmware_version": V1})
        self.assertEqual(response.status_code, 409)
        self.assertIn(V2, response.json()["detail"])

    # --- reporting the version it runs --------------------------------------

    def test_a_device_reports_the_version_it_installed(self):
        self.assertEqual(self.devices_in_state("pending"), ["aq_a", "aq_d"])
        response = self.report(V2)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(self.saved(), (V2, V1, V2))
        self.assertEqual(self.devices_in_state("installed"), ["aq_a"])
        self.assertEqual(self.devices_in_state("pending"), ["aq_d"])

    def test_the_answer_is_the_one_a_check_gives(self):
        body = self.report(V1).json()
        self.assertEqual(body["current_firmware"], V1)
        self.assertEqual(body["target_firmware"], V2)
        self.assertEqual(body, self.get("/device-access/firmware", number=1001, key=KEY_A).json())

    def test_reporting_the_same_version_again_keeps_the_one_before(self):
        for _ in range(3):
            self.assertEqual(self.report(V2).status_code, 200)
        self.assertEqual(self.saved(), (V2, V1, V2))

    def test_a_rolled_back_update_is_waiting_again(self):
        self.report(V2)
        self.report(V1)
        self.assertEqual(self.saved(), (V1, V2, V2))
        self.assertIn("aq_a", self.devices_in_state("pending"))

    def test_a_first_report_has_no_version_before_it(self):
        self.assertEqual(self.report(V1, key=KEY_C).status_code, 200)
        self.assertEqual(self.saved("aq_c"), (V1, None, V1))
        # aq_a has the same number on another network
        self.assertEqual(self.saved("aq_a"), (V1, None, V2))

    def test_a_version_beacon_does_not_have_is_saved_too(self):
        body = self.report("  flashed-by-hand 1  ").json()
        self.assertEqual(body["current_firmware"], "flashed-by-hand 1")
        self.assertEqual(body["target_firmware"], V2)

    def test_a_report_that_makes_no_sense_changes_nothing(self):
        for version in ("", "   ", "x" * 101, "a\nb", "a\x00b", None, 2, ["a"]):
            self.assertEqual(self.report(version).status_code, 422, repr(version))
        self.assertEqual(self.report(V2, target_firmware=V1).status_code, 422)
        headers = {"X-Device-Number": "1001", "X-Device-Key": KEY_A}
        for content in (b"", b"{}", b"not json", b'"a"'):
            response = self.client.post("/device-access/firmware", content=content, headers=headers)
            self.assertEqual(response.status_code, 422, content)
        huge = b" " * (device_access.MAX_DATA_BYTES + 1)
        self.assertEqual(self.client.post("/device-access/firmware", content=huge, headers=headers).status_code, 413)
        self.assertEqual(self.saved(), (V1, None, V2))

    def test_a_report_with_a_wrong_key_changes_nothing(self):
        self.assertEqual(self.report(V2, key="guess").status_code, 401)
        self.assertEqual(self.saved(), (V1, None, V2))

    # --- guessing -----------------------------------------------------------

    def test_repeated_wrong_keys_for_a_device_are_blocked_for_a_while(self):
        for _ in range(device_access.MAX_FAILURES):
            self.assertEqual(self.get("/device-access/firmware", number=1001, key="guess").status_code, 401)
        blocked = self.get("/device-access/firmware", number=1001, key=KEY_A)
        self.assertEqual(blocked.status_code, 429)
        self.assertIn("Retry-After", blocked.headers)
        # Another device behind the same address is not locked out by its neighbour.
        self.assertEqual(self.get("/device-access/firmware", number=1002, key=KEY_B).status_code, 200)

    def test_writing_the_number_differently_does_not_give_more_guesses(self):
        spellings = ["1001", "01001", " 1001", "+1001", "1_001"]
        for n in range(device_access.MAX_FAILURES):
            number = spellings[n % len(spellings)]
            self.assertEqual(self.get("/device-access/firmware", number=number, key="guess").status_code, 401)
        for number in (*spellings, "0001001"):
            self.assertEqual(self.get("/device-access/firmware", number=number, key=KEY_A).status_code, 429, number)

    def test_an_address_guessing_many_numbers_is_blocked(self):
        with patch.object(device_access, "MAX_ADDRESS_FAILURES", 5):
            for n in range(5):
                self.get("/device-access/firmware", number=2000 + n, key="guess")
            self.assertEqual(self.get("/device-access/firmware", number=1002, key=KEY_B).status_code, 429)

    def test_failures_are_counted_per_caller_address(self):
        for _ in range(device_access.MAX_FAILURES):
            self.get("/device-access/firmware", number=1001, key="guess", headers={"X-Real-IP": "10.0.0.1"})
        other = self.get("/device-access/firmware", number=1001, key=KEY_A, headers={"X-Real-IP": "10.0.0.2"})
        self.assertEqual(other.status_code, 200)

    def test_only_recent_failures_are_remembered(self):
        self.get("/device-access/firmware", number=1001, key=KEY_A)
        self.assertEqual(len(device_access._failures), 0)
        with patch.object(device_access, "MAX_TRACKED", 2), \
                patch.object(device_access.time, "monotonic", return_value=1000.0) as clock:
            self.get("/device-access/firmware", number=1001, key="guess", headers={"X-Real-IP": "10.0.0.1"})
            self.get("/device-access/firmware", number=1001, key="guess", headers={"X-Real-IP": "10.0.0.2"})
            self.assertEqual(len(device_access._failures), 4)
            clock.return_value += device_access.FAILURE_WINDOW_S + 1
            self.get("/device-access/firmware", number=1001, key="guess", headers={"X-Real-IP": "10.0.0.3"})
            self.assertEqual(sorted(device_access._failures), ["10.0.0.3", "10.0.0.3|1001"])


if __name__ == "__main__":
    unittest.main()
