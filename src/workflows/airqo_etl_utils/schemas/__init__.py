"""Record models: the fields that the pipeline needs from the records of each data source, and the fields of a published Kafka message.

Table models: the columns of each BigQuery table that the pipeline writes, in ``tables.py``.
"""

from .base import RecordModel
from .records import (
    AirGradientReading,
    IQAirReading,
    LamataReading,
    PublishedMeasurement,
    SOURCE_RECORD_MODELS,
    ThingSpeakFeed,
    WeatherObservation,
)
from .validation import validate_records

__all__ = [
    "AirGradientReading",
    "IQAirReading",
    "LamataReading",
    "PublishedMeasurement",
    "RecordModel",
    "SOURCE_RECORD_MODELS",
    "ThingSpeakFeed",
    "WeatherObservation",
    "validate_records",
]
