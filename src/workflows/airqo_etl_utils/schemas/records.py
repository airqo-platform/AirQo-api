from typing import Any, Dict, Optional, Type

from pydantic import Field

from .base import RecordModel
from ..constants import DeviceNetwork


class ThingSpeakFeed(RecordModel):
    """One feed entry of a ThingSpeak channel, as the ThingSpeak adapter returns it."""

    created_at: str


class AirGradientReading(RecordModel):
    """One AirGradient measurement, as the AirGradient adapter returns it."""

    timestamp: str


class IQAirReading(RecordModel):
    """One IQAir measurement, as the IQAir adapter returns it."""

    ts: str


class LamataReading(RecordModel):
    """One Lamata measurement, as the Lamata adapter returns it."""

    timestamp: str


class WeatherObservation(RecordModel):
    """One reading of one variable at one TAHMO station, as the TAHMO adapter returns it."""

    station: str
    variable: str
    value: Any
    time: Any


class PublishedMeasurement(RecordModel):
    """One measurement in a Kafka message, with the fields that the event check of the device registry requires as text (``src/device-registry/bin/jobs/kafka-consumer.js``)."""

    # The consumer of the device registry leaves out a measurement with an empty device name.
    device_name: str = Field(min_length=1)
    timestamp: str
    site_id: Optional[str] = None


SOURCE_RECORD_MODELS: Dict[str, Type[RecordModel]] = {
    DeviceNetwork.AIRQO.str: ThingSpeakFeed,
    DeviceNetwork.AIRGRADIENT.str: AirGradientReading,
    DeviceNetwork.IQAIR.str: IQAirReading,
    DeviceNetwork.LAMATA.str: LamataReading,
    DeviceNetwork.TAHMO.str: WeatherObservation,
}
