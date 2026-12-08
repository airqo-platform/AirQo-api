from datetime import datetime, timedelta, timezone
from typing import Tuple, Optional, Dict, Any
from dateutil.relativedelta import relativedelta

import logging

from .constants import Frequency

logger = logging.getLogger("airflow.task")


class DateUtils:
    @staticmethod
    def format_datetime_by_unit_str(date: datetime, unit: str) -> str:
        """
        Formats a datetime object into a string based on a specified time boundary using match-case.

        The function supports the following modes:
        - "days_start": Returns the datetime formatted at the start of the day (00:00:00).
        - "days_end": Returns the datetime formatted at the end of the day (23:59:59).
        - "hours_start": Returns the datetime formatted at the start of the hour (minute and second set to 00:00).
        - "hours_end": Returns the datetime formatted at the end of the hour (minute and second set to 59:59).

        If the unit is not provided or does not match one of the expected values, the function defaults to "day_end".

        Args:
            date (datetime): The datetime object to format.
            unit (Optional[str]): The desired time boundary for formatting. Valid values are "day_start",
                                "day_end", "hour_start", and "hour_end". Defaults to None.

        Returns:
            str: The formatted datetime string in ISO 8601 format with a trailing "Z" indicating UTC.
        """
        DAY_START_FORMAT = "%Y-%m-%dT00:00:00Z"
        DAY_END_FORMAT = "%Y-%m-%dT23:59:59Z"
        HOUR_START_FORMAT = "%Y-%m-%dT%H:00:00Z"
        HOUR_END_FORMAT = "%Y-%m-%dT%H:59:59Z"

        match unit:
            case "days_start":
                return date.strftime(DAY_START_FORMAT)
            case "days_end":
                return date.strftime(DAY_END_FORMAT)
            case "hours_start":
                return date.strftime(HOUR_START_FORMAT)
            case "hours_end":
                return date.strftime(HOUR_END_FORMAT)
            case _:
                return date.strftime(DAY_START_FORMAT)

    @staticmethod
    def get_dag_run_time(**kwargs: Dict[str, Any]) -> datetime:
        """
        Returns the DAG run's logical date from the Airflow context. Runs without a logical
        date use the run's run_after value, and a missing DAG run uses the current UTC time.

        Args:
            - **kwargs: Extra arguments to pass. Usually from the airflow context.

        Returns:
            A timezone-aware datetime.
        """
        dag_run = kwargs.get("dag_run", None)
        run_time = kwargs.get("logical_date", None)
        if run_time is None:
            run_time = getattr(dag_run, "logical_date", None)
        if run_time is None:
            run_time = getattr(dag_run, "run_after", None)
        return run_time if run_time is not None else datetime.now(timezone.utc)

    @staticmethod
    def get_dag_date_time_values(
        days: Optional[int] = None,
        hours: Optional[int] = None,
        **kwargs: Dict[str, Any],
    ) -> Tuple[str, str]:
        """
        Formats start and end dates.

        Args:
            - days(Optional): Number of days in the past to consider.
            - hours(Optional): Number of hours in the past to consider.
            - **kwargs: Extra arguments to pass. Usually from the airflow context.

        Returns:
            A tuple of string formatted dates
        """
        exception_occurred: bool = False
        unit: str = "hours" if hours else "days"
        value: int = hours if hours else (days if days else 1)
        delta_kwargs = {unit: value}
        dag_run = kwargs.get("dag_run", None)
        is_manual_run = getattr(dag_run, "run_type", None) == "manual"
        logger.info(f"KWARGS:, {kwargs}")
        logger.info(f"IS MANUAL RUN: {is_manual_run}")

        if is_manual_run:
            start_date_time = kwargs.get("params", {}).get("start_date_time")
            end_date_time = kwargs.get("params", {}).get("end_date_time")
            if not start_date_time or not end_date_time:
                try:
                    logger.info(f"DAG RUN: {dag_run}")
                    start_date_time = dag_run.conf["start_date_time"]
                    end_date_time = dag_run.conf["end_date_time"]
                except Exception:
                    exception_occurred = True
                    logger.exception("Exception in get_dag_date_time_values")

        if not is_manual_run or exception_occurred:
            run_time = DateUtils.get_dag_run_time(**kwargs)
            delta = timedelta(**delta_kwargs)
            start_date_time = run_time - delta
            end_date_time = run_time

            start_date_time = DateUtils.format_datetime_by_unit_str(
                start_date_time, unit + "_start"
            )
            end_date_time = DateUtils.format_datetime_by_unit_str(
                end_date_time, unit + "_end"
            )

        return start_date_time, end_date_time

    @staticmethod
    def get_query_date_time_values(
        hours: Optional[int] = 1, days: Optional[int] = 0, **kwargs: Dict[str, Any]
    ) -> Tuple[str, str]:
        """
        Calculates query start and end datetime values based on the DAG run's execution date.

        This function determines the time window for querying data. If the `days` parameter is non-zero,
        the time window is computed using days; otherwise, the `hours` parameter is used. The start datetime
        is computed by subtracting the appropriate delta from the execution date, and the end datetime is computed
        by adding the same delta to the start datetime. The final datetimes are formatted as strings using
        the `date_to_str_hours` function.

        Args:
            hours(int, optional): The number of hours to use for the time window when `days` is zero. Defaults to 1.
            days(int, optional): The number of days to use for the time window. If non-zero, this value overrides `hours`. Defaults to 0.
            **kwargs: Additional keyword arguments. Usually the Airflow context, read by `get_dag_run_time`.

        Returns:
            tuple: A tuple containing two strings:
                - The formatted start datetime.
                - The formatted end datetime.
        """
        run_time = DateUtils.get_dag_run_time(**kwargs)

        delta = timedelta(days=days) if days else timedelta(hours=hours)
        start_date_time = run_time - delta
        end_date_time = start_date_time + delta

        return DateUtils.date_to_str(
            start_date_time, str_format="%Y-%m-%dT%H:00:00Z"
        ), DateUtils.date_to_str(end_date_time, str_format="%Y-%m-%dT%H:00:00Z")

    @staticmethod
    def get_hour_date_time_values(
        minutes_before: int = 60, **kwargs: Dict[str, Any]
    ) -> Tuple[str, str]:
        """Return the start and the end of the whole hour that holds the time ``minutes_before`` the run time, which the Airflow context in ``kwargs`` gives."""
        hour_of_day = DateUtils.get_dag_run_time(**kwargs) - timedelta(
            minutes=minutes_before
        )
        return DateUtils.date_to_str(
            hour_of_day, str_format="%Y-%m-%dT%H:00:00Z"
        ), DateUtils.date_to_str(hour_of_day, str_format="%Y-%m-%dT%H:59:59Z")

    @staticmethod
    def get_slot_date_time_values(
        minutes: int, **kwargs: Dict[str, Any]
    ) -> Tuple[str, str]:
        """Return the start and the end of the time slot of ``minutes`` that ends one second before the run time."""
        run_time = DateUtils.get_dag_run_time(**kwargs)
        return DateUtils.date_to_str(
            run_time - timedelta(minutes=minutes)
        ), DateUtils.date_to_str(run_time - timedelta(seconds=1))

    @staticmethod
    def date_before(
        current_date: datetime, months: Any = 0, days: Any = 0, hours: Any = 0
    ) -> str:
        """Return the date that lies the given months, days and hours before ``current_date``, as text."""
        start_date = current_date - relativedelta(
            months=int(months), days=int(days), hours=int(hours)
        )
        return DateUtils.date_to_str(start_date, str_format="%Y-%m-%d")

    @staticmethod
    def get_months_window_to_month_start(
        months: Any, **kwargs: Dict[str, Any]
    ) -> Dict[str, str]:
        """Return the time frame that ends at the first day of the month of the run time and starts ``months`` before that day."""
        end = DateUtils.get_dag_run_time(**kwargs).replace(
            day=1, hour=0, minute=0, second=0, microsecond=0
        )
        start = end - relativedelta(months=int(months))
        return {
            "start_date": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
            "end_date": end.strftime("%Y-%m-%dT%H:%M:%SZ"),
        }

    @staticmethod
    def get_utc_offset_for_hour(subject_hour: int) -> int:
        """
        Calculate the time offset (in hours) between the current UTC hour and a given target hour.

        This function compares the current UTC hour with a specified subject hour, and returns the number of hours difference. If the current hour is less than the subject hour, the result is a positive
        offset (how many hours ahead the subject is). If the current hour is greater, the result is negative (how many hours behind the subject is). If both are equal, the offset is zero.

        Args:
            subject_hour (int): The hour of interest (0-23) in 24-hour format.

        Returns:
            int: The UTC offset in hours.
        """
        hour = datetime.now(timezone.utc).hour
        if hour < subject_hour:
            return abs(hour - subject_hour)
        elif hour > subject_hour:
            return subject_hour - hour
        return hour

    @staticmethod
    def str_to_date(
        st: str,
        date_format: Optional[str] = "%Y-%m-%dT%H:%M:%SZ",
        set_utc: bool = True,
    ) -> datetime:
        """
        Converts a string to a datetime object, attempting multiple ISO 8601 formats.

        Args:
            st (str): The datetime string to convert.
            date_format (Optional[str]): The primary format to attempt.
                Defaults to "%Y-%m-%dT%H:%M:%SZ".
            set_utc (bool): Whether to set the timezone to UTC (offset-aware).
                Defaults to True.

        Returns:
            datetime: The parsed datetime object.

        Raises:
            ValueError: If the string does not match any of the provided formats.
            TypeError: If the input 'st' is not a string.
        """
        formats = [date_format, "%Y-%m-%dT%H:%M:%SZ", "%Y-%m-%dT%H:%M:%S.%fZ"]

        dt = None
        for fmt in formats:
            if fmt is None:
                continue
            try:
                dt = datetime.strptime(st, fmt)
                break  # Stop at the first successful match
            except (ValueError, TypeError):
                continue

        if dt is None:
            raise ValueError(f"Time data '{st}' does not match any expected formats.")

        if set_utc:
            dt = dt.replace(tzinfo=timezone.utc)

        return dt

    @staticmethod
    def date_to_str(date: datetime, str_format="%Y-%m-%dT%H:%M:%SZ"):
        """
        Converts datetime to a string
        """
        return datetime.strftime(date, str_format)

    @staticmethod
    def frequency_to_dates(frequency: Frequency) -> Tuple[str, str]:
        """
        Converts frequency to start and end dates and returns the previous or current valid hour/day/week/month based on the frequency.
        Valid meaning that if the current time is 10:15 and frequency is Frequency.HOURLY, it should return 09:00 to 10:00
        Args:
        Returns:
            Tuple[str, str]: A tuple containing the start and end dates as strings in ISO 8601 format with a trailing "Z" indicating UTC.
        Raises:
            ValueError: If the frequency is not recognized.
        """
        now = datetime.now(timezone.utc)
        match frequency:
            case Frequency.HOURLY:
                end_date = now.replace(minute=0, second=0, microsecond=0)
                start_date = end_date - timedelta(hours=1)
            case Frequency.DAILY:
                end_date = now.replace(hour=0, minute=0, second=0, microsecond=0)
                start_date = end_date - timedelta(days=1)
            case Frequency.WEEKLY:
                end_date = now.replace(
                    hour=0, minute=0, second=0, microsecond=0
                ) - timedelta(days=now.weekday())
                start_date = end_date - timedelta(weeks=1)
            case Frequency.MONTHLY:
                end_date = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
                start_date = end_date - relativedelta(months=1)
            case _:
                raise ValueError("Unrecognized frequency")

        return DateUtils.date_to_str(start_date), DateUtils.date_to_str(end_date)
