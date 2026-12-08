from unittest.mock import MagicMock, patch

import pytest

from airqo_etl_utils.http_client import HttpClient
from airqo_etl_utils.sources.cams_cds_adapter import CAMS_VARIABLES
from airqo_etl_utils.tests.test_events_posts import _dag_bag
from airqo_etl_utils.utils import Utils

NOMADS_ADDRESS = "https://nomads.ncep.noaa.gov/cgi-bin/filter_gdas_0p25.pl"


def _extract_task(dag_id: str):
    return _dag_bag("satellite_data.py").dags[dag_id].get_task("extract_data").python_callable


def test_nomads_task_downloads_the_wind_file_and_returns_its_place():
    """Fails when the NOMADS task requests another address, leaves out the wind variables, or returns another place than the downloaded file."""
    with patch.object(HttpClient, "download_file") as download, patch.object(
        Utils, "parse_api_response", return_value=True
    ), patch("airflow.models.Variable.get", return_value=None), patch(
        "airflow.models.Variable.set"
    ):
        file = _extract_task("NOMADS-measurements")()

    (address,) = download.call_args.args
    assert download.call_count == 1
    assert address.startswith(f"{NOMADS_ADDRESS}?dir=%2Fgdas.")
    assert address.endswith("&var_UGRD=on&var_VGRD=on&lev_10_m_above_ground=on")
    assert file.startswith("/tmp/gdas.t") and file.endswith("z.pgrb2.0p25.f000")
    assert f"&file={file[len('/tmp/'):]}&" in address


def test_copernicus_task_requests_each_variable_once():
    """Fails when the Copernicus task leaves out a variable, requests one twice, or saves it to another place."""
    client = MagicMock()
    with patch(
        "airqo_etl_utils.sources.cams_cds_adapter.cdsapi.Client", return_value=client
    ):
        _extract_task("Copernicus-Climate-measurements")()

    requested = sorted(
        (call.args[1]["variable"], call.args[2])
        for call in client.retrieve.call_args_list
    )
    assert requested == sorted(
        (variable["cds_name"], variable["default_path"])
        for variable in CAMS_VARIABLES.values()
    )


def test_copernicus_task_fails_when_a_download_fails():
    """Fails when the Copernicus task ends as a success although a download failed."""
    client = MagicMock()
    client.retrieve.side_effect = RuntimeError("the service is away")
    with patch(
        "airqo_etl_utils.sources.cams_cds_adapter.cdsapi.Client", return_value=client
    ), pytest.raises(RuntimeError):
        _extract_task("Copernicus-Climate-measurements")()
