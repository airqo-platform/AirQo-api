"""
Device sync followed by site sync, shared by the "Sync Devices" button
(POST /devices/sync) and the daily scheduled sync.
"""
import logging
from typing import Any, Dict

from app.db.session import SessionLocal
from app.services import device_service, site_service

logger = logging.getLogger(__name__)


async def sync_devices_and_sites(token: str) -> Dict[str, Any]:
    """Mirror every platform device, then every site, with its own DB session.

    Devices only carry a site_id; coordinates live on sync_site, so sites are
    refreshed afterwards to cover devices deployed to newly created sites.
    Failures are logged rather than raised; the two results are returned.
    """
    results: Dict[str, Any] = {"devices": None, "sites": None}
    db = SessionLocal()
    try:
        try:
            result = await device_service.sync_devices(db, token) or {}
            results["devices"] = result
            if result.get("success", True):
                logger.info(f"[Device Sync] {result.get('message')}")
            else:
                logger.error(f"[Device Sync] Failed: {result.get('message')}")
        except Exception as e:
            logger.exception(f"Device sync failed: {e}")
            db.rollback()
        try:
            result = await site_service.sync_sites(db, token) or {}
            results["sites"] = result
            if result.get("success", True):
                logger.info(f"[Site Sync] Sync after device sync completed: {result.get('message')}")
            else:
                logger.error(f"[Site Sync] Sync after device sync failed: {result.get('message')}")
        except Exception as e:
            logger.exception(f"Site sync after device sync failed: {e}")
    finally:
        db.close()
    return results
