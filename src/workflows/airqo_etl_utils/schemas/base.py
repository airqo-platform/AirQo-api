import datetime as dt
from typing import Any, Dict, List, Union, get_args, get_origin

from pydantic import BaseModel, ConfigDict
from pydantic.fields import FieldInfo

BIGQUERY_TYPES = {
    str: "STRING",
    float: "FLOAT",
    int: "INTEGER",
    bool: "BOOLEAN",
    dt.datetime: "TIMESTAMP",
    dt.date: "DATE",
}


class RecordModel(BaseModel):
    """Base of the record models, which name the fields that the pipeline needs from a record."""

    # A provider adds fields without notice, so a record model accepts the fields that it leaves unnamed.
    model_config = ConfigDict(extra="allow")


class TableModel(BaseModel):
    """Base of the table models, which hold the columns of a BigQuery table."""

    @classmethod
    def columns(cls) -> List[Dict[str, Any]]:
        """Return the BigQuery column definitions of the table, in the order of the fields."""
        return [cls._column(name, field) for name, field in cls.model_fields.items()]

    @staticmethod
    def _column(name: str, field: FieldInfo) -> Dict[str, Any]:
        """Return the BigQuery definition of one column: a list is REPEATED, a field with a default is NULLABLE, and a nested table model is a RECORD."""
        kind = field.annotation
        mode = "REQUIRED" if field.is_required() else "NULLABLE"
        if get_origin(kind) is list:
            kind, mode = get_args(kind)[0], "REPEATED"
        elif get_origin(kind) is Union:
            kind = next(arg for arg in get_args(kind) if arg is not type(None))

        nested = isinstance(kind, type) and issubclass(kind, TableModel)
        column = {
            "name": name,
            "type": "RECORD" if nested else BIGQUERY_TYPES[kind],
            "mode": mode,
        }
        if field.description:
            column["description"] = field.description
        if nested:
            column["fields"] = kind.columns()
        return column
