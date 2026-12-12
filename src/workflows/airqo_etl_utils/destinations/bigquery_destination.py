from typing import Any

import pandas as pd

from .adapter import DestinationAdapter
from ..constants import JobAction
from ..storage import require_storage
from ..utils import Result

BIGQUERY = "bigquery"

APPEND = "append"
OVERWRITE = "overwrite"
RELOAD = "reload"


class BigQueryDestination(DestinationAdapter):
    """Write a table of pipeline data to a BigQuery table."""

    def send(
        self, data: pd.DataFrame, target: str, mode: str = APPEND, **kwargs: Any
    ) -> Result:
        """Write ``data`` to the BigQuery table ``target`` in the given ``mode`` and report the number of ``rows``.

        A failed write raises, so that the task of the caller fails.
        """
        adapter = require_storage()
        if mode == RELOAD:
            adapter.reload_data(dataframe=data, table=target, **kwargs)
        elif mode == APPEND and not kwargs:
            adapter.load_dataframe(data, target)
        elif mode == OVERWRITE and not kwargs:
            adapter.load_dataframe(data, target, job_action=JobAction.OVERWRITE)
        else:
            raise ValueError(f"Unsupported BigQuery write: {mode} with {sorted(kwargs)}")
        return Result(data={"rows": len(data), "target": target}, error=None)


# Self-register with the destination registry
from .registry import register_destination  # noqa: E402

register_destination(BIGQUERY, BigQueryDestination)
