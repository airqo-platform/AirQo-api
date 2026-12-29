"""
Routes that devices call themselves, with their own key instead of a person's sign-in.

The staging gateway lets /api/v1/beacon/device-access/ through without an AirQo
sign-in or API token, so there these routes are the only check. Production's does
not yet: requests there need an API token as well. Every route here sits
behind authenticated_device (set on the router, so a new route cannot skip it):
the device sends its number (ThingSpeak channel ID) and its read key in the
X-Device-Number and X-Device-Key headers, and reads and saves its own data only.

Wrong keys are counted for each device number from each client address, and for
the address as a whole. Past MAX_FAILURES for one number, or MAX_ADDRESS_FAILURES in
all, within FAILURE_WINDOW_S, that address gets 429 until the window passes. The
per-number limit keeps one misconfigured device from locking out others that share
its public address (common on mobile networks). The counts are kept in this
process, so each API replica keeps its own.
"""
import hmac
import logging
import threading
import time
from collections import defaultdict, deque
from typing import Deque, Dict, Optional, Type, TypeVar

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException, Query, Request
from fastapi.exceptions import RequestValidationError
from pydantic import BaseModel, ValidationError
from sqlalchemy.orm import Session

from app.api.v1.firmware import download_firmware_file_by_id
from app.db.session import get_db
from app.models.firmware import Firmware
from app.models.sync import SyncDevice
from app.schemas.device_ingest import DeviceDataIn, DeviceFirmwareIn
from app.services import device_ingest_service, device_service

logger = logging.getLogger(__name__)

MAX_FAILURES = 10
MAX_ADDRESS_FAILURES = 100
FAILURE_WINDOW_S = 10 * 60
# Above this many counted numbers and addresses, drop the ones whose window has passed
MAX_TRACKED = 10_000

# device_number is a 32-bit column: a bigger number is nobody's, and the database refuses it
MAX_DEVICE_NUMBER = 2**31 - 1

# Every field, metadata and config value at its longest fits well within this
MAX_DATA_BYTES = 16 * 1024

_failures: Dict[str, Deque[float]] = defaultdict(deque)
_failures_lock = threading.Lock()


def reset_failures() -> None:
    """Forget every counted failure (tests and restarts)."""
    with _failures_lock:
        _failures.clear()


def _client_address(request: Request) -> str:
    # The gateway sets X-Real-IP to the caller's address; direct calls use the socket's.
    real_ip = request.headers.get("x-real-ip")
    if real_ip:
        return real_ip.strip()
    return request.client.host if request.client else "unknown"


def _recent_failures(bucket: str, now: float) -> Deque[float]:
    times = _failures.get(bucket)
    if times is None:
        return deque()
    while times and now - times[0] > FAILURE_WINDOW_S:
        times.popleft()
    return times


def _parse_device_number(value: Optional[str]) -> Optional[int]:
    """The number in the header, or None if no device can have it."""
    try:
        number = int((value or "").strip())
    except ValueError:
        return None
    return number if 0 < number <= MAX_DEVICE_NUMBER else None


def _buckets(address: str, number: Optional[int]):
    # The parsed number, so that "1001" and "01001" count as the same device
    return ((f"{address}|{number}", MAX_FAILURES), (address, MAX_ADDRESS_FAILURES))


def _check_not_blocked(address: str, number: Optional[int]) -> None:
    now = time.monotonic()
    with _failures_lock:
        for bucket, limit in _buckets(address, number):
            times = _recent_failures(bucket, now)
            if len(times) >= limit:
                retry_after = int(FAILURE_WINDOW_S - (now - times[0])) + 1
                raise HTTPException(
                    status_code=429,
                    detail="Too many failed attempts. Try again later.",
                    headers={"Retry-After": str(retry_after)},
                )


def _count_failure(address: str, number: Optional[int]) -> None:
    now = time.monotonic()
    with _failures_lock:
        if len(_failures) > MAX_TRACKED:
            for bucket in [b for b, t in _failures.items() if not t or now - t[-1] > FAILURE_WINDOW_S]:
                del _failures[bucket]
        for bucket, _ in _buckets(address, number):
            _recent_failures(bucket, now)
            _failures[bucket].append(now)


def _keys_match(given: str, stored: Optional[str]) -> bool:
    if not stored:
        return False
    return hmac.compare_digest(given.encode(), stored.encode())


def authenticated_device(
    request: Request,
    device_number: Optional[str] = Header(None, alias="X-Device-Number"),
    device_key: Optional[str] = Header(None, alias="X-Device-Key"),
    db: Session = Depends(get_db),
) -> SyncDevice:
    """The device making the request, proven by its number and read key.

    An unknown number and a wrong key get the same answer, so the routes don't
    reveal which devices exist.
    """
    address = _client_address(request)
    number = _parse_device_number(device_number)
    _check_not_blocked(address, number)
    key = (device_key or "").strip()

    device = None
    if number is not None and key:
        # Device numbers come from each network's channels, so check every match.
        for candidate in db.query(SyncDevice).filter(SyncDevice.device_number == number).all():
            if _keys_match(key, candidate.readKey):
                device = candidate
                break

    if device is None:
        _count_failure(address, number)
        logger.warning("device-access: rejected device number %r from %s", device_number, address)
        raise HTTPException(
            status_code=401,
            detail="Unknown device or wrong key. Send X-Device-Number and X-Device-Key.",
        )
    return device


router = APIRouter(dependencies=[Depends(authenticated_device)])


def _assigned_firmware(db: Session, device: SyncDevice) -> Optional[Firmware]:
    if not device.target_firmware:
        return None
    return db.query(Firmware).filter(Firmware.firmware_version == device.target_firmware).first()


def _firmware_answer(db: Session, device: SyncDevice) -> dict:
    # Flat, so small devices can read it without a JSON library
    firmware = _assigned_firmware(db, device)
    return {
        "device_number": device.device_number,
        "current_firmware": device.current_firmware,
        "target_firmware": firmware.firmware_version if firmware else None,
        "firmware_id": str(firmware.id) if firmware else None,
        "firmware_type": firmware.firmware_type if firmware else None,
        "firmware_bin_size": firmware.firmware_bin_size if firmware else None,
        "crc32": firmware.crc32 if firmware else None,
        "has_bin": bool(firmware and firmware.firmware_string),
        "has_hex": bool(firmware and firmware.firmware_string_hex),
        "has_bootloader": bool(firmware and firmware.firmware_string_bootloader),
    }


@router.get("/firmware")
def get_assigned_firmware(
    device: SyncDevice = Depends(authenticated_device),
    db: Session = Depends(get_db),
):
    """The firmware Beacon wants this device to run (its target firmware), if any.

    target_firmware is null when nothing is assigned. The device compares it
    with the version it runs, then downloads it from /firmware/download.
    """
    return _firmware_answer(db, device)


@router.get("/firmware/download")
def download_assigned_firmware(
    request: Request,
    file_type: str = Query("bin", description="bin, hex or bootloader"),
    firmware_version: Optional[str] = Query(
        None,
        description="The version the device was told to install. If Beacon has assigned "
                    "another one since, the answer is 409 and the device should check again.",
    ),
    device: SyncDevice = Depends(authenticated_device),
    db: Session = Depends(get_db),
):
    """Download this device's assigned firmware. Supports Range requests."""
    firmware = _assigned_firmware(db, device)
    if firmware is None:
        raise HTTPException(status_code=404, detail="No firmware is assigned to this device.")
    if firmware_version and firmware_version != firmware.firmware_version:
        raise HTTPException(
            status_code=409,
            detail=f"This device is now assigned {firmware.firmware_version}; check again.",
        )
    return download_firmware_file_by_id(request, str(firmware.id), file_type, db)


Body = TypeVar("Body", bound=BaseModel)


async def _read_body(request: Request, schema: Type[Body]) -> Body:
    """The request's body, checked.

    Read here rather than declared as a body parameter: FastAPI reads those in
    full before it runs any dependency, so anyone could make Beacon load a huge
    body without a key. Call it from a dependency that needs authenticated_device.
    """
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_DATA_BYTES:
            raise HTTPException(status_code=413, detail=f"Send at most {MAX_DATA_BYTES} bytes.")
    try:
        return schema.model_validate_json(bytes(body))
    except ValidationError as e:
        # Short answers for small devices: what is wrong and where, without echoing the body
        raise RequestValidationError(e.errors(include_url=False, include_context=False, include_input=False))


def _body_docs(schema: Type[BaseModel]) -> dict:
    """Shows the body in the API docs, which FastAPI can't work out from _read_body."""
    return {"requestBody": {"required": True, "content": {"application/json": {"schema": schema.model_json_schema()}}}}


async def _reported_firmware(request: Request, _: SyncDevice = Depends(authenticated_device)) -> DeviceFirmwareIn:
    return await _read_body(request, DeviceFirmwareIn)


@router.post("/firmware", openapi_extra=_body_docs(DeviceFirmwareIn))
def report_running_firmware(
    report: DeviceFirmwareIn = Depends(_reported_firmware),
    device: SyncDevice = Depends(authenticated_device),
    db: Session = Depends(get_db),
):
    """Save the firmware version this device runs.

    Send it after every start: that covers a finished update and one that was
    rolled back. The answer is the one GET /firmware gives, so the same request
    also tells the device whether another version is waiting for it.
    """
    device_service.record_running_firmware(db, device, report.firmware_version)
    return _firmware_answer(db, device)


async def _device_data(request: Request, _: SyncDevice = Depends(authenticated_device)) -> DeviceDataIn:
    return await _read_body(request, DeviceDataIn)


@router.post("/data", status_code=201, openapi_extra=_body_docs(DeviceDataIn))
def post_device_data(
    background_tasks: BackgroundTasks,
    data: DeviceDataIn = Depends(_device_data),
    device: SyncDevice = Depends(authenticated_device),
    db: Session = Depends(get_db),
):
    """Save readings (field_data), metadata and config_data from this device, any or all of them.

    All of it is saved, or none. saved counts the values kept from each group;
    a reading that isn't a number is kept as empty and not counted.
    """
    stored = device_ingest_service.save_device_data(db, device, data)
    if data.field_data:
        background_tasks.add_task(
            device_ingest_service.refresh_averages,
            stored["channel_id"], stored["device_id"], stored["created_at"],
        )
    return {
        "device_number": stored["device_number"],
        "created_at": stored["created_at"],
        "saved": {
            group: sum(value is not None for value in getattr(data, group).values())
            for group in ("field_data", "metadata", "config_data")
        },
    }
