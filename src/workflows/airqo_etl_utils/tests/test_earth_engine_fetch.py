from datetime import datetime
from unittest.mock import MagicMock, patch

import pytest

from airqo_etl_utils.satellite_utils import SatelliteUtils
from airqo_etl_utils.sources import earth_engine_adapter
from airqo_etl_utils.sources.earth_engine_adapter import EarthEngineAdapter

COLLECTION = "COPERNICUS/S5P/OFFL/L3_SO2"
FIELDS = ["SO2_column_number_density", "cloud_fraction"]
KAMPALA = {"city": "kampala", "coords": [32.6313083, 0.336219]}

# Earth Engine returns one feature for each image, with the mean of each field and the date of the image.
TIME_SERIES = {
    "type": "FeatureCollection",
    "features": [
        {
            "type": "Feature",
            "geometry": None,
            "properties": {
                "date": "2026-07-01",
                "SO2_column_number_density": 0.0002,
                "cloud_fraction": 0.4,
            },
        },
        {
            "type": "Feature",
            "geometry": None,
            "properties": {
                "date": "2026-07-01",
                "SO2_column_number_density": 0.0004,
                "cloud_fraction": 0.2,
            },
        },
    ],
}


@pytest.fixture
def earth_engine():
    """Give the Earth Engine library and the credentials reader as stand-ins, so that the test makes no call to Google."""
    library = MagicMock()
    with patch.object(
        earth_engine_adapter, "_library", return_value=library
    ), patch.object(earth_engine_adapter, "_credentials"), patch.object(
        EarthEngineAdapter, "_initialized", False
    ):
        yield library


def _images(earth_engine):
    return earth_engine.ImageCollection.return_value.filterDate.return_value.filterBounds.return_value.select.return_value.map.return_value


def _extract():
    return SatelliteUtils.extract_satellite_data(
        locations=[KAMPALA],
        start_date=datetime(2026, 7, 1),
        end_date=datetime(2026, 7, 2),
        satellite_collections={COLLECTION: FIELDS},
    )


def test_satellite_data_of_a_city_is_requested_and_averaged_for_each_day(earth_engine):
    """Fails when the Earth Engine request of a city changes its collection, its dates, its place or its fields, or when the daily mean of a field changes."""
    _images(earth_engine).getInfo.return_value = TIME_SERIES

    data = _extract()

    earth_engine.Initialize.assert_called_once()
    earth_engine.Geometry.Point.assert_called_once_with(KAMPALA["coords"])
    earth_engine.ImageCollection.assert_called_once_with(COLLECTION)
    collection = earth_engine.ImageCollection.return_value
    collection.filterDate.assert_called_once_with("2026-07-01", "2026-07-02")
    collection.filterDate.return_value.filterBounds.assert_called_once_with(
        earth_engine.Geometry.Point.return_value
    )
    collection.filterDate.return_value.filterBounds.return_value.select.assert_called_once_with(
        FIELDS
    )
    assert data.reset_index().round(6).to_dict("records") == [
        {
            "timestamp": datetime(2026, 7, 1),
            "city": "kampala",
            "copernicus_s5p_offl_l3_so2_so2_column_number_density": 0.0003,
            "copernicus_s5p_offl_l3_so2_cloud_fraction": 0.3,
        }
    ]


def test_failed_earth_engine_request_fails_the_extraction(earth_engine):
    """Fails when the extraction ends as a success although the Earth Engine request failed."""
    _images(earth_engine).getInfo.side_effect = RuntimeError("the service is away")

    with pytest.raises(RuntimeError):
        _extract()
