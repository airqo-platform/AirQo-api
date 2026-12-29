"""
Data that devices send to Beacon themselves (POST /device-access/data).

Readings go where the ThingSpeak and live-feed syncs put theirs, so every view
of a device shows them. Metadata and config each become a new dated row.
"""
import logging
from datetime import datetime, timezone
from typing import Any, Dict, Optional

from sqlalchemy.orm import Session

from app.crud import crud_device_data
from app.db.session import SessionLocal
from app.models.sync import SyncConfigValues, SyncDevice, SyncMetadataValues
from app.schemas.device_ingest import DeviceDataIn
from app.services import external_sync_service as ext
from app.utils.networks import device_source_key

logger = logging.getLogger(__name__)


def save_device_data(
    db: Session, device: SyncDevice, data: DeviceDataIn, now_utc: Optional[datetime] = None,
) -> Dict[str, Any]:
    """Save everything ``data`` holds, or nothing if any of it fails.

    A reading's ``entry_id`` is its time in seconds, so a device that sends the
    same reading again (same ``created_at``) replaces it instead of adding one.
    """
    at = data.created_at or now_utc or datetime.now(timezone.utc)
    result = {
        "device_number": device.device_number,
        "channel_id": device_source_key(device.network_id, device.device_id, device.device_number),
        "device_id": device.device_id,
        "created_at": at,
    }
    if data.metadata:
        db.add(SyncMetadataValues(device_id=device.device_id, created_at=at, **data.metadata))
    if data.config_data:
        db.add(SyncConfigValues(device_id=device.device_id, created_at=at, **data.config_data))
    if data.field_data:
        # Commits the session, and with it the rows added above
        crud_device_data.upsert_raw_data(db, [{
            "channel_id": result["channel_id"],
            "device_id": result["device_id"],
            "entry_id": int(at.timestamp()),
            "created_at_ts": at,
            **data.field_data,
        }])
    else:
        db.commit()
    return result


def refresh_averages(channel_id: str, device_id: str, at: datetime) -> None:
    """Rebuild the hourly and daily averages of the day a reading belongs to.

    Runs after the device has its answer. The day stays incomplete, because the
    nightly sync skips complete days and the device's other readings for the
    day may still be on ThingSpeak.
    """
    db = SessionLocal()
    try:
        ext.recompute_aggregates_from_db(
            db, channel_id, device_id, [at], datetime.now(timezone.utc), mark_complete=False,
        )
    except Exception as e:
        # The reading is saved; the next one, or the nightly sync, rebuilds the averages
        logger.error(f"[Device Data] averages for {device_id} not rebuilt: {e}")
    finally:
        db.close()
