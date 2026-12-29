import asyncio
import logging
from zoneinfo import ZoneInfo
from apscheduler.schedulers.asyncio import AsyncIOScheduler
from apscheduler.schedulers import SchedulerAlreadyRunningError
from app.services.thingspeak_sync_service import sync_device_data
from app.services.external_sync_service import sync_external_device_data, poll_external_feeds
from app.services.diagnostics.daily import run_daily_diagnostics_async, cleanup_old_daily_diagnostics
from app.services.device_sync_runner import sync_devices_and_sites
from app.core.config import settings
from app.db.locks import advisory_lock
from app.db.session import engine

logger = logging.getLogger(__name__)

# Use an explicit timezone so cron jobs are deterministic across environments
# and unaffected by host timezone or DST transitions.
SCHEDULER_TIMEZONE = ZoneInfo(getattr(settings, "SCHEDULER_TIMEZONE", "UTC"))

# PostgreSQL advisory lock key for the nightly sync. Every replica runs its own
# scheduler, so only the replica that takes this lock runs the job.
NIGHTLY_SYNC_LOCK_KEY = 820261103001

# The daily device sync runs an hour before the 22:00 readings sync, so a
# device added on the platform today has its read key in time for tonight's
# readings. Its own lock key lets it overlap a late-running readings sync.
DAILY_DEVICE_SYNC_HOUR = 21
DEVICE_SYNC_LOCK_KEY = 820261207001

scheduler = AsyncIOScheduler(timezone=SCHEDULER_TIMEZONE)


def _service_token() -> str:
    """beacon-api's own platform JWT (``TOKEN``), with or without its ``JWT `` prefix."""
    jwt = (getattr(settings, "TOKEN", "") or "").strip()
    return jwt.split(" ", 1)[1].strip() if jwt.startswith("JWT ") else jwt


async def scheduled_device_sync():
    """Mirror platform devices, then sites, without anyone pressing "Sync Devices"."""
    token = _service_token()
    if not token:
        logger.warning("Daily device sync skipped: TOKEN is not set.")
        return
    with advisory_lock(engine, DEVICE_SYNC_LOCK_KEY) as acquired:
        if not acquired:
            logger.info("Daily device sync is already running on another replica; skipping.")
            return
        logger.info("Starting scheduled device and site sync...")
        await sync_devices_and_sites(token)

async def scheduled_thingspeak_sync():
    with advisory_lock(engine, NIGHTLY_SYNC_LOCK_KEY) as acquired:
        if not acquired:
            logger.info("Nightly sync is already running on another replica; skipping.")
            return
        await _run_nightly_sync()

async def _run_nightly_sync():
    logger.info("Starting scheduled ThingSpeak data sync...")
    try:
        # Runs the sync orchestrator (default 14 days lookback, but will skip days already synced)
        summary = await sync_device_data()
        logger.info(f"Scheduled ThingSpeak data sync completed: {summary}")
    except Exception as exc:
        logger.exception(f"ThingSpeak sync failed: {exc}")

    # Devices from other manufacturers have no ThingSpeak channel; their
    # readings are backfilled from the platform's analytics raw-data endpoint.
    if settings.EXTERNAL_SYNC_ENABLED:
        logger.info("Starting scheduled external-manufacturer data sync...")
        try:
            summary = await sync_external_device_data()
            logger.info(f"Scheduled external-manufacturer data sync completed: {summary}")
        except Exception as exc:
            logger.exception(f"External-manufacturer data sync failed: {exc}")

    # Diagnose the days the sync just completed. Runs even if the sync failed so
    # earlier days that are still undiagnosed get caught up.
    if settings.DAILY_DIAGNOSTICS_ENABLED:
        await scheduled_daily_diagnostics()

    # Collocation sessions read the hours the sync just stored and the days
    # the diagnosis just evaluated, so they go last. They don't depend on the
    # diagnostics being enabled.
    if settings.COLLOCATION_JOBS_ENABLED:
        await scheduled_collocation_update()

async def scheduled_daily_diagnostics():
    logger.info("Starting scheduled daily device diagnostics...")
    try:
        summary = await run_daily_diagnostics_async()
        logger.info(f"Scheduled daily diagnostics completed: {summary['message']}")
        deleted = await asyncio.to_thread(cleanup_old_daily_diagnostics)
        if deleted:
            logger.info(f"Removed {deleted} expired daily diagnostics.")
    except Exception as exc:
        logger.exception(f"Daily diagnostics failed: {exc}")

async def scheduled_collocation_update():
    logger.info("Starting scheduled collocation session update...")
    try:
        from app.services.collocation.jobs import run_nightly
        summary = await asyncio.to_thread(run_nightly)
        logger.info(f"Scheduled collocation update completed: {summary}")
    except Exception as exc:
        logger.exception(f"Collocation update failed: {exc}")

async def scheduled_external_feed_poll():
    """Latest reading for every external device, straight from the manufacturer via the registry feed."""
    try:
        summary = await poll_external_feeds()
        logger.info(f"External feed poll completed: {summary.get('message')}")
    except Exception as exc:
        logger.exception(f"External feed poll failed: {exc}")

async def expire_inactive_webrtc_sessions_job():
    logger.info("Running scheduled job to expire inactive WebRTC sessions...")
    from app.db.session import AsyncSessionLocal
    from app.services.webrtc.session_service import session_service
    async with AsyncSessionLocal() as db:
        try:
            count = await session_service.expire_inactive_sessions(db, max_age_hours=24)
            if count > 0:
                logger.info(f"Expired {count} inactive WebRTC sessions.")
        except Exception as exc:
            logger.exception(f"WebRTC session expiration job failed: {exc}")

def start_scheduler():
    if not getattr(settings, "SCHEDULER_ENABLED", True):
        logger.info("Scheduler is disabled in settings.")
        return

    if scheduler.running:
        logger.info("Background scheduler is already running; skipping start.")
        return

    logger.info("Starting background scheduler...")
    scheduler._eventloop = None

    # Refresh Beacon's devices and sites from the platform every day at 21:00
    if getattr(settings, "DAILY_DEVICE_SYNC_ENABLED", True):
        scheduler.add_job(
            scheduled_device_sync,
            'cron',
            hour=DAILY_DEVICE_SYNC_HOUR,
            minute=0,
            id='daily_device_sync',
            replace_existing=True,
            timezone=SCHEDULER_TIMEZONE,
        )

    # Run the ThingSpeak sync every day at 22:00
    scheduler.add_job(
        scheduled_thingspeak_sync,
        'cron',
        hour=22,
        minute=0,
        id='thingspeak_daily_sync',
        replace_existing=True,
        timezone=SCHEDULER_TIMEZONE,
    )

    # Poll the live feed of external-manufacturer devices (0 disables)
    poll_minutes = int(getattr(settings, "EXTERNAL_FEED_POLL_MINUTES", 0) or 0)
    if getattr(settings, "EXTERNAL_SYNC_ENABLED", True) and poll_minutes > 0:
        scheduler.add_job(
            scheduled_external_feed_poll,
            'interval',
            minutes=poll_minutes,
            id='external_feed_poll',
            replace_existing=True,
        )

    # Run the WebRTC session expiration job every hour
    scheduler.add_job(
        expire_inactive_webrtc_sessions_job,
        'interval',
        hours=1,
        id='webrtc_session_expiration',
        replace_existing=True,
    )

    try:
        scheduler.start()
    except SchedulerAlreadyRunningError:
        logger.info("Background scheduler was already running.")

def stop_scheduler():
    if scheduler.running:
        logger.info("Stopping background scheduler...")
        scheduler.shutdown(wait=False)
