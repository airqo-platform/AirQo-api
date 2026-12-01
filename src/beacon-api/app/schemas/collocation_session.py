"""Request bodies for collocation sessions."""
from datetime import datetime
from typing import Any, Dict, List, Optional

from pydantic import BaseModel, ConfigDict, Field, field_validator


class SessionLocation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    site_id: Optional[str] = None
    latitude: Optional[float] = Field(None, ge=-90, le=90)
    longitude: Optional[float] = Field(None, ge=-180, le=180)
    label: Optional[str] = Field(None, max_length=255)


class DeviceFilter(BaseModel):
    """Narrows "all organisation devices" when a session is created."""
    model_config = ConfigDict(extra="forbid")

    network: Optional[str] = None
    category: Optional[str] = None
    cohort_id: Optional[str] = None


class CollocationSessionCreate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: str = Field(..., min_length=1, max_length=255)
    notes: Optional[str] = Field(None, max_length=5000)
    start_now: bool = True
    start_at: Optional[datetime] = None
    end_at: Optional[datetime] = None
    device_ids: List[str] = Field(default_factory=list)
    all_devices: bool = False
    device_filter: Optional[DeviceFilter] = None
    skip_busy: bool = False
    same_location: bool = True
    location: Optional[SessionLocation] = None
    reference_device_ids: List[str] = Field(default_factory=list)
    primary_reference_id: Optional[str] = None
    reference_time_offsets: Dict[str, int] = Field(default_factory=dict)
    targets: Dict[str, Any] = Field(default_factory=dict)
    options: Dict[str, Any] = Field(default_factory=dict)
    timezone: Optional[str] = Field(None, max_length=64)

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: str) -> str:
        value = value.strip()
        if not value:
            raise ValueError("Give the session a name.")
        return value

    @field_validator("reference_time_offsets")
    @classmethod
    def _offsets(cls, value: Dict[str, int]) -> Dict[str, int]:
        for key, hours in value.items():
            if not -6 <= int(hours) <= 6:
                raise ValueError(f"The time offset for {key} must be between -6 and 6 hours.")
        return value


class CollocationSessionUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")

    name: Optional[str] = Field(None, min_length=1, max_length=255)
    notes: Optional[str] = Field(None, max_length=5000)
    start_at: Optional[datetime] = None
    end_at: Optional[datetime] = None
    clear_end_at: bool = False
    same_location: Optional[bool] = None
    location: Optional[SessionLocation] = None
    add_device_ids: List[str] = Field(default_factory=list)
    remove_device_ids: List[str] = Field(default_factory=list)
    remove_reason: Optional[str] = Field(None, max_length=255)
    skip_busy: bool = False
    reference_device_ids: Optional[List[str]] = None
    primary_reference_id: Optional[str] = None
    reference_time_offsets: Optional[Dict[str, int]] = None
    targets: Optional[Dict[str, Any]] = None
    options: Optional[Dict[str, Any]] = None
    timezone: Optional[str] = Field(None, max_length=64)

    @field_validator("name")
    @classmethod
    def _strip_name(cls, value: Optional[str]) -> Optional[str]:
        if value is None:
            return value
        value = value.strip()
        if not value:
            raise ValueError("Give the session a name.")
        return value

    @field_validator("reference_time_offsets")
    @classmethod
    def _offsets(cls, value: Optional[Dict[str, int]]) -> Optional[Dict[str, int]]:
        for key, hours in (value or {}).items():
            if not -6 <= int(hours) <= 6:
                raise ValueError(f"The time offset for {key} must be between -6 and 6 hours.")
        return value


class CollocationSessionStart(BaseModel):
    model_config = ConfigDict(extra="forbid")

    skip_busy: bool = False
