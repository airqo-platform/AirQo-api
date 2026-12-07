"""Table models: the columns of each BigQuery table that the pipeline writes."""

import datetime as dt
from typing import List, Optional

from pydantic import Field

from .base import TableModel


class AirqloudsTable(TableModel):
    """The columns of a table with the schema ``airqlouds``."""

    network: str
    id: str
    name: str
    last_updated: Optional[dt.datetime] = None


class AirqloudsSitesTable(TableModel):
    """The columns of a table with the schema ``airqlouds_sites``."""

    network: str
    airqloud_id: str
    site_id: str
    last_updated: Optional[dt.datetime] = None


class AirqoDataQualityChecksPartialUnexpectedCounts(TableModel):
    """The nested columns of the column ``partial_unexpected_counts``."""

    value: Optional[str] = None
    count: Optional[int] = None


class AirqoDataQualityChecksTable(TableModel):
    """The columns of a table with the schema ``airqo_data_quality_checks``."""

    run_name: Optional[str] = Field(
        None,
        description="A unique identifier for a particular validation run.",
        max_length=64,
    )
    run_time: Optional[dt.datetime] = Field(
        None, description="The exact time when the validation run was executed."
    )
    run_result: Optional[bool] = Field(
        None,
        description="A boolean that defines whether a validation run was successful or not.",
    )
    data_source: Optional[str] = Field(
        None,
        description="The source from which the data being validated is derived.",
        max_length=124,
    )
    data_asset: Optional[str] = Field(
        None,
        description="The particular table or document that the data being validated is derived i.e a specific table in a database or a file in a storage system",
        max_length=124,
    )
    column_name: Optional[str] = Field(
        None,
        description="The specific column on which the a given expectation/validation is applied.",
        max_length=124,
    )
    checkpoint_name: Optional[str] = Field(
        None,
        description="The name of the checkpoint used for the validation run.",
        max_length=124,
    )
    expectation_suite: Optional[str] = Field(
        None,
        description="The collection of expectations that were applied to the data asset during the validation run.",
        max_length=124,
    )
    expectation_type: Optional[str] = Field(
        None,
        description="The specific type of data quality check that was performed.",
        max_length=124,
    )
    expectation_result: Optional[bool] = Field(
        None, description="The outcome of a specific expectation within the suite."
    )
    raised_exception: Optional[bool] = Field(
        None,
        description="If a specific expectation raised an expectation due to an error in the data.",
    )
    sample_space: Optional[float] = Field(
        None,
        description="The total number of elements or rows that were evaluated in the expectation.",
    )
    unexpected_count: Optional[float] = Field(
        None, description="The number of elements that did not meet the expectation."
    )
    unexpected_percentage: Optional[float] = Field(
        None, description="The percentage of elements that did not meet the expectation"
    )
    partial_unexpected_list: List[str] = Field(
        default_factory=list,
        description="A list of a sample of the values that did not meet the expectation",
    )
    missing_count: Optional[float] = Field(
        None,
        description="The number of missing or null elements in the column or data that was evaluated.",
    )
    missing_percent: Optional[float] = Field(
        None, description="The percentage of elements that are missing."
    )
    unexpected_percent_total: Optional[float] = Field(
        None,
        description="The percentage of all elements that were unexpected, relative to the total number of elements, including any missing data.",
    )
    unexpected_percent_nonmissing: Optional[float] = Field(
        None, description="The percentage of non-missing elements that were unexpected."
    )
    partial_unexpected_counts: List[AirqoDataQualityChecksPartialUnexpectedCounts] = Field(
        default_factory=list,
        description="A list of dictionaries showing the counts of unique unexpected values",
    )


class AirqoMobileMeasurementsTable(TableModel):
    """The columns of a table with the schema ``airqo_mobile_measurements``."""

    network: Optional[str] = None
    device_category: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    s1_pm2_5: Optional[float] = Field(None, description=" μg/m3.")
    s2_pm2_5: Optional[float] = Field(None, description=" μg/m3.")
    s1_pm10: Optional[float] = Field(None, description=" μg/m3.")
    s2_pm10: Optional[float] = Field(None, description=" μg/m3.")
    altitude: Optional[float] = None
    battery: Optional[float] = None
    satellites: Optional[float] = None
    hdop: Optional[float] = None
    device_temperature: Optional[float] = None
    device_humidity: Optional[float] = None
    pm2_5_calibrated_value: Optional[float] = Field(None, description=" μg/m3.")
    pm10_calibrated_value: Optional[float] = Field(None, description=" μg/m3.")
    pm2_5_raw_value: Optional[float] = Field(None, description=" μg/m3.")
    pm10_raw_value: Optional[float] = Field(None, description=" μg/m3.")
    temperature: Optional[float] = Field(None, description="°C.")
    humidity: Optional[float] = Field(None, description="%.")
    wind_speed: Optional[float] = Field(None, description="m/s.")
    atmospheric_pressure: Optional[float] = Field(None, description="kPa.")
    radiation: Optional[float] = Field(None, description="W/m2.")
    wind_gusts: Optional[float] = Field(None, description="m/s.")
    precipitation: Optional[float] = Field(None, description="mm.")
    wind_direction: Optional[float] = Field(None, description="degrees")


class BamMeasurementsTable(TableModel):
    """The columns of a table with the schema ``bam_measurements``."""

    tenant: Optional[str] = None
    network: Optional[str] = None
    device_category: Optional[str] = None
    site_id: Optional[str] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    pm2_5: Optional[float] = Field(None, description="μg/m3.")
    pm10: Optional[float] = Field(None, description="μg/m3.")
    no2: Optional[float] = Field(None, description="ppb.")
    pm1: Optional[float] = Field(None, description="μg/m3.")
    temperature: Optional[float] = Field(None, description="°C")
    humidity: Optional[float] = Field(None, description="%")
    barometric_pressure: Optional[float] = Field(None, description="kPa")
    filter_temperature: Optional[float] = Field(None, description="°C")
    filter_humidity: Optional[float] = Field(None, description="%")
    status: Optional[float] = None


class BamRawMeasurementsTable(TableModel):
    """The columns of a table with the schema ``bam_raw_measurements``."""

    network: Optional[str] = None
    device_category: Optional[str] = None
    site_id: Optional[str] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    realtime_conc: Optional[float] = Field(None, description="μg/m3.")
    hourly_conc: Optional[float] = Field(None, description="μg/m3.")
    short_time_conc: Optional[float] = Field(None, description="μg/m3.")
    air_flow: Optional[float] = Field(
        None, description="Litres per minute. Amount of air flowing through"
    )
    wind_speed: Optional[float] = Field(None, description="m/s")
    wind_direction: Optional[float] = None
    temperature: Optional[float] = Field(
        None, description="degrees celsius. Ambient Temperature"
    )
    humidity: Optional[float] = Field(None, description="%. External Relative Humidity")
    barometric_pressure: Optional[float] = Field(None, description="mmHg")
    filter_temperature: Optional[float] = Field(
        None, description="degrees celsius. Filter Temperature"
    )
    filter_humidity: Optional[float] = Field(
        None, description="%. Filter Relative Humidity"
    )
    status: Optional[int] = None


class CohortsTable(TableModel):
    """The columns of a table with the schema ``cohorts``."""

    network: str
    id: str
    name: str
    last_updated: Optional[dt.datetime] = None


class CohortsDevicesTable(TableModel):
    """The columns of a table with the schema ``cohorts_devices``."""

    network: str
    cohort_id: str
    device_id: str
    last_updated: dt.datetime


class Daily24HourlyForecastsTable(TableModel):
    """The columns of a table with the schema ``daily_24_hourly_forecasts``."""

    site_id: str
    device_id: Optional[str] = None
    device_number: Optional[int] = None
    pm2_5: float
    timestamp: Optional[dt.datetime] = None


class DataWarehouseTable(TableModel):
    """The columns of a table with the schema ``data_warehouse``."""

    tenant: Optional[str] = None
    network: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    site_id: Optional[str] = None
    site_name: Optional[str] = None
    site_description: Optional[str] = None
    site_latitude: Optional[float] = None
    site_longitude: Optional[float] = None
    site_altitude: Optional[float] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    device_category: Optional[str] = None
    device_latitude: Optional[float] = None
    device_longitude: Optional[float] = None
    device_battery: Optional[float] = None
    device_altitude: Optional[float] = None
    device_temperature: Optional[float] = None
    device_humidity: Optional[float] = None
    pm2_5: Optional[float] = None
    s1_pm2_5: Optional[float] = Field(None, description=" μg/m3.\npm 2.5 of sensor one")
    s2_pm2_5: Optional[float] = Field(None, description=" μg/m3.\npm 2.5 of sensor two")
    pm2_5_raw_value: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the pm 2.5 average value of sensor one and sensor two",
    )
    pm2_5_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\nEquals the calibrated pm 2.5 value."
    )
    pm10: Optional[float] = None
    s1_pm10: Optional[float] = Field(None, description=" μg/m3.\npm 10 of sensor one")
    s2_pm10: Optional[float] = Field(None, description=" μg/m3.\npm 10 of sensor two")
    pm10_raw_value: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the pm 10 average value of sensor one and sensor two.",
    )
    pm10_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\nEquals the calibrated pm 10 value. "
    )
    no2: Optional[float] = None
    no2_raw_value: Optional[float] = Field(
        None, description="ppb.\nNO2 Concentration raw value"
    )
    no2_calibrated_value: Optional[float] = Field(
        None,
        description="ppb.\nEquals the NO2 Concentration value if available else equals the raw value.",
    )
    pm1: Optional[float] = None
    pm1_raw_value: Optional[float] = Field(
        None, description=" μg/m3.\npm 1 raw value. "
    )
    pm1_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\npm 1 calibrated value. "
    )
    temperature: Optional[float] = Field(None, description="°C.")
    humidity: Optional[float] = Field(None, description="%.")
    wind_speed: Optional[float] = Field(None, description="m/s.")
    atmospheric_pressure: Optional[float] = Field(None, description="kPa.")
    radiation: Optional[float] = Field(None, description="W/m2.")
    vapor_pressure: Optional[float] = Field(None, description="kPa.")
    wind_gusts: Optional[float] = Field(None, description="m/s.")
    precipitation: Optional[float] = Field(None, description="mm.")
    wind_direction: Optional[float] = Field(None, description="degrees")
    satellites: Optional[float] = None
    hdop: Optional[float] = None
    site_bearing_to_kampala_center: Optional[float] = None
    site_distance_to_kampala_center: Optional[float] = None
    site_landform_90: Optional[float] = None
    site_landform_270: Optional[float] = None
    site_aspect: Optional[float] = None
    site_distance_to_nearest_tertiary_road: Optional[float] = None
    site_distance_to_nearest_primary_road: Optional[float] = None
    site_distance_to_nearest_road: Optional[float] = None
    site_distance_to_nearest_residential_road: Optional[float] = None
    site_distance_to_nearest_secondary_road: Optional[float] = None
    site_distance_to_nearest_unclassified_road: Optional[float] = None
    country: Optional[str] = None
    region: Optional[str] = None
    district: Optional[str] = None
    city: Optional[str] = None
    county: Optional[str] = None
    sub_county: Optional[str] = None
    parish: Optional[str] = None


class DeviceComputedMetadataTable(TableModel):
    """The columns of a table with the schema ``device_computed_metadata``."""

    run_id: str = Field(
        ...,
        description="A unique identifier for the ETL run that generated this record.",
    )
    device_id: str
    site_id: str
    created: dt.datetime
    next_offset_date: dt.datetime = Field(
        ...,
        description="The next offset_date for the particular entry to avoid overlap of the period for which the statistics are computed.",
    )
    recent_maintenance_date: dt.datetime
    pollutant: str
    maximum: float
    average: float
    minimum: float
    data_resolution: str
    baseline_type: str
    sample_count: int
    auto_baseline_computed: Optional[bool] = Field(
        None,
        description="Indicates whether this entry has been used to compute a baseline automatically.",
    )
    stdv: Optional[float] = Field(
        None, description="Standard deviation of the pollutant measurements."
    )
    last_updated: Optional[dt.datetime] = Field(
        None, description="The last time this record was updated."
    )


class DevicesTable(TableModel):
    """The columns of a table with the schema ``devices``."""

    network: str
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    site_id: Optional[str] = None
    id: Optional[str] = None
    device_id: str
    device_number: Optional[int] = None
    auth_required: Optional[str] = None
    description: Optional[str] = None
    device_manufacturer: Optional[str] = None
    device_category: Optional[str] = None
    deployed: Optional[bool] = None
    active: Optional[bool] = None
    mount_type: Optional[str] = None
    mobility: Optional[bool] = None
    last_updated: dt.datetime
    device_maintenance: Optional[dt.datetime] = None
    key: Optional[str] = None
    power_type: Optional[str] = None
    assigned_grid: Optional[str] = None
    api_code: Optional[str] = None
    created_at: Optional[dt.datetime] = None


class ForecastMeasurementsTable(TableModel):
    """The columns of a table with the schema ``forecast_measurements``."""

    tenant: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    site_name: Optional[str] = None
    site_id: Optional[str] = None
    site_latitude: Optional[float] = None
    site_longitude: Optional[float] = None
    date: Optional[dt.date] = None
    pm2_5: Optional[float] = None
    lower_confidence_interval: Optional[float] = None
    upper_confidence_interval: Optional[float] = None
    pm2_5_mean: Optional[float] = Field(
        None,
        description="Predicted mean PM2.5 concentrations for the forecast date. Unit: ug/m3.",
    )
    pm2_5_min: Optional[float] = Field(
        None,
        description="Predicted minimum PM2.5 concentrations for the forecast date. Unit: ug/m3.",
    )
    pm2_5_max: Optional[float] = Field(
        None,
        description="Predicted maximum PM2.5 concentrations for the forecast date. Unit: ug/m3.",
    )
    pm2_5_low: Optional[float] = Field(
        None,
        description="q10 percentile lower bounds of the PM2.5 forecast confidence interval.",
    )
    pm2_5_high: Optional[float] = Field(
        None,
        description="q90 percentile upper bounds of the PM2.5 forecast confidence interval.",
    )
    forecast_confidence: Optional[float] = Field(
        None, description="Confidence level of the PM2.5 forecast. Unit: %."
    )
    air_pressure_at_sea_level: Optional[float] = Field(
        None, description="Mean daily air pressure reduced to sea level. Unit: hPa."
    )
    air_temperature: Optional[float] = Field(
        None,
        description="Mean daily near-surface air temperature. Unit: degrees Celsius.",
    )
    cloud_area_fraction: Optional[float] = Field(
        None, description="Mean daily cloud cover fraction. Unit: %."
    )
    precipitation_amount: Optional[float] = Field(
        None, description="Total daily precipitation amount. Unit: mm."
    )
    relative_humidity: Optional[float] = Field(
        None, description="Mean daily relative humidity. Unit: %."
    )
    wind_from_direction: Optional[float] = Field(
        None, description="Mean daily wind direction. Unit: degrees."
    )
    wind_speed: Optional[float] = Field(
        None, description="Mean daily wind speed. Unit: m/s."
    )
    created_at: Optional[dt.datetime] = Field(
        None, description="Timestamp when the forecast record was created."
    )


class GridsTable(TableModel):
    """The columns of a table with the schema ``grids``."""

    network: str
    id: str
    name: str
    last_updated: Optional[dt.datetime] = None


class GridsSitesTable(TableModel):
    """The columns of a table with the schema ``grids_sites``."""

    network: str
    grid_id: str
    site_id: str
    last_updated: Optional[dt.datetime] = None


class LatestMeasurementsTable(TableModel):
    """The columns of a table with the schema ``latest_measurements``."""

    tenant: Optional[str] = None
    network: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    site_id: Optional[str] = None
    site_name: Optional[str] = None
    site_location: Optional[str] = None
    site_display_name: Optional[str] = None
    site_display_location: Optional[str] = None
    site_latitude: Optional[float] = None
    site_longitude: Optional[float] = None
    site_approximate_latitude: Optional[float] = None
    site_approximate_longitude: Optional[float] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    device_category: Optional[str] = None
    device_latitude: Optional[float] = None
    device_longitude: Optional[float] = None
    pm2_5: Optional[float] = None
    s1_pm2_5: Optional[float] = Field(None, description=" μg/m3.\npm 2.5 of sensor one")
    s2_pm2_5: Optional[float] = Field(None, description=" μg/m3.\npm 2.5 of sensor two")
    pm2_5_raw_value: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the pm 2.5 average value of sensor one and sensor two",
    )
    pm2_5_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\nEquals the calibrated pm 2.5 value."
    )
    pm10: Optional[float] = None
    s1_pm10: Optional[float] = Field(None, description=" μg/m3.\npm 10 of sensor one")
    s2_pm10: Optional[float] = Field(None, description=" μg/m3.\npm 10 of sensor two")
    pm10_raw_value: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the pm 10 average value of sensor one and sensor two.",
    )
    pm10_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\nEquals the calibrated pm 10 value."
    )
    no2: Optional[float] = None
    no2_raw_value: Optional[float] = Field(
        None, description="ppb.\nNO2 Concentration raw value"
    )
    no2_calibrated_value: Optional[float] = Field(
        None,
        description="ppb.\nEquals the NO2 Concentration value if available else equals the raw value.",
    )
    pm1: Optional[float] = None
    pm1_raw_value: Optional[float] = Field(None, description=" μg/m3.\npm 1 raw value.")
    pm1_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\npm 1 calibrated value."
    )
    temperature: Optional[float] = Field(None, description="°C.")
    humidity: Optional[float] = Field(None, description="%.")
    wind_speed: Optional[float] = Field(None, description="m/s.")
    atmospheric_pressure: Optional[float] = Field(None, description="kPa.")
    radiation: Optional[float] = Field(None, description="W/m2.")
    vapor_pressure: Optional[float] = Field(None, description="kPa.")
    wind_gusts: Optional[float] = Field(None, description="m/s.")
    precipitation: Optional[float] = Field(None, description="mm.")
    wind_direction: Optional[float] = Field(None, description="degrees")
    satellites: Optional[float] = None
    hdop: Optional[float] = None


class MeasurementsTable(TableModel):
    """The columns of a table with the schema ``measurements``."""

    tenant: Optional[str] = None
    network: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    site_id: Optional[str] = None
    device_number: Optional[int] = Field(
        None, description="Unique number that identifies the device."
    )
    device_id: Optional[str] = Field(
        None, description="Unique string that identifies the device."
    )
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    pm2_5: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the calibrated pm 2.5 value if available else equals the raw value.",
    )
    s1_pm2_5: Optional[float] = Field(None, description=" μg/m3.\npm 2.5 of sensor one")
    s2_pm2_5: Optional[float] = Field(None, description=" μg/m3.\npm 2.5 of sensor two")
    pm2_5_raw_value: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the pm 2.5 average value of sensor one and sensor two",
    )
    pm2_5_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\nEquals the calibrated pm 2.5 value."
    )
    pm10: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the calibrated pm 10 value if available else equals the raw value.",
    )
    s1_pm10: Optional[float] = Field(None, description=" μg/m3.\npm 10 of sensor one")
    s2_pm10: Optional[float] = Field(None, description=" μg/m3.\npm 10 of sensor two")
    pm10_raw_value: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the pm 10 average value of sensor one and sensor two",
    )
    pm10_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\nEquals the calibrated pm 10 value. "
    )
    no2: Optional[float] = Field(None, description="ppb.\nNO2 Concentration")
    no2_raw_value: Optional[float] = Field(
        None, description="ppb.\nNO2 Concentration raw value"
    )
    no2_calibrated_value: Optional[float] = Field(
        None,
        description="ppb.\nEquals the NO2 Concentration value if available else equals the raw value.",
    )
    pm1: Optional[float] = Field(
        None,
        description=" μg/m3.\nEquals the calibrated pm 1 value if available else equals the raw value.",
    )
    pm1_raw_value: Optional[float] = Field(
        None, description=" μg/m3.\npm 1 raw value. "
    )
    pm1_calibrated_value: Optional[float] = Field(
        None, description=" μg/m3.\npm 1 calibrated value. "
    )
    tvoc: Optional[float] = Field(
        None, description=" ppb.\nTotal Volatile Organic Compounds Concentration"
    )
    hdop: Optional[float] = None
    device_temperature: Optional[float] = None
    device_humidity: Optional[float] = None
    temperature: Optional[float] = None
    humidity: Optional[float] = None
    vapor_pressure: Optional[float] = None
    atmospheric_pressure: Optional[float] = Field(None, description="hPa.")
    satellites: Optional[float] = None
    wind_speed: Optional[float] = Field(None, description="m/s.")
    altitude: Optional[float] = None
    last_updated: Optional[dt.datetime] = None
    device_category: Optional[str] = None


class MeasurementsBaselineQuantiles(TableModel):
    """The nested columns of the column ``quantiles``."""

    p1: Optional[float] = Field(None, description="1st percentile value")
    p5: Optional[float] = Field(None, description="5th percentile value")
    p10: Optional[float] = Field(None, description="10th percentile value")
    p25: Optional[float] = Field(None, description="25th percentile value")
    p50: Optional[float] = Field(None, description="50th percentile (median) value")
    p75: Optional[float] = Field(None, description="75th percentile value")
    p90: Optional[float] = Field(None, description="90th percentile value")
    p95: Optional[float] = Field(None, description="95th percentile value")
    p99: Optional[float] = Field(None, description="99th percentile value")


class MeasurementsBaselineEcdfBins(TableModel):
    """The nested columns of the column ``ecdf_bins``."""

    bin_center: Optional[float] = Field(None, description="Center value of the bin")
    cum_pct: Optional[float] = Field(
        None, description="Cumulative percentage of samples up to this bin"
    )


class MeasurementsBaselineTable(TableModel):
    """The columns of a table with the schema ``measurements_baseline``."""

    network: str
    timestamp: dt.datetime
    site_id: Optional[str] = None
    baseline_resolution: str = Field(
        ...,
        description="Frequency of baseline calculation, e.g. 'Hourly', 'Weekly'. Must be a string representing the interval in minutes.",
    )
    baseline_type: str = Field(
        ...,
        description="Type of baseline calculation, e.g. 'Daily', 'Weekly', 'Monthly'.",
    )
    device_number: Optional[int] = Field(
        None, description="Unique number that identifies the device."
    )
    device_id: str = Field(..., description="Unique string that identifies the device.")
    device_category: str
    data_type: str
    baseline_id: str = Field(
        ..., description="Unique identifier (UUID) for the baseline entry."
    )
    reference_data_id: Optional[str] = Field(
        None,
        description="Identifier for the reference data used in baseline calculation.",
    )
    pollutant: str = Field(
        ..., description="Pollutant being monitored (e.g., PM2.5, PM10, NO2)."
    )
    window_start: dt.datetime = Field(
        ..., description="Start timestamp of the baseline calculation window."
    )
    window_end: dt.datetime = Field(
        ..., description="End timestamp of the baseline calculation window."
    )
    sample_count: int = Field(
        ..., description="Number of valid samples collected in the baseline window."
    )
    sample_coverage_pct: Optional[float] = Field(
        None,
        description="Percentage of expected samples collected in the baseline window.",
    )
    valid_hours: Optional[int] = Field(None, description="Coverage value.")
    quantiles: Optional[MeasurementsBaselineQuantiles] = Field(
        None, description="Key pollutant quantiles within the baseline window."
    )
    ecdf_bins: List[MeasurementsBaselineEcdfBins] = Field(
        default_factory=list,
        description="Empirical cumulative distribution bins across pollutant values.",
    )
    mean: Optional[float] = Field(
        None,
        description="Mean value of pollutant measurements within the baseline window.",
    )
    stddev: Optional[float] = Field(
        None,
        description="Standard deviation of pollutant measurements within the baseline window.",
    )
    minimum: Optional[float] = Field(
        None,
        description="Minimum pollutant measurement observed in the baseline window.",
    )
    maximum: Optional[float] = Field(
        None,
        description="Maximum pollutant measurement observed in the baseline window.",
    )
    baseline_version: Optional[str] = Field(
        None,
        description="Version of the baseline computation logic used (for reproducibility), formatted as semantic versioning (e.g., '1.0.0').",
    )
    site_minimum: Optional[float] = Field(
        None,
        description="Minimum pollutant value considered for the site (used for ECDF binning).",
    )
    site_maximum: Optional[float] = Field(
        None,
        description="Maximum pollutant value considered for the site (used for ECDF binning).",
    )


class MobileMeasurementsTable(TableModel):
    """The columns of a table with the schema ``mobile_measurements``."""

    tenant: Optional[str] = None
    network: Optional[str] = None
    device_category: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    horizontal_accuracy: Optional[float] = None
    pm2_5: Optional[float] = Field(None, description="μg/m3.")
    pm2_5_category: Optional[str] = None
    pm1: Optional[float] = Field(None, description="μg/m3.")
    pm10: Optional[float] = Field(None, description="μg/m3.")
    pm10_category: Optional[str] = None
    no2: Optional[float] = Field(None, description="ppb.")
    no2_category: Optional[str] = None
    voc: Optional[float] = Field(None, description="ppb.")
    pm1_pi: Optional[float] = Field(None, description="μg/m3.")
    pm2_5_pi: Optional[float] = Field(None, description="μg/m3.")
    pm10_pi: Optional[float] = Field(None, description="μg/m3.")
    voc_pi: Optional[float] = Field(None, description="ppb.")
    no2_pi: Optional[float] = Field(None, description="ppb.")
    temperature: Optional[float] = None
    humidity: Optional[float] = None
    gps_device_timestamp: Optional[dt.datetime] = None
    timestamp_abs_diff: Optional[float] = None


class OpenweathermapHourlyDataTable(TableModel):
    """The columns of a table with the schema ``openweathermap_hourly_data``."""

    timestamp: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    temperature: Optional[float] = None
    humidity: Optional[int] = None
    pressure: Optional[int] = None
    wind_speed: Optional[float] = None
    wind_direction: Optional[int] = None
    wind_gust: Optional[float] = None
    weather_description: Optional[str] = None
    sea_level: Optional[int] = None
    ground_level: Optional[int] = None
    visibility: Optional[int] = None
    cloudiness: Optional[int] = None
    rain: Optional[float] = None


class RawMeasurementsTable(TableModel):
    """The columns of a table with the schema ``raw_measurements``."""

    tenant: Optional[str] = None
    network: Optional[str] = None
    device_category: Optional[str] = None
    timestamp: Optional[dt.datetime] = None
    site_id: Optional[str] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    pm2_5: Optional[float] = None
    s1_pm2_5: Optional[float] = None
    s2_pm2_5: Optional[float] = None
    pm10: Optional[float] = None
    s1_pm10: Optional[float] = None
    s2_pm10: Optional[float] = None
    no2: Optional[float] = None
    pm1: Optional[float] = None
    s1_pm1: Optional[float] = None
    s2_pm1: Optional[float] = None
    pressure: Optional[float] = None
    atmospheric_pressure: Optional[float] = Field(None, description="hPa.")
    s1_pressure: Optional[float] = None
    s2_pressure: Optional[float] = None
    temperature: Optional[float] = None
    humidity: Optional[float] = None
    voc: Optional[float] = None
    s1_voc: Optional[float] = None
    s2_voc: Optional[float] = None
    tvoc: Optional[float] = None
    co2: Optional[float] = None
    hcho: Optional[float] = None
    intaketemperature: Optional[float] = None
    intakehumidity: Optional[float] = None
    wind_speed: Optional[float] = Field(None, description="m/s.")
    altitude: Optional[float] = None
    satellites: Optional[float] = None
    hdop: Optional[float] = None
    device_temperature: Optional[float] = None
    device_humidity: Optional[float] = None
    battery: Optional[float] = None


class SateliteAirqualityDataCopernicusTempTable(TableModel):
    """The columns of a table with the schema ``satelite_airquality_data_copernicus_temp``."""

    timestamp: dt.datetime
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    pm2_5: Optional[float] = Field(None, description="μg/m3.\npm 2.5")
    pm10: Optional[float] = Field(None, description="μg/m3.\npm 10")
    wind_speed: Optional[float] = None
    wind_direction: Optional[float] = None


class SatelliteAirqualityCleanedMergedTable(TableModel):
    """The columns of a table with the schema ``satellite_airquality_cleaned_merged``."""

    country: str
    city: str
    timestamp: dt.datetime
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    pm2_5: Optional[float] = Field(None, description="μg/m3.\npm 2.5")
    pm10: Optional[float] = Field(None, description="μg/m3.\npm 10")
    wind_speed: Optional[float] = None
    wind_direction: Optional[float] = None
    data_type: str = Field(
        ...,
        description="Indicates the source and or type of data i.e forecasted or historical",
    )
    network: Optional[str] = Field(
        None,
        description="Indicates the source network of the data e.g satellite or ground based",
    )


class SensorPositionsTable(TableModel):
    """The columns of a table with the schema ``sensor_positions``."""

    tenant: Optional[str] = None
    network: str
    timestamp: Optional[dt.datetime] = None
    device_number: Optional[int] = None
    device_id: Optional[str] = None
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    horizontal_accuracy: Optional[float] = None


class SiteComputedMetadataTable(TableModel):
    """The columns of a table with the schema ``site_computed_metadata``."""

    run_id: str = Field(
        ...,
        description="A unique identifier for the ETL run that generated this record.",
    )
    site_id: str
    created: dt.datetime
    next_offset_date: dt.datetime
    pollutant: str
    maximum: float
    average: float
    minimum: float
    data_resolution: str
    baseline_type: str
    sample_count: int
    auto_baseline_computed: Optional[bool] = Field(
        None,
        description="Indicates whether this entry has been used to compute a baseline automatically",
    )
    stdv: Optional[float] = Field(
        None, description="Standard deviation of the pollutant measurements."
    )
    last_updated: Optional[dt.datetime] = Field(
        None, description="The last time this record was updated."
    )


class SitesTable(TableModel):
    """The columns of a table with the schema ``sites``."""

    network: str
    id: str
    latitude: Optional[float] = None
    longitude: Optional[float] = None
    approximate_latitude: Optional[float] = None
    approximate_longitude: Optional[float] = None
    name: Optional[str] = None
    display_name: Optional[str] = None
    display_location: Optional[str] = None
    description: Optional[str] = None
    country: Optional[str] = None
    region: Optional[str] = None
    city: Optional[str] = None
    last_updated: Optional[dt.datetime] = None


class SitesMetaDataTable(TableModel):
    """The columns of a table with the schema ``sites_meta_data``."""

    site_id: str
    network: str
    bearing_to_kampala_center: Optional[float] = None
    distance_to_kampala_center: Optional[float] = None
    landform_90: Optional[float] = None
    landform_270: Optional[float] = None
    aspect: Optional[float] = None
    greenness: Optional[float] = None
    bearing: Optional[float] = None
    altitude: Optional[float] = None
    distance_to_nearest_motorway_road: Optional[float] = None
    distance_to_nearest_trunk_road: Optional[float] = None
    distance_to_nearest_tertiary_road: Optional[float] = None
    distance_to_nearest_primary_road: Optional[float] = None
    distance_to_nearest_road: Optional[float] = None
    distance_to_nearest_residential_road: Optional[float] = None
    distance_to_nearest_secondary_road: Optional[float] = None
    distance_to_nearest_unclassified_road: Optional[float] = None
    district: Optional[str] = None
    county: Optional[str] = None
    sub_county: Optional[str] = None
    parish: Optional[str] = None
    last_updated: Optional[dt.datetime] = None


class WeatherDataTable(TableModel):
    """The columns of a table with the schema ``weather_data``."""

    station_code: str
    timestamp: dt.datetime
    temperature: Optional[float] = Field(None, description="°C.")
    humidity: Optional[float] = Field(None, description="%.")
    wind_speed: Optional[float] = Field(None, description="m/s.")
    atmospheric_pressure: Optional[float] = Field(None, description="kPa.")
    radiation: Optional[float] = Field(None, description="W/m2.")
    vapor_pressure: Optional[float] = Field(None, description="kPa.")
    wind_gusts: Optional[float] = Field(None, description="m/s.")
    precipitation: Optional[float] = Field(None, description="mm.")
    wind_direction: Optional[float] = Field(None, description="degrees")


# The cleaning code reads the columns of these tables together under the table name "all".
ALL_TABLE_MODELS = (
    MeasurementsTable,
    RawMeasurementsTable,
    WeatherDataTable,
    LatestMeasurementsTable,
    DataWarehouseTable,
    SitesTable,
    SensorPositionsTable,
    DevicesTable,
    MobileMeasurementsTable,
    AirqoMobileMeasurementsTable,
    BamMeasurementsTable,
    BamRawMeasurementsTable,
    Daily24HourlyForecastsTable,
    DeviceComputedMetadataTable,
    MeasurementsBaselineTable,
)
