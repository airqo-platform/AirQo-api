from datetime import datetime
from typing import Optional, Dict, Any, Tuple, List, Union
import logging
import pandas as pd
from google.cloud import bigquery
from google.api_core import exceptions as google_api_exceptions

from airqo_etl_utils.config import configuration
from airqo_etl_utils.constants import (
    ColumnDataType,
    DeviceNetwork,
    JobAction,
    QueryType,
)
from airqo_etl_utils.date import DateUtils
from .bigquery_queries import compose_query
from .schema_registry import (
    validate_dataframe as validate_against_schema,
    get_columns_by_type,
)
from .base import StorageAdapter

from airqo_etl_utils.utils import Result

QueryParameter = Union[bigquery.ScalarQueryParameter, bigquery.ArrayQueryParameter]

logger = logging.getLogger("airflow.task")


class BigQueryAdapter(StorageAdapter):
    """BigQuery adapter that loads tables of data with the columns of their table models and runs statements.

    A load fails for a table without a table model and for a table of data that lacks a column of its table.
    """

    def __init__(
        self,
        client: Optional[bigquery.Client] = None,
        schema_mapping: Optional[dict] = None,
    ):
        self.client = client or bigquery.Client()
        self.schema_mapping = schema_mapping or {}

    def validate_schema(self, table: str, df: pd.DataFrame) -> Tuple[bool, List[str]]:
        ok, missing = validate_against_schema(table, df)
        return ok, missing

    def load_dataframe(
        self,
        dataframe: pd.DataFrame,
        table: str,
        job_action: JobAction = JobAction.APPEND,
        job_config: Optional[dict] = None,
    ) -> Dict[str, Any]:
        """Load the rows of ``dataframe`` into ``table``, with the columns and the types of its table model.

        Raises:
            ValueError: If ``dataframe`` has no rows and ``job_action`` is ``JobAction.OVERWRITE``.
            Exception: If ``table`` has no table model, or ``dataframe`` lacks a column of the table.
        """
        if not isinstance(dataframe, pd.DataFrame):
            raise ValueError(f"Expected a pandas DataFrame, got {type(dataframe)}")

        # An overwrite promises that the table holds the new rows, so an overwrite without rows fails the caller.
        if dataframe.empty and job_action == JobAction.OVERWRITE:
            raise ValueError(f"The overwrite of {table} received no rows.")

        # A run without data is a success, and an empty table leaves the existing data in place.
        if dataframe.empty:
            logger.info(f"No data to load into {table}.")
            return {"rows_loaded": 0, "total_rows": None, "job_id": None}

        dataframe.reset_index(drop=True, inplace=True)
        dataframe = self.validate_data(dataframe=dataframe, table=table)

        bq_job_config = bigquery.LoadJobConfig(
            write_disposition=job_action.get_name(),
        )
        try:
            job = self.client.load_table_from_dataframe(
                dataframe, table, job_config=bq_job_config
            )
            job.result()
        except google_api_exceptions.GoogleAPIError as e:
            logger.exception(f"BigQuery load job failed for {table}: {e}")
            raise

        destination_table = self.client.get_table(table)
        rows_loaded = len(dataframe)
        logger.info(
            f"Loaded {rows_loaded} rows to {table} (total: {destination_table.num_rows})"
        )
        return {
            "rows_loaded": rows_loaded,
            "total_rows": destination_table.num_rows,
            "job_id": getattr(job, "job_id", None),
        }

    def get_columns(
        self,
        table: str,
        column_type: Optional[List[ColumnDataType]] = None,
    ) -> List[str]:
        """Return column names from a table's BigQuery schema, optionally filtered by type.

        Delegates to :func:`schema_registry.get_columns_by_type`, which takes
        the columns from the table model and holds the result in the
        module-level TTLCache, so that a repeated call with the same
        arguments returns the held list.

        Type-filtering rules:

        - ``ColumnDataType.RECORD`` — NULLABLE RECORD fields only.
        - ``ColumnDataType.REPEATED`` — REPEATED RECORD fields only.
        - ``ColumnDataType.NONE`` (default) — all fields.
        - Any other type — fields whose BigQuery type matches (e.g. FLOAT, INTEGER, TIMESTAMP).

        Args:
            table: A BigQuery table identifier as it appears in
                ``configuration.TABLE_MODELS``, or ``"all"`` to query
                across all registered schemas.
            column_type: List of :class:`ColumnDataType` filters. Defaults to
                ``[ColumnDataType.NONE]`` (returns all column names).

        Returns:
            Deduplicated list of column names matching the requested criteria.

        Raises:
            Exception: If ``table`` has no table model and is not ``"all"``.
        """
        # A table without a table model has no known columns, so a load or a delete of it fails.
        if table != "all" and configuration.TABLE_MODELS.get(table) is None:
            raise Exception("Invalid table")
        return get_columns_by_type(table, column_type)

    def validate_data(
        self,
        dataframe: pd.DataFrame,
        table: str,
        raise_exception: bool = True,
        date_time_columns: Optional[List[str]] = None,
        float_columns: Optional[List[str]] = None,
        integer_columns: Optional[List[str]] = None,
        record_columns: Optional[List[str]] = None,
        repeated_columns: Optional[List[str]] = None,
    ) -> pd.DataFrame:
        """Validate a DataFrame against a table's schema and format its column types.

        Performs three operations in sequence:

        1. **Column presence check** — verifies the DataFrame contains all columns
           defined in the table's schema. Missing columns are logged as warnings;
           if ``raise_exception`` is ``True`` an exception is raised immediately.
        2. **Type formatting** — converts columns to their declared BigQuery types
           (timestamps, floats, integers, records, repeated records) using
           :meth:`DataValidationUtils.format_data_types`. Schema-derived column
           lists are used when the caller does not supply explicit overrides.
        3. **Deduplication** — removes exact duplicate rows, keeping the first
           occurrence.

        Column type lists are resolved via :meth:`get_columns` (which is cached)
        when not explicitly provided, so repeated calls in the same task
        reuse the held column lists of the table model.

        Args:
            dataframe: The ``pd.DataFrame`` to validate and format. Mutated in place
                for type conversions; the returned reference is the same object.
            table: BigQuery table identifier used to look up schema column types.
            raise_exception: When ``True`` (default), raises ``Exception`` if any
                required columns are absent. When ``False``, logs a warning and
                proceeds with the available columns.
            date_time_columns: Explicit list of columns to format as ``datetime``.
                When ``None``, inferred from the table schema.
            float_columns: Explicit list of columns to format as ``float``.
                When ``None``, inferred from the table schema.
            integer_columns: Explicit list of columns to format as ``int``.
                When ``None``, inferred from the table schema.
            record_columns: Explicit list of columns to format as RECORD (dict).
                When ``None``, inferred from the table schema.
            repeated_columns: Explicit list of columns to format as REPEATED RECORD
                (list of dicts). When ``None``, inferred from the table schema.

        Returns:
            The validated and type-formatted ``pd.DataFrame`` with duplicate rows
            removed.

        Raises:
            Exception: If required schema columns are absent and
                ``raise_exception`` is ``True``.
        """
        valid_cols = self.get_columns(table)
        dataframe_cols = dataframe.columns.to_list()

        if set(valid_cols).issubset(set(dataframe_cols)):
            dataframe = dataframe[valid_cols]
        else:
            missing_cols = list(set(valid_cols) - set(dataframe_cols))
            logger.warning(f"Required columns: {valid_cols}")
            logger.warning(f"DataFrame columns: {dataframe_cols}")
            logger.warning(f"Missing columns: {missing_cols}")
            if raise_exception:
                raise Exception(f"Invalid columns {missing_cols}")

        date_time_columns = date_time_columns or self.get_columns(
            table, [ColumnDataType.TIMESTAMP]
        )
        float_columns = float_columns or self.get_columns(table, [ColumnDataType.FLOAT])
        integer_columns = integer_columns or self.get_columns(
            table, [ColumnDataType.INTEGER]
        )
        record_columns = record_columns or self.get_columns(
            table, [ColumnDataType.RECORD]
        )
        repeated_columns = repeated_columns or self.get_columns(
            table, [ColumnDataType.REPEATED]
        )

        # Local import to avoid circular dependency:
        # bigquery_api → storage → bigquery_adapter → data_validator → bigquery_api
        from airqo_etl_utils.data_validator import DataValidationUtils

        dataframe = DataValidationUtils.format_data_types(
            data=dataframe,
            floats=float_columns,
            integers=integer_columns,
            timestamps=date_time_columns,
            records=record_columns,
            repeated=repeated_columns,
        )

        try:
            dataframe.drop_duplicates(keep="first", inplace=True)
        except Exception as e:
            logger.exception(f"Error deduplicating dataframe for {table}: {e}")

        return dataframe

    def download_query(self, query: str) -> pd.DataFrame:
        result = self.client.query(query).result()
        return result.to_dataframe()

    def run_statement(
        self,
        query: str,
        query_parameters: Optional[List[QueryParameter]] = None,
    ) -> bigquery.QueryJob:
        """Run a statement to its end and return its job, which holds the rows and the number of changed rows.

        Raises:
            google.api_core.exceptions.GoogleAPIError: If the statement fails.
        """
        if query_parameters:
            job_config = bigquery.QueryJobConfig(query_parameters=query_parameters)
            job = self.client.query(query=query, job_config=job_config)
        else:
            job = self.client.query(query=query)
        job.result()
        return job

    def reload_data(
        self,
        dataframe: pd.DataFrame,
        table: str,
        primary_datetime_column: Optional[str] = "timestamp",
        network: Optional[DeviceNetwork] = None,
        start_date_time: Optional[str] = None,
        end_date_time: Optional[str] = None,
        where_fields: Optional[Dict[str, Any]] = None,
        null_cols: Optional[List] = None,
    ) -> None:
        """Delete the rows of ``table`` in the time range of ``dataframe``, or in the given range, and then append ``dataframe``.

        Raises:
            ValueError: If no range is given and ``dataframe`` lacks the date-time column.
            google.api_core.exceptions.GoogleAPIError: If the delete or the load fails.
        """
        # A run without rows has nothing to put back, so the rows of the table stay.
        if dataframe.empty:
            logger.info(f"No data to reload into {table}.")
            return

        if start_date_time is None or end_date_time is None:
            if primary_datetime_column not in dataframe.columns:
                raise ValueError(
                    "The DataFrame must contain a 'timestamp' column to derive the date range."
                )

            dataframe[primary_datetime_column] = pd.to_datetime(
                dataframe[primary_datetime_column], errors="coerce"
            )
            try:
                start_date_time = DateUtils.date_to_str(
                    dataframe[primary_datetime_column].min()
                )
                end_date_time = DateUtils.date_to_str(
                    dataframe[primary_datetime_column].max()
                )
            except Exception as e:
                logger.exception(f"Time conversion error {e}")

        query = compose_query(
            QueryType.DELETE,
            table=table,
            valid_cols=self.get_columns(table),
            start_date_time=start_date_time,
            end_date_time=end_date_time,
            primary_datetime_column=primary_datetime_column,
            network=network,
            where_fields=where_fields,
            null_cols=null_cols,
        )
        self.run_statement(query)

        self.load_dataframe(dataframe, table)

    def batch_update_records(
        self,
        table: str,
        update_fields: Dict[str, Any],
        where_conditions: Dict[str, Any],
    ) -> int:
        """Set the same values on every row of ``table`` that matches the conditions, and return the number of changed rows.

        Args:
            update_fields: Columns with their new values, such as ``{"auto_baseline_computed": True}``.
            where_conditions: Columns with the value to match, a list of values to be among, or a pair of bounds to be between. The conditions are joined with AND.

        Raises:
            ValueError: If ``update_fields`` or ``where_conditions`` is empty.
            google.api_core.exceptions.GoogleAPIError: If the statement fails.
        """
        if not update_fields:
            raise ValueError("update_fields cannot be empty")
        if not where_conditions:
            raise ValueError("where_conditions cannot be empty")

        set_parts = []
        query_params = []
        param_counter = 0

        for column, value in update_fields.items():
            param_name = f"update_param_{param_counter}"
            set_parts.append(f"{column} = @{param_name}")
            param_type = self._get_bigquery_type(value)
            query_params.append(
                bigquery.ScalarQueryParameter(param_name, param_type, value)
            )
            param_counter += 1

        set_clause = ", ".join(set_parts)

        where_parts = []
        for column, value in where_conditions.items():
            if isinstance(value, list):
                param_name = f"where_param_{param_counter}"
                where_parts.append(f"{column} IN UNNEST(@{param_name})")
                element_type = self._get_bigquery_type(value[0]) if value else "STRING"
                query_params.append(
                    bigquery.ArrayQueryParameter(param_name, element_type, value)
                )
                param_counter += 1
            elif isinstance(value, tuple) and len(value) == 2:
                param_name_start = f"where_param_{param_counter}"
                param_name_end = f"where_param_{param_counter + 1}"
                where_parts.append(
                    f"{column} BETWEEN @{param_name_start} AND @{param_name_end}"
                )
                param_type = self._get_bigquery_type(value[0])
                query_params.append(
                    bigquery.ScalarQueryParameter(
                        param_name_start, param_type, value[0]
                    )
                )
                query_params.append(
                    bigquery.ScalarQueryParameter(param_name_end, param_type, value[1])
                )
                param_counter += 2
            else:
                param_name = f"where_param_{param_counter}"
                where_parts.append(f"{column} = @{param_name}")
                param_type = self._get_bigquery_type(value)
                query_params.append(
                    bigquery.ScalarQueryParameter(param_name, param_type, value)
                )
                param_counter += 1

        where_clause = " AND ".join(where_parts)

        query = f"""
        UPDATE `{table}`
        SET {set_clause}
        WHERE {where_clause}
        """
        try:
            query_job = self.run_statement(query, query_params)
            rows_updated = query_job.num_dml_affected_rows
            logger.info(f"Updated {rows_updated} rows in {table}")
            return rows_updated
        except Exception as e:
            logger.exception(f"Error updating records in BigQuery table {table}: {e}")
            raise

    @staticmethod
    def _get_bigquery_type(value: Any) -> str:
        """Give the BigQuery parameter type of a Python value."""
        if isinstance(value, bool):
            return "BOOL"
        elif isinstance(value, int):
            return "INT64"
        elif isinstance(value, float):
            return "FLOAT64"
        elif isinstance(value, str):
            return "STRING"
        elif isinstance(value, datetime):
            return "TIMESTAMP"
        elif isinstance(value, bytes):
            return "BYTES"
        else:
            raise ValueError(f"Unsupported type for value {value}: {type(value)}")

    def execute_query(
        self,
        query: str,
        query_parameters: Optional[List[QueryParameter]] = None,
        use_cache: bool = True,
    ) -> Result[pd.DataFrame]:
        """Execute a SQL query and return the result wrapped in a Result object.

        Supports both ScalarQueryParameter and ArrayQueryParameter via the
        optional `query_parameters` argument.

        Args:
            query: The SQL query string to execute.
            query_parameters: Optional list of BigQuery query parameters
                (ScalarQueryParameter or ArrayQueryParameter).
            use_cache: Whether to use BigQuery query cache. Defaults to True.

        Returns:
            Result[pd.DataFrame] with `data` set on success, or `error` set on failure.
        """
        try:
            job_config = bigquery.QueryJobConfig(use_query_cache=use_cache)
            if query_parameters:
                job_config.query_parameters = query_parameters
            df = self.client.query(query, job_config=job_config).result().to_dataframe()
            return Result(data=df)
        except google_api_exceptions.GoogleAPIError as e:
            logger.exception(f"BigQuery query execution failed: {e}")
            return Result(error=str(e))
        except Exception as e:
            logger.exception(f"Unexpected error executing BigQuery query: {e}")
            return Result(error=str(e))


__all__ = ["BigQueryAdapter"]
