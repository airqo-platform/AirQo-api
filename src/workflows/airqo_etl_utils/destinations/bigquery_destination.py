from typing import Any

import pandas as pd

from .adapter import DestinationAdapter
from ..bigquery_api import BigQueryApi
from ..constants import MetaDataType
from ..utils import Result

BIGQUERY = "bigquery"

APPEND = "append"
RELOAD = "reload"
MERGE = "merge"

# These kinds of metadata each have their own merge rule in the BigQuery helper.
MERGE_FUNCTIONS = {
    MetaDataType.SITES_META_DATA: "update_sites_meta_data",
    MetaDataType.GRIDS_SITES: "update_grids_sites_table",
    MetaDataType.COHORTS_DEVICES: "update_cohorts_devices_table",
}


class BigQueryDestination(DestinationAdapter):
    """Write a table of pipeline data to a BigQuery table."""

    def send(
        self, data: pd.DataFrame, target: str, mode: str = APPEND, **kwargs: Any
    ) -> Result:
        """Write ``data`` to the BigQuery table ``target`` in the given ``mode`` and report the number of ``rows``.

        A failed write raises, so that the task of the caller fails.
        """
        api = BigQueryApi()
        if mode == RELOAD:
            api.reload_data(dataframe=data, table=target, **kwargs)
        elif mode == MERGE:
            self._merge(api, data, target, **kwargs)
        elif mode == APPEND and not kwargs:
            api.load_data(dataframe=data, table=target)
        else:
            raise ValueError(f"Unsupported BigQuery write: {mode} with {sorted(kwargs)}")
        return Result(data={"rows": len(data), "target": target}, error=None)

    @staticmethod
    def _merge(
        api: BigQueryApi, data: pd.DataFrame, target: str, component: MetaDataType
    ) -> None:
        """Merge ``data`` into the table ``target`` by the rule of its kind of metadata, and replace the table with the result."""
        function = MERGE_FUNCTIONS.get(component)
        if function:
            getattr(api, function)(dataframe=data, table=target)
        else:
            api.update_meta_data(dataframe=data, table=target, component=component)


# Self-register with the destination registry
from .registry import register_destination  # noqa: E402

register_destination(BIGQUERY, BigQueryDestination)
