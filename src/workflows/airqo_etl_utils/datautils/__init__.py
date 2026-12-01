"""DataUtils package.

``from airqo_etl_utils.datautils import DataUtils`` gives one class composed
from per-concern mixins, so each pipeline stage lives in its own module:

* :mod:`.metadata`   — device/site retrieval, caching, normalizers
* :mod:`.extract`    — BigQuery/PurpleAir extraction, deduplication
* :mod:`.weather`    — weather transform/aggregation
* :mod:`.api_format` — events-API payload shaping, nested-key mapping
* :mod:`.cleaning`   — low-cost/BAM sensor cleaning + aggregation
* :mod:`.formatting` — BigQuery/Kafka formatting, table/schema helpers
* :mod:`.quality`    — Great Expectations quality-check orchestration

Add new code to the relevant module (or a new one), never to this file.
"""
from . import metadata as _metadata
from . import extract as _extract
from . import weather as _weather
from . import api_format as _api_format
from . import cleaning as _cleaning
from . import formatting as _formatting
from . import quality as _quality

from .metadata import _MetadataMixin
from .extract import _ExtractMixin
from .weather import _WeatherMixin
from .api_format import _ApiFormatMixin
from .cleaning import _CleaningMixin
from .formatting import _FormattingMixin
from .quality import _QualityMixin


class DataUtils(
    _MetadataMixin,
    _ExtractMixin,
    _WeatherMixin,
    _ApiFormatMixin,
    _CleaningMixin,
    _FormattingMixin,
    _QualityMixin,
):
    """Facade over the per-concern mixins; see module docstring."""


# Method bodies call ``DataUtils.<method>`` by name, so the composed class is
# set as ``DataUtils`` in each mixin module.
for _module in (
    _metadata,
    _extract,
    _weather,
    _api_format,
    _cleaning,
    _formatting,
    _quality,
):
    _module.DataUtils = DataUtils

__all__ = ["DataUtils"]
