from typing import List, Literal, Optional
from datetime import datetime
import uuid as uuid_pkg
from pydantic import BaseModel
from app.models.firmware import FirmwareBase, FirmwareType

from app.schemas.vendor import VendorResponse

class FirmwareCreate(FirmwareBase):
    pass

class FirmwareUpdate(FirmwareBase):
    firmware_version: Optional[str] = None
    firmware_string: Optional[str] = None
    firmware_type: Optional[FirmwareType] = None
    vendor_id: Optional[uuid_pkg.UUID] = None

class FirmwareRead(FirmwareBase):
    id: uuid_pkg.UUID
    vendor: Optional[VendorResponse] = None
    created_at: datetime
    updated_at: Optional[datetime]


# Where a device stands with one firmware version:
#   installed - it runs this version and nothing else is waiting
#   pending   - it has been told to install this version and doesn't run it yet
#   moving    - it runs this version but has been told to install another one
#   other     - neither (only listed with state=available, to pick devices to give it)
FirmwareDeviceState = Literal["installed", "pending", "moving", "other"]


class FirmwareSummary(BaseModel):
    id: uuid_pkg.UUID
    firmware_version: str
    firmware_type: Optional[FirmwareType] = None
    description: Optional[str] = None
    created_at: Optional[datetime] = None


class FirmwareDevice(BaseModel):
    device_id: str
    device_name: Optional[str] = None
    network_id: Optional[str] = None
    category: Optional[str] = None
    site_id: Optional[str] = None
    status: Optional[str] = None  # deployment status from the platform
    current_firmware: Optional[str] = None
    previous_firmware: Optional[str] = None
    target_firmware: Optional[str] = None
    firmware_download_state: Optional[str] = None
    firmware_state: FirmwareDeviceState
    last_seen_at: Optional[datetime] = None
    is_online: bool = False


class FirmwareDeviceCounts(BaseModel):
    all: int = 0
    installed: int = 0  # runs this version, whether or not another one is waiting
    pending: int = 0


class FirmwareDevicesMeta(BaseModel):
    total: int
    skip: int
    limit: int
    counts: FirmwareDeviceCounts


class FirmwareDevicesResponse(BaseModel):
    success: bool
    message: str
    firmware: FirmwareSummary
    meta: FirmwareDevicesMeta
    devices: List[FirmwareDevice] = []
