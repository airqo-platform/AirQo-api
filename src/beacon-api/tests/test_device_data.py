"""
POST /device-access/data: a device sends its readings, metadata and config with
its own number and key. Readings land beside the ones synced from ThingSpeak, and
the nightly sync keeps them in the averages.
"""
import asyncio
import unittest
import uuid
from datetime import datetime, timedelta, timezone
from unittest.mock import AsyncMock, patch

from fastapi.testclient import TestClient
from sqlalchemy import create_engine, event
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.ext.compiler import compiles
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.api.v1 import device_access
from app.crud import crud_device_data
from app.db.session import Base, get_db
from app.models.device_data import SyncDailyDeviceData, SyncHourlyDeviceData, SyncRawDeviceData
from app.models.sync import SyncConfigValues, SyncMetadataValues
from app.services import device_ingest_service
from app.services import external_sync_service as ext
from app.services import thingspeak_sync_service as ts
from main import app
from tests.collocation_fixtures import add_device


@compiles(JSONB, "sqlite")
def compile_jsonb_sqlite(type_, compiler, **kw):
    return "JSON"


KEY_A, KEY_B = "AAAAAAAAAAAAAAA1", "BBBBBBBBBBBBBBB2"
PATH = "/device-access/data"


def _upsert(model, *keys):
    """Stands in for the Postgres upserts, which SQLite can't run: replace the row with the same keys."""
    def upsert(db, records, batch_size=2000):
        columns = {c.name for c in model.__table__.columns}
        for record in records:
            values = {k: v for k, v in record.items() if k in columns}
            if isinstance(values.get("created_at_ts"), str):   # as ThingSpeak sends it
                values["created_at_ts"] = ext.parse_record_time(values["created_at_ts"])
            row = db.query(model).filter_by(**{k: values[k] for k in keys}).one_or_none()
            if row is None:
                row = model(id=uuid.uuid4())
                db.add(row)
            for column in columns - {"id", "synced_at"}:
                setattr(row, column, values.get(column))
        db.commit()
        return len(records)
    return upsert


class DeviceDataTest(unittest.TestCase):
    def setUp(self):
        device_access.reset_failures()
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool,
        )

        @event.listens_for(self.engine, "connect")
        def add_functions(connection, _):
            connection.create_function("gen_random_uuid", 0, lambda: uuid.uuid4().hex)

        Base.metadata.create_all(self.engine)
        self.Session = sessionmaker(bind=self.engine)
        self.db = self.Session()
        # aq_p shares aq_a's number on another network
        add_device(self.db, "aq_a", device_number=1001, readKey=KEY_A)
        add_device(self.db, "aq_p", device_number=1001, readKey=KEY_B, network="partner")
        self.db.commit()

        def override_get_db():
            session = self.Session()
            try:
                yield session
            finally:
                session.close()

        app.dependency_overrides[get_db] = override_get_db
        for target, attr, value in (
            (device_ingest_service, "SessionLocal", self.Session),
            (ts, "SessionLocal", self.Session),
            (crud_device_data, "upsert_raw_data", _upsert(SyncRawDeviceData, "channel_id", "entry_id")),
            (crud_device_data, "upsert_hourly_data", _upsert(SyncHourlyDeviceData, "channel_id", "hour_start")),
            (crud_device_data, "upsert_daily_data", _upsert(SyncDailyDeviceData, "channel_id", "data_date")),
        ):
            patcher = patch.object(target, attr, value)
            patcher.start()
            self.addCleanup(patcher.stop)
        self.client = TestClient(app)

    def tearDown(self):
        app.dependency_overrides.pop(get_db, None)
        device_access.reset_failures()
        self.db.close()
        self.engine.dispose()

    def post(self, body=None, number=1001, key=KEY_A, **kw):
        if body is not None:
            kw["json"] = body
        return self.client.post(PATH, headers={"X-Device-Number": str(number), "X-Device-Key": key}, **kw)

    def rows(self, model):
        self.db.expire_all()
        return self.db.query(model).all()

    # --- what is saved -----------------------------------------------------

    def test_one_request_saves_readings_metadata_and_config(self):
        response = self.post({
            "field_data": {"field1": 21.4, "field20": 7},
            "metadata": {"metadata1": "v5.2", "metadata15": "last"},
            "config_data": {"config1": 120, "config3": True, "config10": "x"},
        })
        self.assertEqual(response.status_code, 201, response.text)
        self.assertEqual(response.json()["saved"], {"field_data": 2, "metadata": 2, "config_data": 3})

        reading, = self.rows(SyncRawDeviceData)
        self.assertEqual((reading.channel_id, reading.device_id), ("1001", "aq_a"))
        self.assertEqual((reading.field1, reading.field2, reading.field20), (21.4, None, 7.0))
        metadata, = self.rows(SyncMetadataValues)
        self.assertEqual((metadata.device_id, metadata.metadata1, metadata.metadata15), ("aq_a", "v5.2", "last"))
        config, = self.rows(SyncConfigValues)
        self.assertEqual((config.config1, config.config3, config.config10), ("120", "true", "x"))
        self.assertEqual(reading.created_at_ts, metadata.created_at)

    def test_each_group_can_be_sent_alone(self):
        for body, model in (
            ({"field_data": {"field1": 1}}, SyncRawDeviceData),
            ({"metadata": {"metadata1": "a"}}, SyncMetadataValues),
            ({"config_data": {"config1": "a"}}, SyncConfigValues),
        ):
            self.assertEqual(self.post(body).status_code, 201, body)
            self.assertEqual(len(self.rows(model)), 1, body)
        self.assertEqual(len(self.rows(SyncRawDeviceData)), 1)

    def test_the_key_decides_which_device_the_data_belongs_to(self):
        self.post({"field_data": {"field1": 1}, "metadata": {"metadata1": "a"}}, key=KEY_B)
        reading, = self.rows(SyncRawDeviceData)
        # Another maker's device is stored under its own id, not under the shared number
        self.assertEqual((reading.channel_id, reading.device_id), ("aq_p", "aq_p"))
        self.assertEqual(self.rows(SyncMetadataValues)[0].device_id, "aq_p")

    def test_the_devices_own_time_is_used_when_it_sends_one(self):
        at = datetime.now(timezone.utc).replace(microsecond=0) - timedelta(days=2)
        for sent in (at.isoformat(), at.strftime("%Y-%m-%dT%H:%M:%SZ"), at.strftime("%Y-%m-%dT%H:%M:%S"),
                     int(at.timestamp()), (at + timedelta(hours=3)).strftime("%Y-%m-%dT%H:%M:%S+03:00")):
            self.assertEqual(self.post({"created_at": sent, "field_data": {"field1": 1}}).status_code, 201, sent)
        # Five ways of writing one moment: the same reading each time, never a second one
        reading, = self.rows(SyncRawDeviceData)
        self.assertEqual(ext._as_utc(reading.created_at_ts), at)
        self.assertEqual(reading.entry_id, int(at.timestamp()))

    def test_field8_can_be_the_list_devices_send_to_thingspeak(self):
        response = self.post({"field_data": {"field1": 5, "field8": "0.31,32.58,,1.2"}})
        self.assertEqual(response.json()["saved"]["field_data"], 4)
        reading, = self.rows(SyncRawDeviceData)
        self.assertEqual((reading.field8, reading.field9, reading.field10, reading.field11), (0.31, 32.58, None, 1.2))
        # As many values as the ThingSpeak sync keeps
        self.post({"field_data": {"field8": ",".join(str(n) for n in range(8, 25))}})
        self.assertEqual(self.rows(SyncRawDeviceData)[-1].field20, 20.0)

    def test_a_broken_sensor_does_not_cost_the_other_readings(self):
        response = self.post({"field_data": {"field1": "nan", "field2": "", "field3": None, "field4": "12.5"}})
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["saved"]["field_data"], 1)
        reading, = self.rows(SyncRawDeviceData)
        self.assertEqual((reading.field1, reading.field2, reading.field3, reading.field4), (None, None, None, 12.5))

    # --- what is refused ---------------------------------------------------

    def test_a_mistake_is_refused_and_nothing_is_saved(self):
        now = datetime.now(timezone.utc)
        good = {"field_data": {"field1": 1}, "metadata": {"metadata1": "a"}, "config_data": {"config1": "a"}}
        for change in (
            {"field_data": {"field21": 1}},
            {"field_data": {"pm2_5": 1}},
            {"field_data": {"field8": "1,2", "field9": 3}},
            {"field_data": [1]},
            {"metadata": {"metadata16": "a"}},
            {"metadata": {"metadata1": "x" * 101}},
            {"metadata": {"metadata1": "a\x00b"}},
            {"metadata": {"metadata1": {"nested": 1}}},
            {"config_data": {"config11": "a"}},
            {"firmware": {"current_firmware": "a"}},
            {"created_at": "yesterday"},
            {"created_at": 0},
            {"created_at": (now + timedelta(hours=1)).isoformat()},
            {"created_at": (now - timedelta(days=15)).isoformat()},
        ):
            response = self.post({**good, **change})
            self.assertEqual(response.status_code, 422, change)
            self.assertTrue(response.json()["detail"][0]["msg"], change)
        for body in ({}, {"field_data": {}}, {"created_at": now.isoformat()}):
            self.assertEqual(self.post(body).status_code, 422, body)
        self.assertEqual(self.post(content=b"{not json").status_code, 422)
        self.assertEqual(self.post(content=b"").status_code, 422)
        for model in (SyncRawDeviceData, SyncMetadataValues, SyncConfigValues):
            self.assertEqual(self.rows(model), [])

    def test_metadata_and_config_are_not_kept_when_the_reading_fails_to_save(self):
        client = TestClient(app, raise_server_exceptions=False)
        with patch.object(crud_device_data, "upsert_raw_data", side_effect=RuntimeError("database down")):
            response = client.post(PATH, headers={"X-Device-Number": "1001", "X-Device-Key": KEY_A}, json={
                "field_data": {"field1": 1}, "metadata": {"metadata1": "a"}, "config_data": {"config1": "a"},
            })
        self.assertEqual(response.status_code, 500)
        self.assertEqual(self.rows(SyncMetadataValues) + self.rows(SyncConfigValues), [])

    def test_a_wrong_key_saves_nothing(self):
        self.assertEqual(self.post({"field_data": {"field1": 1}}, key="guess").status_code, 401)
        self.assertEqual(self.post({"field_data": {"field1": 1}}, number=9999).status_code, 401)
        self.assertEqual(self.rows(SyncRawDeviceData), [])

    def test_the_body_is_only_read_for_a_known_device_and_only_so_much_of_it(self):
        big = b" " * (device_access.MAX_DATA_BYTES + 1)
        with patch.object(device_access.Request, "stream", side_effect=AssertionError("body read")):
            self.assertEqual(self.post(content=big, key="guess").status_code, 401)
        self.assertEqual(self.post(content=big).status_code, 413)

    def test_the_largest_valid_body_fits(self):
        text = "\u00e9" * 100
        response = self.post({
            "field_data": {f"field{i}": -123456.789012345 for i in range(1, 21)},
            "metadata": {f"metadata{i}": text for i in range(1, 16)},
            "config_data": {f"config{i}": text for i in range(1, 11)},
        })
        self.assertEqual(response.status_code, 201)
        self.assertEqual(response.json()["saved"], {"field_data": 20, "metadata": 15, "config_data": 10})

    # --- averages ----------------------------------------------------------

    def day(self, days_ago=0):
        self.db.expire_all()
        day = (datetime.now(timezone.utc) - timedelta(days=days_ago)).date()
        return self.db.query(SyncDailyDeviceData).filter_by(channel_id="1001", data_date=day).one_or_none()

    def noon(self, days_ago, minute=0):
        return (datetime.now(timezone.utc) - timedelta(days=days_ago)).replace(
            hour=12, minute=minute, second=0, microsecond=0)

    def sync(self, feeds, **extra):
        fetch = AsyncMock(return_value=[{"channel_id": "1001", "feeds": feeds, **extra}])
        with patch.object(ts, "fetch_thingspeak_data_bulk", fetch):
            return asyncio.run(ts.sync_device_data(days=3))

    def feed(self, entry_id, at, field1):
        return {"entry_id": entry_id, "created_at": at.strftime("%Y-%m-%dT%H:%M:%SZ"), "field1": str(field1)}

    def test_averages_include_a_reading_as_soon_as_it_arrives(self):
        for minute, value in ((0, 10), (5, 20)):
            self.post({"created_at": self.noon(1, minute).isoformat(), "field_data": {"field1": value}})
        self.assertEqual((self.day(1).field1_avg, self.day(1).record_count), (15.0, 2))
        hour, = self.rows(SyncHourlyDeviceData)
        self.assertEqual(hour.field1_avg, 15.0)
        # Left open so the nightly sync still looks for the day's other readings
        self.assertFalse(self.day(1).complete)

    def test_a_reading_is_kept_when_its_averages_cannot_be_rebuilt(self):
        with patch.object(ext, "recompute_aggregates_from_db", side_effect=RuntimeError("down")):
            self.assertEqual(self.post({"field_data": {"field1": 1}}).status_code, 201)
        self.assertEqual(len(self.rows(SyncRawDeviceData)), 1)

    def test_the_nightly_sync_averages_both_kinds_of_reading(self):
        self.post({"created_at": self.noon(1).isoformat(), "field_data": {"field1": 10}})
        self.sync([self.feed(501, self.noon(1, 5), 20), self.feed(400, self.noon(2), 7)])
        self.assertEqual((self.day(1).field1_avg, self.day(1).record_count, self.day(1).complete), (15.0, 2, True))
        # A day with ThingSpeak readings only is averaged and completed as before
        self.assertEqual((self.day(2).field1_avg, self.day(2).complete), (7.0, True))

    def test_the_nightly_sync_completes_days_that_never_reached_thingspeak(self):
        self.post({"created_at": self.noon(1).isoformat(), "field_data": {"field1": 10}})
        self.sync([])
        self.assertEqual((self.day(1).field1_avg, self.day(1).complete), (10.0, True))

    def test_a_day_stays_open_when_thingspeak_could_not_be_read(self):
        self.post({"created_at": self.noon(1).isoformat(), "field_data": {"field1": 10}})
        self.sync([], failed=True)
        self.assertEqual((self.day(1).field1_avg, self.day(1).complete), (10.0, False))

    def test_devices_that_only_use_thingspeak_are_synced_as_before(self):
        with patch.object(ts, "_aggregate_with_direct_readings", side_effect=AssertionError("not for these")):
            self.sync([self.feed(501, self.noon(1), 20)])
        self.assertEqual((self.day(1).field1_avg, self.day(1).complete), (20.0, True))


if __name__ == "__main__":
    unittest.main()
