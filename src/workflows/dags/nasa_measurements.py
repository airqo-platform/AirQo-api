from airflow.sdk import dag, task
import pandas as pd
from airqo_etl_utils.workflows_custom_utils import AirflowUtils
from airqo_etl_utils.datautils import DataUtils


@dag(
    "Nasa-Historical-Raw-Data",
    schedule=None,
    default_args=AirflowUtils.dag_default_configs(),
    catchup=False,
    tags=["raw", "nasa", "historical"],
)
def nasa_historical_data():
    @task()
    def extract_data(**kwargs):
        from airqo_etl_utils.date import DateUtils

        start_date_time, end_date_time = DateUtils.get_dag_date_time_values(**kwargs)

        return DataUtils.extract_purpleair_data(
            start_date_time=start_date_time, end_date_time=end_date_time
        )

    @task()
    def process_data(data: pd.DataFrame):
        from airqo_etl_utils.purple_air_utils import PurpleDataUtils

        return PurpleDataUtils.process_data(data=data)

    @task()
    def send_to_bigquery(data: pd.DataFrame):
        from airqo_etl_utils.config import configuration
        from airqo_etl_utils.destinations import BIGQUERY, send_to_destination
        from airqo_etl_utils.purple_air_utils import PurpleDataUtils

        bigquery_data = PurpleDataUtils.process_for_bigquery(data)

        send_to_destination(
            BIGQUERY, bigquery_data, target=configuration.BIGQUERY_RAW_EVENTS_TABLE
        )

    extracted_bam_data = extract_data()
    processed_bam_data = process_data(extracted_bam_data)
    send_to_bigquery(processed_bam_data)


@dag(
    "Nasa-Realtime-Raw-Data",
    schedule="30 * * * *",
    default_args=AirflowUtils.dag_default_configs(),
    catchup=False,
    tags=["raw", "nasa", "realtime"],
)
def nasa_realtime_data():
    @task()
    def extract_data():
        from airqo_etl_utils.date import DateUtils

        start_date_time, end_date_time = DateUtils.get_query_date_time_values()

        return DataUtils.extract_purpleair_data(
            start_date_time=start_date_time, end_date_time=end_date_time
        )

    @task()
    def process_data(data: pd.DataFrame):
        from airqo_etl_utils.purple_air_utils import PurpleDataUtils

        return PurpleDataUtils.process_data(data=data)

    @task()
    def send_to_bigquery(data: pd.DataFrame):
        from airqo_etl_utils.config import configuration
        from airqo_etl_utils.destinations import BIGQUERY, send_to_destination
        from airqo_etl_utils.purple_air_utils import PurpleDataUtils

        bigquery_data = PurpleDataUtils.process_for_bigquery(data)

        send_to_destination(
            BIGQUERY, bigquery_data, target=configuration.BIGQUERY_RAW_EVENTS_TABLE
        )

    extracted_bam_data = extract_data()
    processed_bam_data = process_data(extracted_bam_data)
    send_to_bigquery(processed_bam_data)


nasa_realtime_data()
nasa_historical_data()
