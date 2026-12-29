import httpx
import asyncio
import logging
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session
from app.core.config import settings
from app.models.device_data import SyncRawDeviceData
from app.models.sync import (
    SyncDevice,
    SyncSite,
    SyncMetadataValues,
    SyncConfigValues,
    SyncCohortDevice,
    SyncGridSite,
)
from app.models.device_schema import DeviceProfile
from app.models.firmware import Firmware
from typing import List, Dict, Any, Tuple, Optional
from uuid import UUID
from app.utils.performance import PerformanceAnalysis
from app.utils.field_mappings import ensure_dict
from app.utils.networks import (
    AIRQO_NETWORK,
    device_data_source,
    enabled_networks,
    is_enabled_network_device,
    normalize_network,
)

logger = logging.getLogger(__name__)

# Devices from every network ("sensor manufacturer") the platform returns are
# mirrored, subject to the optional ENABLED_NETWORKS allow-list. Platform
# payloads are filtered at every ingress point (list, single-device, sync).


def online_threshold_utc() -> datetime:
    """
    A deployed device counts as online when its latest raw reading is newer
    than this instant: the start of yesterday (UTC).
    """
    start_of_today_utc = datetime.now(timezone.utc).replace(
        hour=0, minute=0, second=0, microsecond=0,
    )
    return start_of_today_utc - timedelta(days=1)


def _parse_network_filter(network: Optional[str]) -> List[str]:
    """Comma-separated network names → lower-cased list (empty = no filter)."""
    if not network:
        return []
    return [n for n in (normalize_network(part) for part in network.split(",")) if n]


async def decrypt_read_keys(token: str, items: List[Dict[str, Any]]) -> Dict[int, str]:
    """
    Decrypts multiple read keys in bulk using the platform API.
    Input items format: [{"encrypted_key": "...", "device_number": 123}, ...]
    Returns a mapping of device_number (int) to decrypted_key (str).
    """
    if not items:
        return {}

    headers = {"Authorization": f"JWT {token}"}
    url = f"{settings.PLATFORM_BASE_URL}/devices/decrypt/bulk"
    
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            response = await client.post(url, json=items, headers=headers)
            if response.status_code != 200:
                logger.error(f"Decryption API error: {response.status_code} - {response.text}")
                return {}
            
            data = response.json()
            if not data.get("success"):
                logger.error(f"Decryption API failed: {data.get('message')}")
                return {}
            
            decrypted_map = {}
            for item in data.get("decrypted_keys", []):
                # API returns device_number as string in example, but we store it as int
                try:
                    dn = int(item.get("device_number"))
                    decrypted_map[dn] = item.get("decrypted_key")
                except (ValueError, TypeError):
                    logger.warning(f"Invalid device_number in decryption response: {item.get('device_number')}")
            
            return decrypted_map
    except Exception as e:
        logger.error(f"Unexpected error during decryption: {e}")
        return {}

def extract_device_category(dev: Dict[str, Any]) -> str:
    """
    Identify the device category from various platform API fields.
    Heuristic precedence (prioritizing top-level 'category' as requested):
    1. Top-level "category" field
    2. Top-level "device_category" field
    3. explicit "is_bam": True in device_categories
    4. "BAM" in device name (case-insensitive fallback)
    5. "primary_category" in device_categories
    6. Default to "lowcost"
    """
    # 1. Check top-level category fields (User preferred way)
    category = dev.get("category") or dev.get("device_category")
    if category:
        return category.lower()

    device_categories = dev.get("device_categories", {})
    
    # 2. Check boolean flags in device_categories
    if device_categories.get("is_bam"):
        return "bam"
    if device_categories.get("is_gas"):
        return "gas"
        
    # 3. Check device name for "BAM" heuristic (Safety fallback)
    name = dev.get("name", "").upper()
    if "BAM" in name:
        return "bam"
        
    # 4. Check primary_category in nested object
    primary = device_categories.get("primary_category")
    if primary:
        return primary.lower()
        
    return "lowcost"


_AUTHORITATIVE_FIELDS = (
    "category", "site_id", "network_id", "device_name",
    "device_number", "writeKey", "readKey", "status",
    "serial_number", "api_code", "auth_required",
)

_NON_AUTH_FILL_FIELDS = (
    "device_name", "network_id", "device_number", "writeKey", "readKey", "status",
    "serial_number", "api_code",
)


def _resolve_site_id(dev: Dict[str, Any]) -> Tuple[Optional[str], Optional[str]]:
    """Return (site_id, status). site_id is non-None only if status == 'deployed'."""
    platform_site_id = (
        dev.get("site", {}).get("_id")
        or dev.get("site_id")
        or dev.get("site", {}).get("id")
    )
    status = dev.get("status")
    site_id = platform_site_id if status == "deployed" else None
    return site_id, status


def _build_field_values(
    dev: Dict[str, Any], read_key: Optional[str], site_id: Optional[str],
) -> Dict[str, Any]:
    """Map dev payload + decrypted read key to SyncDevice column values."""
    return {
        "category": extract_device_category(dev),
        "site_id": site_id,
        "network_id": dev.get("network"),
        "device_name": dev.get("name"),
        "device_number": dev.get("device_number"),
        "writeKey": dev.get("writeKey"),
        "readKey": read_key or dev.get("readKey"),
        "status": dev.get("status"),
        # Non-airqo manufacturers: identity used by the registry's adapter layer.
        "serial_number": dev.get("serial_number"),
        "api_code": dev.get("api_code"),
        "auth_required": dev.get("authRequired"),
    }


def _apply_authoritative_update(
    db_device: SyncDevice, values: Dict[str, Any],
) -> bool:
    """Overwrite all known fields when sources are authoritative. Returns True if changed."""
    updated = False
    for field in _AUTHORITATIVE_FIELDS:
        new_val = values[field]
        if getattr(db_device, field) != new_val:
            setattr(db_device, field, new_val)
            updated = True
    return updated


def _apply_non_authoritative_update(
    db_device: SyncDevice,
    values: Dict[str, Any],
    status: Optional[str],
    carries_site: bool,
) -> bool:
    """Update only missing/safe fields when source is partial. Returns True if changed."""
    updated = False
    if not db_device.category:
        db_device.category = values["category"]
        updated = True
    # Cohort payloads carry status but no site; a deployed device keeps its
    # site_id unless the payload actually names one.
    site_known = carries_site or status != "deployed"
    if status is not None and site_known and db_device.site_id != values["site_id"]:
        db_device.site_id = values["site_id"]
        updated = True
    for field in _NON_AUTH_FILL_FIELDS:
        new_val = values[field]
        if not getattr(db_device, field) and new_val:
            setattr(db_device, field, new_val)
            updated = True
    return updated


def _resolve_profile_id(
    db: Session, category_str: Optional[str], network: Optional[str] = None,
) -> Optional[UUID]:
    """
    Resolve a DeviceProfile ID from the device's network and category.

    A manufacturer-specific profile named ``<network>_<category>`` (for
    example ``airgradient_lowcost``) wins when it exists. The plain category
    profiles (``lowcost``, ``lowcost_gas``, ``bam``) describe AirQo hardware
    on ThingSpeak, so they are only used for airqo devices; a device from
    another manufacturer without its own profile stays unassigned rather than
    inheriting ThingSpeak field semantics.
    """
    cat_lower = (category_str or "lowcost").strip().lower()
    net_lower = normalize_network(network)

    if net_lower and net_lower != AIRQO_NETWORK:
        profile = (
            db.query(DeviceProfile)
            .filter(func.lower(DeviceProfile.name) == f"{net_lower}_{cat_lower}")
            .first()
        )
        return profile.id if profile else None

    profile = db.query(DeviceProfile).filter(func.lower(DeviceProfile.name) == cat_lower).first()
    if not profile:
        if cat_lower == "gas":
            profile = db.query(DeviceProfile).filter(DeviceProfile.name == "lowcost_gas").first()
        elif cat_lower in ("lowcost", "airqo-v5-dualpm"):
            profile = db.query(DeviceProfile).filter(DeviceProfile.name.in_(["lowcost", "AirQo-v5-DualPM"])).first()
    return profile.id if profile else None


def upsert_device_to_sync(
    db: Session,
    dev: Dict[str, Any],
    read_key: Optional[str] = None,
    is_authoritative: bool = False,
) -> Tuple[Optional[SyncDevice], bool, bool]:
    """
    Centralized logic to upsert/update a SyncDevice record based on data from Platform API.
    Returns (db_device, is_new, is_updated).

    - is_authoritative=True: Trust all fields from the input dictionary (used by /devices/sync).
    - is_authoritative=False: Only update missing fields or fields that are safe to update
      from "thin" data (used by performance sync / cohorts).
    """
    device_id = dev.get("_id")
    if not device_id:
        return None, False, False

    site_id, status = _resolve_site_id(dev)
    values = _build_field_values(dev, read_key, site_id)
    profile_id = _resolve_profile_id(db, values.get("category"), values.get("network_id"))

    db_device = db.query(SyncDevice).filter(SyncDevice.device_id == device_id).first()

    if not db_device:
        # Brand-new device: if status missing entirely, fall back to platform_site_id.
        initial_site_id = site_id if status is not None else (
            dev.get("site", {}).get("_id")
            or dev.get("site_id")
            or dev.get("site", {}).get("id")
        )
        db_device = SyncDevice(
            device_id=device_id,
            device_name=values["device_name"],
            network_id=values["network_id"],
            category=values["category"],
            profile_id=profile_id,
            site_id=initial_site_id,
            device_number=values["device_number"],
            writeKey=values["writeKey"],
            readKey=values["readKey"],
            status=values.get("status"),
            serial_number=values.get("serial_number"),
            api_code=values.get("api_code"),
            auth_required=values.get("auth_required"),
        )
        db.add(db_device)
        return db_device, True, False

    if is_authoritative:
        updated = _apply_authoritative_update(db_device, values)
        if db_device.profile_id != profile_id:
            db_device.profile_id = profile_id
            updated = True
    else:
        # An empty site/site_id field is no more informative than a missing one.
        carries_site = site_id is not None
        updated = _apply_non_authoritative_update(db_device, values, status, carries_site)
        if not db_device.profile_id and profile_id:
            db_device.profile_id = profile_id
            updated = True

    if updated:
        db.add(db_device)
    return db_device, False, updated


from typing import Optional

def _parse_thingspeak_field(value) -> "float | None":
    """Safely parse a ThingSpeak field value to float."""
    if value is None:
        return None
    try:
        return float(value)
    except (ValueError, TypeError):
        return None


def _map_thingspeak_feeds(
    feeds: List[Dict[str, Any]], device_name: str, category: str
) -> List[Dict[str, Any]]:
    """
    Map raw ThingSpeak feeds to the format PerformanceAnalysis expects.
    """
    records: List[Dict[str, Any]] = []
    for entry in feeds:
        created_at = entry.get("created_at")
        if not created_at:
            continue

        if category == "bam":
            # BAM field mapping:
            # field2 → realtime_conc (ConcRT)
            # field3 → hourly_conc (ConcHR)
            # field4 → short_time_conc (ConcS)
            rt = _parse_thingspeak_field(entry.get("field2"))
            hc = _parse_thingspeak_field(entry.get("field3"))
            st = _parse_thingspeak_field(entry.get("field4"))

            records.append(
                {
                    "device_name": device_name,
                    "datetime": created_at,
                    "realtime_conc": rt,
                    "hourly_conc": hc,
                    "short_time_conc": st,
                }
            )
        else:
            # Lowcost field mapping:
            # field1 → s1_pm2_5
            # field3 → s2_pm2_5
            # field2 → s1_pm10
            # field4 → s2_pm10
            # field7 → battery (Battery Voltage)
            s1_pm2_5 = _parse_thingspeak_field(entry.get("field1"))
            s2_pm2_5 = _parse_thingspeak_field(entry.get("field3"))
            s1_pm10 = _parse_thingspeak_field(entry.get("field2"))
            s2_pm10 = _parse_thingspeak_field(entry.get("field4"))
            battery = _parse_thingspeak_field(entry.get("field7"))

            # Compute average pm2_5
            pm2_5 = None
            if s1_pm2_5 is not None and s2_pm2_5 is not None:
                pm2_5 = (s1_pm2_5 + s2_pm2_5) / 2.0
            elif s1_pm2_5 is not None:
                pm2_5 = s1_pm2_5
            elif s2_pm2_5 is not None:
                pm2_5 = s2_pm2_5

            records.append(
                {
                    "device_name": device_name,
                    "datetime": created_at,
                    "pm2_5": pm2_5,
                    "s1_pm2_5": s1_pm2_5,
                    "s2_pm2_5": s2_pm2_5,
                    "s1_pm10": s1_pm10,
                    "s2_pm10": s2_pm10,
                    "battery": battery,
                }
            )

    return records


_TS_PAGE_SIZE = 8000
_TS_MAX_PAGES = 15


def _ts_clean_date(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    return value.replace("T", " ").replace("Z", "")


def _build_ts_params(
    read_key: str,
    min_id: Optional[int],
    start_date: Optional[str],
    end_date: Optional[str],
) -> Dict[str, Any]:
    params: Dict[str, Any] = {"api_key": read_key, "results": _TS_PAGE_SIZE}
    if min_id:
        params["min_id"] = min_id
    elif start_date:
        params["start"] = _ts_clean_date(start_date)
    cleaned_end = _ts_clean_date(end_date)
    if cleaned_end:
        params["end"] = cleaned_end
    return params


def _next_min_id(feeds: List[Dict[str, Any]]) -> Optional[int]:
    """Return next min_id if a full page was returned, else None to signal stop."""
    if len(feeds) < _TS_PAGE_SIZE:
        return None
    last_id = feeds[-1].get("entry_id")
    if last_id is None:
        return None
    return last_id + 1


async def _fetch_thingspeak_feeds(
    device_number: int,
    device_name: str,
    read_key: str,
    start_date: Optional[str],
    end_date: Optional[str],
) -> List[Dict[str, Any]]:
    """Fetch all paginated ThingSpeak feeds for a device. Empty list on failure."""
    ts_url = f"https://api.thingspeak.com/channels/{device_number}/feeds.json"
    all_feeds: List[Dict[str, Any]] = []
    min_id: Optional[int] = None

    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            for page in range(1, _TS_MAX_PAGES + 1):
                params = _build_ts_params(read_key, min_id, start_date, end_date)
                resp = await client.get(ts_url, params=params)
                if resp.status_code != 200:
                    logger.warning(
                        f"[ThingSpeak Direct] API error for {device_name} (page {page}): {resp.status_code}"
                    )
                    break
                feeds = resp.json().get("feeds", [])
                if not feeds:
                    break
                all_feeds.extend(feeds)
                min_id = _next_min_id(feeds)
                if min_id is None:
                    break
        if all_feeds:
            logger.info(
                f"[ThingSpeak Direct] Successfully fetched {len(all_feeds)} total feeds for {device_name}"
            )
    except Exception as exc:
        logger.warning(
            f"[ThingSpeak Direct] Failed to fetch feeds for {device_name}: {exc}"
        )
    return all_feeds


async def _fetch_platform_feeds(
    device_number: Optional[int], device_name: str, token: str,
) -> List[Dict[str, Any]]:
    """Fallback to the platform recent-feeds endpoint."""
    url = f"{settings.PLATFORM_BASE_URL}/devices/feeds/recent/{device_number}"
    headers = {"Authorization": f"JWT {token}"}
    try:
        async with httpx.AsyncClient(timeout=30.0) as client:
            resp = await client.get(url, headers=headers)
            resp.raise_for_status()
            body = resp.json()
            return body if isinstance(body, list) else [body]
    except Exception as exc:
        logger.warning(
            f"[Feeds Fallback] Failed to fetch feeds for {device_name} "
            f"(device_number={device_number}): {exc}"
        )
        return []


async def fetch_feeds_for_device(
    device_number: int,
    device_name: str,
    token: Optional[str] = None,
    read_key: Optional[str] = None,
    category: str = "lowcost",
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """
    Fetch feeds for a device.
    Uses ThingSpeak directly as default, with Platform API as fallback.
    Handles ThingSpeak pagination if records exceed the 8000 limit.
    """
    if device_number and read_key:
        feeds = await _fetch_thingspeak_feeds(
            device_number, device_name, read_key, start_date, end_date,
        )
        if feeds:
            return _map_thingspeak_feeds(feeds, device_name, category)

    if token:
        entries = await _fetch_platform_feeds(device_number, device_name, token)
        if entries:
            return _map_thingspeak_feeds(entries, device_name, category)

    return []

_DEFAULT_CATEGORY_HIERARCHY = [
    {
        "level": "equipment",
        "category": "lowcost",
        "description": "Low-cost sensor device",
    },
    {
        "level": "deployment",
        "category": "static",
        "description": "Static deployment (fixed location, site-based)",
    },
]


async def _fetch_platform_devices(
    token: str, params: Optional[Dict[str, Any]],
) -> Tuple[Optional[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """Fetch /devices from the platform. Returns (payload, error)."""
    headers = {"Authorization": f"JWT {token}"}
    async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
        response = await client.get(
            f"{settings.PLATFORM_BASE_URL}/devices", headers=headers, params=params,
        )
    if response.status_code != 200:
        logger.error(f"Platform API returned error status: {response.status_code}")
        logger.error(f"Raw Response Content: {response.text}")
        return None, {
            "success": False,
            "message": f"Platform API error: {response.status_code}",
            "status_code": response.status_code,
            "devices": [],
        }
    try:
        return response.json(), None
    except Exception as e:
        logger.error(f"Failed to parse platform API response: {e}")
        logger.error(f"Raw Response Content: {response.text}")
        return None, {
            "success": False,
            "message": "Failed to parse platform API response",
            "status_code": 502,
            "devices": [],
        }


async def _decrypt_keys_for_devices(
    token: str, devices: List[Dict[str, Any]],
) -> Dict[int, str]:
    items = [
        {"encrypted_key": dev["readKey"], "device_number": dev["device_number"]}
        for dev in devices
        if dev.get("readKey") and dev.get("device_number")
    ]
    return await decrypt_read_keys(token, items) if items else {}


def _device_data_source_from_db(db_device: SyncDevice) -> str:
    return device_data_source(
        db_device.network_id,
        db_device.device_number,
        db_device.readKey,
        db_device.serial_number,
        db_device.api_code,
    )


def _beacon_data_from_db(db_device: SyncDevice) -> Dict[str, Any]:
    return {
        "network_id": db_device.network_id,
        "site_id": db_device.site_id,
        "profile_id": str(db_device.profile_id) if db_device.profile_id else None,
        "current_firmware": db_device.current_firmware,
        "previous_firmware": db_device.previous_firmware,
        "target_firmware": db_device.target_firmware,
        "file_upload_state": db_device.file_upload_state,
        "firmware_download_state": db_device.firmware_download_state,
        "device_number": db_device.device_number,
        "writeKey": db_device.writeKey,
        "readKey": db_device.readKey,
        "status": db_device.status,
        "serial_number": db_device.serial_number,
        "api_code": db_device.api_code,
        "auth_required": db_device.auth_required,
        "data_source": _device_data_source_from_db(db_device),
    }


def _category_hierarchy_from_db(db_device: SyncDevice) -> List[Dict[str, Any]]:
    category = db_device.category or "lowcost"
    return [
        {
            "level": "equipment",
            "category": category,
            "description": f"{category} sensor device",
        },
        _DEFAULT_CATEGORY_HIERARCHY[1],
    ]


def _serialize_synced_device(db_device: SyncDevice) -> Dict[str, Any]:
    return {
        "_id": db_device.device_id,
        "name": db_device.device_name,
        "network": db_device.network_id,
        "status": db_device.status,
        "category": db_device.category,
        "profile_id": str(db_device.profile_id) if db_device.profile_id else None,
        "device_number": db_device.device_number,
        "writeKey": db_device.writeKey,
        "readKey": db_device.readKey,
        "serial_number": db_device.serial_number,
        "api_code": db_device.api_code,
        "authRequired": db_device.auth_required,
        "data_source": _device_data_source_from_db(db_device),
        "site": {"_id": db_device.site_id} if db_device.site_id else None,
        "beacon_data": _beacon_data_from_db(db_device),
        "category_hierarchy": _category_hierarchy_from_db(db_device),
    }


def _get_latest_readings_map(db: Session, device_ids: List[str]) -> Dict[str, Dict[str, Any]]:
    if not device_ids:
        return {}

    latest_ts_subquery = (
        db.query(
            SyncRawDeviceData.device_id.label("device_id"),
            func.max(SyncRawDeviceData.created_at_ts).label("last_seen_at"),
        )
        .filter(SyncRawDeviceData.device_id.in_(device_ids))
        .group_by(SyncRawDeviceData.device_id)
        .subquery()
    )

    latest_rows = (
        db.query(SyncRawDeviceData)
        .join(
            latest_ts_subquery,
            and_(
                SyncRawDeviceData.device_id == latest_ts_subquery.c.device_id,
                SyncRawDeviceData.created_at_ts == latest_ts_subquery.c.last_seen_at,
            ),
        )
        .all()
    )

    latest_map: Dict[str, Dict[str, Any]] = {}
    for row in latest_rows:
        if not row.device_id:
            continue
        existing = latest_map.get(row.device_id)
        if existing is not None:
            if (existing.get("entry_id") or 0) >= (row.entry_id or 0):
                continue

        field_values = {
            f"field{i}": getattr(row, f"field{i}")
            for i in range(1, 21)
            if getattr(row, f"field{i}") is not None
        }

        latest_map[row.device_id] = {
            "timestamp": row.created_at_ts.isoformat() if row.created_at_ts else None,
            "entry_id": row.entry_id,
            "channel_id": row.channel_id,
            "values": field_values,
        }

    return latest_map


def _build_synced_devices_meta(
    db: Session,
    base_query,
    total_devices: int,
) -> Dict[str, int]:
    if total_devices <= 0:
        return {
            "totalDevices": 0,
            "devicesInAtLeastOneCohort": 0,
            "deployedDevices": 0,
            "onlineDevices": 0,
            "offlineDevices": 0,
        }

    scoped_device_ids_subquery = base_query.with_entities(SyncDevice.device_id).subquery()

    deployed_devices = (
        base_query
        .filter(func.lower(SyncDevice.status) == "deployed")
        .count()
    )

    devices_in_cohort = (
        db.query(func.count(func.distinct(SyncCohortDevice.device_id)))
        .join(
            scoped_device_ids_subquery,
            SyncCohortDevice.device_id == scoped_device_ids_subquery.c.device_id,
        )
        .filter(SyncCohortDevice.is_active.is_(True))
        .scalar()
        or 0
    )

    online_threshold = online_threshold_utc()

    latest_seen_subquery = (
        db.query(
            SyncRawDeviceData.device_id.label("device_id"),
            func.max(SyncRawDeviceData.created_at_ts).label("last_seen_at"),
        )
        .join(
            scoped_device_ids_subquery,
            SyncRawDeviceData.device_id == scoped_device_ids_subquery.c.device_id,
        )
        .group_by(SyncRawDeviceData.device_id)
        .subquery()
    )

    online_devices = (
        db.query(func.count(func.distinct(SyncDevice.device_id)))
        .join(
            scoped_device_ids_subquery,
            SyncDevice.device_id == scoped_device_ids_subquery.c.device_id,
        )
        .join(
            latest_seen_subquery,
            SyncDevice.device_id == latest_seen_subquery.c.device_id,
        )
        .filter(func.lower(SyncDevice.status) == "deployed")
        .filter(latest_seen_subquery.c.last_seen_at >= online_threshold)
        .scalar()
        or 0
    )

    offline_devices = max(deployed_devices - online_devices, 0)

    return {
        "totalDevices": total_devices,
        "devicesInAtLeastOneCohort": int(devices_in_cohort),
        "deployedDevices": int(deployed_devices),
        "onlineDevices": int(online_devices),
        "offlineDevices": int(offline_devices),
    }


def _apply_synced_device_search(query, search: Optional[str], site_names: bool = False):
    """Match device id, name, site id, category or status; with ``site_names``, the site's name too."""
    if not search:
        return query

    search_term = f"%{search.strip()}%"
    matches = [
        SyncDevice.device_id.ilike(search_term),
        SyncDevice.device_name.ilike(search_term),
        SyncDevice.site_id.ilike(search_term),
        SyncDevice.category.ilike(search_term),
        SyncDevice.status.ilike(search_term),
    ]
    if site_names:
        named_sites = select(SyncSite.site_id).where(SyncSite.name.ilike(search_term))
        matches.append(SyncDevice.site_id.in_(named_sites))
    return query.filter(or_(*matches))


def _get_synced_device_page(
    base_query,
    safe_skip: int,
    safe_limit: int,
    search: Optional[str],
):
    paged_query = _apply_synced_device_search(base_query, search)
    total = paged_query.count()
    devices = (
        paged_query.order_by(SyncDevice.device_name, SyncDevice.device_id)
        .offset(safe_skip)
        .limit(safe_limit)
        .all()
    )
    return total, devices


def _beacon_data_from_platform(
    dev: Dict[str, Any], read_key_to_store: Optional[str],
) -> Dict[str, Any]:
    platform_site_id = dev.get("site", {}).get("_id")
    return {
        "network_id": dev.get("network"),
        "site_id": platform_site_id if dev.get("status") == "deployed" else None,
        "current_firmware": None,
        "previous_firmware": None,
        "target_firmware": None,
        "file_upload_state": False,
        "firmware_download_state": None,
        "device_number": dev.get("device_number"),
        "writeKey": dev.get("writeKey"),
        "readKey": read_key_to_store,
        "status": dev.get("status"),
        "serial_number": dev.get("serial_number"),
        "api_code": dev.get("api_code"),
        "auth_required": dev.get("authRequired"),
        "data_source": device_data_source(
            dev.get("network"), dev.get("device_number"), read_key_to_store,
            dev.get("serial_number"), dev.get("api_code"),
        ),
    }


def _enrich_device_payload(
    db: Session, dev: Dict[str, Any], decrypted_keys_map: Dict[int, str],
) -> None:
    """Mutate a single platform device dict by attaching beacon_data + category_hierarchy."""
    device_id = dev.get("_id")
    if not device_id:
        return

    dn = dev.get("device_number")
    raw_read_key = dev.get("readKey")
    read_key_to_store = (
        decrypted_keys_map.get(dn, raw_read_key) if dn else raw_read_key
    )

    db_device = db.query(SyncDevice).filter(SyncDevice.device_id == device_id).first()
    if db_device:
        beacon_data = _beacon_data_from_db(db_device)
    else:
        beacon_data = _beacon_data_from_platform(dev, read_key_to_store)

    category_hierarchy = (
        dev.get("device_categories", {}).get("category_hierarchy")
        or _DEFAULT_CATEGORY_HIERARCHY
    )

    dev["beacon_data"] = beacon_data
    dev["category_hierarchy"] = category_hierarchy


async def get_device_details(db: Session, token: str, params: Dict[str, Any] = None) -> Dict[str, Any]:
    platform_data, error = await _fetch_platform_devices(token, params)
    if error is not None:
        return error

    devices = platform_data.get("devices", []) or []
    # Drop devices outside the ENABLED_NETWORKS allow-list (no-op by default).
    devices = [d for d in devices if is_enabled_network_device(d)]
    platform_data["devices"] = devices
    # Keep meta counts consistent with the filtered list when present.
    meta = platform_data.get("meta")
    if isinstance(meta, dict):
        meta["total"] = len(devices)

    decrypted_keys_map = await _decrypt_keys_for_devices(token, devices)

    for dev in devices:
        try:
            _enrich_device_payload(db, dev, decrypted_keys_map)
        except Exception as e:
            db.rollback()
            logger.error(f"Error processing device {dev.get('_id', 'unknown')}: {e}")
            continue

    return platform_data


def get_synced_device_details(
    db: Session,
    skip: int = 0,
    limit: int = 30,
    search: Optional[str] = None,
    group_device_ids: Optional[List[str]] = None,
    query_params: Optional[Dict[str, Any]] = None,
    network: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Read devices from the local sync_device table using the platform-like
    response shape. ``network`` narrows the list to one or more sensor
    manufacturers (comma-separated, e.g. ``airqo,airgradient``).
    """
    safe_skip = max(skip, 0)
    safe_limit = max(limit, 1)

    base_query = db.query(SyncDevice)
    allowed_networks = enabled_networks()
    if allowed_networks:
        # ENABLED_NETWORKS allow-list (empty = every network).
        base_query = base_query.filter(func.lower(SyncDevice.network_id).in_(sorted(allowed_networks)))
    requested_networks = _parse_network_filter(network)
    if requested_networks:
        base_query = base_query.filter(func.lower(SyncDevice.network_id).in_(requested_networks))

    if group_device_ids is not None and not group_device_ids:
        stats_query = base_query.filter(False)
        total, devices = 0, []
    else:
        if group_device_ids is not None:
            stats_query = base_query.filter(SyncDevice.device_id.in_(group_device_ids))
        else:
            stats_query = base_query
        total, devices = _get_synced_device_page(stats_query, safe_skip, safe_limit, search)

    scoped_total = stats_query.count()
    aggregate_meta = _build_synced_devices_meta(db, stats_query, scoped_total)
    serialized_devices = [_serialize_synced_device(device) for device in devices]
    latest_readings_map = _get_latest_readings_map(
        db,
        [device.get("_id") for device in serialized_devices if device.get("_id")],
    )
    for device in serialized_devices:
        device["last_reading"] = latest_readings_map.get(device.get("_id"))

    total_pages = max(1, (total + safe_limit - 1) // safe_limit)
    current_page = (safe_skip // safe_limit) + 1
    next_page = None
    if (safe_skip + safe_limit) < total:
        next_params: Dict[str, Any] = {}
        for key, value in (query_params or {}).items():
            if value is None or value == "":
                continue
            next_params[key] = value
        next_params["skip"] = safe_skip + safe_limit
        next_params["limit"] = safe_limit
        next_page = urlencode(next_params, doseq=True)

    return {
        "success": True,
        "message": "Synced devices fetched successfully",
        "meta": {
            "total": total,
            "totalResults": total,
            "limit": safe_limit,
            "skip": safe_skip,
            "page": current_page,
            "totalPages": total_pages,
            "detailLevel": "local",
            "usedCache": False,
            "nextPage": next_page,
            **aggregate_meta,
        },
        "devices": serialized_devices,
    }

def apply_local_performance_synced_devices(
    devices: List[Dict[str, Any]],
    db: Session,
    start_date_time: str,
    end_date_time: str,
    frequency: str = "hourly",
) -> None:
    """
    Enrich serialized synced devices in place with locally-computed
    ``uptime`` / ``data_completeness`` / ``averages`` / ``data``.
    """
    from app.services import cohort_service

    names = [d.get("name") for d in devices if d.get("name")]
    metrics = cohort_service.compute_device_performance(
        db, names, start_date_time, end_date_time, frequency=frequency,
    )
    for device in devices:
        m = metrics.get(device.get("name")) or {}
        device["uptime"] = m.get("uptime", 0.0)
        device["data_completeness"] = m.get("data_completeness", 0.0)
        device["averages"] = m.get("averages") or {}
        device["data"] = m.get("data") or []


async def get_device_by_id(db: Session, token: str, device_id: str) -> Dict[str, Any]:
    # 1. Fetch data from PLATFORM_BASE_URL/devices/{device_id}
    headers = {"Authorization": f"JWT {token}"}
    async with httpx.AsyncClient(timeout=30.0, follow_redirects=True) as client:
        response = await client.get(
            f"{settings.PLATFORM_BASE_URL}/devices/{device_id}", 
            headers=headers
        )

        if response.status_code != 200:
            logger.error(f"Platform API returned error status: {response.status_code} for device {device_id}")
            logger.error(f"Raw Response Content: {response.text}")
            return {
                "success": False, 
                "message": f"Platform API error: {response.status_code}", 
                "status_code": response.status_code,
                "data": None
            }

        try:
            platform_data = response.json()
        except Exception as e:
            logger.error(f"Failed to parse platform API response for device {device_id}: {e}")
            logger.error(f"Raw Response Content: {response.text}")
            return {
                "success": False, 
                "message": "Failed to parse platform API response", 
                "status_code": 502,
                "data": None
            }
    
    device_data = platform_data.get("data")
    if not device_data:
        # Ensure success field is present even if data is missing
        if "success" not in platform_data:
            platform_data["success"] = True
        return platform_data

    # Devices outside the ENABLED_NETWORKS allow-list are not exposed.
    if not is_enabled_network_device(device_data):
        return {
            "success": False,
            "message": f"Device {device_id} not found",
            "status_code": 404,
            "data": None,
        }

    # Decrypt read key if available
    dn = device_data.get("device_number")
    raw_read_key = device_data.get("readKey")
    read_key_to_store = raw_read_key
    if raw_read_key and dn:
        decrypted_map = await decrypt_read_keys(token, [{"encrypted_key": raw_read_key, "device_number": dn}])
        read_key_to_store = decrypted_map.get(dn, raw_read_key)

    # Ensure success field is present
    if "success" not in platform_data:
        platform_data["success"] = True

    # 2. Fetch beacon_data from sync_device (read-only)
    # Updates are only allowed via /devices/sync
    db_device = db.query(SyncDevice).filter(SyncDevice.device_id == device_id).first()
    
    if db_device:
        beacon_data = _beacon_data_from_db(db_device)
    else:
        # Device not synced yet — use defaults or platform data
        beacon_data = _beacon_data_from_platform(device_data, read_key_to_store)
    
    # 3. Add category data
    category_hierarchy = device_data.get("device_categories", {}).get("category_hierarchy")
    if not category_hierarchy:
        category_hierarchy = [
            {
                "level": "equipment",
                "category": "lowcost",
                "description": "Low-cost sensor device"
            },
            {
                "level": "deployment",
                "category": "static",
                "description": "Static deployment (fixed location, site-based)"
            }
        ]
    
    # Merge all data into the device object
    device_data["beacon_data"] = beacon_data
    device_data["category_hierarchy"] = category_hierarchy
    
    return platform_data

def _lookup_profile(db: Session, category_name: Optional[str]) -> Optional[DeviceProfile]:
    """Helper to look up a DeviceProfile by exact lowercased name or category."""
    if not category_name:
        return None
    cleaned = category_name.strip().lower()
    if not cleaned:
        return None
    profile = db.query(DeviceProfile).filter(
        or_(
            func.lower(DeviceProfile.name) == cleaned,
            func.lower(DeviceProfile.category) == cleaned,
        )
    ).first()
    if not profile and cleaned == "gas":
        profile = db.query(DeviceProfile).filter(DeviceProfile.name == "lowcost_gas").first()
    return profile


async def get_device_metadata(db: Session, device_id: str, category_name: str, skip: int = 0, limit: int = 30) -> Dict[str, Any]:
    # 1. Fetch profile/category details
    db_profile = _lookup_profile(db, category_name)

    if not db_profile:
        return {
            "success": False,
            "message": f"Profile/Category '{category_name}' not found",
            "status_code": 404
        }

    # 2. Fetch metadata values for the device
    query = db.query(SyncMetadataValues).filter(SyncMetadataValues.device_id == device_id)
    total = query.count()
    metadata_values = query.order_by(SyncMetadataValues.created_at.desc()).offset(skip).limit(limit).all()

    # 3. Format metadata based on profile mapping
    meta_mappings = ensure_dict(db_profile.metadata_mappings)
    telemetry_mappings = ensure_dict(db_profile.telemetry_mappings)

    cat_details = {
        "name": db_profile.name,
        "level": db_profile.category,
        "description": db_profile.description,
    }
    for i in range(1, 16):
        m_info = meta_mappings.get(f"metadata{i}")
        cat_details[f"metadata{i}"] = m_info.get("label") if isinstance(m_info, dict) else (m_info or None)
        f_info = telemetry_mappings.get(f"field{i}")
        cat_details[f"field{i}"] = f_info.get("label") if isinstance(f_info, dict) else (f_info or None)

    metadata_list = []
    for mv in metadata_values:
        data = {"created_at": mv.created_at.isoformat() if mv.created_at else None}
        for i in range(1, 16):
            attr_name = f"metadata{i}"
            label = cat_details.get(attr_name)
            if label:
                data[label] = getattr(mv, attr_name)
        if cat_details.get("field15"):
            data[cat_details["field15"]] = mv.field15
        metadata_list.append(data)

    return {
        "success": True,
        "message": "Metadata fetched successfully",
        "meta": {
            "total": total,
            "skip": skip,
            "limit": limit
        },
        "beacon_data": {
            "category_details": cat_details,
            "metadata": metadata_list
        }
    }


async def get_device_configdata(db: Session, device_id: str, category_name: str, skip: int = 0, limit: int = 30) -> Dict[str, Any]:
    # 1. Fetch profile/category details
    db_profile = _lookup_profile(db, category_name)

    if not db_profile:
        return {
            "success": False,
            "message": f"Profile/Category '{category_name}' not found",
            "status_code": 404
        }

    # 2. Fetch config values for the device
    query = db.query(SyncConfigValues).filter(SyncConfigValues.device_id == device_id)
    total = query.count()
    config_values = query.order_by(SyncConfigValues.created_at.desc()).offset(skip).limit(limit).all()

    # 3. Format config based on profile mapping
    config_mappings = ensure_dict(db_profile.config_mappings)
    telemetry_mappings = ensure_dict(db_profile.telemetry_mappings)

    cat_details = {
        "name": db_profile.name,
        "level": db_profile.category,
        "description": db_profile.description,
    }
    for i in range(1, 11):
        c_info = config_mappings.get(f"config{i}")
        cat_details[f"config{i}"] = c_info.get("label") if isinstance(c_info, dict) else (c_info or None)
    for i in range(1, 16):
        f_info = telemetry_mappings.get(f"field{i}")
        cat_details[f"field{i}"] = f_info.get("label") if isinstance(f_info, dict) else (f_info or None)

    config_list = []
    for cv in config_values:
        data = {
            "created_at": cv.created_at.isoformat() if cv.created_at else None,
            "config_updated": cv.config_updated
        }
        for i in range(1, 11):
            attr_name = f"config{i}"
            label = cat_details.get(attr_name)
            if label:
                data[label] = getattr(cv, attr_name)
        config_list.append(data)

    return {
        "success": True,
        "message": "Config data fetched successfully",
        "meta": {
            "total": total,
            "skip": skip,
            "limit": limit
        },
        "beacon_data": {
            "category_details": cat_details,
            "config_data": config_list
        }
    }

async def get_device_performance(
    db: Session,
    device_names: List[str],
    start_date_time: str,
    end_date_time: str,
    frequency: str = "raw",
) -> Dict[str, Any]:
    """
    Per-device performance read from local sync_*_device_data tables
    (the locally-synced ThingSpeak data).

    For ``raw`` (the default) this matches the live ThingSpeak feed at the
    cadence the local sync job ingested it. ``hourly`` / ``daily`` read from
    the corresponding aggregate tables.
    """
    from app.services import cohort_service

    # Flatten comma-separated device names into individual entries
    expanded_names: List[str] = []
    for name in device_names or []:
        expanded_names.extend([n.strip() for n in name.split(",") if n.strip()])

    if not expanded_names:
        return {"success": True, "message": "Performance data fetched successfully", "data": []}

    logger.info(f"Fetching performance for devices: {expanded_names} (frequency={frequency})")

    device_rows = (
        db.query(SyncDevice.device_name, SyncSite.latitude, SyncSite.longitude)
        .outerjoin(SyncSite, SyncSite.site_id == SyncDevice.site_id)
        .filter(SyncDevice.device_name.in_(expanded_names))
        .all()
    )
    coordinates_by_name: Dict[str, Dict[str, Optional[float]]] = {}
    for device_name, latitude, longitude in device_rows:
        if device_name and device_name not in coordinates_by_name:
            coordinates_by_name[device_name] = {
                "latitude": latitude,
                "longitude": longitude,
            }

    metrics = cohort_service.compute_device_performance(
        db, expanded_names, start_date_time, end_date_time, frequency=frequency,
    )

    data_list: List[Dict[str, Any]] = []
    for d_name in expanded_names:
        m = metrics.get(d_name)
        coords = coordinates_by_name.get(d_name, {})
        if not m:
            data_list.append({
                "device_name": d_name,
                "category": "lowcost",
                "latitude": coords.get("latitude"),
                "longitude": coords.get("longitude"),
                "uptime": 0.0,
                "data_completeness": 0.0,
                "averages": {},
                "data": [],
            })
            continue

        data_list.append({
            "device_name": d_name,
            "category": m.get("category", "lowcost"),
            "latitude": coords.get("latitude"),
            "longitude": coords.get("longitude"),
            "uptime": round(float(m.get("uptime") or 0.0), 4),
            "data_completeness": round(float(m.get("data_completeness") or 0.0), 4),
            "averages": m.get("averages") or {},
            "data": m.get("data") or [],
        })

    return {
        "success": True,
        "message": "Performance data fetched successfully",
        "data": data_list,
    }


async def get_device_files(device_id: str) -> Dict[str, Any]:
    # Blank list for now as requested
    return {
        "success": True,
        "message": "Device files fetched successfully",
        "data": []
    }

async def _ensure_device(db: Session, device_id: str) -> SyncDevice:
    """Ensure a device exists in sync_device; if missing, insert id-only."""
    device = db.query(SyncDevice).filter(SyncDevice.device_id == device_id).first()
    if not device:
        device = SyncDevice(device_id=device_id)
        db.add(device)
        db.commit()
        db.refresh(device)
    return device


def _firmware_state(device: SyncDevice) -> Dict[str, Any]:
    return {
        "device_id": device.device_id,
        "device_name": device.device_name,
        "current_firmware": device.current_firmware,
        "previous_firmware": device.previous_firmware,
        "target_firmware": device.target_firmware,
        "firmware_download_state": device.firmware_download_state,
    }


def find_synced_device(db: Session, device_id: str) -> Optional[SyncDevice]:
    """A synced device by registry id, else by name."""
    return (
        db.query(SyncDevice).filter(SyncDevice.device_id == device_id).first()
        or db.query(SyncDevice).filter(SyncDevice.device_name == device_id).first()
    )


def set_target_firmware(db: Session, devices: List[SyncDevice], firmware_version: Optional[str]) -> Dict[str, Any]:
    """Set (or clear, with None) the firmware version these devices should install next.

    The version must be one uploaded to Beacon, so the devices can download it.
    All devices change, or none do. Callers check the devices exist and belong
    to the caller's organisation first.
    """
    version = (firmware_version or "").strip() or None
    if version is not None:
        exists = db.query(Firmware.id).filter(Firmware.firmware_version == version).first()
        if exists is None:
            return {
                "success": False,
                "status_code": 400,
                "message": f"Firmware version {version} has not been uploaded to Beacon",
            }

    for device in devices:
        device.target_firmware = version
    db.commit()
    for device in devices:
        db.refresh(device)
    count = len(devices)
    noun = "device" if count == 1 else "devices"
    return {
        "success": True,
        "message": (
            f"Target firmware set to {version} for {count} {noun}" if version
            else f"Pending firmware update cancelled for {count} {noun}"
        ),
        "updated": count,
        "data": [_firmware_state(device) for device in devices],
    }


def record_running_firmware(db: Session, device: SyncDevice, version: str) -> None:
    """Save the version a device says it runs, and keep the one it ran before.

    The target stays as it is: it reads as installed once the two match, and
    as still waiting when a device reports the old version after a failed update.
    """
    if device.current_firmware == version:
        return
    logger.info("Device %s now runs firmware %s (before: %s)", device.device_id, version, device.current_firmware)
    if device.current_firmware:
        device.previous_firmware = device.current_firmware
    device.current_firmware = version
    db.commit()
    db.refresh(device)


FIRMWARE_DEVICE_STATES = ("all", "installed", "pending", "available")


def _firmware_device_state(device: SyncDevice, version: str) -> str:
    if device.current_firmware == version:
        return "moving" if device.target_firmware and device.target_firmware != version else "installed"
    if device.target_firmware == version:
        return "pending"
    return "other"


def list_firmware_devices(
    db: Session,
    version: str,
    owned_device_ids=None,
    state: str = "all",
    search: Optional[str] = None,
    skip: int = 0,
    limit: int = 50,
    network: Optional[str] = None,
    grid_id: Optional[str] = None,
    cohort_id: Optional[str] = None,
) -> Dict[str, Any]:
    """Devices that run ``version`` or have been told to install it.

    ``owned_device_ids`` is a select of the organisation's device ids, or None
    for no restriction (the system organisation). ``state`` narrows the page to
    devices that run the version (``installed``, including ones moving off it)
    or are waiting to install it (``pending``); counts always cover both.
    ``available`` lists the organisation's other devices instead: neither
    running the version nor waiting for it, so they can be given it.
    ``search`` (device id or name, site id or name, category, status),
    ``network`` (comma-separated manufacturers, as on the device list),
    ``grid_id`` and ``cohort_id`` (as on the maintenance map: a grid through the
    device's site, a cohort through its members) narrow the list and the
    counts alike.
    """
    runs_it = SyncDevice.current_firmware == version
    not_running_it = or_(SyncDevice.current_firmware.is_(None), SyncDevice.current_firmware != version)
    waiting_for_it = and_(SyncDevice.target_firmware == version, not_running_it)
    not_waiting_for_it = or_(SyncDevice.target_firmware.is_(None), SyncDevice.target_firmware != version)

    organisation = db.query(SyncDevice)
    allowed_networks = enabled_networks()
    if allowed_networks:
        organisation = organisation.filter(func.lower(SyncDevice.network_id).in_(sorted(allowed_networks)))
    if owned_device_ids is not None:
        organisation = organisation.filter(SyncDevice.device_id.in_(owned_device_ids))
    requested_networks = _parse_network_filter(network)
    if requested_networks:
        organisation = organisation.filter(func.lower(SyncDevice.network_id).in_(requested_networks))
    if grid_id:
        grid_sites = select(SyncGridSite.site_id).where(
            SyncGridSite.grid_id == grid_id,
            SyncGridSite.is_active == True,  # noqa: E712 - as the maintenance map links grids
        )
        organisation = organisation.filter(SyncDevice.site_id.in_(grid_sites))
    if cohort_id:
        members = select(SyncCohortDevice.device_id).where(SyncCohortDevice.cohort_id == cohort_id)
        organisation = organisation.filter(SyncDevice.device_id.in_(members))
    organisation = _apply_synced_device_search(organisation, search, site_names=True)
    base = organisation.filter(or_(runs_it, SyncDevice.target_firmware == version))

    counts = {
        "all": base.count(),
        "installed": base.filter(runs_it).count(),
        "pending": base.filter(waiting_for_it).count(),
    }

    scoped = base
    if state == "installed":
        scoped = base.filter(runs_it)
    elif state == "pending":
        scoped = base.filter(waiting_for_it)
    elif state == "available":
        scoped = organisation.filter(not_running_it, not_waiting_for_it)

    total = scoped.count()
    devices = (
        scoped.order_by(SyncDevice.device_name, SyncDevice.device_id)
        .offset(max(skip, 0))
        .limit(max(limit, 1))
        .all()
    )

    ids = [d.device_id for d in devices]
    last_seen: Dict[str, datetime] = {}
    if ids:
        rows = (
            db.query(SyncRawDeviceData.device_id, func.max(SyncRawDeviceData.created_at_ts))
            .filter(SyncRawDeviceData.device_id.in_(ids))
            .group_by(SyncRawDeviceData.device_id)
            .all()
        )
        last_seen = {device_id: seen for device_id, seen in rows if seen is not None}

    threshold = online_threshold_utc()

    def _as_utc(value: datetime) -> datetime:
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)

    items = []
    for device in devices:
        seen = last_seen.get(device.device_id)
        items.append({
            "device_id": device.device_id,
            "device_name": device.device_name,
            "network_id": device.network_id,
            "category": device.category,
            "site_id": device.site_id,
            "status": device.status,
            "current_firmware": device.current_firmware,
            "previous_firmware": device.previous_firmware,
            "target_firmware": device.target_firmware,
            "firmware_download_state": device.firmware_download_state,
            "firmware_state": _firmware_device_state(device, version),
            "last_seen_at": _as_utc(seen) if seen else None,
            "is_online": bool(seen and _as_utc(seen) >= threshold),
        })

    return {
        "total": total,
        "skip": max(skip, 0),
        "limit": max(limit, 1),
        "counts": counts,
        "devices": items,
    }


async def create_device_metadata(db: Session, device_id: str, category_name: str, values: Dict[str, Any]) -> Dict[str, Any]:
    try:
        await _ensure_device(db, device_id)
        profile = _lookup_profile(db, category_name)

        if not profile:
            return {"success": False, "message": f"Profile/Category '{category_name}' not found", "status_code": 404}

        meta_mappings = ensure_dict(profile.metadata_mappings)

        # Build insert payload mapping label -> metadataN or direct metadataN keys
        insert_kwargs: Dict[str, Any] = {"device_id": device_id}
        # Accept direct metadataN keys
        for i in range(1, 16):
            key = f"metadata{i}"
            if key in values:
                insert_kwargs[key] = values.get(key)
        # Map profile metadata labels -> columns
        for i in range(1, 16):
            m_info = meta_mappings.get(f"metadata{i}")
            label = m_info.get("label") if isinstance(m_info, dict) else (m_info or None)
            if label and label in values:
                insert_kwargs[f"metadata{i}"] = values[label]

        record = SyncMetadataValues(**insert_kwargs)
        db.add(record)
        db.commit()

        return {"success": True, "message": "Metadata created successfully"}
    except Exception as e:
        db.rollback()
        logger.exception(f"Failed to create metadata for device {device_id}: {e}")
        return {"success": False, "message": "Failed to create metadata", "status_code": 500}

async def create_device_configdata(db: Session, device_id: str, category_name: str, values: Dict[str, Any]) -> Dict[str, Any]:
    try:
        await _ensure_device(db, device_id)
        profile = _lookup_profile(db, category_name)

        if not profile:
            return {"success": False, "message": f"Profile/Category '{category_name}' not found", "status_code": 404}

        config_mappings = ensure_dict(profile.config_mappings)

        insert_kwargs: Dict[str, Any] = {"device_id": device_id}
        # Accept direct configN keys
        for i in range(1, 11):
            key = f"config{i}"
            if key in values:
                insert_kwargs[key] = values.get(key)
        # Map profile config labels -> columns
        for i in range(1, 11):
            c_info = config_mappings.get(f"config{i}")
            label = c_info.get("label") if isinstance(c_info, dict) else (c_info or None)
            if label and label in values:
                insert_kwargs[f"config{i}"] = values[label]

        record = SyncConfigValues(**insert_kwargs)
        db.add(record)
        db.commit()

        return {"success": True, "message": "Config data created successfully"}
    except Exception as e:
        db.rollback()
        logger.exception(f"Failed to create config data for device {device_id}: {e}")
        return {"success": False, "message": "Failed to create config data", "status_code": 500}

async def sync_device_sites(db: Session, token: str) -> Dict[str, Any]:
    """
    Deprecated: Use /devices/sync instead.
    Updates to sync_device are now handled exclusively by the main sync endpoint.
    """
    return {
        "success": True,
        "message": "This endpoint is deprecated. Device sites are now synced via /devices/sync.",
        "total_updated": 0
    }


async def _fetch_all_platform_devices(
    client: httpx.AsyncClient, url: str, headers: Dict[str, str],
) -> Tuple[List[Dict[str, Any]], Optional[Dict[str, Any]]]:
    """Fetch page 1 + remaining pages in parallel. Returns (devices, error)."""
    response = await client.get(url, headers=headers, params={"limit": 100, "skip": 0})
    if response.status_code != 200:
        logger.error(f"Platform API error during device sync: {response.status_code}")
        return [], {
            "success": False,
            "message": f"Platform API error: {response.status_code}",
            "status_code": response.status_code,
        }

    data = response.json()
    all_devices: List[Dict[str, Any]] = list(data.get("devices", []))
    meta = data.get("meta", {}) or {}
    total_pages = meta.get("totalPages", 1)
    actual_limit = meta.get("limit", 100)

    if total_pages > 1:
        fetch_tasks = [
            client.get(
                url, headers=headers,
                params={"limit": actual_limit, "skip": (p - 1) * actual_limit},
            )
            for p in range(2, total_pages + 1)
        ]
        for resp in await asyncio.gather(*fetch_tasks):
            if resp.status_code == 200:
                all_devices.extend(resp.json().get("devices", []))

    # Mirror every manufacturer's devices unless ENABLED_NETWORKS narrows it.
    before = len(all_devices)
    all_devices = [d for d in all_devices if is_enabled_network_device(d)]
    if before != len(all_devices):
        logger.info(
            f"Filtered platform devices to enabled networks: {len(all_devices)}/{before}"
        )
    return all_devices, None


def _sync_category_record(db: Session, cat: Dict[str, Any]) -> None:
    """Upsert a single DeviceProfile row from a category_hierarchy entry if not already present."""
    cat_name = cat.get("category")
    if not cat_name:
        return
    db_profile = _lookup_profile(db, cat_name)
    if not db_profile:
        db.add(DeviceProfile(
            name=cat_name.lower(),
            category=cat.get("level") or "general",
            description=cat.get("description"),
        ))


def _sync_device_categories_from_payload(
    db: Session, dev: Dict[str, Any], categories_synced: set,
) -> None:
    hierarchy = dev.get("device_categories", {}).get("category_hierarchy", []) or []
    for cat in hierarchy:
        cat_name = cat.get("category")
        if not cat_name or cat_name in categories_synced:
            continue
        _sync_category_record(db, cat)
        categories_synced.add(cat_name)


def _sync_single_device(
    db: Session,
    dev: Dict[str, Any],
    decrypted_keys_map: Dict[int, str],
    categories_synced: set,
) -> Tuple[bool, bool]:
    """Upsert one device + its categories. Returns (is_new, is_updated)."""
    if not dev.get("_id"):
        return False, False
    dn = dev.get("device_number")
    raw_read_key = dev.get("readKey")
    read_key_to_store = (
        decrypted_keys_map.get(dn, raw_read_key) if dn else raw_read_key
    )
    _, is_new, is_updated = upsert_device_to_sync(
        db, dev, read_key=read_key_to_store, is_authoritative=True,
    )
    _sync_device_categories_from_payload(db, dev, categories_synced)
    return is_new, is_updated


async def sync_devices(db: Session, token: str) -> Dict[str, Any]:
    """
    Synchronizes both sites and categories of all devices from the Platform API.
    Uses the /devices endpoint which contains both site and category information.
    """
    headers = {"Authorization": f"JWT {token}"}
    url = f"{settings.PLATFORM_BASE_URL}/devices"

    try:
        async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
            all_devices, error = await _fetch_all_platform_devices(client, url, headers)
        if error is not None:
            return error
    except Exception as e:
        logger.exception(f"Unexpected error fetching devices for sync: {e}")
        return {"success": False, "message": f"Network or Parsing error: {str(e)}", "status_code": 500}

    decrypted_keys_map = await _decrypt_keys_for_devices(token, all_devices)

    # Devices from other manufacturers resolve to ``<network>_<category>``
    # profiles; seed them first so new devices are assigned on this pass.
    try:
        from app.services.manufacturer_profiles import ensure_manufacturer_profiles  # noqa: WPS433

        ensure_manufacturer_profiles(db)
    except Exception as e:
        logger.warning(f"Could not seed manufacturer profiles before device sync: {e}")
        db.rollback()

    updates_count = 0
    new_count = 0
    categories_synced: set = set()

    for dev in all_devices:
        try:
            is_new, is_updated = _sync_single_device(
                db, dev, decrypted_keys_map, categories_synced,
            )
            if is_new:
                new_count += 1
            elif is_updated:
                updates_count += 1
            if (updates_count + new_count) % 50 == 0:
                db.commit()
        except Exception as e:
            logger.exception(f"Error syncing device {dev.get('_id')}: {e}")
            db.rollback()

    db.commit()

    return {
        "success": True,
        "message": f"Successfully synced devices. {updates_count} updated, {new_count} new devices added.",
        "updates_count": updates_count,
        "new_count": new_count,
    }

async def sync_device_categories(db: Session, token: str) -> Dict[str, Any]:
    """
    Deprecated: Use /devices/sync instead.
    Updates to sync_device are now handled exclusively by the main sync endpoint.
    """
    return {
        "success": True,
        "message": "This endpoint is deprecated. Device categories are now synced via /devices/sync.",
        "updates_count": 0,
        "new_count": 0
    }
