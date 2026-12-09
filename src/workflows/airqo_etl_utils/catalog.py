"""Catalog of the pipelines: the places that each pipeline writes to. A test compares the writes through the destination adapters with the sends in the code.

``target`` is the name of a setting in ``configuration``, the name of a MongoDB collection, or the path of an API endpoint.
"""
from typing import List, Tuple

from pydantic import BaseModel, ConfigDict

BIGQUERY = "bigquery"
KAFKA = "kafka"
AIRQO_API = "airqo_api"
MONGODB = "mongodb"
CLOUD_STORAGE = "cloud_storage"


class DestinationRef(BaseModel):
    """One place that a pipeline writes to."""

    model_config = ConfigDict(frozen=True)

    type: str
    target: str
    # A direct write goes around the destination adapters, so the test of the catalog leaves it out.
    direct: bool = False


class PipelineEntry(BaseModel):
    """One pipeline: the files that hold its writes, and the places that it writes to."""

    model_config = ConfigDict(frozen=True)

    description: str
    modules: Tuple[str, ...]
    destinations: Tuple[DestinationRef, ...]


def _bigquery(*settings: str) -> List[DestinationRef]:
    return [DestinationRef(type=BIGQUERY, target=setting) for setting in settings]


def _kafka(*settings: str) -> List[DestinationRef]:
    return [DestinationRef(type=KAFKA, target=setting) for setting in settings]


EVENTS = DestinationRef(type=AIRQO_API, target="devices/events")

PIPELINES = {
    "low_cost_measurements": PipelineEntry(
        description="Measurements of the low-cost networks: raw, averaged for each hour, calibrated and cleaned up.",
        modules=("dags/airqo_measurements.py",),
        destinations=(
            *_bigquery(
                "BIGQUERY_RAW_EVENTS_TABLE",
                "BIGQUERY_HOURLY_UNCALIBRATED_EVENTS_TABLE",
                "BIGQUERY_HOURLY_EVENTS_TABLE",
            ),
            *_kafka(
                "RAW_MEASUREMENTS_TOPIC",
                "HOURLY_MEASUREMENTS_TOPIC",
                "AVERAGED_HOURLY_MEASUREMENTS_TOPIC",
            ),
            EVENTS,
            DestinationRef(
                type=CLOUD_STORAGE, target="BUCKET_NAME_AIRQO", direct=True
            ),
        ),
    ),
    "bam_measurements": PipelineEntry(
        description="Measurements of the AirQo reference monitors: raw, averaged for each hour and cleaned up.",
        modules=("dags/airqo_bam_measurements.py",),
        destinations=(
            *_bigquery("BIGQUERY_RAW_BAM_DATA_TABLE", "BIGQUERY_HOURLY_BAM_EVENTS_TABLE"),
            *_kafka("AVERAGED_HOURLY_MEASUREMENTS_TOPIC"),
            EVENTS,
        ),
    ),
    "airnow_measurements": PipelineEntry(
        description="Measurements of the reference monitors that the AirNow API serves.",
        modules=("airqo_etl_utils/airnow_utils.py",),
        destinations=(
            *_bigquery("BIGQUERY_HOURLY_EVENTS_TABLE"),
            *_kafka("HOURLY_MEASUREMENTS_TOPIC"),
            EVENTS,
        ),
    ),
    "daily_measurements": PipelineEntry(
        description="Measurements averaged for each day from the hourly measurements.",
        modules=("airqo_etl_utils/daily_data_utils.py",),
        destinations=(*_bigquery("BIGQUERY_DAILY_EVENTS_TABLE"),),
    ),
    "mobile_measurements": PipelineEntry(
        description="Raw measurements of the AirQo mobile devices.",
        modules=("dags/airqo_mobile_measurements.py",),
        destinations=(*_bigquery("BIGQUERY_AIRQO_MOBILE_EVENTS_RAW_TABLE"),),
    ),
    "urban_better_measurements": PipelineEntry(
        description="Measurements and sensor positions of the Urban Better campaigns, from PlumeLabs and AirBeam.",
        modules=("dags/urban_better_measurements.py",),
        destinations=(
            *_bigquery(
                "BIGQUERY_RAW_EVENTS_TABLE",
                "BIGQUERY_UNCLEAN_RAW_MOBILE_EVENTS_TABLE",
                "BIGQUERY_AIRQO_MOBILE_EVENTS_RAW_TABLE",
                "SENSOR_POSITIONS_TABLE",
            ),
        ),
    ),
    "nasa_measurements": PipelineEntry(
        description="Raw measurements of the NASA network, from PurpleAir.",
        modules=("dags/nasa_measurements.py",),
        destinations=(*_bigquery("BIGQUERY_RAW_EVENTS_TABLE"),),
    ),
    "weather_measurements": PipelineEntry(
        description="Weather measurements from TAHMO and OpenWeather.",
        modules=("dags/weather_measurements.py",),
        destinations=(
            *_bigquery(
                "BIGQUERY_RAW_WEATHER_TABLE",
                "BIGQUERY_HOURLY_WEATHER_TABLE",
                "BIGQUERY_OPENWEATHERMAP_TABLE",
            ),
        ),
    ),
    "satellite_data": PipelineEntry(
        description="Satellite and atmosphere data from Earth Engine, Copernicus and NOMADS.",
        modules=("dags/satellite_data.py",),
        destinations=(
            *_bigquery(
                "BIGQUERY_SATELLITE_DATA_TABLE",
                "BIGQUERY_SATELLITE_COPERNICUS_RAW_EVENTS_TABLE",
                "BIGQUERY_SATELLITE_DATA_CLEANED_MERGED_TABLE",
            ),
        ),
    ),
    "data_warehouse": PipelineEntry(
        description="The consolidated table of measurements, weather and site details for analytics.",
        modules=("dags/data_warehouse.py",),
        destinations=(*_bigquery("BIGQUERY_ANALYTICS_TABLE"),),
    ),
    "forecasts": PipelineEntry(
        description="Forecasts for each device and each site.",
        modules=("dags/forecast_prediction_jobs.py",),
        destinations=(
            *_bigquery(
                "BIGQUERY_HOURLY_FORECAST_EVENTS_TABLE",
                "BIGQUERY_DAILY_FORECAST_EVENTS_TABLE",
            ),
            DestinationRef(type=MONGODB, target="hourly_forecasts_1", direct=True),
            DestinationRef(type=MONGODB, target="daily_forecasts_1", direct=True),
            DestinationRef(
                type=MONGODB, target="MONGO_SITE_DAILY_FORECAST_COLLECTION", direct=True
            ),
            DestinationRef(
                type=MONGODB,
                target="MONGO_SITE_HOURLY_FORECAST_COLLECTION",
                direct=True,
            ),
        ),
    ),
    "fault_detection": PipelineEntry(
        description="Devices that the fault detection marks as faulty.",
        modules=(),
        destinations=(
            DestinationRef(type=MONGODB, target="faulty_devices_1", direct=True),
        ),
    ),
    "metadata": PipelineEntry(
        description="Sites, devices, AirQlouds, grids and cohorts, and the computed metadata and baselines of the devices.",
        modules=("dags/meta_data.py",),
        destinations=(
            *_bigquery(
                "BIGQUERY_AIRQLOUDS_TABLE",
                "BIGQUERY_GRIDS_TABLE",
                "BIGQUERY_GRIDS_SITES_TABLE",
                "BIGQUERY_COHORTS_TABLE",
                "BIGQUERY_COHORTS_DEVICES_TABLE",
                "BIGQUERY_SITES_SITES_TABLE",
                "BIGQUERY_SITES_META_DATA_TABLE",
                "BIGQUERY_DEVICES_DEVICES_TABLE",
                "BIGQUERY_GX_DEVICE_COMPUTED_METADATA",
                "BIGQUERY_GX_MEASUREMENTS_BASELINE",
            ),
            DestinationRef(
                type=BIGQUERY, target="BIGQUERY_AIRQLOUDS_SITES_TABLE", direct=True
            ),
            DestinationRef(
                type=CLOUD_STORAGE, target="AIRFLOW_XCOM_BUCKET", direct=True
            ),
            DestinationRef(type=AIRQO_API, target="devices/sites", direct=True),
            DestinationRef(
                type=AIRQO_API, target="devices/airqlouds/refresh", direct=True
            ),
            DestinationRef(
                type=AIRQO_API, target="devices/grids/refresh", direct=True
            ),
        ),
    ),
    "forecast_training": PipelineEntry(
        description="The forecast models that the training workflow stores.",
        modules=(),
        destinations=(
            DestinationRef(
                type=CLOUD_STORAGE, target="FORECAST_MODELS_BUCKET", direct=True
            ),
        ),
    ),
    "satellite_training": PipelineEntry(
        description="The satellite model that the training workflow stores.",
        modules=(),
        destinations=(
            DestinationRef(
                type=CLOUD_STORAGE, target="FORECAST_MODELS_BUCKET", direct=True
            ),
        ),
    ),
    "calibration_training": PipelineEntry(
        description="The calibration models that the training workflow stores.",
        modules=(),
        destinations=(
            DestinationRef(
                type=CLOUD_STORAGE, target="CALIBRATION_MODELS_BUCKET", direct=True
            ),
        ),
    ),
    "devices_to_kafka": PipelineEntry(
        description="The devices of the AirQo API, one message for each device.",
        modules=("dags/airqo_kafka_workflows.py",),
        destinations=(*_kafka("DEVICES_TOPIC"),),
    ),
    "data_quality_checks": PipelineEntry(
        description="The results of the quality checks that the measurement pipelines run.",
        modules=(),
        destinations=(
            DestinationRef(
                type=BIGQUERY, target="BIGQUERY_GX_RESULTS_TABLE", direct=True
            ),
        ),
    ),
}
