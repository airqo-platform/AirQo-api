import pytest

from airqo_etl_utils.tests.test_events_posts import _dag_bag

TRAINING_QUEUE = "ml_training"
TRAINING_POOL = "ml_training"


@pytest.mark.parametrize(
    "dag_file, dag_id",
    [
        ("forecast_training_jobs.py", "AirQo-forecast-models-training-job"),
        ("forecast_training_jobs.py", "AirQo-site-forecast-quarterly-training-job"),
        ("calibration_training_jobs.py", "AirQo-calibration-model-training"),
    ],
)
def test_every_task_of_a_training_workflow_goes_to_the_training_queue(dag_file, dag_id):
    """Fails when a task of a training workflow goes to the queue of the data pipelines, where a training run takes their worker slots, or leaves the training pool, so that it waits in the queue behind another training task."""
    tasks = _dag_bag(dag_file).dags[dag_id].tasks

    assert {task.queue for task in tasks} == {TRAINING_QUEUE}
    assert {task.pool for task in tasks} == {TRAINING_POOL}


def test_satellite_training_stays_on_the_queue_of_the_default_workers():
    """Fails when the satellite training workflow goes to the training queue, where it waits behind the forecast and the calibration training on the one training slot."""
    tasks = (
        _dag_bag("satellite_training.py")
        .dags["AirQo-satellite-model-training-job"]
        .tasks
    )

    assert TRAINING_QUEUE not in {task.queue for task in tasks}
