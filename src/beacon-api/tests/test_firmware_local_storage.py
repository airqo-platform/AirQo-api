"""Firmware upload and device download with FIRMWARE_LOCAL_DIR, and byte ranges."""
import os

os.environ.setdefault("SECRET_KEY", "test-only")

import tempfile
import unittest
import zlib
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import settings
from app.db.session import Base, get_db
from app.utils import firmware_storage
from main import app


@compiles(JSONB, "sqlite")
def compile_jsonb_sqlite(type_, compiler, **kw):
    return "JSON"


IMAGE = bytes(range(256)) * 40 + b"tail"  # 10,244 bytes


class TestLocalFirmwareStorage(unittest.TestCase):
    def setUp(self):
        self.folder = tempfile.TemporaryDirectory()
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool,
        )
        Base.metadata.create_all(self.engine)
        Session = sessionmaker(bind=self.engine)

        def override_get_db():
            session = Session()
            try:
                yield session
            finally:
                session.close()

        app.dependency_overrides[get_db] = override_get_db
        self.patches = [
            patch.object(settings, "FIRMWARE_LOCAL_DIR", self.folder.name),
            patch.object(settings, "ENVIRONMENT", "development"),
            patch.object(settings, "ORG_TOKEN", "org-secret"),
            # The folder must be enough: no cloud credentials are looked up
            patch.object(firmware_storage, "load_gcp_credentials", side_effect=AssertionError("cloud used")),
        ]
        for p in self.patches:
            p.start()
        self.client = TestClient(app)

    def tearDown(self):
        for p in reversed(self.patches):
            p.stop()
        app.dependency_overrides.pop(get_db, None)
        self.engine.dispose()
        self.folder.cleanup()

    def upload(self, version="ota-test-2", data=IMAGE, name="image.bin", firmware_type="beta"):
        return self.client.post(
            "/api/v1/firmware/upload",
            data={"firmware_version": version, "firmware_type": firmware_type},
            files={"firmware_file": (name, data, "application/octet-stream")},
        )

    def download(self, headers=None, **params):
        query = {"org_token": "org-secret", "file_type": "bin", "firmware_version": "ota-test-2", **params}
        return self.client.get("/api/v1/firmware/download", params=query, headers=headers or {})

    def test_upload_keeps_the_file_in_the_folder_with_its_checksum(self):
        resp = self.upload()
        self.assertEqual(resp.status_code, 200, resp.text)
        record = resp.json()
        self.assertEqual(record["crc32"], format(zlib.crc32(IMAGE) & 0xFFFFFFFF, "08x"))
        self.assertEqual(record["firmware_bin_size"], len(IMAGE))
        self.assertEqual((Path(self.folder.name) / "firmware/firmware_file_bin/ota-test-2.bin").read_bytes(), IMAGE)

        latest = self.client.get("/api/v1/firmware/latest", params={"firmware_type": "beta"}).json()
        self.assertEqual(latest["firmware_version"], "ota-test-2")

    def test_a_device_downloads_the_whole_image(self):
        self.upload()
        resp = self.download()
        self.assertEqual(resp.status_code, 200)
        self.assertEqual(resp.content, IMAGE)
        self.assertEqual(resp.headers["content-length"], str(len(IMAGE)))

    def test_byte_ranges_return_exactly_the_bytes_asked_for(self):
        self.upload()
        first = self.download(headers={"Range": "bytes=0-1023"})
        self.assertEqual(first.status_code, 206)
        self.assertEqual(first.content, IMAGE[:1024])
        self.assertEqual(first.headers["content-range"], f"bytes 0-1023/{len(IMAGE)}")
        self.assertEqual(first.headers["content-length"], "1024")

        last = self.download(headers={"Range": "bytes=10240-"})
        self.assertEqual(last.content, b"tail")

        # Chunks put back together are the image, as a device downloading in pieces would do
        chunks, start = [], 0
        while start < len(IMAGE):
            end = min(start + 999, len(IMAGE) - 1)
            chunks.append(self.download(headers={"Range": f"bytes={start}-{end}"}).content)
            start = end + 1
        self.assertEqual(b"".join(chunks), IMAGE)

    def test_a_wrong_token_or_missing_version_downloads_nothing(self):
        self.upload()
        self.assertEqual(self.download(org_token="wrong").status_code, 403)
        self.assertEqual(self.download(firmware_version="nope").status_code, 404)

    def test_a_version_cannot_write_outside_the_folder(self):
        resp = self.upload(version="../../../escape")
        self.assertEqual(resp.status_code, 400, resp.text)
        self.assertFalse(any(Path(self.folder.name).parent.glob("escape*")))

    def test_uploading_a_version_twice_is_refused(self):
        self.upload()
        resp = self.upload()
        self.assertEqual(resp.status_code, 400)
        self.assertIn("already exists", resp.json()["detail"])

    def test_production_ignores_the_folder(self):
        with patch.object(settings, "ENVIRONMENT", "production"):
            self.assertIsNone(firmware_storage.local_firmware_dir())


if __name__ == "__main__":
    unittest.main()
