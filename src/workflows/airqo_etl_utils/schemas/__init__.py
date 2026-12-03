"""Record models: the fields that the pipeline needs from the records of each data source."""

from .base import RecordModel
from .records import (
    AirGradientReading,
    IQAirReading,
    SOURCE_RECORD_MODELS,
    ThingSpeakFeed,
    WeatherObservation,
)
from .validation import validate_records

__all__ = [
    "AirGradientReading",
    "IQAirReading",
    "RecordModel",
    "SOURCE_RECORD_MODELS",
    "ThingSpeakFeed",
    "WeatherObservation",
    "validate_records",
]
