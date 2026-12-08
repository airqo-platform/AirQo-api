"""The ``DataUtils`` class combines one mixin class from the module of each concern.

Add a method to the module of its concern, and register a new module in this file in the imports, in the base classes and in the loop that sets ``DataUtils``.
"""
from . import metadata as _metadata
from . import extract as _extract
from . import weather as _weather
from . import api_format as _api_format
from . import cleaning as _cleaning
from . import formatting as _formatting
from . import quality as _quality
from . import sending as _sending

from .metadata import _MetadataMixin
from .extract import _ExtractMixin
from .weather import _WeatherMixin
from .api_format import _ApiFormatMixin
from .cleaning import _CleaningMixin
from .formatting import _FormattingMixin
from .quality import _QualityMixin
from .sending import _SendingMixin


class DataUtils(
    _MetadataMixin,
    _ExtractMixin,
    _WeatherMixin,
    _ApiFormatMixin,
    _CleaningMixin,
    _FormattingMixin,
    _QualityMixin,
    _SendingMixin,
):
    """The class gives every method of the concern modules under one name."""


# The methods call ``DataUtils.<method>`` by name, so each module gets the combined class.
for _module in (
    _metadata,
    _extract,
    _weather,
    _api_format,
    _cleaning,
    _formatting,
    _quality,
    _sending,
):
    _module.DataUtils = DataUtils

__all__ = ["DataUtils"]
