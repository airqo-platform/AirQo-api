from airflow.sdk import dag, task
from datetime import timedelta
import pandas as pd

from airqo_etl_utils.constants import (
    DeviceCategory,
    Frequency,
    DataType,
)
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.date import DateUtils
from airqo_etl_utils.workflows_custom_utils import AirflowUtils
from task_docs import (
    clean_data_raw_data_doc,
)


@dag(
    "AirQo-Raw-Data-Low-Cost-Measurements-Mobile",
    schedule="*/5 * * * *",
    catchup=False,
    tags=["airqo", "raw", "low cost", "mobile"],
    default_args=AirflowUtils.dag_default_configs(),
)
def airqo_raw_data_measurements_mobile():
    @task(
        retries=3,
        retry_delay=timedelta(minutes=5),
    )
    def extract_raw_data(**kwargs):
        start_date_time, end_date_time = DateUtils.get_hour_date_time_values(
            minutes_before=5, **kwargs
        )

        return DataUtils.extract_devices_data(
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            device_category=DeviceCategory.MOBILE,
            date_frequency="1H",
        )

    @task(
        doc_md=clean_data_raw_data_doc,
    )
    def clean_data_raw_data(data: pd.DataFrame):
        from airqo_etl_utils.airqo_utils import AirQoDataUtils

        return AirQoDataUtils.clean_mobile_raw_data(data)

    @task(retries=3, retry_delay=timedelta(minutes=5))
    def send_raw_measurements_to_api(data: pd.DataFrame):
        # Pause sending of raw mobile data to api
        # if data.empty:
        # Mark the dag run as successful and exit
        # return
        # data = DataUtils.process_data_for_api(data, frequency=Frequency.RAW)
        # data_api = DataApi()
        # data_api.save_events(measurements=data)
        pass

    @task(
        retries=3,
        retry_delay=timedelta(minutes=5),
    )
    def send_raw_measurements_to_bigquery(airqo_data: pd.DataFrame, **kwargs):
        DataUtils.send_to_bigquery(
            airqo_data,
            DataType.RAW,
            DeviceCategory.MOBILE,
            Frequency.RAW,
            skip_empty=True,
        )

    raw_data = extract_raw_data()
    cleaned_data = clean_data_raw_data(raw_data)
    send_raw_measurements_to_api(cleaned_data)
    send_raw_measurements_to_bigquery(cleaned_data)


airqo_raw_data_measurements_mobile()
