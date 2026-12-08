from datetime import datetime, timedelta
from airflow.sdk import dag, task
import pandas as pd

from airqo_etl_utils.workflows_custom_utils import AirflowUtils
from airqo_etl_utils.satellite_utils import SatelliteUtils
from airqo_etl_utils.date import DateUtils
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.destinations import BIGQUERY, send_to_destination
from airqo_etl_utils.constants import DataType, DeviceCategory, Frequency
from airqo_etl_utils.config import configuration as Config
from dag_docs import satellite_data_location_approximations_doc


@dag(
    dag_id="Satellite-Data",
    schedule="0 0 * * *",
    default_args=AirflowUtils.dag_default_configs(),
    catchup=False,
    tags=["satellite", "data"],
)
def retrieve_satellite_data():
    @task()
    def fetch_data():
        # TODO: Break this down into smaller tasks, challenge is xcom support only df & json atm
        return SatelliteUtils.extract_satellite_data_before(
            datetime.now(),
            days=30,
            locations=Config.satellite_cities,
            satellite_collections=Config.satellite_collections,
        )

    @task()
    def save_to_bigquery(data):
        send_to_destination(
            BIGQUERY, data, target=Config.BIGQUERY_SATELLITE_DATA_TABLE
        )

    data = fetch_data()
    save_to_bigquery(data)


@dag(
    "Copernicus-Climate-measurements",
    schedule="10 * * * *",
    catchup=False,
    tags=["hourly", "raw", "satellite", "Copernicus"],
    default_args=AirflowUtils.dag_default_configs(),
)
def copernicus_hourly_measurements():
    @task(
        retries=2,
        retry_delay=timedelta(minutes=5),
    )
    def extract_data(**kwargs) -> pd.DataFrame:
        SatelliteUtils.download_copernicus_files()

    @task(
        retries=1,
        retry_delay=timedelta(minutes=5),
    )
    def clean_data(**kwargs) -> pd.DataFrame:
        return SatelliteUtils.clean_copernicus_files()

    @task(
        retries=1,
        retry_delay=timedelta(minutes=5),
    )
    def store_data(data, **kwargs) -> pd.DataFrame:
        DataUtils.send_to_bigquery(
            data, DataType.RAW, DeviceCategory.SATELLITE, Frequency.RAW
        )

    extract = extract_data()
    cleaned = clean_data()
    extract >> cleaned
    store_data(cleaned)


@dag(
    "NOMADS-measurements",
    schedule="0 0,12 * * *",
    catchup=False,
    tags=["daily", "raw", "satellite", "NOMADS"],
    default_args=AirflowUtils.dag_default_configs(),
)
def NOMADS_daily_measurements():
    @task(
        retries=2,
        retry_delay=timedelta(minutes=5),
    )
    def extract_data(**kwargs) -> str:
        return SatelliteUtils.download_nomads_file()

    @task(
        retries=1,
        retry_delay=timedelta(minutes=5),
    )
    def clean_data(file, **kwargs) -> pd.DataFrame:
        return SatelliteUtils.clean_nomads_file(file)

    @task(
        retries=1,
        retry_delay=timedelta(minutes=5),
    )
    def store_data(data, **kwargs) -> pd.DataFrame:
        DataUtils.send_to_bigquery(
            data, DataType.RAW, DeviceCategory.SATELLITE, Frequency.RAW
        )

    file = extract_data()
    cleaned = clean_data(file)
    store_data(cleaned)


@dag(
    dag_id="Satellite-Data-Location-Approximations",
    schedule="20 * * * *",
    default_args=AirflowUtils.dag_default_configs(),
    catchup=False,
    doc_md=satellite_data_location_approximations_doc,
    tags=["satellite", "data", "main"],
)
def satellite_data_location_approximations():
    from airqo_etl_utils.storage import get_configured_storage

    @task(retries=1, retry_delay=timedelta(minutes=5))
    def approximate_locations(**kwargs) -> pd.DataFrame:
        # TODO: Periodically review data sources for more accurate satellite data and or forecast data.
        # Most satellite data carries a date with the time 00:00:00, so the task approximates the locations for the whole day of the hour before its run.
        day = DateUtils.date_before(DateUtils.get_dag_run_time(**kwargs), hours=1)
        return SatelliteUtils.approximate_satellite_data_locations_for_airquality_measurements(
            start_date=day, end_date=day
        )

    @task(retries=1, retry_delay=timedelta(minutes=5))
    def load_to_bigquery(data):
        DataUtils.send_to_bigquery(
            data, DataType.AVERAGED, DeviceCategory.SATELLITE, Frequency.HOURLY
        )

    data = approximate_locations()
    load_to_bigquery(data)


satellite_data_location_approximations()
copernicus_hourly_measurements()
NOMADS_daily_measurements()
retrieve_satellite_data()
