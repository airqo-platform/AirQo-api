from airflow.sdk import dag, task

from airqo_etl_utils.config import configuration as Config
from airqo_etl_utils.workflows_custom_utils import AirflowUtils

import pandas as pd
from airqo_etl_utils.data_validator import DataValidationUtils
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.date import DateUtils
from airqo_etl_utils.destinations import (
    AIRQO_API,
    BIGQUERY,
    EVENTS_ENDPOINT,
    KAFKA,
    RELOAD,
    send_to_destination,
)
from datetime import timedelta
from airflow.sdk.exceptions import AirflowFailException
from airqo_etl_utils.constants import Frequency, DeviceNetwork, DeviceCategory, DataType


@dag(
    "AirQo-Historical-Bam-Measurements",
    schedule=None,
    default_args=AirflowUtils.dag_default_configs(),
    catchup=False,
    tags=["airqo", "historical", "bam"],
)
def airqo_bam_historical_measurements():
    @task(retries=3, retry_delay=timedelta(minutes=5))
    def extract_bam_data(**kwargs) -> pd.DataFrame:
        start_date_time, end_date_time = DateUtils.get_dag_date_time_values(**kwargs)

        return DataUtils.extract_devices_data(
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            device_category=DeviceCategory.BAM,
            device_network=DeviceNetwork.AIRQO,
            resolution=Frequency.HISTORICAL,
            date_frequency="1H",
        )

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def save_unclean_data(data: pd.DataFrame):
        data = DataUtils.clean_bam_data(
            data=data, datatype=DataType.RAW, frequency=Frequency.RAW
        )
        data, table = DataUtils.format_data_for_bigquery(
            data, DataType.RAW, DeviceCategory.BAM, Frequency.RAW
        )
        send_to_destination(BIGQUERY, data, target=table)

    @task()
    def clean_bam_data(data: pd.DataFrame) -> pd.DataFrame:
        return DataUtils.clean_bam_data(
            data=data, datatype=DataType.AVERAGED, frequency=Frequency.HOURLY
        )

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def save_clean_bam_data(data: pd.DataFrame):
        data, table = DataUtils.format_data_for_bigquery(
            data, DataType.AVERAGED, DeviceCategory.BAM, Frequency.HOURLY
        )
        send_to_destination(BIGQUERY, data, target=table)

    unclean_data = extract_bam_data()
    save_unclean_data(unclean_data)
    measurements = clean_bam_data(unclean_data)
    save_clean_bam_data(measurements)


airqo_bam_historical_measurements_dag = airqo_bam_historical_measurements()


@dag(
    "AirQo-Realtime-Bam-Measurements",
    schedule="30 * * * *",
    default_args=AirflowUtils.dag_default_configs(),
    catchup=False,
    tags=["airqo", "bam", "realtime"],
)
def airqo_bam_realtime_measurements():
    @task(retries=3, retry_delay=timedelta(minutes=5))
    def extract_bam_data(**kwargs):
        from airqo_etl_utils.date import DateUtils

        start_date_time, end_date_time = DateUtils.get_query_date_time_values(**kwargs)

        return DataUtils.extract_devices_data(
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            device_category=DeviceCategory.BAM,
            device_network=DeviceNetwork.AIRQO,
            resolution=Frequency.RAW,
            date_frequency="1H",
        )

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def save_unclean_data(data: pd.DataFrame):
        data = DataUtils.clean_bam_data(
            data=data, datatype=DataType.RAW, frequency=Frequency.RAW
        )
        data, table = DataUtils.format_data_for_bigquery(
            data, DataType.RAW, DeviceCategory.BAM, Frequency.RAW
        )
        send_to_destination(BIGQUERY, data, target=table)

    @task()
    def clean_bam_data(data: pd.DataFrame):
        return DataUtils.clean_bam_data(
            data=data, datatype=DataType.AVERAGED, frequency=Frequency.HOURLY
        )

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def save_clean_bam_data(data: pd.DataFrame):
        data, table = DataUtils.format_data_for_bigquery(
            data, DataType.AVERAGED, DeviceCategory.BAM, Frequency.HOURLY
        )
        send_to_destination(BIGQUERY, data, target=table)

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def send_hourly_measurements_to_api(data: pd.DataFrame):
        data = DataUtils.process_data_for_api(data, frequency=Frequency.HOURLY)
        send_to_destination(AIRQO_API, data, target=EVENTS_ENDPOINT)

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def update_latest_data_topic(data: pd.DataFrame, **kwargs):
        from airqo_etl_utils.airqo_utils import AirQoDataUtils
        from airqo_etl_utils.schemas import PublishedMeasurement

        data = AirQoDataUtils.process_latest_data(
            data=data, device_category=DeviceCategory.BAM
        )
        data = DataUtils.process_data_for_message_broker(
            data=data,
        )

        if data.empty:
            raise AirflowFailException(
                "Processing for message broker failed. Please check if kafka is up and running."
            )

        send_to_destination(
            KAFKA,
            data,
            target=Config.AVERAGED_HOURLY_MEASUREMENTS_TOPIC,
            record_model=PublishedMeasurement,
        )

    unclean_data = extract_bam_data()
    save_unclean_data(unclean_data)
    measurements = clean_bam_data(unclean_data)
    save_clean_bam_data(measurements)
    send_hourly_measurements_to_api(measurements)
    update_latest_data_topic(measurements)


@dag(
    "AirQo-BAM-Measurements-Cleanup",
    schedule="*/45 * * * *",
    catchup=False,
    tags=["airqo", "bam", "raw", "hourly", "cleanup"],
    default_args=AirflowUtils.dag_default_configs(),
)
def airqo_bam_measurements_cleanup():
    @task(retries=3, retry_delay=timedelta(minutes=5))
    def extract_raw_data(**kwargs) -> pd.DataFrame:
        start_date_time, end_date_time = DateUtils.get_dag_date_time_values(
            days=10, **kwargs
        )
        data = DataUtils.extract_data_from_bigquery(
            DataType.RAW,
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            frequency=Frequency.RAW,
            device_category=DeviceCategory.BAM,
        )
        return DataValidationUtils.remove_outliers_fix_types(
            data, remove_outliers=False
        )

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def extract_hourly_data(**kwargs) -> pd.DataFrame:
        start_date_time, end_date_time = DateUtils.get_dag_date_time_values(
            days=15, **kwargs
        )
        data = DataUtils.extract_data_from_bigquery(
            DataType.AVERAGED,
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            frequency=Frequency.HOURLY,
            device_category=DeviceCategory.BAM,
        )
        return DataValidationUtils.remove_outliers_fix_types(data)

    @task()
    def remove_duplicated_raw_data(data: pd.DataFrame) -> pd.DataFrame:
        exclude_cols = [
            data.device_number.name,
            data.latitude.name,
            data.longitude.name,
            data.network.name,
        ]
        return DataUtils.remove_duplicates(
            data=data,
            timestamp_col=data.timestamp.name,
            id_col=data.device_id.name,
            group_col=data.site_id.name,
            exclude_cols=exclude_cols,
        )

    @task()
    def remove_duplicated_hourly_data(data: pd.DataFrame) -> pd.DataFrame:
        exclude_cols = [
            data.device_number.name,
            data.latitude.name,
            data.longitude.name,
            data.network.name,
        ]
        return DataUtils.remove_duplicates(
            data=data,
            timestamp_col=data.timestamp.name,
            id_col=data.device_id.name,
            group_col=data.site_id.name,
            exclude_cols=exclude_cols,
        )

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def load_raw_data(data: pd.DataFrame):

        send_to_destination(
            BIGQUERY,
            data,
            target=Config.BIGQUERY_RAW_BAM_DATA_TABLE,
            mode=RELOAD,
        )

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def load_hourly_data(data: pd.DataFrame):

        send_to_destination(
            BIGQUERY,
            data,
            target=Config.BIGQUERY_HOURLY_BAM_EVENTS_TABLE,
            mode=RELOAD,
        )

    raw_data = extract_raw_data()
    hourly_data = extract_hourly_data()
    clean_raw_data = remove_duplicated_raw_data(raw_data)
    clean_hourly_data = remove_duplicated_hourly_data(hourly_data)
    load_raw_data(data=clean_raw_data)
    load_hourly_data(data=clean_hourly_data)


airqo_bam_realtime_measurements()
airqo_bam_historical_measurements()
airqo_bam_measurements_cleanup()
