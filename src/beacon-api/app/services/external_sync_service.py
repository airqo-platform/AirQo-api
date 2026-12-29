"""
External-manufacturer data sync
───────────────────────────────
Readings for devices from sensor manufacturers other than AirQo (airgradient,
iqair, metone, ...). Those devices have no ThingSpeak channel, so beacon uses
three complementary sources, closest to the device first:

1. **Live feed** (``poll_external_feeds``): the registry's
   ``GET /devices/feeds/transform/recent?serial_number=`` calls the
   manufacturer API through the per-network adapter, applies the vendor
   credentials server-side and returns the latest reading with AirQo field
   names. Polled on an interval for near real-time latest readings and online
   status. No vendor secrets live in beacon.
2. **Direct manufacturer sources**: ``DIRECT_LIVE_SOURCES`` read a device's
   current reading straight from the manufacturer with no credential at all
   (AirGradient's public "world" endpoint), and are preferred over the
   registry feed when they apply. ``DIRECT_SOURCES`` read per-device history
   by date range with beacon's own credentials (AirGradient's authenticated
   raw endpoint).
3. **Analytics raw-data** (fallback): the platform's ``/analytics/raw-data``
   endpoint, backed by the ETL pipelines' BigQuery raw table. Used for
   devices without a direct source and when a direct fetch fails. For a
   month analytics refuses to scan at the raw frequency, the same readings
   come hourly from ``/analytics/data-download`` instead.

All three land in the same ``sync_*_device_data`` tables airqo devices use,
keyed by the registry device id (``device_source_key``) and laid out through
the device's manufacturer profile (``manufacturer_profiles``), so every read
path works for every manufacturer.
"""

from __future__ import annotations

import asyncio
import html
import logging
import re
from collections import defaultdict
from dataclasses import dataclass, field
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, Iterable, List, Optional, Set, Tuple

import httpx
from sqlalchemy.orm import Session

from app.core.config import settings
from app.crud import crud_device_data
from app.db.session import SessionLocal
from app.models.device_data import SyncRawDeviceData
from app.models.device_schema import DeviceProfile
from app.models.sync import SyncDevice
from app.services.manufacturer_profiles import (
    assign_profiles_to_external_devices,
    ensure_manufacturer_profiles,
    map_record_to_slots,
    slot_map_for_profile,
)
from app.services.thingspeak_sync_service import _aggregate_to_daily, _aggregate_to_hourly
from app.utils.networks import (
    AIRQO_NETWORK,
    analytics_request_network,
    DATA_SOURCE_EXTERNAL_API,
    device_data_source,
    device_source_key,
    is_network_enabled,
    normalize_network,
)

logger = logging.getLogger(__name__)

RAW_DATA_PATH = "/analytics/raw-data"
# Hourly averages of the same raw readings, read from a much smaller table.
HOURLY_DATA_PATH = "/analytics/data-download"
FEED_PATH = "/devices/feeds/transform/recent"
# Device names per raw-data request (matches the cohort performance path).
CHUNK_SIZE = 50
# The analytics API caps raw windows to a few days per request. A segment
# also never crosses a month boundary: analytics refuses a raw window in a
# month that holds more raw data than its byte ceiling, however short the
# window, so a segment that crossed into such a month would take the days of
# the other month down with it.
SEGMENT_DAYS = 7
MAX_RETRIES = 3
# Transient transport errors and 5xx: short backoff.
RETRY_BACKOFF_SECONDS = 15
# raw-data is rate limited to 5 requests per minute per IP; a 429 means wait
# out the window (the server's Retry-After wins when it sends one).
RATE_LIMIT_BACKOFF_SECONDS = 60
# Requests already carry a ``network`` analytics accepts
# (``analytics_request_network``). If analytics ever rejects one with 422 the
# request is retried with ``airqo``, which it has always accepted; rows are
# selected by device name either way.
FALLBACK_NETWORK = AIRQO_NETWORK
_RETRYABLE_STATUSES = {429, 502, 503, 504}
# Keys of a live-feed response that are not readings.
_FEED_META_KEYS = {"isCache", "success", "message", "reason", "undefined", "DeviceType"}


@dataclass
class FetchGroup:
    network: str
    category: str
    device_names: List[str]
    start_date: date
    end_date: date
    missing_days: int = 0

    @property
    def month(self) -> str:
        """``YYYY-MM`` of the segment; segments never cross a month boundary."""
        return self.start_date.strftime("%Y-%m")


class AnalyticsWindowTooLarge(Exception):
    """Analytics refused a query because it would scan more than its byte ceiling."""


@dataclass
class SyncSummary:
    devices: int = 0
    direct_devices: int = 0
    direct_requests: int = 0
    direct_failed: int = 0
    groups: int = 0
    failed_groups: int = 0
    # Hourly fallback attempts for segments whose month raw-data refused.
    hourly_requests: int = 0
    raw_refused_months: List[str] = field(default_factory=list)
    records: int = 0
    raw_records: int = 0
    hourly_records: int = 0
    daily_records: int = 0
    profiles_created: List[str] = field(default_factory=list)
    profiles_assigned: int = 0


@dataclass
class FeedPollSummary:
    devices: int = 0
    polled: int = 0
    direct: int = 0            # readings fetched straight from the manufacturer, no platform call
    readings: int = 0
    not_found: int = 0
    failed: int = 0
    raw_records: int = 0
    hourly_records: int = 0
    daily_records: int = 0


# ── Device selection ──────────────────────────────────────────────────────────

def select_external_devices(db: Session) -> List[SyncDevice]:
    """
    Every mirrored device from a manufacturer other than AirQo, on an enabled
    network, with a name. The analytics fallback finds a device's rows by
    name alone, so a device without a serial number or connection URL
    (``data_source`` ``none``: nothing beacon can read live) can still be
    backfilled from the pipeline's data.
    """
    rows = (
        db.query(SyncDevice)
        .filter(SyncDevice.network_id.isnot(None), SyncDevice.device_name.isnot(None))
        .all()
    )
    return [
        d for d in rows
        if normalize_network(d.network_id) not in (None, AIRQO_NETWORK) and is_network_enabled(d.network_id)
    ]


def feed_networks() -> Set[str]:
    """Networks whose registry adapter can fetch a live reading."""
    raw = getattr(settings, "EXTERNAL_FEED_NETWORKS", "") or ""
    return {n for n in (normalize_network(p) for p in raw.split(",")) if n}


def supports_live_feed(dev: SyncDevice, allowed: Optional[Set[str]] = None) -> bool:
    """
    True when the latest reading of external device ``dev`` can be fetched:
    through a direct manufacturer source, or through the registry feed for
    networks with a working adapter (which needs the device's serial number).
    ``allowed`` defaults to ``feed_networks()``.
    """
    network = normalize_network(dev.network_id)
    if network in (None, AIRQO_NETWORK) or not dev.device_name or not is_network_enabled(network):
        return False
    # A direct manufacturer source only needs to recognise the device (an
    # AirGradient device is identified by its registry name alone).
    if direct_live_source_for(dev) is not None:
        return True
    if allowed is None:
        allowed = feed_networks()
    source = device_data_source(dev.network_id, dev.device_number, dev.readKey, dev.serial_number, dev.api_code)
    return source == DATA_SOURCE_EXTERNAL_API and bool(dev.serial_number) and network in allowed


def select_feed_devices(db: Session) -> List[SyncDevice]:
    """External devices whose latest reading can be fetched (``supports_live_feed``)."""
    allowed = feed_networks()
    rows = (
        db.query(SyncDevice)
        .filter(SyncDevice.network_id.isnot(None), SyncDevice.device_name.isnot(None))
        .all()
    )
    return [d for d in rows if supports_live_feed(d, allowed)]


def _platform_auth() -> Tuple[Dict[str, str], Dict[str, str]]:
    """Query params and headers that authenticate beacon against the platform."""
    params: Dict[str, str] = {}
    headers: Dict[str, str] = {}
    api_token = (getattr(settings, "PLATFORM_API_TOKEN", "") or "").strip()
    if api_token:
        params["token"] = api_token
    jwt = (getattr(settings, "TOKEN", "") or "").strip()
    if jwt:
        headers["Authorization"] = jwt if jwt.startswith("JWT ") else f"JWT {jwt}"
    return params, headers


# ── Planning ──────────────────────────────────────────────────────────────────

def _date_range(start: date, end: date) -> List[date]:
    days = []
    d = start
    while d <= end:
        days.append(d)
        d += timedelta(days=1)
    return days


def _month_end(d: date) -> date:
    return (d.replace(day=28) + timedelta(days=4)).replace(day=1) - timedelta(days=1)


def _split_segments(start: date, end: date, segment_days: int) -> List[Tuple[date, date]]:
    """Split ``start..end`` into segments of at most ``segment_days`` days within one month."""
    segments = []
    seg_start = start
    while seg_start <= end:
        seg_end = min(seg_start + timedelta(days=segment_days - 1), end, _month_end(seg_start))
        segments.append((seg_start, seg_end))
        seg_start = seg_end + timedelta(days=1)
    return segments


def missing_dates_for_device(db: Session, dev: SyncDevice, range_start: date, range_end: date) -> Set[date]:
    """Days in the window without a complete daily record for ``dev``."""
    key = device_source_key(dev.network_id, dev.device_id, dev.device_number)
    if not key:
        return set()
    expected = set(_date_range(range_start, range_end))
    complete = crud_device_data.get_complete_daily_dates(db, key, range_start, range_end)
    return expected - complete


def plan_fetch_groups(
    db: Session,
    devices: Iterable[SyncDevice],
    range_start: date,
    range_end: date,
) -> List[FetchGroup]:
    """
    Work out which (network, category) groups still have days without a
    complete daily record and split them into raw-data requests of at most
    ``CHUNK_SIZE`` devices and ``SEGMENT_DAYS`` days, none crossing a month.
    """
    missing_by_group: Dict[Tuple[str, str], Dict[str, Set[date]]] = defaultdict(dict)

    for dev in devices:
        missing = missing_dates_for_device(db, dev, range_start, range_end)
        if not missing:
            continue
        network = normalize_network(dev.network_id) or AIRQO_NETWORK
        category = (dev.category or "lowcost").strip().lower()
        missing_by_group[(network, category)][dev.device_name] = missing

    groups: List[FetchGroup] = []
    for (network, category), missing_by_name in missing_by_group.items():
        names = sorted(missing_by_name)
        window_start = min(min(days) for days in missing_by_name.values())
        window_end = max(max(days) for days in missing_by_name.values())
        total_missing = sum(len(days) for days in missing_by_name.values())
        for i in range(0, len(names), CHUNK_SIZE):
            chunk = names[i:i + CHUNK_SIZE]
            for seg_start, seg_end in _split_segments(window_start, window_end, SEGMENT_DAYS):
                groups.append(FetchGroup(network, category, chunk, seg_start, seg_end, total_missing))
    return groups


def build_raw_data_payload(
    network: str,
    category: str,
    device_names: List[str],
    start_date: date,
    end_date: date,
) -> Dict[str, Any]:
    """
    Body for ``POST /analytics/raw-data`` covering one group and date segment.
    ``network`` is the devices' own network; the body carries a value the
    analytics endpoint accepts (see ``analytics_request_network``).
    """
    is_bam = category == "bam"
    return {
        "network": analytics_request_network(network),
        "device_category": "bam" if is_bam else "lowcost",
        "device_names": list(device_names),
        "startDateTime": f"{start_date.isoformat()}T00:00:00Z",
        "endDateTime": f"{end_date.isoformat()}T23:59:59Z",
        "frequency": "raw",
        "datatype": "raw",
        "downloadType": "json",
        # the analytics API accepts pm2_5 only for reference monitors
        "pollutants": ["pm2_5"] if is_bam else ["pm2_5", "pm10"],
        "metaDataFields": ["latitude", "longitude"],
        "weatherFields": ["temperature", "humidity"],
    }


def build_hourly_data_payload(
    network: str,
    category: str,
    device_names: List[str],
    start_date: date,
    end_date: date,
) -> Dict[str, Any]:
    """
    Body for ``POST /analytics/data-download`` asking for the hourly averages
    of the raw readings of one group and date segment. The records have the
    raw-data shape (``device_name``, ``datetime``, named readings), one per
    device-hour, so ``build_raw_rows`` reads them unchanged.
    """
    payload = build_raw_data_payload(network, category, device_names, start_date, end_date)
    payload["frequency"] = "hourly"
    return payload


# ── HTTP helpers ──────────────────────────────────────────────────────────────

_HTML_PAGE_RE = re.compile(r"\s*<(!doctype\s+html|html)\b", re.IGNORECASE)
_HTML_TITLE_RE = re.compile(r"<title[^>]*>(.*?)</title>", re.IGNORECASE | re.DOTALL)


def _body_snippet(response: httpx.Response, limit: int = 300) -> str:
    """
    The start of a response body for a log line. An HTML error page (the
    platform answers a 500 with a styled one) is reduced to its title, so the
    alert says what went wrong instead of quoting markup.
    """
    text = response.text if isinstance(response.text, str) else ""
    if _HTML_PAGE_RE.match(text):
        match = _HTML_TITLE_RE.search(text)
        title = " ".join(html.unescape(match.group(1)).split()) if match else ""
        return f"HTML page: {title[:limit]}" if title else "HTML page"
    return text[:limit]


def _retry_delay(response: httpx.Response, attempt: int) -> float:
    """Seconds to wait before retrying ``response``: Retry-After if sent, else by status."""
    retry_after = (response.headers or {}).get("Retry-After") if hasattr(response, "headers") else None
    if retry_after:
        try:
            return max(1.0, float(retry_after))
        except (TypeError, ValueError):
            pass
    if response.status_code == 429:
        return float(RATE_LIMIT_BACKOFF_SECONDS * attempt)
    return float(RETRY_BACKOFF_SECONDS * attempt)


async def _request_with_retries(
    client: httpx.AsyncClient,
    method: str,
    url: str,
    *,
    max_retries: int = MAX_RETRIES,
    **kwargs: Any,
) -> Optional[httpx.Response]:
    """Send a request, retrying transient transport errors and 429/5xx with backoff."""
    send = client.post if method.upper() == "POST" else client.get
    for attempt in range(1, max_retries + 1):
        try:
            response = await send(url, **kwargs)
        except (httpx.TimeoutException, httpx.RemoteProtocolError, httpx.ConnectError) as e:
            if attempt < max_retries:
                delay = RETRY_BACKOFF_SECONDS * attempt
                logger.warning(
                    f"[External Sync] {method} {url.split('?')[0]} failed ({e.__class__.__name__}), "
                    f"retrying in {delay}s (attempt {attempt}/{max_retries})"
                )
                await asyncio.sleep(delay)
                continue
            logger.error(f"[External Sync] {method} {url.split('?')[0]} failed after {max_retries} attempts: {e}")
            return None
        if response.status_code in _RETRYABLE_STATUSES and attempt < max_retries:
            delay = _retry_delay(response, attempt)
            logger.warning(
                f"[External Sync] {method} {url.split('?')[0]} returned HTTP {response.status_code}, "
                f"retrying in {delay:g}s (attempt {attempt}/{max_retries})"
            )
            await asyncio.sleep(delay)
            continue
        return response
    return None


async def _post_with_retries(
    client: httpx.AsyncClient,
    url: str,
    body: Dict[str, Any],
    params: Dict[str, str],
    headers: Dict[str, str],
    max_retries: int,
) -> Optional[httpx.Response]:
    return await _request_with_retries(
        client, "POST", url, max_retries=max_retries, json=body, params=params, headers=headers,
    )


# ── Source 3: analytics raw-data ──────────────────────────────────────────────

def _refused_for_size(response: httpx.Response) -> bool:
    """
    True when analytics refused the query because it would scan more than
    its BigQuery byte ceiling. Analytics answers that with HTTP 400 and
    "The requested date range is too wide ...".
    """
    if response.status_code != 400:
        return False
    try:
        data = response.json()
    except ValueError:
        data = None
    message = data.get("message") if isinstance(data, dict) else response.text
    return "too wide" in str(message or "").lower()


async def _fetch_analytics(
    client: httpx.AsyncClient,
    path: str,
    label: str,
    payload: Dict[str, Any],
    params: Dict[str, str],
    headers: Dict[str, str],
    max_retries: int,
) -> Tuple[List[Dict[str, Any]], bool]:
    """
    POST ``payload`` to an analytics export route and follow its cursor
    pagination. Returns ``(records, succeeded)``; a partial page set still
    returns the records collected so far. Raises ``AnalyticsWindowTooLarge``
    when analytics refuses the query for its size, which the caller answers
    with a cheaper source rather than as a failure.
    """
    url = f"{settings.PLATFORM_BASE_URL}{path}"
    body = dict(payload)
    records: List[Dict[str, Any]] = []
    while True:
        response = await _post_with_retries(client, url, body, params, headers, max_retries)
        if response is None:
            return records, False
        if response.status_code == 422 and body.get("network") != FALLBACK_NETWORK:
            logger.warning(
                f"[External Sync] analytics rejected network={body.get('network')!r} "
                f"(HTTP 422); retrying with network={FALLBACK_NETWORK!r}"
            )
            body["network"] = FALLBACK_NETWORK
            continue
        if _refused_for_size(response):
            raise AnalyticsWindowTooLarge(response.text[:300])
        if response.status_code != 200:
            logger.error(
                f"[External Sync] {label} HTTP {response.status_code} for "
                f"{len(body.get('device_names', []))} devices "
                f"({body.get('startDateTime')} → {body.get('endDateTime')}): {_body_snippet(response)}"
            )
            return records, False
        try:
            data = response.json()
        except ValueError as e:
            logger.error(f"[External Sync] could not parse {label} response: {e}")
            return records, False
        records.extend(data.get("data") or [])
        metadata = data.get("metadata") or {}
        cursor = metadata.get("next")
        if metadata.get("has_more") and cursor:
            body["cursor"] = cursor
            continue
        return records, True


async def fetch_raw_data(
    client: httpx.AsyncClient,
    payload: Dict[str, Any],
    params: Dict[str, str],
    headers: Dict[str, str],
    max_retries: int = MAX_RETRIES,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Raw readings from ``/analytics/raw-data`` (see ``_fetch_analytics``)."""
    return await _fetch_analytics(client, RAW_DATA_PATH, "raw-data", payload, params, headers, max_retries)


async def fetch_hourly_data(
    client: httpx.AsyncClient,
    payload: Dict[str, Any],
    params: Dict[str, str],
    headers: Dict[str, str],
    max_retries: int = MAX_RETRIES,
) -> Tuple[List[Dict[str, Any]], bool]:
    """Hourly readings from ``/analytics/data-download`` (see ``_fetch_analytics``)."""
    return await _fetch_analytics(client, HOURLY_DATA_PATH, "data-download", payload, params, headers, max_retries)


async def fetch_group_readings(
    client: httpx.AsyncClient,
    group: FetchGroup,
    params: Dict[str, str],
    headers: Dict[str, str],
    summary: SyncSummary,
    raw_refused: Set[str],
    hourly_refused: Set[str],
) -> Tuple[List[Dict[str, Any]], bool, bool]:
    """
    Readings for one group's segment: raw-data first, hourly data for a month
    analytics will not scan at the raw frequency. Returns
    ``(records, succeeded, hourly)``; ``hourly`` is True when the records are
    hourly means rather than raw readings.

    Analytics refuses every raw window in a month that holds more raw data
    than its byte ceiling, however short the window (in November 2026 it
    refused one hour of October and served sixteen days of November). So the
    first refusal marks the whole month in ``raw_refused`` and the month's
    later segments in this run go straight to hourly data, which reads a much
    smaller table. ``hourly_refused`` does the same for the hourly route.
    """
    month = group.month
    if month not in raw_refused:
        payload = build_raw_data_payload(
            group.network, group.category, group.device_names, group.start_date, group.end_date,
        )
        try:
            records, ok = await fetch_raw_data(client, payload, params, headers)
            return records, ok, False
        except AnalyticsWindowTooLarge:
            raw_refused.add(month)
            summary.raw_refused_months.append(month)
            logger.warning(
                f"[External Sync] analytics will not scan {month} at the raw frequency "
                f"(too much data for its byte ceiling); reading {month} as hourly data instead"
            )
    if month in hourly_refused:
        return [], False, True
    payload = build_hourly_data_payload(
        group.network, group.category, group.device_names, group.start_date, group.end_date,
    )
    summary.hourly_requests += 1
    try:
        records, ok = await fetch_hourly_data(client, payload, params, headers)
        return records, ok, True
    except AnalyticsWindowTooLarge as e:
        hourly_refused.add(month)
        logger.error(
            f"[External Sync] analytics refused both raw and hourly data for {month} as too large "
            f"to scan, so {month} cannot be backfilled from analytics: {e}"
        )
        return [], False, True


# ── Source 2: direct manufacturer history ─────────────────────────────────────

_AIRGRADIENT_LOCATION_RE = re.compile(r"/locations/([^/?#]+)/")
# The registry names AirGradient devices after their location id (ag_201560).
_AIRGRADIENT_NAME_RE = re.compile(r"^ag_(\d+)$", re.IGNORECASE)


def airgradient_location_id(dev: SyncDevice) -> Optional[str]:
    """The AirGradient location id: the registry serial number, else parsed from the API URL or the device name."""
    if dev.serial_number:
        return str(dev.serial_number).strip()
    match = _AIRGRADIENT_LOCATION_RE.search(dev.api_code or "")
    if match:
        return match.group(1)
    match = _AIRGRADIENT_NAME_RE.match((dev.device_name or "").strip())
    return match.group(1) if match else None


def _airgradient_base_url() -> str:
    return (getattr(settings, "AIRGRADIENT_BASE_URL", "") or "").rstrip("/")


class AirGradientWorldSource:
    """
    AirGradient's public "world" endpoint
    ``GET {base}/world/locations/{location_id}/measures/current``.

    Devices shared to the AirGradient world map answer here with no token at
    all, so their latest reading needs neither the platform nor a vendor
    credential. Devices shared privately (``authRequired`` true) answer 404
    and go through the registry feed instead. There is no public history
    endpoint; history comes from ``AirGradientRawSource`` or analytics.
    """

    network = "airgradient"

    def supports(self, dev: SyncDevice) -> bool:
        return (
            bool(_airgradient_base_url())
            and normalize_network(dev.network_id) == self.network
            and not dev.auth_required
            and airgradient_location_id(dev) is not None
        )

    def url(self, dev: SyncDevice) -> str:
        return f"{_airgradient_base_url()}/world/locations/{airgradient_location_id(dev)}/measures/current"

    @property
    def bulk_url(self) -> str:
        return f"{_airgradient_base_url()}/world/locations/measures/current"

    async def fetch_all_current(self, client: httpx.AsyncClient) -> Optional[Dict[str, Dict[str, Any]]]:
        """
        Current readings of every public location worldwide, keyed by location
        id, from one tokenless call. None when the call fails.
        """
        response = await _request_with_retries(client, "GET", self.bulk_url, headers={"accept": "application/json"})
        if response is None or response.status_code != 200:
            status = response.status_code if response is not None else "no response"
            logger.warning(f"[External Feed] AirGradient world bulk endpoint HTTP {status}")
            return None
        try:
            payload = response.json()
        except ValueError:
            return None
        if not isinstance(payload, list):
            return None
        return {str(item.get("locationId")): item for item in payload if isinstance(item, dict) and item.get("locationId") is not None}

    async def fetch_current(self, client: httpx.AsyncClient, dev: SyncDevice) -> Tuple[Optional[Dict[str, Any]], str]:
        """``(reading, outcome)`` with outcome ``ok`` / ``not_found`` / ``failed``, like ``fetch_live_feed``."""
        response = await _request_with_retries(client, "GET", self.url(dev), headers={"accept": "application/json"})
        if response is None:
            return None, "failed"
        if response.status_code == 404:
            return None, "not_found"
        if response.status_code != 200:
            logger.warning(f"[External Feed] AirGradient world HTTP {response.status_code} for {dev.device_name}")
            return None, "failed"
        try:
            payload = response.json()
        except ValueError:
            return None, "failed"
        if isinstance(payload, list):
            payload = payload[0] if payload else None
        if not isinstance(payload, dict):
            return None, "failed"
        return payload, "ok"


DIRECT_LIVE_SOURCES = [AirGradientWorldSource()]


def direct_live_source_for(dev: SyncDevice):
    for source in DIRECT_LIVE_SOURCES:
        if source.supports(dev):
            return source
    return None


class AirGradientRawSource:
    """
    AirGradient's authenticated history endpoint
    ``GET {base}/locations/{location_id}/measures/past?token=&from=&to=``,
    which returns 5-minute (or, for older data, 60-minute) buckets for any
    date window. It serves only locations that belong to or are shared with
    the account that owns the token; public "world" locations expose a
    current snapshot only (``AirGradientWorldSource``), so their history can
    only be accumulated by polling or taken from the analytics fallback.
    """

    network = "airgradient"
    # Fetched in day-sized chunks to keep each response small.
    chunk_hours = 24

    @property
    def token(self) -> str:
        return (getattr(settings, "AIRGRADIENT_API_TOKEN", "") or "").strip()

    @property
    def base_url(self) -> str:
        return _airgradient_base_url()

    def available(self) -> bool:
        return bool(self.token and self.base_url)

    def location_id(self, dev: SyncDevice) -> Optional[str]:
        return airgradient_location_id(dev)

    def supports(self, dev: SyncDevice) -> bool:
        return (
            self.available()
            and normalize_network(dev.network_id) == self.network
            and bool(dev.auth_required)
            and self.location_id(dev) is not None
        )

    def url(self, dev: SyncDevice) -> str:
        return f"{self.base_url}/locations/{self.location_id(dev)}/measures/past"

    @staticmethod
    def _window_params(start: datetime, end: datetime) -> Dict[str, str]:
        fmt = "%Y%m%d%H%M%SZ"
        return {"from": start.strftime(fmt), "to": end.strftime(fmt)}

    async def fetch(
        self,
        client: httpx.AsyncClient,
        dev: SyncDevice,
        start_date: date,
        end_date: date,
    ) -> Tuple[List[Dict[str, Any]], bool]:
        """Readings for ``dev`` over the date window as records ``build_raw_rows`` understands."""
        records: List[Dict[str, Any]] = []
        window_start = datetime.combine(start_date, datetime.min.time(), tzinfo=timezone.utc)
        window_end = datetime.combine(end_date + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)
        cursor = window_start
        ok = True
        while cursor < window_end:
            chunk_end = min(cursor + timedelta(hours=self.chunk_hours), window_end)
            params = {"token": self.token, **self._window_params(cursor, chunk_end)}
            response = await _request_with_retries(
                client, "GET", self.url(dev), params=params, headers={"accept": "application/json"},
            )
            if response is None or response.status_code != 200:
                status = response.status_code if response is not None else "no response"
                logger.warning(
                    f"[External Sync] AirGradient past-measures HTTP {status} for {dev.device_name} "
                    f"({cursor:%Y-%m-%d %H:%M} → {chunk_end:%Y-%m-%d %H:%M})"
                )
                ok = False
                break
            try:
                payload = response.json()
            except ValueError:
                logger.warning(f"[External Sync] AirGradient returned non-JSON for {dev.device_name}")
                ok = False
                break
            for item in payload if isinstance(payload, list) else []:
                if isinstance(item, dict):
                    records.append({**item, "device_name": dev.device_name, "datetime": item.get("timestamp")})
            cursor = chunk_end
        return records, ok


DIRECT_SOURCES = [AirGradientRawSource()]


def direct_source_for(dev: SyncDevice):
    for source in DIRECT_SOURCES:
        if source.supports(dev):
            return source
    return None


# ── Row building ──────────────────────────────────────────────────────────────

_TIME_FORMATS = (
    "%Y-%m-%d %H:%M:%SZ", "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S.%fZ",
    "%Y-%m-%d %H:%M:%S", "%Y-%m-%dT%H:%M:%S",
)


def parse_record_time(value: Any) -> Optional[datetime]:
    """Parse the ``datetime`` of a reading into an aware UTC datetime."""
    if value is None:
        return None
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    text = str(value).strip()
    for fmt in _TIME_FORMATS:
        try:
            return datetime.strptime(text, fmt).replace(tzinfo=timezone.utc)
        except ValueError:
            continue
    try:
        parsed = datetime.fromisoformat(text.replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def build_raw_rows(
    records: Iterable[Dict[str, Any]],
    devices_by_name: Dict[str, SyncDevice],
    slot_maps: Dict[str, Dict[str, str]],
) -> List[Dict[str, Any]]:
    """
    Turn readings into ``sync_raw_device_data`` rows. ``entry_id`` is the
    reading's epoch second, which keeps re-fetched readings idempotent under
    the (channel_id, entry_id) unique constraint.
    """
    rows: List[Dict[str, Any]] = []
    for rec in records:
        name = rec.get("device_name") or rec.get("device_id")
        dev = devices_by_name.get(name)
        if dev is None:
            continue
        ts = parse_record_time(rec.get("datetime") or rec.get("timestamp") or rec.get("time"))
        if ts is None:
            continue
        key = device_source_key(dev.network_id, dev.device_id, dev.device_number)
        if not key:
            continue
        slots = map_record_to_slots(rec, slot_maps.get(dev.device_id, {}))
        if not slots:
            continue
        row: Dict[str, Any] = {
            "channel_id": key,
            "device_id": dev.device_id,
            "entry_id": int(ts.timestamp()),
            "created_at_ts": ts,
        }
        for i in range(1, 21):
            row[f"field{i}"] = slots.get(f"field{i}")
        rows.append(row)
    return rows


def _slot_maps_for(db: Session, devices: List[SyncDevice]) -> Dict[str, Dict[str, str]]:
    profile_ids = {d.profile_id for d in devices if d.profile_id}
    profiles = {
        p.id: p for p in db.query(DeviceProfile).filter(DeviceProfile.id.in_(list(profile_ids))).all()
    } if profile_ids else {}
    return {d.device_id: slot_map_for_profile(profiles.get(d.profile_id), d.category) for d in devices}


# ── Aggregation ───────────────────────────────────────────────────────────────

def _hour_start(ts: datetime) -> datetime:
    return _as_utc(ts).replace(minute=0, second=0, microsecond=0)


def mark_hourly_means(rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    Mark rows built from hourly means: each ``entry_id`` becomes the negated
    epoch second of its hour start. A reading always carries a positive
    ``entry_id`` (a ThingSpeak entry number or its epoch second), so a mean
    never shares a key with a reading, and ``recompute_aggregates_from_db``
    can tell the two apart in whichever order they were written.
    """
    for row in rows:
        row["entry_id"] = -abs(int(row["entry_id"]))
    return rows


def _is_hourly_mean(entry_id: Optional[int]) -> bool:
    return entry_id is not None and entry_id < 0


def _rows_for_empty_hours(db: Session, rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    The rows of ``rows`` whose device-hour holds no stored row yet.

    An hourly fallback row is the mean of an hour's readings, stored at the
    hour start. In an hour that already holds a row (live-feed samples, an
    earlier raw fetch, the same mean from an earlier run) it adds nothing:
    the hour's aggregate comes from its readings alone (see
    ``recompute_aggregates_from_db``), and the mean would only sit beside
    them in the raw rows.
    """
    if not rows:
        return rows
    hours = [_hour_start(r["created_at_ts"]) for r in rows]
    stored = (
        db.query(SyncRawDeviceData.channel_id, SyncRawDeviceData.created_at_ts)
        .filter(
            SyncRawDeviceData.channel_id.in_({r["channel_id"] for r in rows}),
            SyncRawDeviceData.created_at_ts >= min(hours),
            SyncRawDeviceData.created_at_ts < max(hours) + timedelta(hours=1),
        )
        .all()
    )
    covered = {(channel_id, _hour_start(ts)) for channel_id, ts in stored}
    return [r for r, hour in zip(rows, hours) if (r["channel_id"], hour) not in covered]


def _upsert_rows(
    rows: List[Dict[str, Any]],
    now_utc: datetime,
    summary: Any,
    *,
    complete: bool = True,
    fill_gaps_only: bool = False,
) -> None:
    """
    Upsert raw rows, then rebuild the hourly and daily aggregates of every day
    they touch from all stored raw rows, not just this batch. Several sources
    write the same days (live-feed samples, direct history, the analytics
    backfill), so aggregates built from one batch would overwrite the others.

    ``complete=False`` is passed when the fetch that produced ``rows`` failed
    partway: the days stay incomplete so the next run fetches them again.

    ``fill_gaps_only=True`` is passed for hourly means (``mark_hourly_means``):
    only rows for device-hours without a stored row are written (see
    ``_rows_for_empty_hours``). The days of every row are still rebuilt, so a
    refetch whose rows were all stored before still completes its days.
    """
    db = SessionLocal()
    try:
        stored = _rows_for_empty_hours(db, rows) if fill_gaps_only else rows
        if stored:
            summary.raw_records += crud_device_data.upsert_raw_data(db, stored)
    except Exception as e:
        logger.error(f"[External Sync] raw upsert failed: {e}")
    finally:
        db.close()

    by_key: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for row in rows:
        by_key[row["channel_id"]].append(row)

    for key, key_rows in by_key.items():
        device_id = key_rows[0].get("device_id")
        db = SessionLocal()
        try:
            hourly, daily = recompute_aggregates_from_db(
                db, key, device_id, [r["created_at_ts"] for r in key_rows], now_utc,
                mark_complete=complete,
            )
            summary.hourly_records += hourly
            summary.daily_records += daily
        except Exception as e:
            logger.error(f"[External Sync] aggregate upsert failed for {key}: {e}")
        finally:
            db.close()


def _row_dict(row: SyncRawDeviceData) -> Dict[str, Any]:
    out: Dict[str, Any] = {"created_at_ts": row.created_at_ts}
    for i in range(1, 21):
        out[f"field{i}"] = getattr(row, f"field{i}")
    return out


def _as_utc(ts: datetime) -> datetime:
    return ts.replace(tzinfo=timezone.utc) if ts.tzinfo is None else ts.astimezone(timezone.utc)


def recompute_aggregates_from_db(
    db: Session,
    channel_id: str,
    device_id: Optional[str],
    timestamps: Iterable[datetime],
    now_utc: datetime,
    *,
    mark_complete: bool = True,
) -> Tuple[int, int]:
    """
    Rebuild the hourly and daily aggregates of every UTC day touched by
    ``timestamps`` from all stored raw rows of those days, in one query, so
    readings from every source are averaged together (a single live-feed
    sample is averaged in with the samples already stored). An hourly mean
    (``mark_hourly_means``) counts only in an hour that holds no reading.

    ``mark_complete=False`` keeps the rebuilt days incomplete, for data from
    a fetch that failed partway.
    """
    days = sorted({_as_utc(t).date() for t in timestamps})
    if not days:
        return 0, 0
    window_start = datetime.combine(days[0], datetime.min.time(), tzinfo=timezone.utc)
    window_end = datetime.combine(days[-1] + timedelta(days=1), datetime.min.time(), tzinfo=timezone.utc)
    touched = set(days)

    rows = (
        db.query(SyncRawDeviceData)
        .filter(
            SyncRawDeviceData.channel_id == channel_id,
            SyncRawDeviceData.created_at_ts >= window_start,
            SyncRawDeviceData.created_at_ts < window_end,
        )
        .all()
    )
    in_days = [r for r in rows if _as_utc(r.created_at_ts).date() in touched]
    # An hour that holds readings is aggregated from them alone. Its hourly
    # mean, written before or after them, would count as one more sample of
    # the readings it sums up, so a mean only stands in for an hour without
    # readings.
    read_hours = {_hour_start(r.created_at_ts) for r in in_days if not _is_hourly_mean(r.entry_id)}
    records = [
        {**_row_dict(r), "created_at_ts": _as_utc(r.created_at_ts)}
        for r in in_days
        if not (_is_hourly_mean(r.entry_id) and _hour_start(r.created_at_ts) in read_hours)
    ]
    if not records:
        return 0, 0

    hourly = _aggregate_to_hourly(records, channel_id, device_id, now_utc)
    daily = _aggregate_to_daily(records, channel_id, device_id, now_utc)
    if not mark_complete:
        for row in daily:
            row["complete"] = False
    return (
        crud_device_data.upsert_hourly_data(db, hourly),
        crud_device_data.upsert_daily_data(db, daily),
    )


# ── Source 1: registry live feed ──────────────────────────────────────────────

def feed_record(dev: SyncDevice, payload: Dict[str, Any], polled_at: datetime) -> Optional[Dict[str, Any]]:
    """
    Turn a live-feed response into a reading record. The reading's own
    timestamp is used when the manufacturer supplies one; otherwise the poll
    time stands in (IQAir's API carries no timestamp).
    """
    readings = {k: v for k, v in payload.items() if k not in _FEED_META_KEYS}
    if not readings:
        return None
    ts = parse_record_time(readings.pop("timestamp", None) or readings.pop("created_at", None)) or polled_at
    return {**readings, "device_name": dev.device_name, "datetime": ts}


async def fetch_live_feed(
    client: httpx.AsyncClient,
    dev: SyncDevice,
    params: Dict[str, str],
    headers: Dict[str, str],
) -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Latest reading for ``dev`` from the registry feed endpoint.
    Returns ``(payload, outcome)`` with outcome ``ok`` / ``not_found`` / ``failed``.
    """
    url = f"{settings.PLATFORM_BASE_URL}{FEED_PATH}"
    response = await _request_with_retries(
        client, "GET", url, params={**params, "serial_number": dev.serial_number}, headers=headers,
    )
    if response is None:
        return None, "failed"
    if response.status_code == 404:
        return None, "not_found"
    if response.status_code != 200:
        logger.warning(
            f"[External Feed] HTTP {response.status_code} for {dev.device_name} "
            f"({dev.network_id}): {_body_snippet(response, 200)}"
        )
        return None, "failed"
    try:
        payload = response.json()
    except ValueError:
        return None, "failed"
    if not isinstance(payload, dict) or payload.get("success") is False:
        return None, "failed"
    return payload, "ok"


async def fetch_current_reading(
    client: httpx.AsyncClient,
    dev: SyncDevice,
    params: Dict[str, str],
    headers: Dict[str, str],
    world_readings: Optional[Dict[str, Dict[str, Any]]] = None,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """
    Latest reading for one external device: straight from the manufacturer
    when a direct live source applies (``world_readings`` reuses one bulk
    AirGradient world call), else through the registry feed.
    Returns ``(payload, outcome)`` like ``fetch_live_feed``.
    """
    direct = direct_live_source_for(dev)
    if direct is None:
        return await fetch_live_feed(client, dev, params, headers)
    if isinstance(direct, AirGradientWorldSource) and world_readings is not None:
        item = world_readings.get(airgradient_location_id(dev))
        payload, outcome = (item, "ok") if item else (None, "not_found")
    else:
        payload, outcome = await direct.fetch_current(client, dev)
    if outcome == "not_found" and dev.serial_number and normalize_network(dev.network_id) in feed_networks():
        # Not on the public map after all; the registry adapter may still reach it.
        payload, outcome = await fetch_live_feed(client, dev, params, headers)
    return payload, outcome


def store_device_rows(
    db: Session, rows: List[Dict[str, Any]], device_id: Optional[str], now_utc: datetime,
) -> Tuple[int, int, int]:
    """
    Upsert one device's raw rows and rebuild the hourly and daily aggregates
    of the days they touch. Returns ``(raw, hourly, daily)`` counts.
    """
    raw = crud_device_data.upsert_raw_data(db, rows)
    hourly, daily = recompute_aggregates_from_db(
        db, rows[0]["channel_id"], device_id, [r["created_at_ts"] for r in rows], now_utc,
    )
    return raw, hourly, daily


async def poll_external_feeds() -> Dict[str, Any]:
    """
    Poll the registry live feed once for every external device on a network
    with a working adapter, store the reading as a raw row and refresh the
    hour's and day's aggregates.
    """
    now_utc = datetime.now(timezone.utc)
    summary = FeedPollSummary()

    db = SessionLocal()
    try:
        ensure_manufacturer_profiles(db)
        assign_profiles_to_external_devices(db)
        devices = select_feed_devices(db)
        slot_maps = _slot_maps_for(db, devices)
    finally:
        db.close()

    summary.devices = len(devices)
    if not devices:
        logger.info("[External Feed] No devices on a live-feed network")
        return {"success": True, "message": "No eligible devices", **summary.__dict__}

    params, headers = _platform_auth()
    world = AirGradientWorldSource()
    async with httpx.AsyncClient(timeout=60.0, follow_redirects=True) as client:
        # One tokenless call covers every public AirGradient device.
        world_readings = None
        if any(isinstance(direct_live_source_for(d), AirGradientWorldSource) for d in devices):
            world_readings = await world.fetch_all_current(client)

        for dev in devices:
            if direct_live_source_for(dev) is not None:
                summary.direct += 1
            payload, outcome = await fetch_current_reading(client, dev, params, headers, world_readings)
            summary.polled += 1
            if outcome == "not_found":
                summary.not_found += 1
                continue
            if outcome != "ok" or payload is None:
                summary.failed += 1
                continue
            record = feed_record(dev, payload, now_utc)
            rows = build_raw_rows([record] if record else [], {dev.device_name: dev}, slot_maps)
            if not rows:
                continue
            summary.readings += 1
            db = SessionLocal()
            try:
                raw, hourly, daily = store_device_rows(db, rows, dev.device_id, now_utc)
                summary.raw_records += raw
                summary.hourly_records += hourly
                summary.daily_records += daily
            except Exception as e:
                logger.error(f"[External Feed] storing reading for {dev.device_name} failed: {e}")
            finally:
                db.close()

    message = (
        f"Polled {summary.polled} devices ({summary.direct} straight from the manufacturer): "
        f"{summary.readings} readings stored, {summary.not_found} unknown to the manufacturer, "
        f"{summary.failed} failed"
    )
    logger.info(f"[External Feed] {message}")
    return {"success": True, "message": message, **summary.__dict__}


# ── Orchestrator ──────────────────────────────────────────────────────────────

async def _sync_direct(
    client: httpx.AsyncClient,
    devices: List[SyncDevice],
    range_start: date,
    range_end: date,
    devices_by_name: Dict[str, SyncDevice],
    slot_maps: Dict[str, Dict[str, str]],
    now_utc: datetime,
    summary: SyncSummary,
) -> List[SyncDevice]:
    """
    Fetch history straight from the manufacturer for devices with a direct
    source. Returns the devices that still need the analytics fallback.
    """
    fallback: List[SyncDevice] = []
    for dev in devices:
        source = direct_source_for(dev)
        if source is None:
            fallback.append(dev)
            continue
        db = SessionLocal()
        try:
            missing = missing_dates_for_device(db, dev, range_start, range_end)
        finally:
            db.close()
        summary.direct_devices += 1
        if not missing:
            continue
        summary.direct_requests += 1
        records, ok = await source.fetch(client, dev, min(missing), max(missing))
        summary.records += len(records)
        rows = build_raw_rows(records, devices_by_name, slot_maps)
        if rows:
            # A partial fetch keeps its days incomplete; the analytics fallback below
            # (or the next run) fills them in and completes them.
            _upsert_rows(rows, now_utc, summary, complete=ok)
        if not ok:
            summary.direct_failed += 1
            fallback.append(dev)
    return fallback


async def sync_external_device_data(
    days: int = 14,
    start_date: Optional[str] = None,
    end_date: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Backfill readings for every external-manufacturer device.

    1. Seed/assign manufacturer profiles so each device has a slot layout.
    2. Devices with a direct manufacturer source fetch their missing days
       straight from the manufacturer API.
    3. Everything else (and any device whose direct fetch failed) is fetched
       from ``/analytics/raw-data`` per (network, category).
    4. Upsert raw rows and recompute hourly/daily aggregates.

    Retention cleanup is shared with the ThingSpeak job, which runs first.
    """
    now_utc = datetime.now(timezone.utc)
    range_end = date.fromisoformat(end_date) if end_date else now_utc.date()
    range_start = date.fromisoformat(start_date) if start_date else (now_utc - timedelta(days=days)).date()
    summary = SyncSummary()

    db = SessionLocal()
    try:
        seeded = ensure_manufacturer_profiles(db)
        summary.profiles_created = seeded.get("created", [])
        summary.profiles_assigned = assign_profiles_to_external_devices(db)
        devices = select_external_devices(db)
        summary.devices = len(devices)
        if not devices:
            logger.info("[External Sync] No external-manufacturer devices to sync")
            return {"success": True, "message": "No eligible devices", **summary.__dict__}
        slot_maps = _slot_maps_for(db, devices)
        devices_by_name = {d.device_name: d for d in devices}
    finally:
        db.close()

    params, headers = _platform_auth()
    if not params and not headers:
        logger.warning("[External Sync] No PLATFORM_API_TOKEN or TOKEN configured; platform calls will be unauthenticated")

    async with httpx.AsyncClient(timeout=120.0, follow_redirects=True) as client:
        remaining = await _sync_direct(
            client, devices, range_start, range_end, devices_by_name, slot_maps, now_utc, summary,
        )

        db = SessionLocal()
        try:
            groups = plan_fetch_groups(db, remaining, range_start, range_end)
        finally:
            db.close()
        summary.groups = len(groups)
        logger.info(
            f"[External Sync] {summary.devices} devices ({summary.direct_devices} direct), "
            f"{len(groups)} raw-data requests ({range_start} → {range_end})"
        )

        raw_refused: Set[str] = set()
        hourly_refused: Set[str] = set()
        for idx, group in enumerate(groups, start=1):
            logger.info(
                f"[External Sync] Request {idx}/{len(groups)}: network={group.network} "
                f"category={group.category} devices={len(group.device_names)} "
                f"{group.start_date} → {group.end_date}"
            )
            records, ok, hourly = await fetch_group_readings(
                client, group, params, headers, summary, raw_refused, hourly_refused,
            )
            if not ok:
                summary.failed_groups += 1
            summary.records += len(records)
            rows = build_raw_rows(records, devices_by_name, slot_maps)
            if hourly:
                mark_hourly_means(rows)
            if rows:
                # Pages fetched before a failure are kept, but their days stay
                # incomplete so the next run fetches the missing readings.
                # Hourly means only fill hours that hold no reading yet.
                _upsert_rows(rows, now_utc, summary, complete=ok, fill_gaps_only=hourly)

    message = (
        f"Synced {summary.raw_records} raw, {summary.hourly_records} hourly, "
        f"{summary.daily_records} daily records for {summary.devices} external devices "
        f"({summary.direct_requests} direct requests, {summary.direct_failed} failed; "
        f"{summary.failed_groups}/{summary.groups} analytics groups failed"
        + (
            f"; {summary.hourly_requests} hourly fallback "
            f"attempt{'' if summary.hourly_requests == 1 else 's'} for "
            f"{', '.join(summary.raw_refused_months)}"
            if summary.raw_refused_months else ""
        )
        + ")"
    )
    logger.info(f"[External Sync] Complete: {message}")
    return {
        "success": summary.failed_groups == 0 and summary.direct_failed == 0,
        "message": message,
        "date_range": f"{range_start} → {range_end}",
        **summary.__dict__,
    }
