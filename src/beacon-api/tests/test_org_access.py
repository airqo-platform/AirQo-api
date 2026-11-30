import asyncio
import base64
import json
import time
import unittest
from unittest.mock import AsyncMock, patch

import httpx
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker
from sqlalchemy.pool import StaticPool

from app.core.config import settings
from app.db.session import Base, get_db
from app.models.sync import SyncCohort, SyncCohortDevice, SyncDevice, SyncGroup, SyncGroupCohort
from app.services import org_access
from app.services.org_access import (
    OrgContext,
    devices_not_owned,
    org_manager,
    org_member,
    owned_device_select,
    resolve_org_context,
)
from app.utils.auth_header import decode_unverified_claims, extract_token
from app.utils.geo import bounding_box, haversine_distance


def _jwt(payload):
    def enc(obj):
        return base64.urlsafe_b64encode(json.dumps(obj).encode()).decode().rstrip("=")
    return f"{enc({'alg': 'HS256'})}.{enc(payload)}.signature"


def _profile(groups, first="Ada", last="Lovelace"):
    return {"_id": "user-1", "firstName": first, "lastName": last, "groups": groups}


def _group(title, gid, permissions=(), role_name="Member"):
    return {
        "_id": gid,
        "grp_title": title,
        "role": {"role_name": role_name, "role_permissions": [{"permission": p} for p in permissions]},
    }


TOKEN = _jwt({"_id": "user-1", "exp": int(time.time()) + 3600})
HEADER = f"JWT {TOKEN}"


class TestAuthHeader(unittest.TestCase):
    def test_extract_token(self):
        self.assertEqual(extract_token("JWT abc"), "abc")
        for bad in ("", "Bearer abc", "JWT ", "JWT"):
            with self.assertRaises(HTTPException) as ctx:
                extract_token(bad)
            self.assertEqual(ctx.exception.status_code, 401)

    def test_decode_unverified_claims(self):
        self.assertEqual(decode_unverified_claims(_jwt({"_id": "u"}))["_id"], "u")
        self.assertEqual(decode_unverified_claims("not-a-token"), {})
        self.assertEqual(decode_unverified_claims("a.%%%.c"), {})
        self.assertEqual(decode_unverified_claims(_jwt(["not", "a", "dict"])), {})


class TestGeo(unittest.TestCase):
    def test_haversine(self):
        self.assertAlmostEqual(haversine_distance(0.0, 0.0, 0.0, 1.0), 111.19, places=1)
        self.assertEqual(haversine_distance(0.3, 32.5, 0.3, 32.5), 0.0)

    def test_bounding_box_contains_circle(self):
        min_lat, max_lat, min_lon, max_lon = bounding_box(0.3, 32.5, 10)
        self.assertLess(min_lat, 0.3)
        self.assertGreater(max_lat, 0.3)
        self.assertAlmostEqual(max_lat - 0.3, 10 / 111.0, places=6)
        self.assertGreater(max_lon - 32.5, 0.09)
        polar = bounding_box(90.0, 0.0, 10)
        self.assertEqual(polar[3] - polar[2], 360.0)


class OrgAccessCase(unittest.TestCase):
    def setUp(self):
        org_access.clear_cache()
        self.mode = settings.ORG_ACCESS_MODE
        self.env = settings.ENVIRONMENT
        settings.ORG_ACCESS_MODE = "platform"
        self.engine = create_engine(
            "sqlite:///:memory:", connect_args={"check_same_thread": False}, poolclass=StaticPool,
        )
        tables = [SyncDevice.__table__, SyncGroup.__table__, SyncGroupCohort.__table__,
                  SyncCohort.__table__, SyncCohortDevice.__table__]
        Base.metadata.create_all(bind=self.engine, tables=tables)
        self.db = sessionmaker(bind=self.engine)()

    def tearDown(self):
        settings.ORG_ACCESS_MODE = self.mode
        settings.ENVIRONMENT = self.env
        org_access.clear_cache()
        self.db.close()
        self.engine.dispose()

    def resolve(self, group="riverside", header=HEADER):
        return asyncio.run(resolve_org_context(self.db, header, group))


class TestResolveOrgContext(OrgAccessCase):
    def test_maintainer_can_manage(self):
        profile = _profile([_group("riverside", "g-1", ["DEVICE_MAINTAIN"], "Maintainer")])
        with patch.object(org_access, "_fetch_user_profile", AsyncMock(return_value=profile)):
            ctx = self.resolve()
        self.assertEqual(ctx.group_id, "g-1")
        self.assertEqual(ctx.group_title, "riverside")
        self.assertEqual(ctx.role_name, "Maintainer")
        self.assertTrue(ctx.can_manage)
        self.assertFalse(ctx.is_system_group)
        self.assertEqual(ctx.user_name, "Ada Lovelace")
        self.assertNotIn(TOKEN, repr(ctx))

    def test_plain_member_can_only_view(self):
        profile = _profile([_group("Riverside", "g-1", ["DATA_VIEW"])])
        with patch.object(org_access, "_fetch_user_profile", AsyncMock(return_value=profile)):
            ctx = self.resolve("RIVERSIDE")
        self.assertFalse(ctx.can_manage)
        with self.assertRaises(HTTPException) as err:
            asyncio.run(org_manager(ctx))
        self.assertEqual(err.exception.status_code, 403)

    def test_group_matched_by_id_and_system_group_flag(self):
        profile = _profile([_group("airqo", "sys-1", ["SUPER_ADMIN"])])
        with patch.object(org_access, "_fetch_user_profile", AsyncMock(return_value=profile)):
            ctx = self.resolve("sys-1")
        self.assertTrue(ctx.is_system_group)
        self.assertTrue(ctx.can_manage)

    def test_non_member_is_refused_and_the_refusal_is_cached(self):
        fetch = AsyncMock(return_value=_profile([_group("lakeshore", "g-2")]))
        with patch.object(org_access, "_fetch_user_profile", fetch):
            for _ in range(2):
                with self.assertRaises(HTTPException) as err:
                    self.resolve()
                self.assertEqual(err.exception.status_code, 403)
        self.assertEqual(fetch.await_count, 1)

    def test_answers_are_cached_per_token_and_group(self):
        fetch = AsyncMock(return_value=_profile([_group("riverside", "g-1"), _group("lakeshore", "g-2")]))
        with patch.object(org_access, "_fetch_user_profile", fetch):
            self.resolve("riverside")
            self.resolve("Riverside")
            self.resolve("lakeshore")
        self.assertEqual(fetch.await_count, 2)

    def test_platform_down_fails_closed_and_is_not_cached(self):
        fetch = AsyncMock(side_effect=org_access._PlatformUnavailable("boom"))
        with patch.object(org_access, "_fetch_user_profile", fetch):
            for _ in range(2):
                with self.assertRaises(HTTPException) as err:
                    self.resolve()
                self.assertEqual(err.exception.status_code, 503)
        self.assertEqual(fetch.await_count, 2)

    def test_expired_or_unreadable_token(self):
        fetch = AsyncMock()
        with patch.object(org_access, "_fetch_user_profile", fetch):
            for header in (f"JWT {_jwt({'_id': 'u', 'exp': int(time.time()) - 5})}", "JWT garbage"):
                with self.assertRaises(HTTPException) as err:
                    self.resolve(header=header)
                self.assertEqual(err.exception.status_code, 401)
        fetch.assert_not_awaited()

    def test_empty_group_is_rejected(self):
        with self.assertRaises(HTTPException) as err:
            self.resolve(group="  ")
        self.assertEqual(err.exception.status_code, 400)

    def test_trust_mode_grants_everything_but_not_in_production(self):
        settings.ORG_ACCESS_MODE = "trust"
        self.db.add(SyncGroup(group_id="g-9", grp_title="Riverside"))
        self.db.commit()
        ctx = self.resolve("riverside")
        self.assertEqual(ctx.group_id, "g-9")
        self.assertTrue(ctx.can_manage)
        settings.ENVIRONMENT = "production"
        with patch.object(org_access, "_fetch_user_profile", AsyncMock(return_value=_profile([]))):
            with self.assertRaises(HTTPException) as err:
                self.resolve("riverside")
        self.assertEqual(err.exception.status_code, 403)


class _FakeResponse:
    def __init__(self, status_code, payload=None, bad_json=False):
        self.status_code = status_code
        self._payload = payload
        self._bad_json = bad_json

    def json(self):
        if self._bad_json:
            raise ValueError("bad json")
        return self._payload


class _FakeClient:
    def __init__(self, outcome):
        self.outcome = outcome
        self.calls = []

    async def __aenter__(self):
        return self

    async def __aexit__(self, *exc):
        return False

    async def get(self, url, headers=None):
        self.calls.append((url, headers))
        if isinstance(self.outcome, Exception):
            raise self.outcome
        return self.outcome


class TestFetchUserProfile(unittest.TestCase):
    def fetch(self, outcome):
        client = _FakeClient(outcome)
        with patch.object(org_access.httpx, "AsyncClient", lambda **kw: client):
            result = asyncio.run(org_access._fetch_user_profile("user-1", "tok"))
        return result, client

    def test_reads_users_list_and_sends_the_callers_token(self):
        result, client = self.fetch(_FakeResponse(200, {"users": [{"_id": "user-1", "groups": []}]}))
        self.assertEqual(result["_id"], "user-1")
        url, headers = client.calls[0]
        self.assertTrue(url.endswith("/users/user-1"))
        self.assertEqual(headers, {"Authorization": "JWT tok"})

    def test_reads_single_user_shape(self):
        result, _ = self.fetch(_FakeResponse(200, {"user": {"_id": "user-1"}}))
        self.assertEqual(result, {"_id": "user-1"})
        result, _ = self.fetch(_FakeResponse(200, {"success": True}))
        self.assertEqual(result, {})

    def test_rejected_tokens_become_401(self):
        for status in (401, 403, 404):
            with self.assertRaises(HTTPException) as err:
                self.fetch(_FakeResponse(status, {}))
            self.assertEqual(err.exception.status_code, 401)

    def test_platform_errors_are_unavailable(self):
        for outcome in (_FakeResponse(502, {}), _FakeResponse(200, bad_json=True),
                        httpx.ConnectError("down"), httpx.ReadTimeout("slow")):
            with self.assertRaises(org_access._PlatformUnavailable):
                self.fetch(outcome)


class TestDeviceOwnership(OrgAccessCase):
    def setUp(self):
        super().setUp()
        self.db.add_all([
            SyncGroup(group_id="g-1", grp_title="riverside"),
            SyncGroupCohort(group_id="g-1", cohort_id="c-1"),
            SyncCohort(cohort_id="c-1", name="riverside fleet"),
            SyncCohortDevice(cohort_id="c-1", device_id="d-1"),
            SyncCohortDevice(cohort_id="c-1", device_id="d-2"),
            SyncCohortDevice(cohort_id="c-x", device_id="d-9"),
        ])
        self.db.commit()

    def ctx(self, group_id="g-1", system=False):
        return OrgContext(user_id="u", group_id=group_id, group_title="t", role_name=None,
                          permissions=frozenset(), is_system_group=system, can_manage=True)

    def test_devices_not_owned(self):
        self.assertEqual(devices_not_owned(self.db, self.ctx(), ["d-1", "d-9", "d-2", "d-9", ""]), ["d-9"])
        self.assertEqual(devices_not_owned(self.db, self.ctx(), []), [])

    def test_system_group_owns_everything(self):
        self.assertIsNone(owned_device_select(self.db, self.ctx(system=True)))
        self.assertEqual(devices_not_owned(self.db, self.ctx(system=True), ["d-9"]), [])

    def test_group_without_cohorts_owns_nothing(self):
        self.assertEqual(devices_not_owned(self.db, self.ctx(group_id="g-empty"), ["d-1"]), ["d-1"])


class TestDependencies(OrgAccessCase):
    def setUp(self):
        super().setUp()
        app = FastAPI()

        @app.get("/view")
        async def view(ctx: OrgContext = Depends(org_member)):
            return {"group": ctx.group_id, "manage": ctx.can_manage}

        @app.post("/manage")
        async def manage(ctx: OrgContext = Depends(org_manager)):
            return {"ok": True}

        app.dependency_overrides[get_db] = lambda: self.db
        self.client = TestClient(app)

    def test_member_views_but_cannot_manage(self):
        profile = _profile([_group("riverside", "g-1", ["DATA_VIEW"])])
        with patch.object(org_access, "_fetch_user_profile", AsyncMock(return_value=profile)):
            ok = self.client.get("/view", params={"group": "riverside"}, headers={"Authorization": HEADER})
            refused = self.client.post("/manage", params={"group": "riverside"}, headers={"Authorization": HEADER})
        self.assertEqual(ok.status_code, 200)
        self.assertEqual(ok.json(), {"group": "g-1", "manage": False})
        self.assertEqual(refused.status_code, 403)

    def test_missing_group_or_header(self):
        self.assertEqual(self.client.get("/view", headers={"Authorization": HEADER}).status_code, 422)
        self.assertEqual(self.client.get("/view", params={"group": "riverside"}).status_code, 422)
        bad = self.client.get("/view", params={"group": "riverside"}, headers={"Authorization": "Bearer x"})
        self.assertEqual(bad.status_code, 401)


if __name__ == "__main__":
    unittest.main()
