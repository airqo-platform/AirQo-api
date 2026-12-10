from typing import Any, Dict, List, Optional

from airqo_etl_utils.constants import DeviceNetwork, QueryType


def compose_query(
    query_type: QueryType,
    table: str,
    valid_cols: List[str],
    start_date_time: str,
    end_date_time: str,
    primary_datetime_column: Optional[str] = "timestamp",
    network: Optional[DeviceNetwork] = None,
    where_fields: Optional[Dict[str, Any]] = None,
    null_cols: Optional[List] = None,
    columns: Optional[List] = None,
) -> str:
    """Compose the statement that selects or deletes the rows of ``table`` in a time range, with optional filters.

    Args:
        valid_cols: The columns of ``table``, which each filter column must be among.
        where_fields: Columns with the value or the list of values that a row must hold to be selected or deleted, such as ``{"device_id": ["aq_001", "aq_002"]}``.
        null_cols: Columns that must hold no value.
        columns: Columns to select, and every column when ``None``.

    Raises:
        Exception: If a filter column is not a column of ``table``, or ``query_type`` is not supported.
    """
    null_cols = [] if null_cols is None else null_cols
    where_fields = {} if where_fields is None else where_fields

    columns = ", ".join(map(str, columns)) if columns else " * "
    where_clause = f" {primary_datetime_column} between '{start_date_time}' and '{end_date_time}' "

    if network:
        where_clause += f"AND network = '{network.str}' "

    for key, value in where_fields.items():
        if key not in valid_cols:
            raise Exception(
                f"Invalid table column. {key} is not among the columns for {table}"
            )
        if isinstance(value, (str, int)):
            where_clause += f" AND {key} = '{value}' "
        elif isinstance(value, list):
            where_clause += f" AND {key} in UNNEST({value}) "

    for field in null_cols:
        if field not in valid_cols:
            raise Exception(
                f"Invalid table column. {field} is not among the columns for {table}"
            )
        where_clause = where_clause + f" and {field} is null "

    if query_type == QueryType.DELETE:
        query = f"""
                DELETE FROM `{table}`
                WHERE {where_clause}
            """
    elif query_type == QueryType.GET:
        query = f"""
                SELECT {columns} FROM `{table}`
                WHERE {where_clause}
            """
    else:
        raise Exception(f"Invalid Query Type {str(query_type)}")
    return query
