from uuid import UUID
from pydantic import BaseModel, ConfigDict, Field
from typing import List, Optional, Union, Dict, Any

class DeviceBase(BaseModel):
    device_id: str
    network_id: Optional[str] = None
    profile_id: Optional[Union[UUID, str]] = None
    current_firmware: Optional[str] = None
    previous_firmware: Optional[str] = None
    target_firmware: Optional[str] = None
    file_upload_state: Optional[bool] = False
    firmware_download_state: Optional[str] = None
    device_number: Optional[int] = None
    writeKey: Optional[str] = None
    readKey: Optional[str] = None

class DeviceBeaconData(BaseModel):
    network_id: Optional[str] = None   # sensor manufacturer / network (airqo, airgradient, ...)
    site_id: Optional[str] = None
    profile_id: Optional[Union[UUID, str]] = None
    current_firmware: Optional[str] = None
    previous_firmware: Optional[str] = None
    # Firmware version the device should install next; set in Beacon.
    target_firmware: Optional[str] = None
    file_upload_state: Optional[bool] = False
    firmware_download_state: Optional[str] = None
    device_number: Optional[int] = None
    writeKey: Optional[str] = None
    readKey: Optional[str] = None
    status: Optional[str] = None
    # Non-airqo manufacturers identify devices by serial number + manufacturer API URL.
    serial_number: Optional[str] = None
    api_code: Optional[str] = None
    auth_required: Optional[bool] = None
    data_source: Optional[str] = None  # thingspeak | external_api | none

class DeviceCategory(BaseModel):
    level: str
    category: Optional[str] = None
    description: Optional[str] = None

class DeviceDetail(BaseModel):
    model_config = ConfigDict(extra="allow", populate_by_name=True)

    id: str = Field(alias="_id")
    beacon_data: Optional[DeviceBeaconData] = None
    category_hierarchy: List[DeviceCategory] = []

class MetaData(BaseModel):
    total: Optional[int] = None
    totalResults: Optional[int] = None
    limit: Optional[int] = None
    skip: Optional[int] = None
    page: Optional[int] = None
    totalPages: Optional[int] = None
    detailLevel: Optional[str] = None
    usedCache: Optional[bool] = None
    nextPage: Optional[str] = None
    totalDevices: Optional[int] = None
    devicesInAtLeastOneCohort: Optional[int] = None
    deployedDevices: Optional[int] = None
    onlineDevices: Optional[int] = None
    offlineDevices: Optional[int] = None

class PerformanceDay(BaseModel):
    """One UTC day of a cohort, site or grid, returned by lists with ``includeSeries=false``."""
    date: str
    uptime: float
    error_margin: Optional[float] = None
    correlation: Optional[float] = None

class DeviceMetadataResponse(BaseModel):
    success: bool
    message: str
    meta: Optional[MetaData] = None
    beacon_data: Dict[str, Any]

class DeviceConfigDataResponse(BaseModel):
    success: bool
    message: str
    meta: Optional[MetaData] = None
    beacon_data: Dict[str, Any]

class DevicePerformance(BaseModel):
    """
    New shape backed by the local sync_*_device_data tables. The legacy
    fields (`sensor_error_margin`, `s1_pm2_5_average`, ...) are kept
    optional so older clients keep parsing successfully during the
    transition period.
    """
    model_config = ConfigDict(extra="allow")

    device_name: str
    category: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    uptime: float = 0.0
    data_completeness: float = 0.0
    averages: Dict[str, Any] = {}
    data: List[Dict[str, Any]] = []

    # Legacy fields — no longer populated by the new path.
    sensor_error_margin: Optional[float] = None
    s1_pm2_5_average: Optional[float] = None
    s2_pm2_5_average: Optional[float] = None
    correlation: Optional[float] = None
    realtime_conc_average: Optional[float] = None
    short_time_conc_average: Optional[float] = None
    hourly_conc_average: Optional[float] = None
    raw_data: List[Dict[str, Any]] = []

class DevicePerformanceResponse(BaseModel):
    success: bool
    message: str
    data: List[DevicePerformance] = []

class DeviceFilesResponse(BaseModel):
    success: bool
    message: str
    data: List[Any] = []

class DeviceUpsertResponse(BaseModel):
    success: bool
    message: str


class KeyValuePayload(BaseModel):
    values: Dict[str, Any]


class DeviceTargetFirmwareUpdate(BaseModel):
    """Body of PATCH /devices/{id}/firmware.

    Only the target can be set here. Network and the other registry fields come
    from the platform on every device sync, so they are changed in Vertex.
    """
    model_config = ConfigDict(extra="forbid")

    target_firmware: Optional[str] = Field(
        ..., description="Firmware version the device should install next; null clears it"
    )


class DeviceFirmwareState(BaseModel):
    device_id: str
    device_name: Optional[str] = None
    current_firmware: Optional[str] = None
    previous_firmware: Optional[str] = None
    target_firmware: Optional[str] = None
    firmware_download_state: Optional[str] = None


class DeviceFirmwareResponse(BaseModel):
    success: bool
    message: str
    data: Optional[DeviceFirmwareState] = None


# The most devices one bulk request may change.
MAX_BULK_FIRMWARE_DEVICES = 500


class DeviceTargetFirmwareBulkUpdate(BaseModel):
    """Body of PATCH /devices/firmware: one target for several devices, all or none."""
    model_config = ConfigDict(extra="forbid")

    device_ids: List[str] = Field(..., min_length=1, max_length=MAX_BULK_FIRMWARE_DEVICES,
                                  description="Registry ids of the devices to change")
    target_firmware: Optional[str] = Field(
        ..., description="Firmware version the devices should install next; null cancels their pending update"
    )


class DeviceFirmwareBulkResponse(BaseModel):
    success: bool
    message: str
    updated: int
    data: List[DeviceFirmwareState] = []

class DeviceResponse(BaseModel):
    success: bool
    message: str
    meta: Optional[MetaData] = None
    devices: List[DeviceDetail] = []

class SingleDeviceResponse(BaseModel):
    success: bool
    message: str
    data: Optional[DeviceDetail] = None

class DeviceSyncResponse(BaseModel):
    success: bool
    message: str
    updates_count: Optional[int] = None
    new_count: Optional[int] = None
