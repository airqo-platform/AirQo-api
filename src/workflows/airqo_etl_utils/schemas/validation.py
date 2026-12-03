import logging
from typing import Any, Dict, List, Optional, Type

from pydantic import ValidationError

from .base import RecordModel

logger = logging.getLogger("airflow.task")

# The first records of a fetch show a change of shape, so the check reads a sample of them.
SAMPLE_SIZE = 5


def validate_records(
    records: List[Dict[str, Any]],
    model: Optional[Type[RecordModel]],
    source: str,
) -> None:
    """Write one warning when a record in the first ``SAMPLE_SIZE`` records differs from ``model``.

    The records stay as they are, and a ``model`` of ``None`` means that the source has no record model.
    """
    if model is None:
        return
    for record in records[:SAMPLE_SIZE]:
        try:
            model.model_validate(record)
        except ValidationError as e:
            fields = sorted({str(error["loc"][0]) for error in e.errors()})
            logger.warning(
                f"A record of {source} differs from {model.__name__} in the fields {fields}."
            )
            return
