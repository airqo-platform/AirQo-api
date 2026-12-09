from datetime import datetime, timezone
from pathlib import Path
from unittest.mock import patch

import pandas as pd
import pytest
from airflow.sdk.exceptions import AirflowSkipException

from airqo_etl_utils.http_client import HttpClient
from airqo_etl_utils.satellite_utils import SatelliteUtils
from airqo_etl_utils.sources.cams_cds_adapter import CAMS_VARIABLES
from airqo_etl_utils.tests.test_events_posts import _dag_bag
from airqo_etl_utils.utils import Utils


class Clock(datetime):
    """Give 1 July 2026, 10:30 as the current time."""

    @classmethod
    def now(cls, tz=None):
        return datetime(2026, 7, 1, 10, 30, tzinfo=tz)


def _task(dag_id: str, task_id: str, dag_file: str = "satellite_data.py"):
    return _dag_bag(dag_file).dags[dag_id].get_task(task_id).python_callable


def test_city_satellite_data_covers_the_30_days_before_now():
    """Fails when the satellite workflow for the cities reads another time frame than the 30 days before the current time."""
    task = _task("Satellite-Data", "fetch_data")
    with patch.dict(task.__globals__, {"datetime": Clock}), patch.object(
        SatelliteUtils, "extract_satellite_data"
    ) as extract:
        task()

    assert extract.call_args.kwargs["start_date"] == datetime(2026, 6, 1, 10, 30)
    assert extract.call_args.kwargs["end_date"] == datetime(2026, 7, 1, 10, 30)


def test_location_approximation_covers_the_day_of_the_hour_before_the_run():
    """Fails when the location approximation reads another day than the day of the hour before its run."""
    with patch.object(
        SatelliteUtils,
        "approximate_satellite_data_locations_for_airquality_measurements",
    ) as approximate:
        _task("Satellite-Data-Location-Approximations", "approximate_locations")(
            logical_date=datetime(2026, 7, 1, 0, 30, tzinfo=timezone.utc)
        )

    assert approximate.call_args.kwargs == {
        "start_date": "2026-06-30",
        "end_date": "2026-06-30",
    }


def test_nomads_task_skips_the_run_for_a_file_that_it_already_read():
    """Fails when the NOMADS workflow reads the same wind file in two runs."""
    with patch.object(HttpClient, "download_file"), patch.object(
        Utils, "parse_api_response", return_value=True
    ), patch("airflow.models.Variable.set"):
        with patch("airflow.models.Variable.get", return_value=None):
            file = _task("NOMADS-measurements", "extract_data")()
        with patch("airflow.models.Variable.get", return_value=file), pytest.raises(
            AirflowSkipException
        ):
            _task("NOMADS-measurements", "extract_data")()


def test_nomads_task_stores_the_place_of_the_file_that_it_read():
    """Fails when the NOMADS workflow keeps another file as the last one that it read."""
    with patch.object(HttpClient, "download_file"), patch.object(
        Utils, "parse_api_response", return_value=True
    ), patch("airflow.models.Variable.get", return_value=None), patch(
        "airflow.models.Variable.set"
    ) as store:
        file = _task("NOMADS-measurements", "extract_data")()

    store.assert_called_once_with("nomads_file_path", file)


@pytest.mark.parametrize("downloaded", [True, False])
def test_nomads_cleaning_skips_the_run_without_a_file(tmp_path, downloaded):
    """Fails when the NOMADS cleaning reads a file that is absent, or ends in another state than skipped after a failed download, which hands over no file."""
    file = str(tmp_path / "absent.grib2") if downloaded else None
    with patch.object(SatelliteUtils, "process_nomads_data_files") as process, pytest.raises(
        AirflowSkipException
    ):
        _task("NOMADS-measurements", "clean_data")(file)

    process.assert_not_called()


@pytest.mark.parametrize(
    "cleaned, file_stays",
    [(pd.DataFrame({"wind_speed": [2.1]}), False), (pd.DataFrame(), True)],
)
def test_nomads_cleaning_deletes_the_file_only_after_it_gave_data(
    tmp_path, cleaned, file_stays
):
    """Fails when the NOMADS cleaning keeps a file that gave data, or deletes a file that gave no data and so loses it for the next attempt."""
    file = tmp_path / "gdas.t06z.pgrb2.0p25.f000"
    file.write_bytes(b"GRIB")
    with patch.object(SatelliteUtils, "process_nomads_data_files", return_value=cleaned):
        result = _task("NOMADS-measurements", "clean_data")(str(file))

    assert result is cleaned
    assert file.exists() is file_stays


@pytest.mark.parametrize(
    "merged, files_stay",
    [(pd.DataFrame({"pm2_5": [12.5]}), False), (pd.DataFrame(), True)],
)
def test_copernicus_cleaning_reads_each_variable_and_deletes_the_files_that_gave_data(
    merged, files_stay
):
    """Fails when the Copernicus cleaning leaves out a variable, keeps files that gave data, or deletes files that gave no data."""
    files = {
        short_name: Path(variable["default_path"])
        for short_name, variable in CAMS_VARIABLES.items()
    }
    for file in files.values():
        file.write_bytes(b"zip")
    try:
        with patch.object(SatelliteUtils, "process_netcdf") as process, patch.object(
            SatelliteUtils, "clean_netcdf_data", return_value=merged
        ):
            result = _task("Copernicus-Climate-measurements", "clean_data")()

        assert result is merged
        assert sorted(call.args for call in process.call_args_list) == sorted(
            (str(file), short_name) for short_name, file in files.items()
        )
        assert [file.exists() for file in files.values()] == [files_stay] * len(files)
    finally:
        for file in files.values():
            file.unlink(missing_ok=True)


def test_satellite_training_joins_the_ground_data_with_the_satellite_data_of_its_city():
    """Fails when the satellite training joins the two data sets by other columns than the time and the city in small letters, or drops a ground row without satellite data."""
    ground = pd.DataFrame(
        {
            "timestamp": ["2026-07-01", "2026-07-02"],
            "city": ["Kampala", "Nairobi"],
            "pm2_5": [12.5, 9.1],
        }
    )
    satellite = pd.DataFrame(
        {"timestamp": ["2026-07-01"], "city": ["KAMPALA"], "so2": [0.0003]}
    )
    merge = _task(
        "AirQo-satellite-model-training-job", "merge_datasets", "satellite_training.py"
    )

    merged = merge(ground, satellite)

    assert merged["city"].tolist() == ["kampala", "nairobi"]
    assert merged["pm2_5"].tolist() == [12.5, 9.1]
    assert merged["so2"].iloc[0] == 0.0003 and pd.isna(merged["so2"].iloc[1])
    assert merged["timestamp"].tolist() == list(
        pd.to_datetime(["2026-07-01", "2026-07-02"])
    )
