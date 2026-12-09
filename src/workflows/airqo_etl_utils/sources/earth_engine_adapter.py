import logging
from typing import Any, Dict, List, Optional, Tuple

from .adapter import DataSourceAdapter
from .registry import register_adapter
from ..config import configuration
from ..utils import Result

logger = logging.getLogger("airflow.task")

EARTH_ENGINE = "earth_engine"


def _library() -> Any:
    """Return the Earth Engine library, which loads when a fetch needs it."""
    import ee

    return ee


def _credentials() -> Any:
    """Return the service account credentials for Earth Engine."""
    from google.oauth2 import service_account

    return service_account.Credentials.from_service_account_file(
        configuration.GOOGLE_APPLICATION_CREDENTIALS,
        scopes=["https://www.googleapis.com/auth/earthengine"],
    )


class EarthEngineAdapter(DataSourceAdapter):
    """Fetch, for one place, the mean of each field in each image of one Earth Engine collection.

    ``device`` holds ``coords`` (longitude, then latitude), ``collection`` and ``fields``, and ``dates`` holds one time frame of two dates.
    """

    # One sign-in serves every fetch of a process.
    _initialized = False

    def fetch(
        self,
        device: Dict[str, Any],
        dates: Optional[List[Tuple[str, str]]] = None,
        resolution: Any = None,
    ) -> Result:
        try:
            ee = _library()
            self._initialize(ee)
            start, end = dates[0]
            aoi = ee.Geometry.Point(device["coords"])
            images = (
                ee.ImageCollection(device["collection"])
                .filterDate(start, end)
                .filterBounds(aoi)
                .select(device["fields"])
                .map(lambda image: self._image_means(ee, image, aoi))
            )
            features = images.getInfo()["features"]
        except Exception as e:
            logger.error(
                f"Earth Engine: the data of {device.get('collection')} was not retrieved: {type(e).__name__}: {e}"
            )
            return Result(data={"records": [], "meta": {}}, error=self.FETCH_FAILED)

        return Result(
            data={"records": features, "meta": {}},
            error=None if features else self.NO_DATA,
        )

    @classmethod
    def _initialize(cls, ee: Any) -> None:
        if cls._initialized:
            return
        ee.Initialize(
            credentials=_credentials(),
            project=configuration.GOOGLE_CLOUD_PROJECT_ID,
        )
        cls._initialized = True

    @staticmethod
    def _image_means(ee: Any, image: Any, aoi: Any) -> Any:
        """Return one feature with the mean of each field of ``image`` at ``aoi`` and the date of the image."""
        return ee.Feature(
            None,
            image.reduceRegion(
                reducer=ee.Reducer.mean(),
                geometry=aoi,
                scale=1113.2,  # TODO: Review this, possibly a need for custom scales.
            ).set("date", image.date().format("YYYY-MM-dd")),
        )


# Self-register with the adapter registry
register_adapter(EARTH_ENGINE, EarthEngineAdapter)
