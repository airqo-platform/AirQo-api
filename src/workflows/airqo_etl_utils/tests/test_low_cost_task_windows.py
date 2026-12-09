from datetime import datetime, timezone
from unittest.mock import patch

import pandas as pd
import pytest
from airflow.sdk.exceptions import AirflowFailException

from airqo_etl_utils.airqo_utils import AirQoDataUtils
from airqo_etl_utils.constants import DataType, DeviceCategory, DeviceNetwork, Frequency
from airqo_etl_utils.datautils import DataUtils
from airqo_etl_utils.tests.test_events_posts import _dag_bag
from airqo_etl_utils.weather_data_utils import WeatherDataUtils

RUN_TIME = datetime(2026, 7, 1, 10, 30, tzinfo=timezone.utc)
PREVIOUS_HOUR = {
    "start_date_time": "2026-07-01T09:00:00Z",
    "end_date_time": "2026-07-01T09:59:59Z",
}


def _task(dag_id: str, task_id: str):
    return _dag_bag("airqo_measurements.py").dags[dag_id].get_task(task_id).python_callable


def test_realtime_raw_extraction_requests_the_previous_hour():
    """Fails when the realtime workflow requests another time frame than the hour before its run, or another kind of device."""
    with patch.object(DataUtils, "extract_devices_data") as extract:
        _task("AirQo-Realtime-Low-Cost-Measurements", "extract_raw_data")(
            logical_date=RUN_TIME
        )

    assert extract.call_args.kwargs == {
        **PREVIOUS_HOUR,
        "device_category": DeviceCategory.LOWCOST,
        "resolution": Frequency.RAW_LOW_COST,
        "date_frequency": "1H",
    }


def test_gas_raw_extraction_requests_the_previous_hour():
    """Fails when the gas workflow requests another time frame than the hour before its run, or other devices than the AirQo gas devices."""
    with patch.object(DataUtils, "extract_devices_data") as extract:
        _task("AirQo-Raw-Gaseous-Low-Cost-Measurements", "extract_raw_data")(
            logical_date=RUN_TIME
        )

    assert extract.call_args.kwargs == {
        **PREVIOUS_HOUR,
        "device_category": DeviceCategory.GAS,
        "device_network": DeviceNetwork.AIRQO,
        "date_frequency": "1H",
    }


def test_realtime_weather_extraction_requests_the_previous_hour():
    """Fails when the realtime workflow requests the weather of another time frame than the hour before its run."""
    with patch.object(WeatherDataUtils, "extract_weather_data") as extract:
        _task("AirQo-Realtime-Low-Cost-Measurements", "extract_hourly_weather_data")(
            logical_date=RUN_TIME
        )

    assert extract.call_args.args == (DataType.AVERAGED,)
    assert extract.call_args.kwargs == {
        **PREVIOUS_HOUR,
        "frequency": Frequency.HOURLY,
        "remove_outliers": False,
    }


def test_historical_hourly_extraction_removes_the_repeated_device_rows():
    """Fails when the historical hourly workflow reads another kind of data, or removes repeated rows by other columns than the device, the time and the site."""
    raw = pd.DataFrame(
        columns=[
            "timestamp",
            "device_id",
            "site_id",
            "device_number",
            "latitude",
            "longitude",
            "network",
        ]
    )
    with patch.object(
        DataUtils, "extract_data_from_bigquery", return_value=raw
    ) as extract, patch.object(DataUtils, "remove_duplicates") as remove:
        _task("AirQo-Historical-Hourly-Measurements", "extract_device_measurements")(
            logical_date=RUN_TIME
        )

    assert extract.call_args.args == (DataType.RAW,)
    assert extract.call_args.kwargs == {
        "start_date_time": "2026-06-28T00:00:00Z",
        "end_date_time": "2026-07-01T23:59:59Z",
        "frequency": Frequency.RAW,
        "device_category": DeviceCategory.GENERAL,
        "dynamic_query": True,
    }
    arguments = {**remove.call_args.kwargs}
    arguments.pop("data", None)
    assert arguments == {
        "timestamp_col": "timestamp",
        "id_col": "device_id",
        "group_col": "site_id",
        "exclude_cols": ["device_number", "latitude", "longitude", "network"],
    }


def test_recalibration_looks_for_missing_data_from_24_hours_before_the_current_hour():
    """Fails when the re-calibration workflow starts its search at another time than 24 hours before the start of the current hour."""
    with patch.object(AirQoDataUtils, "extract_devices_with_missing_data") as extract:
        _task(
            "Re-calibrate-missing-calibrated-data",
            "extract_devices_missing_calibrated_data",
        )(logical_date=RUN_TIME)

    assert extract.call_args.kwargs == {"start_date": "2026-06-30T10:00:00Z"}


def test_recalibration_requests_the_weather_of_the_whole_hours_of_the_raw_data():
    """Fails when the re-calibration workflow requests the weather of another time frame than the first to the last hour of the raw data."""
    with patch.object(WeatherDataUtils, "extract_weather_data") as extract:
        _task("Re-calibrate-missing-calibrated-data", "extract_hourly_weather_data")(
            start_date=datetime(2026, 6, 30, 10, 15, tzinfo=timezone.utc),
            end_date=datetime(2026, 7, 1, 9, 40, tzinfo=timezone.utc),
        )

    assert extract.call_args.args == (DataType.AVERAGED,)
    assert extract.call_args.kwargs == {
        "start_date_time": "2026-06-30T10:00:00Z",
        "end_date_time": "2026-07-01T09:59:59Z",
        "frequency": Frequency.HOURLY,
        "remove_outliers": False,
    }


def test_recalibration_calibrates_only_the_hours_that_lack_calibrated_data():
    """Fails when the re-calibration workflow calibrates a device hour that is absent from the list of missing hours, or a missing hour that has no measurement."""
    missing = pd.DataFrame(
        {
            "device_id": ["aq_g5_01", "aq_g5_03"],
            "timestamp": ["2026-07-01T09:00:00Z", "2026-07-01T09:00:00Z"],
        }
    )
    measurements = pd.DataFrame(
        {
            "device_id": ["aq_g5_01", "aq_g5_01", "aq_g5_02"],
            "timestamp": [
                "2026-07-01T09:00:00Z",
                "2026-07-01T08:00:00Z",
                "2026-07-01T09:00:00Z",
            ],
            "pm2_5": [12.5, 14.0, 9.1],
        }
    )
    with patch.object(AirQoDataUtils, "calibrate_data") as calibrate:
        _task("Re-calibrate-missing-calibrated-data", "calibrate")(missing, measurements)

    assert calibrate.call_args.kwargs["groupby"] == "country"
    assert calibrate.call_args.kwargs["data"].to_dict("records") == [
        {"device_id": "aq_g5_01", "timestamp": "2026-07-01T09:00:00Z", "pm2_5": 12.5}
    ]


def test_api_repair_requests_the_last_6_hours_of_the_offline_devices():
    """Fails when the API repair workflow requests another time frame than the 6 hours before its run, or other devices than the offline ones."""
    devices = pd.DataFrame({"device_id": ["aq_g5_01", "aq_g5_02"]})
    with patch.object(DataUtils, "extract_data_from_bigquery") as extract:
        _task("AirQo-API-missing-measurements-fix", "extract_data")(
            devices, logical_date=RUN_TIME
        )

    assert extract.call_args.kwargs == {
        "start_date_time": "2026-07-01T04:00:00Z",
        "end_date_time": "2026-07-01T10:00:00Z",
        "device_category": DeviceCategory.LOWCOST,
        "datatype": DataType.AVERAGED,
        "frequency": Frequency.HOURLY,
        "data_filter": {"device_id": ["aq_g5_01", "aq_g5_02"]},
    }


def test_api_repair_fails_without_offline_devices():
    """Fails when the API repair workflow reads measurements or ends as a success although no device is offline."""
    with patch.object(DataUtils, "extract_data_from_bigquery") as extract, pytest.raises(
        AirflowFailException
    ):
        _task("AirQo-API-missing-measurements-fix", "extract_data")(
            pd.DataFrame({"device_id": []}), logical_date=RUN_TIME
        )

    extract.assert_not_called()


def test_api_repair_sends_nothing_for_a_run_without_measurements():
    """Fails when the API repair workflow prepares or sends events although the run has no measurements."""
    with patch.object(DataUtils, "process_data_for_api") as prepare:
        _task("AirQo-API-missing-measurements-fix", "send_data_to_api")(pd.DataFrame())

    prepare.assert_not_called()


OLD_DATA_PARAMS = {
    "start_date": "2026-01-01T01:00:00Z",
    "end_date": "2026-12-31T23:59:59Z",
}


@pytest.mark.parametrize("position", ["2026-03-01T05:00:00Z", "2026-12-31T23:00:00Z"])
def test_old_data_stream_reads_the_hour_at_its_stored_position(position):
    """Fails when the old data stream reads another hour than the one at its stored position, or leaves out the last hour of its range."""
    with patch("airflow.models.Variable.get", return_value=position), patch(
        "airflow.models.Variable.set"
    ), patch.object(DataUtils, "extract_data_from_bigquery") as extract:
        _task("Stream-Old-Data", "extract_hourly_data")(params=OLD_DATA_PARAMS)

    assert extract.call_args.args == (DataType.AVERAGED,)
    assert extract.call_args.kwargs == {
        "start_date_time": position,
        "end_date_time": position.replace("00:00Z", "59:59Z"),
        "frequency": Frequency.HOURLY,
        "device_category": DeviceCategory.GENERAL,
    }


def test_old_data_stream_stores_its_start_as_the_position_on_its_first_run():
    """Fails when the first run of the old data stream leaves no stored position, so that the send task finds none to advance."""
    start = OLD_DATA_PARAMS["start_date"]
    with patch("airflow.models.Variable.get", return_value=start), patch(
        "airflow.models.Variable.set"
    ) as store, patch.object(DataUtils, "extract_data_from_bigquery"):
        _task("Stream-Old-Data", "extract_hourly_data")(params=OLD_DATA_PARAMS)

    store.assert_called_once_with("new_date_2021", start)


def test_old_data_stream_fails_after_its_last_hour():
    """Fails when the old data stream reads an hour after the end of its range or ends as a success there."""
    with patch(
        "airflow.models.Variable.get", return_value="2027-01-01T00:00:00Z"
    ), patch("airflow.models.Variable.set"), patch.object(
        DataUtils, "extract_data_from_bigquery"
    ) as extract, pytest.raises(
        AirflowFailException
    ):
        _task("Stream-Old-Data", "extract_hourly_data")(params=OLD_DATA_PARAMS)

    extract.assert_not_called()


def test_old_data_stream_moves_its_position_one_hour_after_the_send():
    """Fails when the old data stream keeps its position or moves it by another step than one hour after it sent an hour."""
    with patch(
        "airflow.models.Variable.get", return_value="2026-03-01T05:00:00Z"
    ), patch("airflow.models.Variable.set") as store, patch.object(
        DataUtils, "process_data_for_api", return_value=[]
    ):
        _task("Stream-Old-Data", "send_hourly_measurements_to_api")(pd.DataFrame())

    store.assert_called_once_with("new_date_2021", "2026-03-01T06:00:00Z")
