"""Organisation access for endpoints that act on one organisation's data.

beacon-api does not verify JWT signatures itself, and most endpoints trust a
``group=`` query parameter. Endpoints that let a client organisation create
and change its own data (collocation sessions) need more than that, so this
module confirms membership by asking the platform with the caller's own
token: the platform verifies the token, and its answer lists the caller's
organisations and role permissions.

Answers are cached briefly per token and organisation, so a revoked
membership takes up to ``ORG_ACCESS_CACHE_SECONDS`` to take effect. When the
platform cannot be reached, access is refused (503) rather than assumed.
"""
import hashlib
import logging
import threading
import time
from dataclasses import dataclass, field
from typing import Any, Dict, FrozenSet, List, Optional, Tuple

import httpx
from cachetools import TTLCache
from fastapi import Depends, Header, HTTPException, Query
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from app.core.config import settings
from app.db.session import get_db
from app.models.sync import SyncCohortDevice, SyncGroup, SyncGroupCohort
from app.services.group_filter import SUPERGROUP_TITLES
from app.utils.auth_header import decode_unverified_claims, extract_token

logger = logging.getLogger(__name__)

# Permissions that let a member manage the organisation's collocation
# sessions. Keep in sync with ADMIN_PERMISSIONS in the Beacon frontend
# (src/beacon/lib/group-context.tsx); DEVICE_MAINTAIN is the device-level one.
MANAGE_PERMISSIONS: FrozenSet[str] = frozenset({
    "SUPER_ADMIN", "SYSTEM_ADMIN", "ADMIN_FULL_ACCESS", "GROUP_MANAGEMENT",
    "USER_MANAGEMENT", "ROLE_CREATE", "ROLE_EDIT", "ROLE_DELETE",
    "ROLE_ASSIGNMENT", "DEVICE_MAINTAIN", "DEVICE_RECALL", "DEVICE_DELETE",
    "ORG_CREATE", "ORG_UPDATE", "ORG_DELETE", "ORG_APPROVE",
})

PLATFORM_TIMEOUT_SECONDS = 10.0
DENIAL_CACHE_SECONDS = 30


@dataclass(frozen=True)
class OrgContext:
    user_id: str
    group_id: str
    group_title: str
    role_name: Optional[str]
    permissions: FrozenSet[str]
    is_system_group: bool
    can_manage: bool
    user_name: Optional[str] = None
    token: str = field(default="", repr=False, compare=False)


class _PlatformUnavailable(Exception):
    pass


# key -> (expires_at_monotonic, OrgContext | HTTPException)
_cache: "TTLCache[Tuple[str, str], Tuple[float, Any]]" = TTLCache(maxsize=4096, ttl=max(1, settings.ORG_ACCESS_CACHE_SECONDS))
_cache_lock = threading.Lock()


def clear_cache() -> None:
    with _cache_lock:
        _cache.clear()


def _mode() -> str:
    mode = (settings.ORG_ACCESS_MODE or "platform").strip().lower()
    if mode == "trust" and (settings.ENVIRONMENT or "").strip().lower() == "production":
        logger.error("ORG_ACCESS_MODE=trust is ignored in production; using platform checks")
        return "platform"
    return mode if mode in {"platform", "trust"} else "platform"


def _cache_key(token: str, group: str) -> Tuple[str, str]:
    return hashlib.sha256(token.encode("utf-8")).hexdigest(), group.strip().lower()


def _cache_get(key: Tuple[str, str]) -> Optional[Any]:
    with _cache_lock:
        hit = _cache.get(key)
    if not hit:
        return None
    expires_at, value = hit
    if time.monotonic() >= expires_at:
        with _cache_lock:
            _cache.pop(key, None)
        return None
    return value


def _cache_put(key: Tuple[str, str], value: Any, ttl_seconds: float) -> None:
    if ttl_seconds <= 0:
        return
    with _cache_lock:
        _cache[key] = (time.monotonic() + ttl_seconds, value)


async def _fetch_user_profile(user_id: str, token: str) -> Dict[str, Any]:
    """The caller's platform profile, fetched with their own token."""
    url = f"{settings.PLATFORM_BASE_URL.rstrip('/')}/users/{user_id}"
    try:
        async with httpx.AsyncClient(timeout=PLATFORM_TIMEOUT_SECONDS, follow_redirects=True) as client:
            response = await client.get(url, headers={"Authorization": f"JWT {token}"})
    except (httpx.TimeoutException, httpx.TransportError) as exc:
        raise _PlatformUnavailable(str(exc)) from exc

    if response.status_code in (401, 403):
        raise HTTPException(status_code=401, detail="Your session is no longer valid. Sign in again.")
    if response.status_code == 404:
        raise HTTPException(status_code=401, detail="Your account could not be found. Sign in again.")
    if response.status_code >= 400:
        raise _PlatformUnavailable(f"platform answered {response.status_code}")

    try:
        data = response.json()
    except ValueError as exc:
        raise _PlatformUnavailable("platform answered with invalid JSON") from exc

    users = data.get("users") if isinstance(data, dict) else None
    if isinstance(users, list) and users:
        return users[0] or {}
    user = data.get("user") if isinstance(data, dict) else None
    return user if isinstance(user, dict) else {}


def _find_group(groups: List[Dict[str, Any]], wanted: str) -> Optional[Dict[str, Any]]:
    wanted_lower = wanted.strip().lower()
    for group in groups or []:
        if not isinstance(group, dict):
            continue
        if str(group.get("_id") or "") == wanted.strip():
            return group
        if str(group.get("grp_title") or "").lower() == wanted_lower:
            return group
    return None


def _permissions_of(group: Dict[str, Any]) -> FrozenSet[str]:
    role = group.get("role") or {}
    perms = role.get("role_permissions") or []
    names = set()
    for p in perms:
        if isinstance(p, dict) and p.get("permission"):
            names.add(str(p["permission"]))
        elif isinstance(p, str):
            names.add(p)
    return frozenset(names)


def _display_name(profile: Dict[str, Any]) -> Optional[str]:
    first = (profile.get("firstName") or "").strip()
    last = (profile.get("lastName") or "").strip()
    name = f"{first} {last}".strip()
    return name or profile.get("userName") or profile.get("email") or None


def _trusted_context(db: Session, token: str, user_id: str, group: str) -> OrgContext:
    title = group.strip()
    row = db.query(SyncGroup).filter(func.lower(SyncGroup.grp_title) == title.lower()).first()
    group_id = row.group_id if row else title
    group_title = row.grp_title if row else title
    return OrgContext(
        user_id=user_id or "local-user", group_id=group_id, group_title=group_title,
        role_name="trusted", permissions=frozenset(), is_system_group=group_title.lower() in SUPERGROUP_TITLES,
        can_manage=True, user_name="Local user", token=token,
    )


async def resolve_org_context(db: Session, authorization: str, group: str) -> OrgContext:
    """Confirm the caller belongs to ``group`` and work out what they may do."""
    if not group or not group.strip():
        raise HTTPException(status_code=400, detail="group parameter must not be empty")
    token = extract_token(authorization)
    claims = decode_unverified_claims(token)
    user_id = str(claims.get("_id") or claims.get("id") or "")

    if _mode() == "trust":
        return _trusted_context(db, token, user_id, group)

    if not user_id:
        raise HTTPException(status_code=401, detail="Your session is no longer valid. Sign in again.")
    exp = claims.get("exp")
    if isinstance(exp, (int, float)) and exp <= time.time():
        raise HTTPException(status_code=401, detail="Your session has expired. Sign in again.")

    key = _cache_key(token, group)
    cached = _cache_get(key)
    if isinstance(cached, OrgContext):
        return cached
    if isinstance(cached, HTTPException):
        raise cached

    try:
        profile = await _fetch_user_profile(user_id, token)
    except _PlatformUnavailable as exc:
        logger.warning("Organisation access check could not reach the platform: %s", exc)
        raise HTTPException(
            status_code=503,
            detail="Couldn't confirm your organisation access right now. Try again in a moment.",
        )
    except HTTPException as exc:
        _cache_put(key, exc, DENIAL_CACHE_SECONDS)
        raise

    match = _find_group(profile.get("groups") or [], group)
    if match is None:
        denial = HTTPException(status_code=403, detail="You are not a member of this organisation.")
        _cache_put(key, denial, DENIAL_CACHE_SECONDS)
        raise denial

    permissions = _permissions_of(match)
    title = str(match.get("grp_title") or group)
    context = OrgContext(
        user_id=user_id,
        group_id=str(match.get("_id") or title),
        group_title=title,
        role_name=(match.get("role") or {}).get("role_name"),
        permissions=permissions,
        is_system_group=title.lower() in SUPERGROUP_TITLES,
        can_manage=bool(permissions & MANAGE_PERMISSIONS),
        user_name=_display_name(profile),
        token=token,
    )
    ttl = float(settings.ORG_ACCESS_CACHE_SECONDS)
    if isinstance(exp, (int, float)):
        ttl = min(ttl, exp - time.time())
    _cache_put(key, context, ttl)
    return context


async def org_member(
    group: str = Query(..., description="The organisation (group title) the request acts for"),
    authorization: str = Header(...),
    db: Session = Depends(get_db),
) -> OrgContext:
    """FastAPI dependency: the caller must belong to ``group``."""
    return await resolve_org_context(db, authorization, group)


async def org_manager(ctx: OrgContext = Depends(org_member)) -> OrgContext:
    """FastAPI dependency: the caller must be able to manage ``group``'s data."""
    if not ctx.can_manage:
        raise HTTPException(
            status_code=403,
            detail="Only organisation admins and device maintainers can do this.",
        )
    return ctx


# ── Device ownership ────────────────────────────────────────────────

def group_cohort_ids_by_id(db: Session, group_id: str) -> List[str]:
    rows = (
        db.query(SyncGroupCohort.cohort_id)
        .filter(SyncGroupCohort.group_id == group_id)
        .distinct()
        .all()
    )
    return [r.cohort_id for r in rows]


def owned_device_select(db: Session, ctx: OrgContext):
    """A select of the organisation's device IDs, or ``None`` (no restriction)
    for the system organisation."""
    if ctx.is_system_group:
        return None
    cohort_ids = group_cohort_ids_by_id(db, ctx.group_id)
    return select(SyncCohortDevice.device_id).where(SyncCohortDevice.cohort_id.in_(cohort_ids or [""]))


def devices_not_owned(db: Session, ctx: OrgContext, device_ids: List[str]) -> List[str]:
    """The given device IDs that don't belong to the organisation."""
    wanted = list(dict.fromkeys(d for d in device_ids if d))
    if not wanted or ctx.is_system_group:
        return []
    owned = owned_device_select(db, ctx)
    rows = db.execute(owned.where(SyncCohortDevice.device_id.in_(wanted))).all()
    owned_ids = {r[0] for r in rows}
    return [d for d in wanted if d not in owned_ids]
