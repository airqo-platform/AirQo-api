"""Airflow DAG: automated calibration model training.

Pairs each collocated LCS + BAM reference monitor (configured via the
``CALIBRATION_COLLOCATED_DEVICES`` env var), trains a ``RandomForestRegressor``
calibration model per country, and deploys to GCS only when the new model
beats the incumbent on all three metrics (R², MAE, RMSE).

Schedule: monthly on the 1st at 03:00 UTC.
"""

from airflow.sdk import dag, task

from airqo_etl_utils.config import configuration
from airqo_etl_utils.date import DateUtils
from airqo_etl_utils.lazy_imports import LazyAttr
from airqo_etl_utils.workflows_custom_utils import AirflowUtils

# The calibration module loads when a task runs, so that Airflow reads this file fast.
CalibrationPipeline = LazyAttr("airqo_etl_utils.calibration", "CalibrationPipeline")

from dag_docs import calibration_model_training_doc


@dag(
    dag_id="AirQo-calibration-model-training",
    schedule="0 3 1 * *",
    default_args={
        **AirflowUtils.dag_default_configs(),
        "queue": AirflowUtils.ML_TRAINING_QUEUE,
        "pool": AirflowUtils.ML_TRAINING_POOL,
    },
    catchup=False,
    tags=["airqo", "calibration", "training-job", "ml"],
    doc_md=calibration_model_training_doc,
)
def calibration_model_training():
    @task()
    def compute_training_window(**context) -> dict:
        """Derive [start, end] dates from the DAG logical date."""
        return DateUtils.get_months_window_to_month_start(
            configuration.CALIBRATION_TRAINING_MONTHS, **context
        )

    @task()
    def run_calibration_training(window: dict) -> None:
        """Fetch → preprocess → train → deploy for every configured country."""
        pipeline = CalibrationPipeline(
            start_date=window["start_date"],
            end_date=window["end_date"],
        )
        pipeline.run()

    window = compute_training_window()
    run_calibration_training(window)


calibration_model_training()
