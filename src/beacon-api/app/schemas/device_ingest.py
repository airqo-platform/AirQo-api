"""What a device sends to POST /device-access/data and /device-access/firmware."""
import math
from datetime import datetime, timedelta, timezone
from typing import Annotated, Any, Dict, Literal, Optional

from pydantic import BaseModel, BeforeValidator, ConfigDict, Field, field_validator, model_validator

# Raw readings are deleted after two weeks, so an older one would not be kept
MAX_AGE = timedelta(days=14)
# Room for a device clock that runs a little fast
MAX_AHEAD = timedelta(minutes=10)

FieldName = Literal[tuple(f"field{i}" for i in range(1, 21))]
MetadataName = Literal[tuple(f"metadata{i}" for i in range(1, 16))]
ConfigName = Literal[tuple(f"config{i}" for i in range(1, 11))]


def _reading(value: Any) -> Optional[float]:
    """A number, or None for a value that isn't one, as the ThingSpeak sync does.

    One broken sensor ("nan", "") must not cost the device its other readings.
    """
    try:
        number = float(value)
    except (TypeError, ValueError, OverflowError):
        return None
    return number if math.isfinite(number) else None


def _text(value: Any) -> Any:
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, (int, float)):
        return str(value)
    if isinstance(value, str) and "\x00" in value:
        raise ValueError("Text cannot contain a NUL character")
    return value


Reading = Annotated[Optional[float], BeforeValidator(_reading)]
Text = Annotated[Optional[Annotated[str, Field(max_length=100)]], BeforeValidator(_text)]


class DeviceDataIn(BaseModel):
    """Readings, metadata and config from one device, any or all of them."""

    model_config = ConfigDict(
        extra="forbid",
        json_schema_extra={
            "example": {
                "created_at": "2026-12-29T09:00:00Z",
                "field_data": {"field1": 21.4, "field2": 30.1, "field7": 3.9},
                "metadata": {"metadata1": "v5.2"},
                "config_data": {"config1": 120},
            }
        },
    )

    created_at: Optional[datetime] = Field(
        None,
        description="When it was measured: ISO 8601 (UTC unless it says otherwise) or Unix seconds. "
                    "The time of arrival when left out.",
    )
    field_data: Dict[FieldName, Reading] = Field(
        default_factory=dict,
        description="Readings, field1 to field20. field8 may be ThingSpeak's comma-separated "
                    "list, which fills field8 to field20.",
    )
    metadata: Dict[MetadataName, Text] = Field(
        default_factory=dict, description="Text of up to 100 characters, metadata1 to metadata15.",
    )
    config_data: Dict[ConfigName, Text] = Field(
        default_factory=dict, description="Text of up to 100 characters, config1 to config10.",
    )

    @field_validator("field_data", mode="before")
    @classmethod
    def _split_field8(cls, value: Any) -> Any:
        """Accept field8 the way devices send it to ThingSpeak: a comma-separated list."""
        if not isinstance(value, dict) or not isinstance(value.get("field8"), str) or "," not in value["field8"]:
            return value
        # Values past field20 have nowhere to go; the ThingSpeak sync leaves them out too
        listed = {f"field{8 + i}": part for i, part in enumerate(value["field8"].split(",")[:13])}
        repeated = sorted((listed.keys() & value.keys()) - {"field8"}, key=lambda name: int(name[5:]))
        if repeated:
            raise ValueError(f"{', '.join(repeated)} sent twice: on its own and inside field8's list")
        return {**value, **listed}

    @field_validator("created_at")
    @classmethod
    def _plausible_time(cls, value: Optional[datetime]) -> Optional[datetime]:
        if value is None:
            return None
        value = value.replace(tzinfo=timezone.utc) if value.tzinfo is None else value.astimezone(timezone.utc)
        now = datetime.now(timezone.utc)
        if value > now + MAX_AHEAD:
            raise ValueError("created_at is in the future. Leave it out to use the time of arrival")
        if value < now - MAX_AGE:
            raise ValueError("created_at is more than 14 days ago. Leave it out to use the time of arrival")
        return value

    @model_validator(mode="after")
    def _not_empty(self) -> "DeviceDataIn":
        if not (self.field_data or self.metadata or self.config_data):
            raise ValueError("Send at least one value in field_data, metadata or config_data")
        return self


class DeviceFirmwareIn(BaseModel):
    """The firmware version a device runs."""

    model_config = ConfigDict(extra="forbid", json_schema_extra={"example": {"firmware_version": "esp32-ota-sample-2"}})

    # Any version, not only ones uploaded to Beacon: a device flashed by hand may run another
    firmware_version: str = Field(
        max_length=100,
        description="The version running now, spelled as in Beacon.",
    )

    @field_validator("firmware_version")
    @classmethod
    def _printable(cls, value: str) -> str:
        value = value.strip()
        if not value or not value.isprintable():
            raise ValueError("Send the version as plain text")
        return value
