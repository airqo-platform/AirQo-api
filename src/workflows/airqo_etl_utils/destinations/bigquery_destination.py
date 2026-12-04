from typing import Any

import pandas as pd

from .adapter import DestinationAdapter
from ..bigquery_api import BigQueryApi
from ..utils import Result

BIGQUERY = "bigquery"


class BigQueryDestination(DestinationAdapter):
    """Append a table of pipeline data to a BigQuery table."""

    def send(self, data: pd.DataFrame, target: str, **kwargs: Any) -> Result:
        """Load ``data`` into the BigQuery table ``target`` and report the number of ``rows``.

        A failed load raises, so that the task of the caller fails.
        """
        BigQueryApi().load_data(dataframe=data, table=target)
        return Result(data={"rows": len(data), "target": target}, error=None)


# Self-register with the destination registry
from .registry import register_destination  # noqa: E402

register_destination(BIGQUERY, BigQueryDestination)
