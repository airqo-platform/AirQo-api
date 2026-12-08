"""Utility functions and classes for ML training, forecasting, and fault detection."""

from datetime import datetime, timedelta
from functools import lru_cache
from typing import Dict, List, Any, Sequence, Optional, Tuple, Type
import logging

from dateutil.relativedelta import relativedelta
from google.api_core import exceptions as google_api_exceptions
from google.cloud import bigquery
from pymongo.errors import ServerSelectionTimeoutError
import mlflow
import numpy as np
import optuna
import pandas as pd
import pymongo as pm
import lightgbm as lgb
from lightgbm import LGBMRegressor, early_stopping
from sklearn.preprocessing import OneHotEncoder, LabelEncoder
from sklearn.metrics import mean_absolute_error, mean_squared_error, r2_score

from .config import configuration, db
from .constants import Frequency, JobAction, SITE_DAILY_FORECAST_MET_COLUMNS
from .date import DateUtils
from airqo_etl_utils.storage import (
    get_configured_storage,
    GCSFileStorage,
    FileStorage,
)
from airqo_etl_utils.weather_data_utils import WeatherDataUtils
from airqo_etl_utils.utils.machine_learning.mlflow_tracker import MlflowTracker
from airqo_etl_utils.sql import query_manager
from airqo_etl_utils.schemas.base import TableModel
from airqo_etl_utils.schemas.tables import ForecastMeasurementsTable

logger = logging.getLogger("airflow.task")

project_id = configuration.GOOGLE_CLOUD_PROJECT_ID
bucket = configuration.FORECAST_MODELS_BUCKET
environment = configuration.ENVIRONMENT
additional_columns = ["site_id"]

pd.options.mode.chained_assignment = None


class BaseMlUtils:
    """Base Utility class for ML related tasks"""

    # TODO: need to review this, may need to make better abstractions

    @staticmethod
    def preprocess_data(
        data: pd.DataFrame, data_frequency: Frequency, job_type: str
    ) -> pd.DataFrame:
        """
        Preprocess the input DataFrame for time series analysis or prediction.

        This function checks for the presence of necessary columns, converts the 'timestamp' column to datetime format, and performs interpolation to fill
        missing values in the 'pm2_5' column. It also resamples the data based on the specified frequency.

        Args:
        data(pd.DataFrame): The input DataFrame containing time series data. It must include 'device_id', 'pm2_5', and 'timestamp' columns.
        data_frequency(Frequency): A Frequency object that indicates the frequency of the time series data (e.g daily, hourly).
        job_type(str): A string indicating the type of job being performed. If the job type is "prediction", additional columns may be included for grouping.

         Returns:
            pd.DataFrame: The preprocessed DataFrame with interpolated 'pm2_5' values and resampled according to the specified frequency. Any rows with NaN values in 'pm2_5' are dropped.

        Raises:
            ValueError: If the input DataFrame is missing any required columns or if there is an error in converting the 'timestamp' column to datetime format.

        Notes:
            - The function performs linear interpolation on the 'pm2_5' column to fill missing values, applying this operation in both forward and backward directions.
            - When the frequency is daily, the function resamples the data to daily frequency and takes the mean of the numeric columns.
            - After preprocessing, rows with NaN values in 'pm2_5' are dropped to ensure data integrity.
        """
        required_columns = {
            "device_id",
            "pm2_5",
            "timestamp",
        }
        if not required_columns.issubset(data.columns):
            missing_columns = required_columns.difference(data.columns)
            raise ValueError(
                f"Provided dataframe missing necessary columns: {', '.join(missing_columns)}"
            )
        try:
            data["timestamp"] = pd.to_datetime(data["timestamp"])
        except ValueError:
            raise ValueError(
                "datetime conversion error, please provide timestamp in valid format"
            )
        group_columns = (
            ["device_id"] + additional_columns
            if job_type == "predict"
            else ["device_id"]
        )
        data["pm2_5"] = data.groupby(group_columns)["pm2_5"].transform(
            lambda x: x.interpolate(method="linear", limit_direction="both")
        )
        if data_frequency.str == "daily":
            data = (
                data.groupby(group_columns)
                .resample("D", on="timestamp")
                .mean(numeric_only=True)
            )
            data.reset_index(inplace=True)
            # Re-interpolate after daily resampling, which can introduce new NaNs
            # for sparse days that had no readings before aggregation.
            data["pm2_5"] = data.groupby(group_columns)["pm2_5"].transform(
                lambda x: x.interpolate(method="linear", limit_direction="both")
            )
        data = data.dropna(subset=["pm2_5"])
        return data

    @staticmethod
    def get_lag_and_roll_features(
        df: pd.DataFrame, target_col: str, freq: Frequency
    ) -> pd.DataFrame:
        """
        Generate lag and rolling statistical features for a specified target column in a DataFrame.

        This function calculates lag features (previous values) and rolling statistics (mean, standard deviation, etc.) for the specified target column, grouped by device ID. It supports both daily and hourly frequency data.

        Args:
            df(pd.DataFrame): A DataFrame containing time series data. It must include 'timestamp', 'device_id', and the target column specified by `target_col`.
            target_col(str):The name of the column for which lag and rolling features are to be calculated.
            freq(Frequency): A Frequency object that indicates the frequency of the time series data (e.g., daily, hourly).

        Returns:
            pd.DataFrame: A DataFrame with additional columns for lag and rolling features based on the specified target column, grouped by device ID.

        Raises:
            ValueError: If the DataFrame is empty, if any of the required columns ('timestamp', 'device_id', target_col) are missing, or if the specified frequency is invalid.

        Notes:
            The function calculates the following features:
            - For daily frequency:
                - Lag features for the last 1, 2, 3, and 7 days.
                - Rolling statistics (mean, standard deviation, max, min) for the last 2, 3, and 7 days.

            - For hourly frequency:
                - Lag features for the last 1, 2, 6, and 12 hours.
                - Rolling statistics (mean, standard deviation, median, skew) for the last 3, 6, 12, and 24 hours.
        """
        if df.empty:
            raise ValueError("Empty dataframe provided")

        if (
            target_col not in df.columns
            or "timestamp" not in df.columns
            or "device_id" not in df.columns
        ):
            raise ValueError("Required columns missing")

        df["timestamp"] = pd.to_datetime(df["timestamp"])

        df1 = df.copy()
        g = df1.groupby("device_id")[target_col]

        if freq.str == "daily":
            for s in [1, 2, 3, 7]:
                df1[f"pm2_5_last_{s}_day"] = g.shift(s)
            for s in [2, 3, 7]:
                for f in ["mean", "std", "max", "min"]:
                    df1[f"pm2_5_{f}_{s}_day"] = g.transform(
                        lambda x, _s=s, _f=f: x.shift(1).rolling(_s).agg(_f)
                    )
        elif freq.str == "hourly":
            for s in [1, 2, 6, 12]:
                df1[f"pm2_5_last_{s}_hour"] = g.shift(s)
            for s in [3, 6, 12, 24]:
                for f in ["mean", "std", "median", "skew"]:
                    df1[f"pm2_5_{f}_{s}_hour"] = g.transform(
                        lambda x, _s=s, _f=f: x.shift(1).rolling(_s).agg(_f)
                    )
        else:
            raise ValueError("Invalid frequency")
        return df1

    @staticmethod
    def get_time_features(df: pd.DataFrame, freq: Frequency) -> pd.DataFrame:
        """
        Extracts time-based features from a timestamp column in a DataFrame.

        Args:
            df(pd.DataFrame): The input DataFrame containing a "timestamp" column.
            freq(Frequency): The frequency of the data, either "daily" or "hourly".

        Returns:
            pd.DataFrame: A new DataFrame with additional time-based features.

        Raises:
            ValueError: If the input DataFrame is empty.
            ValueError: If the "timestamp" column is missing.
            ValueError: If an invalid frequency is provided.

        Example:
            >>> df = pd.DataFrame({"timestamp": ["2025-02-01 12:00:00", "2024-02-02 14:30:00"]})
            >>> df = get_time_features(df, Frequency)
            >>> df.columns
            Index(['timestamp', 'year', 'month', 'day', 'dayofweek', 'hour', 'week'], dtype='object')
        """
        if df.empty:
            raise ValueError("Empty dataframe provided")

        if "timestamp" not in df.columns:
            raise ValueError("Required columns missing")

        df["timestamp"] = pd.to_datetime(df["timestamp"])

        if freq.str not in {"daily", "hourly"}:
            raise ValueError(
                f"Invalid frequency '{freq.str}', must be 'daily' or 'hourly'"
            )

        attributes = {
            "year": df["timestamp"].dt.year,
            "month": df["timestamp"].dt.month,
            "day": df["timestamp"].dt.day,
            "dayofweek": df["timestamp"].dt.dayofweek,
            "week": df["timestamp"].dt.isocalendar().week,
        }

        if freq.str == "hourly":
            attributes["hour"] = df["timestamp"].dt.hour

        df = df.assign(**attributes)

        return df

    @staticmethod
    def get_cyclic_features(df: pd.DataFrame, freq: Frequency):
        """
        Generate cyclic features for time-based attributes in a DataFrame.

        This function takes a DataFrame containing time-related data and a frequency to compute sine and cosine transformations for cyclic features such as
        year, month, day, day of the week, and optionally hour, to capture seasonal patterns in the data.

        Args:
            df(pd.DataFrame): A DataFrame containing time-related attributes. The DataFrame is expected to have columns for year, month, day, dayofweek, and optionally hour and week.
            freq(Frequency): A Frequency object that indicates the frequency of the time series data(e.g hourly, daily).

        Returns:
            pd.DataFrame: A DataFrame with additional cyclic features for the specified time attributes. The new features are in the form of sine and cosine transformations of the
                original time attributes, which help in modeling cyclical behavior.

        Notes:
            - The function drops the original time attributes after creating the cyclic features.
            - The week attribute is also dropped after feature generation.
        """
        df1 = BaseMlUtils.get_time_features(df, freq)

        attributes = ["year", "month", "day", "dayofweek"]
        max_vals = [2023, 12, 30, 7]
        if freq.str == "hourly":
            attributes.append("hour")
            max_vals.append(23)

        for a, m in zip(attributes, max_vals):
            df1[a + "_sin"] = np.sin(2 * np.pi * df1[a] / m)
            df1[a + "_cos"] = np.cos(2 * np.pi * df1[a] / m)

        df1["week_sin"] = np.sin(2 * np.pi * df1["week"] / 52)
        df1["week_cos"] = np.cos(2 * np.pi * df1["week"] / 52)

        df1.drop(columns=attributes + ["week"], inplace=True)

        return df1

    @staticmethod
    def get_location_features(df: pd.DataFrame):
        """
        Generate 3D Cartesian coordinates from geographical coordinates (latitude and longitude).

        This function takes a DataFrame containing timestamp, latitude, and longitude columns, converts the timestamp to a datetime format, and calculates the
        corresponding 3D Cartesian coordinates (x, y, z) for each geographical point.

        Args:
            df(pd.DataFrame): A DataFrame containing at least three columns: 'timestamp', 'latitude', and 'longitude'. The latitude and longitude should be in radians for correct calculations.

        Returns:
            pd.DataFrame: The input DataFrame with additional columns for the calculated x, y, and z coordinates based on the geographical coordinates.

        Raises:
            ValueError: If the DataFrame is empty or if any of the required columns ('timestamp', 'latitude', 'longitude') are missing.

        Notes:
            - The latitude and longitude must be provided in radians for accurate calculations. If they are in degrees, they should be converted to radians prior to calling this function.
        """
        if df.empty:
            raise ValueError("Empty dataframe provided")

        for column_name in ["timestamp", "latitude", "longitude"]:
            if column_name not in df.columns:
                raise ValueError(f"{column_name} column is missing")

        df["timestamp"] = pd.to_datetime(df["timestamp"])

        df["x_cord"] = np.cos(df["latitude"]) * np.cos(df["longitude"])
        df["y_cord"] = np.cos(df["latitude"]) * np.sin(df["longitude"])
        df["z_cord"] = np.sin(df["latitude"])

        return df

    @staticmethod
    def calculate_forecast_confidence(
        mean_forecast: Sequence[float],
        q10_forecast: Sequence[float],
        q90_forecast: Sequence[float],
    ) -> np.ndarray:
        """Derive an intuitive 0-100 confidence score from q10/q90 spread.

        Assumes the forecast spread is approximately normal so that the
        predicted standard deviation can be estimated from the central 80%
        interval:

            sigma ~= (q90 - q10) / (2 * 1.28155)

        The returned score is not a calibrated probability. It is a relative,
        scale-aware confidence heuristic where tighter intervals around the
        mean yield higher values:

            confidence = max(0, min(100, (1 - sigma / |mean|) * 100))
        """
        mean_array = np.asarray(mean_forecast, dtype=float)
        q10_array = np.asarray(q10_forecast, dtype=float)
        q90_array = np.asarray(q90_forecast, dtype=float)

        spread = np.maximum(q90_array - q10_array, 0.0)
        sigma = spread / (2 * 1.2815515655446004)
        denominator = np.maximum(np.abs(mean_array), 1e-6)
        confidence = (1 - (sigma / denominator)) * 100

        return np.clip(confidence, 0.0, 100.0)

    @staticmethod
    def round_numeric_columns(
        data: pd.DataFrame, column_digits: Dict[str, int]
    ) -> pd.DataFrame:
        """Round selected numeric columns in-place when they exist."""
        for column, digits in column_digits.items():
            if column not in data.columns:
                continue

            data[column] = pd.to_numeric(data[column], errors="coerce").round(digits)

        return data


class ForecastUtils(BaseMlUtils):
    """Device-level PM2.5 forecast training, prediction, and persistence."""

    @staticmethod
    def train_and_save_forecast_models(training_data, frequency):
        """Train a LightGBM forecast model via Optuna hyperparameter search and save to GCS.

        Uses Optuna TPE sampler with successive halving pruner across 15 trials.
        The best hyperparameters train a final LGBMRegressor, serialized and
        uploaded to the configured GCS bucket. MLflow autologging tracks the run.

        Args:
            training_data: DataFrame with device_id, timestamp, pm2_5, and
                pre-computed feature columns.
            frequency: Model frequency label (e.g. 'hourly', 'daily') used
                for artifact naming and MLflow experiment.
        """
        data = training_data.dropna(subset=["device_id"]).copy()
        data["timestamp"] = pd.to_datetime(data["timestamp"])

        target_col = "pm2_5"
        exclude = {"timestamp", "pm2_5", "latitude", "longitude", "device_id"}
        features = [c for c in data.columns if c not in exclude]

        # Assign each row a per-device month rank (0-based, ordered by first
        # appearance). Rank 0–7 → train; 8 → validation; 9+ → test.
        def _month_rank(s: pd.Series) -> pd.Series:
            unique_months = s.dt.month.unique()
            return s.dt.month.map({m: i for i, m in enumerate(unique_months)})

        month_rank = data.groupby("device_id")["timestamp"].transform(_month_rank)

        keep = features + [target_col]
        train_df = data.loc[month_rank < 8, keep].reset_index(drop=True)
        val_df = data.loc[month_rank == 8, keep].reset_index(drop=True)
        test_df = data.loc[month_rank >= 9, keep].reset_index(drop=True)

        if train_df.empty or val_df.empty or test_df.empty:
            raise ValueError(
                "Insufficient data: one or more month-based splits are empty. "
                "Ensure training data spans at least 10 distinct calendar months per device."
            )

        train_X, train_y = train_df[features], train_df[target_col]
        val_X, val_y = val_df[features], val_df[target_col]
        test_X, test_y = test_df[features], test_df[target_col]

        sampler = optuna.samplers.TPESampler()
        pruner = optuna.pruners.SuccessiveHalvingPruner(
            min_resource=10, reduction_factor=2, min_early_stopping_rate=0
        )
        study = optuna.create_study(
            direction="minimize", study_name="LGBM", sampler=sampler, pruner=pruner
        )

        def objective(trial):
            params = {
                "colsample_bytree": trial.suggest_float("colsample_bytree", 0.1, 1),
                "reg_alpha": trial.suggest_float("reg_alpha", 0, 10),
                "reg_lambda": trial.suggest_float("reg_lambda", 0, 10),
                "n_estimators": trial.suggest_categorical("n_estimators", [50]),
                "learning_rate": trial.suggest_float("learning_rate", 0.01, 0.3),
                "num_leaves": trial.suggest_int("num_leaves", 20, 50),
                "max_depth": trial.suggest_int("max_depth", 4, 7),
            }

            def _report_and_prune(env) -> None:
                """Feed per-round validation score to Optuna so the pruner can act."""
                if env.evaluation_result_list:
                    _, _, value, _ = env.evaluation_result_list[-1]
                    trial.report(float(value), env.iteration)
                    if trial.should_prune():
                        raise optuna.TrialPruned()

            lgb_reg = LGBMRegressor(
                objective="regression", random_state=42, verbosity=2, **params
            )
            lgb_reg.fit(
                train_X,
                train_y,
                eval_set=[(test_X, test_y)],
                eval_metric="rmse",
                callbacks=[early_stopping(stopping_rounds=150), _report_and_prune],
            )
            return mean_squared_error(val_y, lgb_reg.predict(val_X))

        study.optimize(objective, n_trials=15)

        logger.info("Best Optuna params: %s", study.best_params)
        mlflow.set_tracking_uri(configuration.MLFLOW_TRACKING_URI)
        mlflow.set_experiment(f"{frequency}_forecast_model_{environment}")
        registered_model_name = f"{frequency}_forecast_model_{environment}"

        mlflow.lightgbm.autolog(
            registered_model_name=registered_model_name, log_datasets=False
        )
        with mlflow.start_run():
            clf = LGBMRegressor(
                objective="regression",
                random_state=42,
                verbosity=2,
                **study.best_params,
            )
            clf.fit(
                train_X,
                train_y,
                eval_set=[(test_X, test_y)],
                eval_metric="rmse",
                callbacks=[early_stopping(stopping_rounds=150)],
            )
            GCSFileStorage().save_file_object(
                bucket=bucket,
                obj=clf,
                destination_file=f"{frequency}_forecast_model.pkl",
            )

    @staticmethod
    def generate_forecasts(
        data: pd.DataFrame, project_name: str, bucket_name: str, frequency: Frequency
    ) -> pd.DataFrame:
        """
        Generate forecasts for the given data using a pre-trained model.
        """
        data = data.dropna(subset=["site_id", "device_id"])
        data["timestamp"] = pd.to_datetime(data["timestamp"])
        data.columns = data.columns.str.strip()

        filestorage: FileStorage = GCSFileStorage()

        def get_forecasts(df_tmp, forecast_model, frequency, horizon):
            """This method generates forecasts for a given device dataframe basing on horizon provided"""
            for _ in range(int(horizon)):
                df_tmp = pd.concat([df_tmp, df_tmp.iloc[-1:]], ignore_index=True)
                df_tmp_no_ts = df_tmp.drop(
                    columns=["timestamp", "device_id", "site_id"], axis=1, inplace=False
                )
                # daily frequency
                if frequency == "daily":
                    # NOTE: Investigate bug.
                    df_tmp.tail(1)["timestamp"] += timedelta(days=1)
                    shifts1 = [1, 2, 3, 7]
                    for s in shifts1:
                        df_tmp[f"pm2_5_last_{s}_day"] = df_tmp.shift(s, axis=0)["pm2_5"]
                    # rolling features
                    shifts2 = [2, 3, 7]
                    functions = ["mean", "std", "max", "min"]
                    for s in shifts2:
                        for f in functions:
                            df_tmp[f"pm2_5_{f}_{s}_day"] = (
                                df_tmp_no_ts.shift(1, axis=0).rolling(s).agg(f)
                            )["pm2_5"]

                elif frequency == "hourly":
                    df_tmp.iloc[-1, df_tmp.columns.get_loc("timestamp")] = df_tmp.iloc[
                        -2, df_tmp.columns.get_loc("timestamp")
                    ] + pd.Timedelta(hours=1)

                    # lag features
                    shifts1 = [1, 2, 6, 12]
                    for s in shifts1:
                        df_tmp[f"pm2_5_last_{s}_hour"] = df_tmp.shift(s, axis=0)[
                            "pm2_5"
                        ]

                    # rolling features
                    shifts2 = [3, 6, 12, 24]
                    functions = ["mean", "std", "median", "skew"]
                    for s in shifts2:
                        for f in functions:
                            df_tmp[f"pm2_5_{f}_{s}_hour"] = (
                                df_tmp_no_ts.shift(1, axis=0).rolling(s).agg(f)
                            )["pm2_5"]

                attributes = ["year", "month", "day", "dayofweek"]
                max_vals = [2023, 12, 30, 7]
                if frequency == "hourly":
                    attributes.append("hour")
                    max_vals.append(23)
                for a, m in zip(attributes, max_vals):
                    df_tmp.tail(1)[f"{a}_sin"] = np.sin(
                        2
                        * np.pi
                        * df_tmp.tail(1)["timestamp"].dt.__getattribute__(a)
                        / m
                    )
                    df_tmp.tail(1)[f"{a}_cos"] = np.cos(
                        2
                        * np.pi
                        * df_tmp.tail(1)["timestamp"].dt.__getattribute__(a)
                        / m
                    )
                df_tmp.tail(1)["week_sin"] = np.sin(
                    2 * np.pi * df_tmp.tail(1)["timestamp"].dt.isocalendar().week / 52
                )
                df_tmp.tail(1)["week_cos"] = np.cos(
                    2 * np.pi * df_tmp.tail(1)["timestamp"].dt.isocalendar().week / 52
                )

                excluded_columns = [
                    "device_id",
                    "site_id",
                    "device_number",
                    "pm2_5",
                    "timestamp",
                    "latitude",
                    "longitude",
                ]
                df_tmp.loc[df_tmp.index[-1], "pm2_5"] = forecast_model.predict(
                    df_tmp.drop(excluded_columns, axis=1).tail(1).values.reshape(1, -1)
                )

            return df_tmp.iloc[-int(horizon) :, :]

        forecast_model = filestorage.load_file_object(
            bucket=bucket_name,
            source_file=f"{frequency.str}_forecast_model.pkl",
        )
        horizon = (
            configuration.HOURLY_FORECAST_HORIZON
            if frequency.str == "hourly"
            else configuration.DAILY_FORECAST_HORIZON
        )

        forecast_parts: List[pd.DataFrame] = []
        for device in data["device_id"].unique():
            forecast_parts.append(
                get_forecasts(
                    data[data["device_id"] == device],
                    forecast_model,
                    frequency.str,
                    horizon,
                )
            )
        forecasts = (
            pd.concat(forecast_parts, ignore_index=True)
            if forecast_parts
            else pd.DataFrame()
        )

        forecasts["pm2_5"] = forecasts["pm2_5"].astype(float)

        return forecasts[
            ["site_id", "device_id", "device_number", "timestamp", "pm2_5"]
        ]

    @staticmethod
    def save_forecasts_to_mongo(data: pd.DataFrame, frequency: Frequency):
        """
        Saves forecast data to a MongoDB collection based on the given frequency.

        Args:
            data (pd.DataFrame): A DataFrame containing forecast data with columns:
                - site_id(str)
                - device_id(str)
                - device_number(int)
                - pm2_5(float)
                - timestamp(datetime)
            frequency(Frequency): The forecast frequency, either "hourly" or "daily".

        Raises:
            ValueError: If an invalid frequency is provided.
        """

        if frequency.str == "hourly":
            collection = db.hourly_forecasts_1
        elif frequency.str == "daily":
            collection = db.daily_forecasts_1
        else:
            raise ValueError("Invalid frequency argument. Must be 'hourly' or 'daily'.")

        created_at = pd.Timestamp.now().isoformat()
        forecast_results: List[Dict[str, Any]] = [
            {
                "device_id": device_id,
                "device_number": group["device_number"].iloc[0],
                "created_at": created_at,
                "site_id": group["site_id"].iloc[0],
                "pm2_5": group["pm2_5"].tolist(),
                "timestamp": group["timestamp"].tolist(),
            }
            for device_id, group in data.groupby("device_id")
        ]

        for doc in forecast_results:
            try:
                filter_query = {
                    "device_id": doc["device_id"],
                    "site_id": doc["site_id"],
                }
                update_query = {
                    "$set": {
                        "pm2_5": doc["pm2_5"],
                        "timestamp": doc["timestamp"],
                        "created_at": doc["created_at"],
                    }
                }
                collection.update_one(filter_query, update_query, upsert=True)
            except ServerSelectionTimeoutError as e:
                raise ServerSelectionTimeoutError(
                    "Could not connect to MongoDB server within timeout."
                ) from e
            except Exception as e:
                logger.exception(
                    f"Failed to update forecast for device {doc['device_id']}: {e}"
                )


class FaultDetectionUtils(BaseMlUtils):
    @staticmethod
    def flag_rule_based_faults(df: pd.DataFrame) -> pd.DataFrame:
        """
        Flags rule-based faults such as correlation and missing data
        Inputs:
            df: pandas dataframe
        Outputs:
            pandas dataframe
        """

        if not isinstance(df, pd.DataFrame):
            raise ValueError("Input must be a dataframe")

        required_columns = ["device_id", "s1_pm2_5", "s2_pm2_5"]
        if not set(required_columns).issubset(df.columns):
            raise ValueError(
                f"Input must have the following columns: {required_columns}"
            )

        rows = []
        for device in df["device_id"].unique():
            device_df = df[df["device_id"] == device]
            corr = device_df["s1_pm2_5"].corr(device_df["s2_pm2_5"])
            correlation_fault = 1 if corr < 0.9 else 0
            missing_data_fault = 0
            for col in ["s1_pm2_5", "s2_pm2_5"]:
                if (device_df[col].isna().rolling(window=60).sum() >= 60).any():
                    missing_data_fault = 1
                    break
            rows.append(
                {
                    "device_id": device,
                    "correlation_fault": correlation_fault,
                    "correlation_value": corr,
                    "missing_data_fault": missing_data_fault,
                }
            )

        result = pd.DataFrame(
            rows,
            columns=[
                "device_id",
                "correlation_fault",
                "correlation_value",
                "missing_data_fault",
            ],
        )
        return result[
            (result["correlation_fault"] == 1) | (result["missing_data_fault"] == 1)
        ]

    @staticmethod
    def flag_pattern_based_faults(df: pd.DataFrame) -> pd.DataFrame:
        """
        Flags pattern-based faults such as high variance, constant values, etc"""
        from sklearn.ensemble import IsolationForest

        if not isinstance(df, pd.DataFrame):
            raise ValueError("Input must be a dataframe")

        df["timestamp"] = pd.to_datetime(df["timestamp"])
        columns_to_ignore = ["device_id", "timestamp"]
        df.dropna(inplace=True)

        isolation_forest = IsolationForest(contamination=0.37)
        isolation_forest.fit(df.drop(columns=columns_to_ignore))

        df["anomaly_value"] = isolation_forest.predict(
            df.drop(columns=columns_to_ignore)
        )

        return df

    @staticmethod
    def process_faulty_devices_percentage(df: pd.DataFrame):
        """Process faulty devices dataframe and save to MongoDB"""

        anomaly_percentage = pd.DataFrame(
            (
                df[df["anomaly_value"] == -1].groupby("device_id").size()
                / df.groupby("device_id").size()
            )
            * 100,
            columns=["anomaly_percentage"],
        )

        return anomaly_percentage[
            anomaly_percentage["anomaly_percentage"] > 45
        ].reset_index(level=0)

    @staticmethod
    def process_faulty_devices_fault_sequence(df: pd.DataFrame):
        """Identify devices with long consecutive anomaly sequences.

        Groups consecutive anomaly values and returns devices whose longest
        anomaly run is >= 80 data points.

        Args:
            df: DataFrame with columns 'device_id' and 'anomaly_value'.

        Returns:
            DataFrame with 'device_id' and 'fault_count' columns for devices
            exceeding the anomaly sequence threshold.
        """
        df["group"] = (df["anomaly_value"] != df["anomaly_value"].shift(1)).cumsum()
        df["anomaly_sequence_length"] = (
            df[df["anomaly_value"] == -1].groupby(["device_id", "group"]).cumcount() + 1
        )
        df["anomaly_sequence_length"].fillna(0, inplace=True)
        device_max_anomaly_sequence = (
            df.groupby("device_id")["anomaly_sequence_length"].max().reset_index()
        )
        faulty_devices_df = device_max_anomaly_sequence[
            device_max_anomaly_sequence["anomaly_sequence_length"] >= 80
        ]
        faulty_devices_df.columns = ["device_id", "fault_count"]

        return faulty_devices_df

    @staticmethod
    def save_faulty_devices(*dataframes):
        """Save or update faulty devices to MongoDB"""
        dataframes = list(dataframes)
        merged_df = dataframes[0]
        for df in dataframes[1:]:
            merged_df = merged_df.merge(df, on="device_id", how="outer")
        merged_df = merged_df.fillna(0)
        merged_df["created_at"] = datetime.now().isoformat(timespec="seconds")
        with pm.MongoClient(configuration.MONGO_URI) as client:
            db = client[configuration.MONGO_DATABASE_NAME]
            records = merged_df.to_dict("records")
            bulk_ops = [
                pm.UpdateOne(
                    {"device_id": record["device_id"]},
                    {"$set": record},
                    upsert=True,
                )
                for record in records
            ]

            try:
                db.faulty_devices_1.bulk_write(bulk_ops)
            except Exception as e:
                logger.error(f"Error saving faulty devices to MongoDB: {e}")

            logger.info("Faulty devices saved/updated to MongoDB")


class SatelliteUtils(BaseMlUtils):
    @staticmethod
    def merge_ground_and_satellite_data(
        ground_data: pd.DataFrame, satellite_data: pd.DataFrame
    ) -> pd.DataFrame:
        """Join each ground measurement with the satellite data of its time and its city, and keep a ground row without satellite data."""
        ground_data["timestamp"] = pd.to_datetime(ground_data["timestamp"])
        satellite_data["timestamp"] = pd.to_datetime(satellite_data["timestamp"])

        ground_data["city"] = ground_data["city"].str.lower()
        satellite_data["city"] = satellite_data["city"].str.lower()
        return ground_data.merge(satellite_data, on=["timestamp", "city"], how="left")

    @staticmethod
    def encode(data: pd.DataFrame, encoder: str = "LabelEncoder") -> pd.DataFrame:
        """
        applies encoding for the city and country features

        Keyword arguments:
        data --  the data frame to apply the transformation on
        encoder --  the type of encoding to apply (default: 'LabelEncoder')
        Return: returns a dataframe after applying the encoding
        """

        if "city" not in data.columns:
            raise ValueError("data frame does not contain city or country column")

        if encoder == "LabelEncoder":
            le = LabelEncoder()
            for column in ["city"]:
                data[column] = le.fit_transform(data[column])
        elif encoder == "OneHotEncoder":
            ohe = OneHotEncoder(sparse=False)
            for column in ["city"]:
                encoded_data = ohe.fit_transform(data[[column]])
                encoded_columns = [
                    f"{column}_{i}" for i in range(encoded_data.shape[1])
                ]
                encoded_df = pd.DataFrame(encoded_data, columns=encoded_columns)
                data = pd.concat([data, encoded_df], axis=1)
                data = data.drop(column, axis=1)
        else:
            raise ValueError(
                "Invalid encoder. Please choose 'LabelEncoder' or 'OneHotEncoder'."
            )

        return data

    @staticmethod
    def lag_features(
        data: pd.DataFrame, frequency: str, target_col: str
    ) -> pd.DataFrame:
        """appends lags to specific feature in the data frame.

        Keyword arguments:

            data -- the dataframe to apply the transformation on.

            frequency -- (hourly/daily) weather the lag is applied per hours or per days.

            target_col -- the column to apply the transformation on.

        Return: returns a dataframe after applying the transformation
        """
        data["timestamp"] = pd.to_datetime(data["timestamp"])
        if frequency == "hourly":
            shifts = [1, 2, 6, 12]
            time_unit = "hour"
        elif frequency == "daily":
            shifts = [1, 2, 3, 7]
            time_unit = "day"
        else:
            raise ValueError("freq must be daily or hourly")
        for s in shifts:
            data[f"pm2_5_last_{s}_{time_unit}"] = data.groupby(["city"])[
                target_col
            ].shift(s)
        return data

    @staticmethod
    def train_satellite_model(data):
        data = data[data["pm2_5"] < 200]
        data.drop(columns=["timestamp", "city", "device_id"], inplace=True)
        model = LGBMRegressor(
            random_state=42, n_estimators=200, max_depth=10, objective="mse"
        )
        # TODO: add mlflow stuff after cluster issues handled
        model.fit(data.drop(columns="pm2_5"), data["pm2_5"])

        filestorage: FileStorage = GCSFileStorage()
        filestorage.save_file_object(
            bucket=bucket,
            obj=model,
            destination_file="satellite_prediction_model.pkl",
        )


class ForecastSiteUtils(BaseMlUtils):
    """
    Feature engineering utilities for site-level PM2.5 forecasting.
    Expects columns: site_id, day, pm25_mean
    Produces: time features, lag features, rolling stats.
    """

    @staticmethod
    def add_time_lag_roll_features(
        df: pd.DataFrame,
        *,
        date_col: str = "day",
        site_col: str = "site_id",
        target_col: str = "pm25_mean",
        lags: Sequence[int] = (1, 2, 3, 7, 14),
        rolling_window: Sequence[int] = (7, 14),
        roll_shift: int = 1,
        dropna: bool = True,
    ) -> pd.DataFrame:
        """Add time-based, lag, and rolling-window features per site.

        Generates day_of_week, day_of_year, and month from the date column,
        lag features at the specified offsets, and rolling mean/std statistics.

        Args:
            df: Input DataFrame; must contain *date_col*, *site_col*, and
                *target_col*.
            date_col: Name of the date/timestamp column.
            site_col: Column identifying each site for group-wise operations.
            target_col: Column on which to compute lags and rolling stats.
            lags: Sequence of positive integers for lag features.
            rolling_window: Window sizes (>1) for rolling mean/std.
            roll_shift: Number of rows to shift before rolling (avoids leakage).
            dropna: If True, drop rows with NaN in any generated feature.

        Returns:
            DataFrame with original columns plus engineered features,
            sorted by (*site_col*, *date_col*).

        Raises:
            ValueError: On missing columns, invalid lag/window values, or
                unparseable dates.
        """
        # ---- validate inputs ----
        required = {site_col, date_col, target_col}
        missing = required - set(df.columns)
        if missing:
            raise ValueError(f"Missing required columns: {missing}")

        out = df.copy()

        # Parse dates safely before sorting so datetime ordering is correct.
        out[date_col] = pd.to_datetime(out[date_col], errors="coerce")
        if out[date_col].isna().any():
            bad = out.loc[out[date_col].isna(), [site_col, date_col]].head(5)
            raise ValueError(
                f"Some rows have invalid {date_col}. Example rows:\n{bad.to_string(index=False)}"
            )

        out = out.sort_values([site_col, date_col]).reset_index(drop=True)

        # ---- time features ----
        dt = out[date_col].dt
        out["day_of_week"] = dt.dayofweek
        out["day_of_year"] = dt.dayofyear
        out["month"] = dt.month

        # ---- group object once ----
        g = out.groupby(site_col, sort=False)[target_col]

        # ---- lag features ----
        for lag in lags:
            if lag <= 0:
                raise ValueError(f"Lags must be positive, got {lag}")
            out[f"{target_col}_lag_{lag}"] = g.shift(lag)

        # ---- rolling features (per site) ----
        # Important: rolling must be applied within each group, not across all sites.
        if roll_shift <= 0:
            raise ValueError(f"roll_shift must be positive, got {roll_shift}")

        roll_windows = tuple(rolling_window)
        if not roll_windows:
            raise ValueError("rolling_window cannot be empty")

        shifted = g.shift(roll_shift)

        for w in roll_windows:
            if w <= 1:
                raise ValueError(f"Rolling windows must be greater than 1, got {w}")
            out[f"roll{w}_mean"] = shifted.transform(
                lambda s: s.rolling(w, min_periods=w).mean()
            )
            out[f"roll{w}_std"] = shifted.transform(
                lambda s: s.rolling(w, min_periods=w).std()
            )
        # ---- clean up ----
        if dropna:
            feature_cols = (
                ["day_of_week", "day_of_year", "month"]
                + [f"{target_col}_lag_{lag}" for lag in lags]
                + [f"roll{w}_mean" for w in roll_windows]
                + [f"roll{w}_std" for w in roll_windows]
            )
            out = out.dropna(subset=feature_cols).reset_index(drop=True)
        return out


class ForecastModelTrainer(BaseMlUtils):
    """
    Train/evaluate and save multiple forecast models to GCS using storage adapters.

    Saves each model as a single joblib artifact dict:
      {
        "kind": "mean" | "quantile",
        "model": <fitted model>,
        "features": [...],
        "target": "...",
        "date_col": "...",
        "metrics": {...},
        "params": {...},
        "alpha": 0.1/0.9 (quantile only),
      }
    """

    # -------------------------
    # helpers
    # -------------------------
    @staticmethod
    def _make_site_forecast_tracker() -> MlflowTracker:
        """Return a configured MlflowTracker for the site forecast experiment."""
        return MlflowTracker(
            tracking_uri=configuration.MLFLOW_TRACKING_URI,
            registry_uri=configuration.MLFLOW_REGISTRY_URI,
            experiment_name=configuration.MLFLOW_EXPERIMENT_NAME
            or f"site_forecast_{environment}",
            model_gating_enabled=configuration.MLFLOW_ENABLE_MODEL_GATING,
            enabled=True,
        )

    @staticmethod
    def _get_input_example(
        df: pd.DataFrame, features: List[str]
    ) -> Optional[pd.DataFrame]:
        """Return up to 5 non-null feature rows, or None when none exist."""
        sample = df[features].dropna().head(5)
        return sample if not sample.empty else None

    @staticmethod
    def _build_site_id_mapping(site_ids: pd.Series) -> Dict[str, int]:
        """Build a deterministic numeric encoding for site IDs."""
        ordered_site_ids = sorted({str(site_id) for site_id in site_ids.dropna()})
        return {site_id: idx for idx, site_id in enumerate(ordered_site_ids)}

    @staticmethod
    def _prep_time_split(
        df: pd.DataFrame,
        *,
        features: List[str],
        target: str,
        date_col: str,
        test_fraction: float,
        min_rows: int = 50,
    ) -> Tuple[pd.DataFrame, pd.DataFrame]:
        """Split a DataFrame into train/test sets using a chronological cut.

        A chronological split is mandatory for time-series models because lag and
        rolling features depend on past values. A random split would place future
        data in the training set and past data in validation, leaking future
        information and producing artificially optimistic metrics.

        Sorts by *date_col*, drops rows with NaN in features/target, and
        splits at ``(1 - test_fraction)`` of the remaining rows.

        Args:
            df: Source DataFrame.
            features: Feature column names.
            target: Target column name.
            date_col: Date column used for sorting.
            test_fraction: Fraction of rows to use for the test set.
            min_rows: Minimum rows required after cleaning.

        Returns:
            Tuple of (train_df, test_df).

        Raises:
            ValueError: If required columns are missing or too few rows remain.
        """
        missing = sorted(set(features + [target, date_col]) - set(df.columns))
        if missing:
            raise ValueError(f"Missing columns: {missing}")

        work = df.copy()
        work[date_col] = pd.to_datetime(work[date_col], errors="coerce")
        work = work.dropna(subset=[date_col] + features + [target])
        work = work.sort_values(date_col).reset_index(drop=True)

        if len(work) < min_rows:
            raise ValueError(
                f"Not enough rows after cleaning: {len(work)} (min_rows={min_rows})"
            )

        split_idx = int(len(work) * (1 - test_fraction))
        if split_idx <= 0 or split_idx >= len(work):
            raise ValueError("Bad test_fraction causing empty train/val split.")

        return work.iloc[:split_idx], work.iloc[split_idx:]

    @staticmethod
    def _regression_metrics(y_true, y_pred) -> Dict[str, float]:
        """Compute MAE, RMSE, and R-squared for a set of predictions."""
        rmse = float(np.sqrt(mean_squared_error(y_true, y_pred)))
        return {
            "mae": float(mean_absolute_error(y_true, y_pred)),
            "rmse": rmse,
            "r2": float(r2_score(y_true, y_pred)),
        }

    @staticmethod
    def _fit_model(
        *,
        df: pd.DataFrame,
        features: List[str],
        target: str,
        date_col: str,
        test_fraction: float,
        params: Dict,
        eval_metric: str,
        early_stopping_rounds: int,
        log_period: int,
    ) -> Tuple[lgb.LGBMRegressor, Dict]:
        """Train a LightGBM model and return it with validation metrics.

        LightGBM is chosen because it natively handles missing values (NaN lag
        features are common for new sites with short history) and trains quickly
        on the moderate-sized consolidated daily aggregates. Early stopping halts
        training when the validation metric stops improving, preventing overfitting
        on the most recent data in the chronological validation tail.

        Performs a chronological train/test split, fits the model with
        early stopping, and computes regression metrics on the validation set.

        Returns:
            Tuple of (fitted model, metrics dict).
        """
        train_df, val_df = ForecastModelTrainer._prep_time_split(
            df,
            features=features,
            target=target,
            date_col=date_col,
            test_fraction=test_fraction,
        )

        X_train, y_train = train_df[features], train_df[target]
        X_val, y_val = val_df[features], val_df[target]

        model = lgb.LGBMRegressor(**params)
        model.fit(
            X_train,
            y_train,
            eval_set=[(X_val, y_val)],
            eval_metric=eval_metric,
            callbacks=[
                lgb.early_stopping(stopping_rounds=early_stopping_rounds),
                lgb.log_evaluation(period=log_period),
            ],
        )

        preds = model.predict(X_val)
        metrics = ForecastModelTrainer._regression_metrics(y_val, preds)
        metrics.update(
            {
                "n_train": int(len(train_df)),
                "n_val": int(len(val_df)),
                "best_iteration": int(
                    getattr(model, "best_iteration_", params.get("n_estimators", 0))
                ),
            }
        )
        return model, metrics

    # -------------------------
    # point model (mean/min/max)
    # -------------------------
    @staticmethod
    def _build_candidate_param_sets(
        base_params: Dict, lgb_params: Optional[Dict]
    ) -> List[Tuple[str, Dict]]:
        """Build a list of (label, params) candidates for model selection.

        Always includes the default parameter set. If *lgb_params* is provided
        and differs from the default, a 'tuned' candidate is also included.
        """
        default_params = dict(base_params)
        candidates: List[Tuple[str, Dict]] = [("default", default_params)]
        if lgb_params:
            tuned_params = dict(base_params)
            tuned_params.update(lgb_params)
            if tuned_params != default_params:
                candidates.append(("tuned", tuned_params))
        return candidates

    @staticmethod
    def _select_best_candidate(
        candidates: List[Tuple[str, lgb.LGBMRegressor, Dict, Dict]],
        metric_key: str = "mae",
    ) -> Tuple[str, lgb.LGBMRegressor, Dict, Dict]:
        """Select the candidate with the lowest value for *metric_key*."""
        if not candidates:
            raise ValueError("No trained candidates available for model selection.")
        return min(candidates, key=lambda x: x[2].get(metric_key, float("inf")))

    @staticmethod
    def _upload_model_artifact(bucket_name: str, artifact: Any, blob_name: str) -> None:
        """Serialize and upload a model artifact dict to GCS.

        Args:
            bucket_name: GCS bucket name.
            artifact: Python object to serialize (typically a dict with
                model, features, metrics, etc.).
            blob_name: Destination path/key in the bucket.
        """
        filestorage: FileStorage = GCSFileStorage()
        filestorage.save_file_object(
            bucket=bucket_name, obj=artifact, destination_file=blob_name
        )

    @staticmethod
    def _load_existing_artifact_metrics(
        bucket_name: str, blob_name: str
    ) -> Optional[Dict[str, float]]:
        """Load metrics from a previously deployed model artifact in GCS.

        Returns:
            The metrics dict if the artifact exists and contains one,
            otherwise None.
        """
        try:
            artifact = GCSFileStorage().load_file_object(
                bucket=bucket_name, source_file=blob_name
            )
            metrics = artifact.get("metrics") if isinstance(artifact, dict) else None
            return metrics if isinstance(metrics, dict) else None
        except FileNotFoundError:
            return None
        except Exception as exc:
            logger.warning(
                "Failed to load existing model metrics for %s: %s", blob_name, exc
            )
            return None

    @staticmethod
    def _get_deployment_decision(
        new_metrics: Dict[str, float], old_metrics: Optional[Dict[str, float]]
    ) -> Tuple[bool, str]:
        """Decide whether to deploy a new model over an existing one.

        All three metrics (R², MAE, RMSE) must improve simultaneously. This
        conservative gate prevents deploying a model that trades accuracy on
        one dimension to improve another — e.g. a lower MAE with worse variance
        (RMSE) could still degrade end-user forecast quality. Requiring
        improvement across all three provides a stronger signal that the new
        model is genuinely better.

        Deploys if the new model has strictly better R-squared, MAE, and RMSE,
        or if no previous metrics are available.

        Returns:
            Tuple of (should_deploy, reason_string).
        """
        if not old_metrics:
            return True, "no_previous_model_metrics"

        required = {"r2", "mae", "rmse"}
        if not required.issubset(new_metrics.keys()):
            return False, "new_model_metrics_incomplete"
        if not required.issubset(old_metrics.keys()):
            return True, "previous_model_metrics_incomplete"

        if (
            float(new_metrics["r2"]) > float(old_metrics["r2"])
            and float(new_metrics["mae"]) < float(old_metrics["mae"])
            and float(new_metrics["rmse"]) < float(old_metrics["rmse"])
        ):
            return True, "candidate_beats_best_historical"

        return False, "candidate_not_better_than_best_historical"

    @staticmethod
    def _deploy_if_better(
        *,
        bucket_name: str,
        artifact: Any,
        blob_name: str,
        new_metrics: Dict[str, float],
    ) -> Dict[str, Any]:
        """Compare new model metrics against the deployed model and upload if better.

        Args:
            bucket_name: GCS bucket name.
            artifact: Serializable model artifact dict.
            blob_name: Destination blob path in the bucket.
            new_metrics: Metrics from the newly trained model.

        Returns:
            Dict with 'deployed' (bool), 'reason', and 'old_metrics' keys.
        """
        old_metrics = ForecastModelTrainer._load_existing_artifact_metrics(
            bucket_name=bucket_name,
            blob_name=blob_name,
        )
        deploy_new, decision_reason = ForecastModelTrainer._get_deployment_decision(
            new_metrics=new_metrics,
            old_metrics=old_metrics,
        )

        if deploy_new:
            ForecastModelTrainer._upload_model_artifact(
                bucket_name=bucket_name,
                artifact=artifact,
                blob_name=blob_name,
            )
            return {
                "deployed": True,
                "reason": decision_reason,
                "old_metrics": old_metrics,
            }

        logger.info(
            f"Keeping existing model for {blob_name}; new model did not improve all metrics."
        )
        return {
            "deployed": False,
            "reason": decision_reason,
            "old_metrics": old_metrics,
        }

    @staticmethod
    def train_point_and_save_to_gcs(
        df: pd.DataFrame,
        *,
        features: List[str],
        target: str,  # "pm25_mean" or "pm25_min" or "pm25_max"
        model_kind: str = "point",
        date_col: str = "day",
        test_fraction: float = 0.2,
        random_state: int = 42,
        lgb_params: Optional[Dict] = None,
        site_id_mapping: Optional[Dict[str, int]] = None,
        # GCS
        project_name: str,
        bucket_name: str,
        blob_name: str,
        # training behavior
        early_stopping_rounds: int = 100,
        log_period: int = 200,
    ) -> Dict:
        """Train a point-estimate LightGBM model and conditionally deploy to GCS.

        Fits the model, compares metrics against any existing deployed model,
        and uploads if the new model is strictly better. Logs the run to MLflow.

        Args:
            df: Featured DataFrame.
            features: Feature column names.
            target: Target column (e.g. 'pm25_mean', 'pm25_min', 'pm25_max').
            model_kind: Label for the model type (e.g. 'mean', 'min', 'max').
            date_col: Date column for chronological splitting.
            test_fraction: Fraction of data reserved for validation.
            random_state: Random seed.
            lgb_params: Optional LightGBM parameter overrides.
            project_name: GCP project ID.
            bucket_name: GCS bucket for model storage.
            blob_name: Destination blob path.
            early_stopping_rounds: Early stopping patience.
            log_period: LightGBM log evaluation period.

        Returns:
            Dict of validation metrics with deployment decision metadata.
        """
        params = {
            "n_estimators": 3000,
            "learning_rate": 0.03,
            "max_depth": 8,
            "num_leaves": 64,
            "subsample": 0.8,
            "colsample_bytree": 0.8,
            "random_state": random_state,
        }
        if lgb_params:
            params.update(lgb_params)
        tracker = ForecastModelTrainer._make_site_forecast_tracker()
        input_example = ForecastModelTrainer._get_input_example(df, features)
        model, metrics = ForecastModelTrainer._fit_model(
            df=df,
            features=features,
            target=target,
            date_col=date_col,
            test_fraction=test_fraction,
            params=params,
            eval_metric="mae",
            early_stopping_rounds=early_stopping_rounds,
            log_period=log_period,
        )

        artifact = {
            "kind": model_kind,
            "model": model,
            "features": features,
            "target": target,
            "date_col": date_col,
            "metrics": metrics,
            "params": params,
            "site_id_mapping": site_id_mapping
            or ForecastModelTrainer._build_site_id_mapping(df["site_id"]),
        }

        deployment = ForecastModelTrainer._deploy_if_better(
            bucket_name=bucket_name,
            artifact=artifact,
            blob_name=blob_name,
            new_metrics=metrics,
        )
        metrics["deployed"] = deployment["deployed"]
        metrics["deployment_reason"] = deployment["reason"]
        tracker.log_run(
            run_name=f"site-{model_kind}-{target}",
            params=params,
            metrics=metrics,
            tags={
                "pipeline": "site_forecast",
                "model_kind": model_kind,
                "target": target,
                "decision_reason": deployment["reason"],
            },
            deployed=deployment["deployed"],
            model=model,
            model_artifact_path="model",
            dataset=df,
            dataset_date_col=date_col,
            input_example=input_example,
        )

        return metrics

    # -------------------------
    # quantile model (single alpha) on a target (usually pm25_mean)
    # -------------------------
    @staticmethod
    def train_quantile_and_save_to_gcs(
        df: pd.DataFrame,
        *,
        alpha: float,
        features: List[str],
        target: str = "pm25_mean",
        date_col: str = "day",
        test_fraction: float = 0.2,
        random_state: int = 42,
        lgb_params: Optional[Dict] = None,
        site_id_mapping: Optional[Dict[str, int]] = None,
        # GCS
        project_name: str,
        bucket_name: str,
        blob_name: str,
        # training behavior
        early_stopping_rounds: int = 150,
        log_period: int = 200,
    ) -> Dict:
        """Train a quantile-regression LightGBM model and conditionally deploy to GCS.

        Same workflow as :meth:`train_point_and_save_to_gcs` but optimises for
        a specific quantile (*alpha*).

        Args:
            df: Featured DataFrame.
            alpha: Quantile level (0 < alpha < 1), e.g. 0.1 for 10th percentile.
            features: Feature column names.
            target: Target column name.
            date_col: Date column for chronological splitting.
            test_fraction: Fraction of data reserved for validation.
            random_state: Random seed.
            lgb_params: Optional LightGBM parameter overrides.
            project_name: GCP project ID.
            bucket_name: GCS bucket for model storage.
            blob_name: Destination blob path.
            early_stopping_rounds: Early stopping patience.
            log_period: LightGBM log evaluation period.

        Returns:
            Dict of validation metrics with deployment decision metadata.

        Raises:
            ValueError: If *alpha* is not in (0, 1).
        """
        if not (0.0 < alpha < 1.0):
            raise ValueError(f"alpha must be between 0 and 1, got {alpha}")

        params = {
            "objective": "quantile",
            "alpha": float(alpha),
            "n_estimators": 4000,
            "learning_rate": 0.03,
            "max_depth": 8,
            "num_leaves": 64,
            "subsample": 0.8,
            "colsample_bytree": 0.8,
            "random_state": random_state,
        }
        if lgb_params:
            params.update(lgb_params)
        tracker = ForecastModelTrainer._make_site_forecast_tracker()
        input_example = ForecastModelTrainer._get_input_example(df, features)
        model, metrics = ForecastModelTrainer._fit_model(
            df=df,
            features=features,
            target=target,
            date_col=date_col,
            test_fraction=test_fraction,
            params=params,
            eval_metric="quantile",
            early_stopping_rounds=early_stopping_rounds,
            log_period=log_period,
        )
        metrics["alpha"] = float(alpha)

        artifact = {
            "kind": "quantile",
            "alpha": float(alpha),
            "model": model,
            "features": features,
            "target": target,
            "date_col": date_col,
            "metrics": metrics,
            "params": params,
            "site_id_mapping": site_id_mapping
            or ForecastModelTrainer._build_site_id_mapping(df["site_id"]),
        }

        deployment = ForecastModelTrainer._deploy_if_better(
            bucket_name=bucket_name,
            artifact=artifact,
            blob_name=blob_name,
            new_metrics=metrics,
        )
        metrics["deployed"] = deployment["deployed"]
        metrics["deployment_reason"] = deployment["reason"]
        tracker.log_run(
            run_name=f"site-quantile-{target}-{alpha}",
            params=params,
            metrics=metrics,
            tags={
                "pipeline": "site_forecast",
                "model_kind": "quantile",
                "target": target,
                "alpha": str(alpha),
                "decision_reason": deployment["reason"],
            },
            deployed=deployment["deployed"],
            model=model,
            model_artifact_path="model",
            dataset=df,
            dataset_date_col=date_col,
            input_example=input_example,
        )

        return metrics

    # -------------------------
    # one call: save mean + min + max (+ optional bands)
    # -------------------------
    @staticmethod
    def train_and_save_all_forecast_models(
        df: pd.DataFrame,
        *,
        features: List[str],
        date_col: str = "day",
        test_fraction: float = 0.2,
        random_state: int = 42,
        # targets
        mean_target: str = "pm25_mean",
        min_target: str = "pm25_min",
        max_target: str = "pm25_max",
        # quantiles
        train_quantile_bands: bool = True,
        low_alpha: float = 0.1,
        high_alpha: float = 0.9,
        # params overrides
        lgb_params_mean: Optional[Dict] = None,
        lgb_params_min: Optional[Dict] = None,
        lgb_params_max: Optional[Dict] = None,
        lgb_params_low: Optional[Dict] = None,
        lgb_params_high: Optional[Dict] = None,
        # GCS
        project_name: str,
        bucket_name: str,
        blob_name_mean: str,  # e.g. "models/daily_pm25_mean_model.pkl"
        blob_name_min: str,  # e.g. "models/daily_pm25_min_model.pkl"
        blob_name_max: str,  # e.g. "models/daily_pm25_max_model.pkl"
        blob_name_low: str,  # "models/daily_pm25_low_model.pkl",
        blob_name_high: str,  # = "models/daily_pm25_high_model.pkl",
    ) -> Dict[str, Dict]:
        """Train mean, min, max point models and optional quantile bands, deploying each to GCS.

        Three separate point models are trained (mean/min/max) rather than one
        multi-output model because each target represents a distinct distributional
        property of the daily PM2.5 signal. Separate models allow each to learn
        different feature importances — the min and max targets are noisier and
        benefit from different hyperparameter regimes.

        Quantile bands (low/high) are regression models targeting the 10th and
        90th percentiles of *pm25_mean*, not of min/max. They represent forecast
        uncertainty: a wide gap between low and high indicates high variability
        in PM2.5 for that site and day.

        Convenience wrapper that calls :meth:`train_point_and_save_to_gcs`
        for three targets and optionally :meth:`train_quantile_and_save_to_gcs`
        for low/high quantile bands.

        Args:
            df: Featured DataFrame including all feature and target columns.
            features: Feature column names shared across all models.
            date_col: Date column for chronological splitting.
            test_fraction: Fraction of data reserved for validation.
            random_state: Random seed for reproducibility.
            mean_target: Column name for the mean PM2.5 target.
            min_target: Column name for the daily minimum PM2.5 target.
            max_target: Column name for the daily maximum PM2.5 target.
            train_quantile_bands: Whether to train the p10/p90 uncertainty models.
            low_alpha: Quantile level for the lower bound model (default 0.1).
            high_alpha: Quantile level for the upper bound model (default 0.9).
            lgb_params_*: Optional per-model LightGBM hyperparameter overrides.
            project_name: GCP project ID.
            bucket_name: GCS bucket for model storage.
            blob_name_*: GCS destination path for each model artifact.

        Returns:
            Dict mapping model label ('mean', 'min', 'max', 'low_q', 'high_q')
            to their respective metrics dicts with deployment metadata.
        """
        out: Dict[str, Dict] = {}
        shared_mapping = ForecastModelTrainer._build_site_id_mapping(df["site_id"])

        out["mean"] = ForecastModelTrainer.train_point_and_save_to_gcs(
            df,
            features=features,
            target=mean_target,
            model_kind="mean",
            date_col=date_col,
            test_fraction=test_fraction,
            random_state=random_state,
            lgb_params=lgb_params_mean,
            site_id_mapping=shared_mapping,
            project_name=project_name,
            bucket_name=bucket_name,
            blob_name=blob_name_mean,
        )

        out["min"] = ForecastModelTrainer.train_point_and_save_to_gcs(
            df,
            features=features,
            target=min_target,
            model_kind="min",
            date_col=date_col,
            test_fraction=test_fraction,
            random_state=random_state,
            lgb_params=lgb_params_min,
            site_id_mapping=shared_mapping,
            project_name=project_name,
            bucket_name=bucket_name,
            blob_name=blob_name_min,
        )

        out["max"] = ForecastModelTrainer.train_point_and_save_to_gcs(
            df,
            features=features,
            target=max_target,
            model_kind="max",
            date_col=date_col,
            test_fraction=test_fraction,
            random_state=random_state,
            lgb_params=lgb_params_max,
            site_id_mapping=shared_mapping,
            project_name=project_name,
            bucket_name=bucket_name,
            blob_name=blob_name_max,
        )

        if train_quantile_bands:
            out["low_q"] = ForecastModelTrainer.train_quantile_and_save_to_gcs(
                df,
                alpha=low_alpha,
                features=features,
                target=mean_target,
                date_col=date_col,
                test_fraction=test_fraction,
                random_state=random_state,
                lgb_params=lgb_params_low,
                site_id_mapping=shared_mapping,
                project_name=project_name,
                bucket_name=bucket_name,
                blob_name=blob_name_low,
            )
            out["high_q"] = ForecastModelTrainer.train_quantile_and_save_to_gcs(
                df,
                alpha=high_alpha,
                features=features,
                target=mean_target,
                date_col=date_col,
                test_fraction=test_fraction,
                random_state=random_state,
                lgb_params=lgb_params_high,
                site_id_mapping=shared_mapping,
                project_name=project_name,
                bucket_name=bucket_name,
                blob_name=blob_name_high,
            )

        return out

    @staticmethod
    def fetch_site_forecast_training_data() -> pd.DataFrame:
        """Fetch site-level daily aggregates for quarterly forecast retraining.

        Uses a configurable month lookback window to keep the dataset size
        aligned with Airflow task memory/XCom limits.

        The query enforces ``min_hours=18``, requiring at least 18 of the 24
        possible hourly measurements to consider a site-day's aggregate
        reliable for training. Days with fewer hours are typically caused by
        device downtime or transmission gaps and their PM2.5 averages can be
        misleading due to partial-day sampling bias.

        Returns:
            Raw site-level daily aggregates.

        Raises:
            ValueError: On missing configuration, invalid scope, or empty data.
        """
        storage_adapter = get_configured_storage()
        if storage_adapter is None:
            raise ValueError(
                "Storage adapter is not configured. Set GOOGLE_APPLICATION_CREDENTIALS "
                "to a valid service account JSON and ensure BigQuery dependencies are installed."
            )

        query: str = ""
        current_date = datetime.today()
        try:
            lookback_months = int(configuration.SITE_FORECAST_TRAINING_JOB_SCOPE_MONTHS)
        except (TypeError, ValueError) as exc:
            raise ValueError(
                "SITE_FORECAST_TRAINING_JOB_SCOPE_MONTHS must be a valid integer."
            ) from exc

        if lookback_months < 1:
            raise ValueError(
                "SITE_FORECAST_TRAINING_JOB_SCOPE_MONTHS must be greater than 0."
            )

        start_date = current_date - relativedelta(months=lookback_months)

        start_date_str = DateUtils.date_to_str(start_date, str_format="%Y-%m-%d")
        end_date_str = DateUtils.date_to_str(current_date, str_format="%Y-%m-%d")

        if query_manager.query_exists("consolidated_site_daily_aggregated"):
            query = query_manager.get_query("consolidated_site_daily_aggregated")

        if not configuration.BIGQUERY_ANALYTICS_TABLE:
            raise ValueError("Missing required config: BIGQUERY_ANALYTICS_TABLE.")

        query = query.format(
            consolidated_table=configuration.BIGQUERY_ANALYTICS_TABLE,
            start_date=start_date_str,
            end_date=end_date_str,
            min_hours=18,
        )

        raw_data = storage_adapter.download_query(query)

        if raw_data.empty:
            raise ValueError(
                "No site forecast training data found in the selected period."
            )

        return raw_data

    @staticmethod
    def run_site_forecast_quarterly_training() -> Dict[str, Dict]:
        """Run quarterly retraining of site-level PM2.5 forecast models.

        "Quarterly" reflects the Airflow DAG's cron schedule — not a strict
        calendar quarter. Retraining is infrequent because daily PM2.5 seasonal
        patterns are stable and frequent retraining would increase GCS artifact
        churn without meaningfully improving accuracy.

        This method trains only the mean point model and the p10/p90 quantile
        uncertainty bands. The min/max range estimators are trained separately
        via :meth:`train_and_save_all_forecast_models` when a full model suite
        refresh is needed.

        Each model is deployed only when it strictly outperforms the currently
        deployed artifact on all three metrics (R², MAE, RMSE), preventing
        regressions from noisy training runs.

        Returns:
            Dict mapping model label to metrics with deployment metadata.

        Raises:
            ValueError: On missing configuration, empty data, or no features.
        """
        raw_data = ForecastModelTrainer.fetch_site_forecast_training_data()
        featured_data = ForecastModelTrainer._build_site_forecast_features(raw_data)
        features = ForecastModelTrainer._select_numeric_training_features(featured_data)

        project_name = configuration.GOOGLE_CLOUD_PROJECT_ID
        bucket_name = configuration.FORECAST_MODELS_BUCKET
        if not project_name or not bucket_name:
            raise ValueError(
                "Missing required config: GOOGLE_CLOUD_PROJECT_ID or FORECAST_MODELS_BUCKET."
            )

        results: Dict[str, Dict] = {}
        shared_mapping = ForecastModelTrainer._build_site_id_mapping(
            featured_data["site_id"]
        )

        results["mean"] = ForecastModelTrainer.train_point_and_save_to_gcs(
            featured_data,
            features=features,
            target="pm25_mean",
            model_kind="mean",
            date_col="day",
            site_id_mapping=shared_mapping,
            project_name=project_name,
            bucket_name=bucket_name,
            blob_name="daily_pm25_mean_model.pkl",
        )

        results["low_q10"] = ForecastModelTrainer.train_quantile_and_save_to_gcs(
            featured_data,
            alpha=0.1,
            features=features,
            target="pm25_mean",
            date_col="day",
            site_id_mapping=shared_mapping,
            project_name=project_name,
            bucket_name=bucket_name,
            blob_name="daily_pm25_low_model.pkl",
        )

        results["high_q90"] = ForecastModelTrainer.train_quantile_and_save_to_gcs(
            featured_data,
            alpha=0.9,
            features=features,
            target="pm25_mean",
            date_col="day",
            site_id_mapping=shared_mapping,
            project_name=project_name,
            bucket_name=bucket_name,
            blob_name="daily_pm25_high_model.pkl",
        )

        return results

    @staticmethod
    @lru_cache(maxsize=1)
    def _load_site_forecast_artifacts() -> Dict[str, Dict[str, Any]]:
        """Load the five deployed site-level daily forecast artifacts from GCS.

        Each artifact is a dict with keys: ``model``, ``features``,
        ``site_id_mapping``, ``metrics``, ``params``, and ``kind``.

        The five artifacts and their roles:
        - ``mean``: point estimator for the expected daily PM2.5 value.
        - ``min`` / ``max``: point estimators for the daily observed range
          (useful for displaying potential best/worst-case days).
        - ``low`` / ``high``: quantile regression models (p10/p90) targeting
          ``pm25_mean`` — these represent forecast uncertainty; a large gap
          indicates a high-variability day regardless of the point estimate.

        Raises:
            ValueError: If an artifact is missing or does not contain a model.
        """
        bucket_name = configuration.FORECAST_MODELS_BUCKET
        if not bucket_name:
            raise ValueError("Missing required config: FORECAST_MODELS_BUCKET.")

        storage: FileStorage = GCSFileStorage()
        blobs = {
            "mean": "daily_pm25_mean_model.pkl",
            "min": "daily_pm25_min_model.pkl",
            "max": "daily_pm25_max_model.pkl",
            "low": "daily_pm25_low_model.pkl",
            "high": "daily_pm25_high_model.pkl",
        }

        artifacts: Dict[str, Dict[str, Any]] = {}
        for label, blob_name in blobs.items():
            artifact = storage.load_file_object(
                bucket=bucket_name, source_file=blob_name
            )
            if not isinstance(artifact, dict) or "model" not in artifact:
                raise ValueError(
                    f"Invalid artifact loaded for site forecast model '{label}'."
                )
            artifacts[label] = artifact

        return artifacts

    @staticmethod
    @lru_cache(maxsize=1)
    def _load_site_hourly_forecast_artifacts() -> Dict[str, Dict[str, Any]]:
        """Load deployed hourly site-level PM2.5 forecast artifacts from GCS.

        Three artifacts are loaded (``mean``, ``q10``, ``q90``): a point
        estimator and two quantile bands. The method is cached so repeated
        calls within the same Airflow task process reuse the same in-memory
        objects rather than downloading from GCS on each forecast step.

        The backward-compatible fallback wraps bare model objects (saved before
        the artifact dict format was introduced) in the expected dict structure
        so older artifacts continue to work alongside newer ones.

        Raises:
            ValueError: If ``FORECAST_MODELS_BUCKET`` is not configured.
        """
        bucket_name = configuration.FORECAST_MODELS_BUCKET
        if not bucket_name:
            raise ValueError("Missing required config: FORECAST_MODELS_BUCKET.")

        storage: FileStorage = GCSFileStorage()
        blobs = {
            "mean": "hourly_10day_pm25_mean_model.pkl",
            "q10": "hourly_10day_pm25_q10_model.pkl",
            "q90": "hourly_10day_pm25_q90_model.pkl",
        }

        artifacts: Dict[str, Dict[str, Any]] = {}
        for label, blob_name in blobs.items():
            loaded = storage.load_file_object(bucket=bucket_name, source_file=blob_name)
            if isinstance(loaded, dict) and "model" in loaded:
                artifacts[label] = loaded
            else:
                artifacts[label] = {
                    "model": loaded,
                    "features": ForecastModelTrainer._site_hourly_forecast_features(),
                }

        return artifacts

    @staticmethod
    def _site_hourly_forecast_features() -> List[str]:
        """Return the deployed hourly site forecast feature order."""
        return [
            "hour_of_day",
            "day_of_week",
            "month",
            "day_of_year",
            "site_latitude",
            "site_longitude",
            "lag_pm25_hourly_1h",
            "lag_pm25_hourly_2h",
            "lag_pm25_hourly_3h",
            "lag_pm25_hourly_24h",
            "lag_pm25_hourly_48h",
            "lag_pm25_hourly_72h",
            "roll_pm25_6h_mean",
            "roll_pm25_24h_mean",
            "roll_pm25_6h_std",
        ]

    @staticmethod
    def _get_prediction_site_mapping(
        artifacts: Dict[str, Dict[str, Any]], history: pd.DataFrame
    ) -> Dict[str, int]:
        """Return the integer encoding for site IDs used during prediction.

        LightGBM cannot learn from raw string features, so site IDs are encoded
        as integers. The training artifact stores the mapping used at training
        time; using the same codes at prediction time is critical for correct
        split decisions in the tree.

        If the artifact predates the stored mapping (older format), an
        alphabetically-sorted fallback encoding is generated from the current
        history to minimise disruption until the models are next retrained.
        """
        mapping = artifacts.get("mean", {}).get("site_id_mapping")
        if isinstance(mapping, dict) and mapping:
            return {str(key): int(value) for key, value in mapping.items()}

        logger.warning(
            "Site forecast artifacts do not include site_id_mapping; falling back to alphabetical site encoding."
        )
        return ForecastModelTrainer._build_site_id_mapping(history["site_id"])

    @staticmethod
    def _resolve_site_forecast_metadata(history: pd.DataFrame) -> pd.DataFrame:
        """Keep one metadata row per site, preferring the latest non-null coordinates.

        Site coordinates can change over time due to device relocation or
        retrospective data corrections in the device registry. Taking the latest
        non-null value ensures forecast outputs are tagged with the most accurate
        known location, which matters for downstream MET.no enrichment (which
        queries a weather API by lat/lon) and for map display in the AirQo app.
        """

        def _latest_non_null(series: pd.Series):
            non_null = series.dropna()
            if non_null.empty:
                return np.nan
            return non_null.iloc[-1]

        metadata = history[
            ["site_id", "site_name", "site_latitude", "site_longitude", "day"]
        ].copy()
        metadata = metadata.sort_values(["site_id", "day"])

        return (
            metadata.groupby("site_id", as_index=False)
            .agg(
                site_name=("site_name", "last"),
                site_latitude=("site_latitude", _latest_non_null),
                site_longitude=("site_longitude", _latest_non_null),
            )
            .drop(columns=["day"], errors="ignore")
        )

    @staticmethod
    def generate_site_daily_forecasts(
        raw_data: pd.DataFrame,
        *,
        horizon: Optional[int] = None,
        forecast_start_date: Optional[Any] = None,
        run_timestamp: Optional[pd.Timestamp] = None,
        include_met_no_weather: bool = True,
    ) -> pd.DataFrame:
        """Generate site-level daily PM2.5 forecasts using an autoregressive loop.

        Each step of the horizon is generated one day at a time. The predicted
        ``pm2_5_mean`` from each step is immediately appended to the running
        history so that lag and rolling features for the next step are computed
        from previously predicted values rather than missing data. This recursive
        autoregression is necessary because the models rely on lag features
        (e.g. ``pm25_mean_lag_1``) that by definition are unavailable for future
        days at inference time.

        ``forecast_start_date`` allows generating forecasts beginning on a
        specific date (e.g. for backfilling or historical evaluation). When
        omitted, forecasting starts from the day after each site's latest
        observation in *raw_data*.

        MET.no weather enrichment (``include_met_no_weather=True``) attaches
        observed or forecast meteorological data for each forecast day/site.
        This enrichment can be skipped for latency-sensitive runs or when the
        MET.no API is unavailable — forecasts are always emitted first and
        weather data is attached in a separate pass if needed.

        Args:
            raw_data: Historical site daily aggregates with at least ``day``,
                ``site_id``, ``site_name``, and ``pm25_mean`` columns.
            horizon: Number of days to forecast per site.
            forecast_start_date: First forecast date; defaults to the day after
                each site's most recent observation.
            run_timestamp: Timestamp stamped on each forecast row as ``created_at``.
            include_met_no_weather: Whether to enrich forecasts with MET.no data.

        Returns:
            DataFrame of forecast rows, one per (site, forecast date), sorted
            by ``site_id`` and ``date``.

        Raises:
            ValueError: If *raw_data* is empty, missing required columns, or
                produces no complete forecasts.
        """
        if raw_data.empty:
            raise ValueError("No raw site forecast data provided for prediction.")

        try:
            horizon = int(horizon or configuration.DAILY_FORECAST_HORIZON or 7)
        except (TypeError, ValueError) as exc:
            raise ValueError("DAILY_FORECAST_HORIZON must be a valid integer.") from exc

        if horizon < 1:
            raise ValueError("DAILY_FORECAST_HORIZON must be greater than 0.")

        required = {"day", "site_id", "site_name", "pm25_mean"}
        missing = required - set(raw_data.columns)
        if missing:
            raise ValueError(
                f"Missing required columns for site forecasts: {sorted(missing)}"
            )

        history = raw_data.copy()
        history["day"] = pd.to_datetime(history["day"], errors="coerce").dt.normalize()
        history["site_id"] = history["site_id"].astype(str)
        history["site_name"] = history["site_name"].fillna(history["site_id"])
        for column in ("site_latitude", "site_longitude"):
            if column not in history.columns:
                history[column] = np.nan
        history = BaseMlUtils.round_numeric_columns(
            history, {"site_latitude": 6, "site_longitude": 6}
        )
        history = history.dropna(subset=["day", "site_id", "pm25_mean"])
        history = history.sort_values(["site_id", "day"]).drop_duplicates(
            subset=["site_id", "day"], keep="last"
        )

        if history.empty:
            raise ValueError("No usable historical site data available after cleaning.")

        artifacts = ForecastModelTrainer._load_site_forecast_artifacts()
        site_mapping = ForecastModelTrainer._get_prediction_site_mapping(
            artifacts, history
        )
        next_unknown_site_code = max(site_mapping.values(), default=-1) + 1

        run_timestamp = pd.Timestamp(run_timestamp or pd.Timestamp.now(tz="UTC"))
        if run_timestamp.tzinfo is None:
            run_timestamp = run_timestamp.tz_localize("UTC")
        else:
            run_timestamp = run_timestamp.tz_convert("UTC")

        first_forecast_day = None
        if forecast_start_date is not None:
            first_forecast_day = pd.Timestamp(forecast_start_date).normalize()
            if first_forecast_day.tzinfo is not None:
                first_forecast_day = first_forecast_day.tz_convert("UTC").tz_localize(
                    None
                )

        site_meta = ForecastModelTrainer._resolve_site_forecast_metadata(history)
        recursive_history = history[["site_id", "site_name", "day", "pm25_mean"]].copy()
        if first_forecast_day is not None:
            recursive_history = recursive_history.loc[
                recursive_history["day"] < first_forecast_day
            ].copy()
        predictions: List[pd.DataFrame] = []

        for step in range(horizon):
            if first_forecast_day is None:
                next_rows = (
                    recursive_history.groupby("site_id", as_index=False)["day"]
                    .max()
                    .assign(day=lambda df: df["day"] + pd.Timedelta(days=1))
                    .merge(site_meta, on="site_id", how="left")
                )
            else:
                forecast_day = first_forecast_day + pd.Timedelta(days=step)
                next_rows = (
                    site_meta[
                        ["site_id", "site_name", "site_latitude", "site_longitude"]
                    ]
                    .copy()
                    .assign(day=forecast_day)
                )
            next_rows["pm25_mean"] = np.nan

            feature_source = pd.concat(
                [recursive_history, next_rows], ignore_index=True, sort=False
            )
            featured = ForecastSiteUtils.add_time_lag_roll_features(
                feature_source,
                date_col="day",
                site_col="site_id",
                target_col="pm25_mean",
                lags=(1, 2, 3, 7, 14),
                rolling_window=(7, 14),
                roll_shift=1,
                dropna=False,
            )
            candidates = featured.merge(
                next_rows[["site_id", "day"]],
                on=["site_id", "day"],
                how="inner",
            ).copy()

            if candidates.empty:
                raise ValueError(
                    "Feature engineering produced no site forecast candidates."
                )

            missing_codes = candidates["site_id"].map(site_mapping).isna()
            if missing_codes.any():
                unknown_sites = sorted(
                    candidates.loc[missing_codes, "site_id"].unique()
                )
                logger.warning(
                    "Assigning fallback site_id_code values for unseen sites during prediction: %s",
                    unknown_sites,
                )
                for site_id in unknown_sites:
                    site_mapping[str(site_id)] = next_unknown_site_code
                    next_unknown_site_code += 1

            candidates["site_id_code"] = (
                candidates["site_id"].map(site_mapping).astype(int)
            )

            for label, artifact in artifacts.items():
                feature_columns = artifact.get("features", [])
                scored_frame = candidates.reindex(columns=feature_columns)
                predictions_array = artifact["model"].predict(scored_frame)
                candidates[f"pm2_5_{label}"] = np.maximum(
                    np.asarray(predictions_array, dtype=float), 0.0
                )

            candidates["pm2_5_min"], candidates["pm2_5_max"] = (
                np.minimum(candidates["pm2_5_min"], candidates["pm2_5_max"]),
                np.maximum(candidates["pm2_5_min"], candidates["pm2_5_max"]),
            )
            candidates["pm2_5_low"], candidates["pm2_5_high"] = (
                np.minimum(candidates["pm2_5_low"], candidates["pm2_5_high"]),
                np.maximum(candidates["pm2_5_low"], candidates["pm2_5_high"]),
            )
            candidates[
                "forecast_confidence"
            ] = BaseMlUtils.calculate_forecast_confidence(
                candidates["pm2_5_mean"],
                candidates["pm2_5_low"],
                candidates["pm2_5_high"],
            )
            candidates = BaseMlUtils.round_numeric_columns(
                candidates,
                {
                    "pm2_5_mean": 1,
                    "pm2_5_min": 1,
                    "pm2_5_max": 1,
                    "pm2_5_low": 1,
                    "pm2_5_high": 1,
                    "forecast_confidence": 1,
                    "site_latitude": 6,
                    "site_longitude": 6,
                },
            )

            forecast_step = candidates[
                [
                    "site_name",
                    "site_id",
                    "site_latitude",
                    "site_longitude",
                    "day",
                    "pm2_5_mean",
                    "pm2_5_min",
                    "pm2_5_max",
                    "pm2_5_low",
                    "pm2_5_high",
                    "forecast_confidence",
                ]
            ].rename(columns={"day": "date"})
            forecast_step["created_at"] = run_timestamp
            predictions.append(forecast_step)

            recursive_history = pd.concat(
                [
                    recursive_history,
                    forecast_step[
                        ["site_id", "site_name", "date", "pm2_5_mean"]
                    ].rename(columns={"date": "day", "pm2_5_mean": "pm25_mean"}),
                ],
                ignore_index=True,
                sort=False,
            )

        forecast_df = pd.concat(predictions, ignore_index=True)
        forecast_df["date"] = pd.to_datetime(forecast_df["date"]).dt.date

        counts = forecast_df.groupby("site_id")["date"].nunique()
        complete_sites = counts[counts == horizon].index
        if len(complete_sites) != counts.shape[0]:
            dropped_sites = sorted(set(counts.index) - set(complete_sites))
            logger.warning(
                "Dropping incomplete site forecasts that did not reach the full %s-day horizon: %s",
                horizon,
                dropped_sites,
            )
            forecast_df = forecast_df[forecast_df["site_id"].isin(complete_sites)]

        if forecast_df.empty:
            raise ValueError("No complete site forecasts were generated.")

        if include_met_no_weather:
            forecast_df = (
                ForecastModelTrainer._enrich_site_daily_forecasts_with_met_no_weather(
                    forecast_df
                )
            )

        return forecast_df.sort_values(["site_id", "date"]).reset_index(drop=True)

    @staticmethod
    def fetch_site_prediction_data(
        execution_date: datetime,
        lookback_days: Optional[int] = None,
    ) -> pd.DataFrame:
        """Fetch site-level daily aggregates used for site forecast prediction.

        Prediction is intentionally more permissive than training so newly
        deployed sites can still receive a forecast. In particular, the fetch:
        - includes the execution day, allowing partial current-day data
        - lowers the per-site/day hourly threshold to 1 row
        """
        from .bigquery_api import BigQueryApi

        end_date = execution_date
        lookback_window = int(
            lookback_days or configuration.DAILY_FORECAST_PREDICTION_JOB_SCOPE or 30
        )
        start_date = end_date - timedelta(days=lookback_window)

        return BigQueryApi().fetch_raw_site_data_for_forecast_jobs(
            start_date_time=DateUtils.date_to_str(start_date, str_format="%Y-%m-%d"),
            end_date_time=DateUtils.date_to_str(end_date, str_format="%Y-%m-%d"),
            min_hours=1,
        )

    @staticmethod
    def fetch_site_hourly_prediction_data(
        execution_date: datetime,
        lookback_days: Optional[int] = None,
        min_hours: int = 2,
    ) -> pd.DataFrame:
        """Fetch site-level hourly history used for hourly forecast prediction.

        The lookback window is clamped to a maximum of 14 days. Longer windows
        do not improve feature coverage because the longest lag used by the
        hourly model is 72 hours; the remaining days are only needed for rolling
        statistics. Clamping also controls BigQuery scan costs per Airflow run.

        ``min_hours=2`` (default) keeps the threshold low so sites that missed
        a few hours still appear in the prediction batch, unlike training where
        stricter completeness is enforced.

        Args:
            execution_date: The Airflow execution timestamp (used as the end
                boundary for the data fetch).
            lookback_days: Override for the lookback window; falls back to
                ``SITE_HOURLY_FORECAST_LOOKBACK_DAYS`` or 14.
            min_hours: Minimum hourly readings required per site/day row.

        Returns:
            DataFrame of hourly site measurements.

        Raises:
            RuntimeError: If BigQuery returns None.
            TypeError: If the return value is not a DataFrame.
            ValueError: If the fetched DataFrame is empty.
        """
        from .bigquery_api import BigQueryApi

        end_date = pd.Timestamp(execution_date)
        if end_date.tzinfo is None:
            end_date = end_date.tz_localize("UTC")
        else:
            end_date = end_date.tz_convert("UTC")

        lookback_window = int(
            lookback_days or configuration.SITE_HOURLY_FORECAST_LOOKBACK_DAYS or 14
        )
        lookback_window = min(14, max(1, lookback_window))
        start_date = end_date - timedelta(days=lookback_window)

        data = BigQueryApi().fetch_hourly_site_data_for_forecast_jobs(
            start_date_time=start_date.strftime("%Y-%m-%d %H:%M:%S"),
            end_date_time=end_date.strftime("%Y-%m-%d %H:%M:%S"),
            min_hours=min_hours,
        )
        if data is None:
            raise RuntimeError(
                "Hourly site forecast fetch returned no dataframe. Check the BigQuery "
                "query, configured storage backend, and Airflow XCom backend."
            )
        if not isinstance(data, pd.DataFrame):
            raise TypeError(
                "Hourly site forecast fetch must return a pandas DataFrame, got "
                f"{type(data).__name__}."
            )
        if data.empty:
            raise ValueError(
                "Hourly site forecast fetch returned no rows for the configured "
                f"{lookback_window}-day lookback window."
            )

        return data

    @staticmethod
    def _resolve_site_hourly_forecast_metadata(history: pd.DataFrame) -> pd.DataFrame:
        """Keep one metadata row per site, preferring the latest hourly row."""
        metadata = history[
            ["site_id", "site_name", "site_latitude", "site_longitude", "timestamp"]
        ].copy()
        metadata = metadata.sort_values(["site_id", "timestamp"])
        return metadata.groupby("site_id", as_index=False).agg(
            site_name=("site_name", "last"),
            site_latitude=("site_latitude", "last"),
            site_longitude=("site_longitude", "last"),
        )

    @staticmethod
    def _add_site_hourly_forecast_features(data: pd.DataFrame) -> pd.DataFrame:
        """Engineer the exact hourly feature set used by deployed models."""
        featured = data.copy()
        featured["timestamp"] = pd.to_datetime(
            featured["timestamp"], utc=True, errors="coerce"
        ).dt.floor("h")
        featured = featured.dropna(subset=["timestamp", "site_id"])
        featured = featured.sort_values(["site_id", "timestamp"]).reset_index(drop=True)

        dt = featured["timestamp"].dt
        featured["hour_of_day"] = dt.hour
        featured["day_of_week"] = dt.dayofweek
        featured["month"] = dt.month
        featured["day_of_year"] = dt.dayofyear

        grouped_pm25 = featured.groupby("site_id", sort=False)["pm25_mean"]
        lag_map = {
            1: "lag_pm25_hourly_1h",
            2: "lag_pm25_hourly_2h",
            3: "lag_pm25_hourly_3h",
            24: "lag_pm25_hourly_24h",
            48: "lag_pm25_hourly_48h",
            72: "lag_pm25_hourly_72h",
        }
        for lag, column in lag_map.items():
            featured[column] = grouped_pm25.shift(lag)

        shifted = grouped_pm25.shift(1)
        featured["roll_pm25_6h_mean"] = shifted.transform(
            lambda s: s.rolling(6, min_periods=1).mean()
        )
        featured["roll_pm25_24h_mean"] = shifted.transform(
            lambda s: s.rolling(24, min_periods=1).mean()
        )
        featured["roll_pm25_6h_std"] = shifted.transform(
            lambda s: s.rolling(6, min_periods=2).std()
        )

        return featured

    @staticmethod
    def _fill_sparse_site_hourly_features(
        candidates: pd.DataFrame, recursive_history: pd.DataFrame
    ) -> pd.DataFrame:
        """Fill sparse-site feature gaps so sites with at least 2 hours can score."""
        filled = candidates.copy()
        historical_mean = recursive_history.groupby("site_id")["pm25_mean"].mean()
        historical_last = (
            recursive_history.sort_values(["site_id", "timestamp"])
            .groupby("site_id")["pm25_mean"]
            .last()
        )

        fallback_values = (
            filled["site_id"]
            .map(historical_last)
            .fillna(filled["site_id"].map(historical_mean))
            .fillna(0.0)
        )

        fill_with_fallback = (
            "lag_pm25_hourly_1h",
            "lag_pm25_hourly_2h",
            "lag_pm25_hourly_3h",
            "lag_pm25_hourly_24h",
            "lag_pm25_hourly_48h",
            "lag_pm25_hourly_72h",
            "roll_pm25_6h_mean",
            "roll_pm25_24h_mean",
        )
        for column in fill_with_fallback:
            if column in filled.columns:
                filled[column] = filled[column].fillna(fallback_values)

        if "roll_pm25_6h_std" in filled.columns:
            filled["roll_pm25_6h_std"] = filled["roll_pm25_6h_std"].fillna(0.0)

        return filled

    @staticmethod
    def _initialize_site_hourly_forecast_state(
        history: pd.DataFrame,
        forecast_start_timestamp: Optional[pd.Timestamp] = None,
    ) -> Dict[str, Dict[str, Any]]:
        """Build compact per-site recursive state for hourly forecasting."""
        anchor_timestamp = None
        if forecast_start_timestamp is not None:
            anchor_timestamp = pd.Timestamp(forecast_start_timestamp)
            if anchor_timestamp.tzinfo is None:
                anchor_timestamp = anchor_timestamp.tz_localize("UTC")
            else:
                anchor_timestamp = anchor_timestamp.tz_convert("UTC")
            anchor_timestamp = anchor_timestamp.floor("h") - pd.Timedelta(hours=1)

        state: Dict[str, Dict[str, Any]] = {}
        for site_id, group in history.groupby("site_id", sort=False):
            ordered = group.sort_values("timestamp")
            values = ordered["pm25_mean"].astype(float).tolist()
            state[str(site_id)] = {
                "timestamp": anchor_timestamp
                if anchor_timestamp is not None
                else ordered["timestamp"].iloc[-1],
                "values": values,
                "fallback": values[-1] if values else 0.0,
            }

        return state

    @staticmethod
    def _build_next_site_hourly_forecast_candidates(
        site_meta: pd.DataFrame,
        recursive_state: Dict[str, Dict[str, Any]],
    ) -> pd.DataFrame:
        """Build next-hour candidate features from compact per-site state."""
        candidates = site_meta.copy()
        candidates["timestamp"] = candidates["site_id"].map(
            lambda site_id: recursive_state[str(site_id)]["timestamp"]
            + pd.Timedelta(hours=1)
        )
        candidates["pm25_mean"] = np.nan

        dt = pd.to_datetime(candidates["timestamp"], utc=True).dt
        candidates["hour_of_day"] = dt.hour
        candidates["day_of_week"] = dt.dayofweek
        candidates["month"] = dt.month
        candidates["day_of_year"] = dt.dayofyear

        lag_map = {
            1: "lag_pm25_hourly_1h",
            2: "lag_pm25_hourly_2h",
            3: "lag_pm25_hourly_3h",
            24: "lag_pm25_hourly_24h",
            48: "lag_pm25_hourly_48h",
            72: "lag_pm25_hourly_72h",
        }
        feature_rows: List[Dict[str, float]] = []
        for site_id in candidates["site_id"]:
            values = recursive_state[str(site_id)]["values"]
            fallback = recursive_state[str(site_id)]["fallback"]
            row: Dict[str, float] = {}
            for lag, column in lag_map.items():
                row[column] = values[-lag] if len(values) >= lag else fallback

            last_6 = values[-6:]
            last_24 = values[-24:]
            row["roll_pm25_6h_mean"] = float(np.mean(last_6)) if last_6 else fallback
            row["roll_pm25_24h_mean"] = float(np.mean(last_24)) if last_24 else fallback
            row["roll_pm25_6h_std"] = (
                float(np.std(last_6, ddof=1)) if len(last_6) >= 2 else 0.0
            )
            feature_rows.append(row)

        feature_frame = pd.DataFrame(feature_rows, index=candidates.index)
        return pd.concat([candidates, feature_frame], axis=1)

    @staticmethod
    def generate_site_hourly_forecasts(
        raw_data: pd.DataFrame,
        *,
        horizon_hours: Optional[int] = None,
        forecast_start_timestamp: Optional[Any] = None,
        run_timestamp: Optional[pd.Timestamp] = None,
        include_met_no_weather: bool = True,
    ) -> pd.DataFrame:
        """Generate recursive 10-day hourly site-level PM2.5 forecasts."""
        if raw_data is None:
            raise ValueError(
                "No raw site hourly forecast data was passed to generation. "
                "The upstream fetch_site_prediction_data task returned None."
            )
        if raw_data.empty:
            raise ValueError(
                "No raw site hourly forecast data provided for prediction."
            )

        try:
            horizon_hours = int(
                horizon_hours or configuration.SITE_HOURLY_FORECAST_HORIZON_HOURS or 240
            )
        except (TypeError, ValueError) as exc:
            raise ValueError(
                "SITE_HOURLY_FORECAST_HORIZON_HOURS must be a valid integer."
            ) from exc

        if horizon_hours < 1:
            raise ValueError(
                "SITE_HOURLY_FORECAST_HORIZON_HOURS must be greater than 0."
            )

        required = {"timestamp", "site_id", "site_name", "pm25_mean"}
        missing = required - set(raw_data.columns)
        if missing:
            raise ValueError(
                f"Missing required columns for site hourly forecasts: {sorted(missing)}"
            )

        history = raw_data.copy()
        history["timestamp"] = pd.to_datetime(
            history["timestamp"], utc=True, errors="coerce"
        ).dt.floor("h")
        history["site_id"] = history["site_id"].astype(str)
        history["site_name"] = history["site_name"].fillna(history["site_id"])
        for column in ("site_latitude", "site_longitude"):
            if column not in history.columns:
                history[column] = np.nan

        history = BaseMlUtils.round_numeric_columns(
            history, {"site_latitude": 6, "site_longitude": 6}
        )
        history = history.dropna(subset=["timestamp", "site_id", "pm25_mean"])
        history = history.sort_values(["site_id", "timestamp"]).drop_duplicates(
            subset=["site_id", "timestamp"], keep="last"
        )

        site_counts = history.groupby("site_id")["timestamp"].nunique()
        eligible_sites = site_counts[site_counts >= 1].index
        history = history[history["site_id"].isin(eligible_sites)]
        if history.empty:
            raise ValueError("No site has the minimum 1 hourly record for forecasting.")

        artifacts = ForecastModelTrainer._load_site_hourly_forecast_artifacts()
        feature_columns = ForecastModelTrainer._site_hourly_forecast_features()

        run_timestamp = pd.Timestamp(run_timestamp or pd.Timestamp.now(tz="UTC"))
        if run_timestamp.tzinfo is None:
            run_timestamp = run_timestamp.tz_localize("UTC")
        else:
            run_timestamp = run_timestamp.tz_convert("UTC")

        first_forecast_timestamp = pd.Timestamp(
            forecast_start_timestamp or run_timestamp
        )
        if first_forecast_timestamp.tzinfo is None:
            first_forecast_timestamp = first_forecast_timestamp.tz_localize("UTC")
        else:
            first_forecast_timestamp = first_forecast_timestamp.tz_convert("UTC")
        first_forecast_timestamp = first_forecast_timestamp.floor("h")
        history = history.loc[history["timestamp"] < first_forecast_timestamp].copy()
        if history.empty:
            raise ValueError(
                "No usable historical site hourly data available before "
                f"{first_forecast_timestamp}."
            )
        site_counts = history.groupby("site_id")["timestamp"].nunique()
        eligible_sites = site_counts[site_counts >= 1].index
        history = history[history["site_id"].isin(eligible_sites)]
        if history.empty:
            raise ValueError(
                "No site has the minimum 1 hourly record before "
                f"{first_forecast_timestamp}."
            )

        recursive_history = history[
            ["site_id", "site_name", "timestamp", "pm25_mean"]
        ].copy()
        site_meta = ForecastModelTrainer._resolve_site_hourly_forecast_metadata(history)
        recursive_state = ForecastModelTrainer._initialize_site_hourly_forecast_state(
            recursive_history,
            forecast_start_timestamp=first_forecast_timestamp,
        )
        predictions: List[pd.DataFrame] = []
        # Review operation for optimization. Depending on the number of sites and the forecast horizon, this loop could be a bottleneck. Potential optimizations include vectorizing the candidate generation and prediction steps to handle all sites in bulk rather than iterating through each hour sequentially.
        for _ in range(horizon_hours):
            candidates = (
                ForecastModelTrainer._build_next_site_hourly_forecast_candidates(
                    site_meta, recursive_state
                )
            )
            if candidates.empty:
                raise ValueError("Feature engineering produced no hourly candidates.")
            for label, artifact in artifacts.items():
                model_features = artifact.get("features") or feature_columns
                scored_frame = candidates.reindex(columns=model_features)
                predictions_array = artifact["model"].predict(scored_frame)
                candidates[f"pm2_5_{label}"] = np.maximum(
                    np.asarray(predictions_array, dtype=float), 0.0
                )

            candidates["pm2_5_q10"], candidates["pm2_5_q90"] = (
                np.minimum(candidates["pm2_5_q10"], candidates["pm2_5_q90"]),
                np.maximum(candidates["pm2_5_q10"], candidates["pm2_5_q90"]),
            )
            candidates[
                "forecast_confidence"
            ] = BaseMlUtils.calculate_forecast_confidence(
                candidates["pm2_5_mean"],
                candidates["pm2_5_q10"],
                candidates["pm2_5_q90"],
            )
            candidates = BaseMlUtils.round_numeric_columns(
                candidates,
                {
                    "pm2_5_mean": 1,
                    "pm2_5_q10": 1,
                    "pm2_5_q90": 1,
                    "forecast_confidence": 1,
                    "site_latitude": 6,
                    "site_longitude": 6,
                },
            )

            forecast_step = candidates[
                [
                    "site_name",
                    "site_id",
                    "site_latitude",
                    "site_longitude",
                    "timestamp",
                    "pm2_5_mean",
                    "pm2_5_q10",
                    "pm2_5_q90",
                    "forecast_confidence",
                ]
            ].copy()
            forecast_step["created_at"] = run_timestamp
            predictions.append(forecast_step)

            for row in forecast_step[["site_id", "timestamp", "pm2_5_mean"]].itertuples(
                index=False
            ):
                site_state = recursive_state[str(row.site_id)]
                site_state["timestamp"] = row.timestamp
                site_state["values"].append(float(row.pm2_5_mean))
                site_state["fallback"] = float(row.pm2_5_mean)

        forecast_df = pd.concat(predictions, ignore_index=True)
        forecast_df["timestamp"] = pd.to_datetime(
            forecast_df["timestamp"], utc=True, errors="coerce"
        ).dt.floor("h")

        if include_met_no_weather:
            forecast_df = (
                ForecastModelTrainer._enrich_site_hourly_forecasts_with_met_no_weather(
                    forecast_df
                )
            )

        return forecast_df.sort_values(["site_id", "timestamp"]).reset_index(drop=True)

    @staticmethod
    def _build_bigquery_schema(
        table_model: Type[TableModel],
    ) -> List[bigquery.SchemaField]:
        """Convert the columns of a table model into BigQuery SchemaField objects."""
        return [
            bigquery.SchemaField(
                field["name"],
                field["type"],
                mode=field.get("mode", "NULLABLE"),
            )
            for field in table_model.columns()
        ]

    @staticmethod
    def _ensure_bigquery_table_exists(
        table: str, table_model: Type[TableModel]
    ) -> None:
        """Create the target BigQuery dataset/table when they do not exist."""
        from .bigquery_api import BigQueryApi

        try:
            project_id, dataset_id, _ = table.split(".", 2)
        except ValueError as exc:
            raise ValueError(
                f"BigQuery table must be fully qualified as project.dataset.table, got '{table}'."
            ) from exc

        bigquery_api = BigQueryApi()

        dataset_ref = bigquery.Dataset(f"{project_id}.{dataset_id}")
        bigquery_api.client.create_dataset(dataset_ref, exists_ok=True)

        try:
            existing_table = bigquery_api.client.get_table(table)
            desired_schema = ForecastModelTrainer._build_bigquery_schema(table_model)
            existing_columns = {field.name for field in existing_table.schema}
            missing_fields = [
                field for field in desired_schema if field.name not in existing_columns
            ]
            if missing_fields:
                existing_table.schema = list(existing_table.schema) + missing_fields
                bigquery_api.client.update_table(existing_table, ["schema"])
            return
        except google_api_exceptions.NotFound:
            pass

        table_obj = bigquery.Table(
            table,
            schema=ForecastModelTrainer._build_bigquery_schema(table_model),
        )
        bigquery_api.client.create_table(table_obj, exists_ok=True)

    @staticmethod
    def _read_site_forecasts_from_bigquery(table: str) -> pd.DataFrame:
        """
        Load persisted site forecasts from a BigQuery table.

        The helper is used before forecast persistence so new forecast rows can be
        reconciled with records that are already stored. A missing table is treated
        as an empty forecast store because first-time deployments should be able to
        create and populate the destination without failing on the initial read.

        Args:
            table: Fully qualified BigQuery table name to read from.

        Returns:
            A DataFrame containing the table contents, or an empty DataFrame when
            the table has not been created yet.
        """
        from .bigquery_api import BigQueryApi

        bigquery_api = BigQueryApi()
        try:
            bigquery_api.client.get_table(table)
        except google_api_exceptions.NotFound:
            return pd.DataFrame()

        return bigquery_api.execute_data_query(query=f"SELECT * FROM `{table}`")

    @staticmethod
    def _enrich_site_daily_forecasts_with_met_no_weather(
        data: pd.DataFrame,
        *,
        fail_on_error: bool = False,
    ) -> pd.DataFrame:
        """
        Add MET.no daily weather features to site-level daily forecasts.

        Forecast rows are matched to MET.no summaries by forecast date and by
        site coordinates rounded to two decimal places, which mirrors the query
        precision used when requesting MET.no data. The returned frame always
        includes every column listed in SITE_DAILY_FORECAST_MET_COLUMNS so later
        persistence code can use a stable schema even when MET.no is unavailable
        or has no data for a site.

        Args:
            data: Forecast rows with site_id, site_name, site_latitude,
                site_longitude, and date columns.
            fail_on_error: When True, re-raise MET.no fetch or merge failures.
                When False, log the failure and return forecast rows with empty
                MET.no columns.

        Returns:
            A copy of the forecast data enriched with MET.no columns. Temporary
            coordinate helper columns are removed before returning.
        """
        if data.empty:
            return data

        enriched = data.copy()
        enriched["met_no_query_latitude"] = pd.to_numeric(
            enriched["site_latitude"], errors="coerce"
        ).round(2)
        enriched["met_no_query_longitude"] = pd.to_numeric(
            enriched["site_longitude"], errors="coerce"
        ).round(2)

        def with_empty_met_columns(frame: pd.DataFrame) -> pd.DataFrame:
            fallback = frame.copy()
            for column in SITE_DAILY_FORECAST_MET_COLUMNS:
                if column not in fallback.columns:
                    fallback[column] = np.nan
            return fallback.drop(
                columns=["met_no_query_latitude", "met_no_query_longitude"],
                errors="ignore",
            )

        try:
            met_daily = WeatherDataUtils.fetch_met_no_daily_data_for_sites(
                enriched[
                    [
                        "site_id",
                        "site_name",
                        "site_latitude",
                        "site_longitude",
                        "date",
                    ]
                ].drop_duplicates()
            )
        except Exception as exc:
            if fail_on_error:
                raise
            logger.exception(
                "MET.no enrichment failed for site daily forecasts. "
                "Continuing with forecast-only output: %s",
                exc,
            )
            return with_empty_met_columns(enriched)

        if met_daily.empty:
            return with_empty_met_columns(enriched)

        try:
            enriched["date"] = pd.to_datetime(enriched["date"], errors="coerce").dt.date
            met_daily["date"] = pd.to_datetime(
                met_daily["date"], errors="coerce"
            ).dt.date
            enriched = enriched.merge(
                met_daily,
                on=["date", "met_no_query_latitude", "met_no_query_longitude"],
                how="left",
            )
        except Exception as exc:
            if fail_on_error:
                raise
            logger.exception(
                "MET.no merge failed for site daily forecasts. "
                "Continuing with forecast-only output: %s",
                exc,
            )
            return with_empty_met_columns(enriched)

        return with_empty_met_columns(enriched)

    @staticmethod
    def _enrich_site_hourly_forecasts_with_met_no_weather(
        data: pd.DataFrame,
        *,
        fail_on_error: bool = False,
    ) -> pd.DataFrame:
        """
        Add MET.no hourly weather features to site-level hourly forecasts.

        Timestamps are normalized to UTC hour boundaries before merging, and site
        coordinates are rounded to two decimal places to match the MET.no request
        keys. After the direct timestamp merge, sparse weather gaps are backfilled
        from the nearest MET.no observation for the same rounded coordinate pair.
        The output schema is kept stable by adding missing MET.no columns with
        null values when enrichment is unavailable or incomplete.

        Args:
            data: Forecast rows with site_id, site_name, site_latitude,
                site_longitude, and timestamp columns.
            fail_on_error: When True, re-raise MET.no fetch or merge failures.
                When False, log the failure and return forecast rows with empty
                MET.no columns.

        Returns:
            A copy of the forecast data enriched with hourly MET.no columns.
            Temporary coordinate and daily date helper columns are removed before
            returning.
        """
        if data.empty:
            return data

        enriched = data.copy()
        enriched["timestamp"] = pd.to_datetime(
            enriched["timestamp"], utc=True, errors="coerce"
        ).dt.floor("h")
        enriched["met_no_query_latitude"] = pd.to_numeric(
            enriched["site_latitude"], errors="coerce"
        ).round(2)
        enriched["met_no_query_longitude"] = pd.to_numeric(
            enriched["site_longitude"], errors="coerce"
        ).round(2)

        def with_empty_met_columns(frame: pd.DataFrame) -> pd.DataFrame:
            fallback = frame.copy()
            for column in SITE_DAILY_FORECAST_MET_COLUMNS:
                if column not in fallback.columns:
                    fallback[column] = np.nan
            return fallback.drop(
                columns=["met_no_query_latitude", "met_no_query_longitude", "date"],
                errors="ignore",
            )

        try:
            met_hourly = WeatherDataUtils.fetch_met_no_hourly_data_for_sites(
                enriched[
                    [
                        "site_id",
                        "site_name",
                        "site_latitude",
                        "site_longitude",
                        "timestamp",
                    ]
                ].drop_duplicates()
            )
        except Exception as exc:
            if fail_on_error:
                raise
            logger.exception(
                "MET.no enrichment failed for site hourly forecasts. "
                "Continuing with forecast-only output: %s",
                exc,
            )
            return with_empty_met_columns(enriched)

        if met_hourly.empty:
            return with_empty_met_columns(enriched)

        try:
            met_hourly["timestamp"] = pd.to_datetime(
                met_hourly["timestamp"], utc=True, errors="coerce"
            ).dt.floor("h")
            enriched = enriched.merge(
                met_hourly.drop(columns=["date"], errors="ignore"),
                on=["timestamp", "met_no_query_latitude", "met_no_query_longitude"],
                how="left",
            )
            enriched = (
                ForecastModelTrainer._fill_hourly_met_gaps_with_nearest_observation(
                    enriched,
                    met_hourly,
                )
            )
        except Exception as exc:
            if fail_on_error:
                raise
            logger.exception(
                "MET.no merge failed for site hourly forecasts. "
                "Continuing with forecast-only output: %s",
                exc,
            )
            return with_empty_met_columns(enriched)

        return with_empty_met_columns(enriched)

    @staticmethod
    def _fill_hourly_met_gaps_with_nearest_observation(
        forecasts: pd.DataFrame,
        met_hourly: pd.DataFrame,
    ) -> pd.DataFrame:
        """
        Fill missing hourly MET.no values from the nearest observation per site.

        MET.no can return fewer hourly records than the forecast horizon expects.
        This helper keeps the original forecast row order, groups rows by rounded
        MET.no query latitude and longitude, and uses an as-of merge to find the
        nearest weather timestamp within each coordinate group. Only missing
        values are filled, so values already populated by the exact timestamp
        merge are preserved.

        Args:
            forecasts: Hourly forecast rows that may already contain some MET.no
                columns plus timestamp and rounded MET.no coordinate columns.
            met_hourly: Raw hourly MET.no rows keyed by timestamp and rounded
                MET.no coordinate columns.

        Returns:
            The forecast frame with missing MET.no columns filled where a nearest
            observation exists. If required keys or MET.no columns are absent, the
            input frame is returned unchanged.
        """
        if forecasts.empty or met_hourly.empty:
            return forecasts

        key_columns = [
            "met_no_query_latitude",
            "met_no_query_longitude",
        ]
        required_columns = ["timestamp", *key_columns]
        if any(column not in forecasts.columns for column in required_columns):
            return forecasts
        if any(column not in met_hourly.columns for column in required_columns):
            return forecasts

        met_columns = [
            column for column in SITE_DAILY_FORECAST_MET_COLUMNS if column in met_hourly
        ]
        if not met_columns:
            return forecasts

        filled = forecasts.copy()
        filled["timestamp"] = pd.to_datetime(
            filled["timestamp"], utc=True, errors="coerce"
        ).dt.floor("h")

        met_lookup = met_hourly[required_columns + met_columns].copy()
        met_lookup["timestamp"] = pd.to_datetime(
            met_lookup["timestamp"], utc=True, errors="coerce"
        ).dt.floor("h")
        met_lookup = met_lookup.dropna(subset=required_columns)
        if met_lookup.empty:
            return forecasts

        for key in key_columns:
            filled[key] = pd.to_numeric(filled[key], errors="coerce")
            met_lookup[key] = pd.to_numeric(met_lookup[key], errors="coerce")

        row_order = "_forecast_row_order"
        filled[row_order] = np.arange(len(filled))

        met_groups = {
            coordinates if isinstance(coordinates, tuple) else (coordinates,): group
            for coordinates, group in met_lookup.groupby(key_columns, dropna=True)
        }

        nearest_frames: List[pd.DataFrame] = []
        for coordinates, forecast_group in filled.groupby(key_columns, dropna=True):
            coordinates = coordinates if isinstance(coordinates, tuple) else (coordinates,)
            met_group = met_groups.get(coordinates)
            if met_group is None or met_group.empty:
                continue

            nearest = pd.merge_asof(
                forecast_group.sort_values("timestamp")[[row_order, "timestamp"]],
                met_group.sort_values("timestamp")[["timestamp", *met_columns]],
                on="timestamp",
                direction="nearest",
            )
            nearest_frames.append(nearest.drop(columns=["timestamp"]))

        if not nearest_frames:
            return filled.drop(columns=[row_order], errors="ignore")

        nearest_met = pd.concat(nearest_frames, ignore_index=True).set_index(row_order)
        filled = filled.set_index(row_order, drop=True)
        for column in met_columns:
            if column not in filled.columns:
                filled[column] = np.nan
            filled[column] = filled[column].combine_first(nearest_met[column])

        return filled.sort_index().reset_index(drop=True)

    @staticmethod
    def _has_site_forecast_met_data(data: pd.DataFrame) -> bool:
        """Return True when site forecast output contains at least one MET value."""
        if data is None or getattr(data, "empty", True):
            return False

        return any(
            column in data.columns and data[column].notna().any()
            for column in SITE_DAILY_FORECAST_MET_COLUMNS
        )

    @staticmethod
    def resolve_site_forecasts_for_met_updates(
        enriched_data: Optional[pd.DataFrame],
    ) -> Optional[pd.DataFrame]:
        """Keep enriched site forecasts only when MET fields were actually populated."""
        if (
            enriched_data is not None
            and ForecastModelTrainer._has_site_forecast_met_data(enriched_data)
        ):
            return enriched_data

        logger.warning(
            "MET enrichment failed or returned no MET values. Keeping PM forecast already saved in MongoDB."
        )
        return None

    @staticmethod
    def resolve_site_hourly_forecasts_for_met_updates(
        enriched_data: Optional[pd.DataFrame],
    ) -> Optional[pd.DataFrame]:
        """Keep enriched hourly forecasts only when MET fields were populated."""
        if (
            enriched_data is not None
            and ForecastModelTrainer._has_site_forecast_met_data(enriched_data)
        ):
            return enriched_data

        logger.warning(
            "MET enrichment failed or returned no MET values. Keeping hourly PM forecast already saved in MongoDB."
        )
        return None

    @staticmethod
    def _prepare_site_daily_forecasts_for_persistence(
        data: pd.DataFrame,
    ) -> pd.DataFrame:
        """Apply persistence-level rounding for site daily forecast outputs."""
        prepared = ForecastModelTrainer._ensure_site_daily_forecast_met_columns(data)
        return BaseMlUtils.round_numeric_columns(
            prepared,
            {
                "pm2_5_mean": 1,
                "pm2_5_min": 1,
                "pm2_5_max": 1,
                "pm2_5_low": 1,
                "pm2_5_high": 1,
                "forecast_confidence": 1,
                "site_latitude": 6,
                "site_longitude": 6,
                "air_pressure_at_sea_level": 1,
                "air_temperature": 1,
                "cloud_area_fraction": 1,
                "precipitation_amount": 1,
                "relative_humidity": 1,
                "wind_from_direction": 1,
                "wind_speed": 1,
            },
        )

    @staticmethod
    def _ensure_site_daily_forecast_met_columns(data: pd.DataFrame) -> pd.DataFrame:
        """Add nullable MET.no columns when forecasts are stored without enrichment."""
        prepared = data.copy()
        for column in SITE_DAILY_FORECAST_MET_COLUMNS:
            if column not in prepared.columns:
                prepared[column] = np.nan
        return prepared

    @staticmethod
    def _standardize_site_daily_forecasts_for_persistence(
        data: pd.DataFrame,
    ) -> pd.DataFrame:
        """Normalize site forecast rows to one valid row per site/date key."""
        standardized = (
            ForecastModelTrainer._prepare_site_daily_forecasts_for_persistence(data)
        )
        if standardized.empty:
            return standardized

        standardized = standardized.dropna(subset=["site_id"]).copy()
        standardized["site_id"] = standardized["site_id"].astype(str)
        standardized["date"] = pd.to_datetime(
            standardized["date"], errors="coerce"
        ).dt.date
        standardized["created_at"] = pd.to_datetime(
            standardized["created_at"], utc=True, errors="coerce"
        )
        standardized = standardized.dropna(subset=["date", "created_at"])
        standardized = standardized.sort_values(["site_id", "date", "created_at"])
        standardized = standardized.drop_duplicates(
            subset=["site_id", "date"], keep="last"
        )
        return standardized.reset_index(drop=True)

    @staticmethod
    def _prepare_site_hourly_forecasts_for_persistence(
        data: pd.DataFrame,
    ) -> pd.DataFrame:
        """Apply persistence-level rounding for site hourly forecast outputs."""
        prepared = ForecastModelTrainer._ensure_site_daily_forecast_met_columns(data)
        return BaseMlUtils.round_numeric_columns(
            prepared,
            {
                "pm2_5_mean": 1,
                "pm2_5_q10": 1,
                "pm2_5_q90": 1,
                "forecast_confidence": 1,
                "site_latitude": 6,
                "site_longitude": 6,
                "air_pressure_at_sea_level": 1,
                "air_temperature": 1,
                "cloud_area_fraction": 1,
                "precipitation_amount": 1,
                "relative_humidity": 1,
                "wind_from_direction": 1,
                "wind_speed": 1,
            },
        )

    @staticmethod
    def _standardize_site_hourly_forecasts_for_persistence(
        data: pd.DataFrame,
    ) -> pd.DataFrame:
        """Normalize hourly forecast rows to one valid row per site/timestamp key."""
        standardized = (
            ForecastModelTrainer._prepare_site_hourly_forecasts_for_persistence(data)
        )
        if standardized.empty:
            return standardized

        standardized = standardized.dropna(subset=["site_id"]).copy()
        standardized["site_id"] = standardized["site_id"].astype(str)
        standardized["timestamp"] = pd.to_datetime(
            standardized["timestamp"], utc=True, errors="coerce"
        ).dt.floor("h")
        standardized["created_at"] = pd.to_datetime(
            standardized["created_at"], utc=True, errors="coerce"
        )
        standardized = standardized.dropna(subset=["timestamp", "created_at"])
        standardized = standardized.sort_values(["site_id", "timestamp", "created_at"])
        standardized = standardized.drop_duplicates(
            subset=["site_id", "timestamp"], keep="last"
        )
        return standardized.reset_index(drop=True)

    @staticmethod
    def _merge_site_daily_forecast_updates(
        existing: pd.DataFrame, updates: pd.DataFrame
    ) -> pd.DataFrame:
        """Merge forecast updates while preserving existing MET weather values.

        The site forecast pipeline runs in two passes:
        1. The main DAG run saves PM2.5 predictions (mean/min/max/low/high).
        2. A separate asynchronous enrichment job later attaches MET.no weather
           data for each forecast day.

        When the main DAG runs again (e.g. the next day), the incoming *updates*
        contain PM values but no weather fields, because MET enrichment hasn't
        run yet for the new batch. Without this merge, the upsert would overwrite
        previously stored MET values with null, losing weather data that was
        already attached. ``combine_first`` fills null MET fields in the update
        from the existing stored row, so weather data is only replaced when the
        enrichment job explicitly provides new values.
        """
        existing_standardized = (
            ForecastModelTrainer._standardize_site_daily_forecasts_for_persistence(
                existing
            )
        )
        updates_standardized = (
            ForecastModelTrainer._standardize_site_daily_forecasts_for_persistence(
                updates
            )
        )

        if updates_standardized.empty:
            return updates_standardized
        if existing_standardized.empty:
            return updates_standardized

        existing_indexed = existing_standardized.set_index(
            ["site_id", "date"], drop=False
        )
        updates_indexed = updates_standardized.set_index(
            ["site_id", "date"], drop=False
        )
        overlapping_existing = existing_indexed.reindex(updates_indexed.index)
        merged_updates = updates_indexed.copy()

        for column in SITE_DAILY_FORECAST_MET_COLUMNS:
            merged_updates[column] = merged_updates[column].combine_first(
                overlapping_existing[column]
            )

        return merged_updates.reset_index(drop=True)

    @staticmethod
    def _retain_recent_site_forecasts(
        data: pd.DataFrame, max_rows_per_site: int = 14
    ) -> pd.DataFrame:
        """Keep the newest forecast per site/date and cap each site to 14 days.

        The AirQo app serves a 7-day forecast window to end users. Retaining 14
        days (double the window) provides a buffer that serves two purposes:
        (1) MET.no weather enrichment may arrive up to 24 hours after the PM
        predictions are stored, so a row may be re-written with weather data the
        following day — keeping the extra days ensures enrichment updates land on
        rows that are still present in the collection; (2) if a DAG run is
        missed, forecasts from the previous run remain available and the window
        degrades gracefully rather than going empty.

        Within each site, the most recent ``created_at`` is kept when duplicate
        (site, date) pairs exist, so a later enrichment supersedes an earlier
        PM-only row.
        """
        if data.empty:
            return data
        if max_rows_per_site < 1:
            raise ValueError("max_rows_per_site must be greater than 0.")

        retained = (
            ForecastModelTrainer._standardize_site_daily_forecasts_for_persistence(data)
        )
        retained = retained.sort_values(
            ["site_id", "date", "created_at"],
            ascending=[True, False, False],
        )
        retained = retained.groupby("site_id", group_keys=False).head(max_rows_per_site)
        return retained.sort_values(["site_id", "date", "created_at"]).reset_index(
            drop=True
        )

    @staticmethod
    def _replace_site_daily_forecasts(
        existing: pd.DataFrame, updates: pd.DataFrame
    ) -> pd.DataFrame:
        """Replace existing site/date rows with updated rows, preserving non-overlapping history.

        A simple upsert (concat + dedup) would keep both the old and new row for
        the same (site, date) and then resolve duplicates by ``created_at``, but
        only after the full retention logic runs — meaning stale rows for the
        same date would temporarily inflate the collection. Instead, this method
        explicitly drops existing rows that are covered by *updates* before
        concatenating, so the retention window is applied to a clean dataset
        without date duplicates.

        MET values from the existing row are carried forward into *updates* via
        :meth:`_merge_site_daily_forecast_updates` before the replacement, so
        previously enriched weather data is never lost.
        """
        existing_prepared = (
            ForecastModelTrainer._standardize_site_daily_forecasts_for_persistence(
                existing
            )
        )
        updates_prepared = ForecastModelTrainer._merge_site_daily_forecast_updates(
            existing, updates
        )

        if existing_prepared.empty:
            return updates_prepared
        if updates_prepared.empty:
            return existing_prepared

        replacement_keys = (
            updates_prepared[["site_id", "date"]]
            .dropna()
            .drop_duplicates()
            .assign(_replace_existing=True)
        )
        remaining_existing = existing_prepared.merge(
            replacement_keys,
            on=["site_id", "date"],
            how="left",
        )
        remaining_existing = remaining_existing[
            remaining_existing["_replace_existing"].isna()
        ].drop(columns=["_replace_existing"])

        return pd.concat(
            [remaining_existing, updates_prepared],
            ignore_index=True,
            sort=False,
        )

    @staticmethod
    def _save_site_daily_forecasts_to_bigquery(data: pd.DataFrame) -> Dict[str, Any]:
        """Persist site forecasts to BigQuery, creating the table on demand."""
        from .bigquery_api import BigQueryApi

        table = configuration.DAILY_FORECAST_TABLE
        if not table:
            raise ValueError("Missing required config: DAILY_FORECAST_TABLE.")

        ForecastModelTrainer._ensure_bigquery_table_exists(
            table, table_model=ForecastMeasurementsTable
        )
        existing = ForecastModelTrainer._read_site_forecasts_from_bigquery(table)
        retained = ForecastModelTrainer._retain_recent_site_forecasts(
            ForecastModelTrainer._replace_site_daily_forecasts(existing, data)
        )

        BigQueryApi().load_data(
            dataframe=retained,
            table=table,
            job_action=JobAction.OVERWRITE,
        )

        return {"rows": int(len(retained)), "table": table}

    @staticmethod
    def _save_site_daily_forecasts_to_mongo(data: pd.DataFrame) -> Dict[str, Any]:
        """Persist site forecasts to MongoDB with batched upsert and per-site retention."""
        if not configuration.MONGO_URI:
            raise ValueError("Missing required config: MONGO_URI.")

        prepared = ForecastModelTrainer._retain_recent_site_forecasts(data)
        collection_name = configuration.MONGO_SITE_DAILY_FORECAST_COLLECTION

        with pm.MongoClient(
            configuration.MONGO_URI, serverSelectionTimeoutMS=5000
        ) as client:
            mongo_db = client[configuration.MONGO_DATABASE_NAME]
            collection = mongo_db[collection_name]
            site_ids = prepared["site_id"].dropna().astype(str).unique().tolist()

            if site_ids:
                existing_docs = list(collection.find({"site_id": {"$in": site_ids}}))
                if existing_docs:
                    prepared = ForecastModelTrainer._merge_site_daily_forecast_updates(
                        pd.DataFrame(existing_docs), prepared
                    )

            bulk_operations = []
            for row in prepared.to_dict(orient="records"):
                bulk_operations.append(
                    pm.UpdateOne(
                        {
                            "site_id": row["site_id"],
                            "date": str(row["date"]),
                        },
                        {
                            "$set": {
                                "site_name": row.get("site_name"),
                                "site_latitude": row.get("site_latitude"),
                                "site_longitude": row.get("site_longitude"),
                                "pm2_5_mean": row.get("pm2_5_mean"),
                                "pm2_5_min": row.get("pm2_5_min"),
                                "pm2_5_max": row.get("pm2_5_max"),
                                "pm2_5_low": row.get("pm2_5_low"),
                                "pm2_5_high": row.get("pm2_5_high"),
                                "forecast_confidence": row.get("forecast_confidence"),
                                "air_pressure_at_sea_level": row.get(
                                    "air_pressure_at_sea_level"
                                ),
                                "air_temperature": row.get("air_temperature"),
                                "cloud_area_fraction": row.get("cloud_area_fraction"),
                                "precipitation_amount": row.get("precipitation_amount"),
                                "relative_humidity": row.get("relative_humidity"),
                                "wind_from_direction": row.get("wind_from_direction"),
                                "wind_speed": row.get("wind_speed"),
                                "created_at": pd.Timestamp(
                                    row["created_at"]
                                ).to_pydatetime(),
                            }
                        },
                        upsert=True,
                    )
                )

            batch_size = int(
                getattr(configuration, "MONGO_BULK_WRITE_BATCH_SIZE", 500) or 500
            )
            bulk_batches = 0
            for i in range(0, len(bulk_operations), batch_size):
                collection.bulk_write(
                    bulk_operations[i : i + batch_size], ordered=False
                )
                bulk_batches += 1

            # Delete docs for these sites that are no longer in the retained set.
            # `prepared` already reflects the full retention window, so any doc
            # with a (site_id, date) pair not in prepared is stale. This avoids
            # a second collection.find() round-trip.
            deleted_rows = 0
            if site_ids:
                site_keep_dates: Dict[str, List[str]] = {}
                for row in prepared.to_dict(orient="records"):
                    site_keep_dates.setdefault(str(row["site_id"]), []).append(
                        str(row["date"])
                    )
                delete_conditions = [
                    {"site_id": sid, "date": {"$nin": dates}}
                    for sid, dates in site_keep_dates.items()
                ]
                if delete_conditions:
                    deleted_rows = collection.delete_many(
                        {"$or": delete_conditions}
                    ).deleted_count

        return {
            "rows": int(len(prepared)),
            "collection": collection_name,
            "deleted_rows": int(deleted_rows),
            "bulk_batches": bulk_batches,
            "bulk_batch_size": batch_size,
        }

    @staticmethod
    def _save_site_hourly_forecasts_to_mongo(data: pd.DataFrame) -> Dict[str, Any]:
        """Persist hourly site forecasts to MongoDB using a delete-then-insert strategy.

        Hourly forecasts use delete-then-insert rather than the upsert approach
        used for daily forecasts. A 10-day hourly forecast per site is up to
        240 documents; upsert at that volume would issue one update query per
        document, while delete + batch insert is significantly faster and avoids
        lock contention on the collection.

        The batch size is floored at 5000 to prevent memory pressure from
        issuing too many small insert_many calls. A compound index on
        (site_id, timestamp) is created in the background on first write to
        support the API's common query pattern.

        A retention cutoff deletes documents older than
        ``SITE_HOURLY_FORECAST_RETENTION_CUT_OFF_DAY`` days, keeping the
        collection size bounded regardless of run frequency.
        """
        if not configuration.MONGO_URI:
            raise ValueError("Missing required config: MONGO_URI.")

        prepared = (
            ForecastModelTrainer._standardize_site_hourly_forecasts_for_persistence(
                data
            )
        )
        if prepared.empty:
            raise ValueError("No site hourly forecasts available to persist.")

        collection_name = configuration.MONGO_SITE_HOURLY_FORECAST_COLLECTION
        site_ids = prepared["site_id"].dropna().astype(str).unique().tolist()
        records = []
        for row in prepared.to_dict(orient="records"):
            document = {
                "site_name": row.get("site_name"),
                "site_id": row.get("site_id"),
                "site_latitude": row.get("site_latitude"),
                "site_longitude": row.get("site_longitude"),
                "timestamp": pd.Timestamp(row["timestamp"]).to_pydatetime(),
                "pm2_5_mean": row.get("pm2_5_mean"),
                "pm2_5_q10": row.get("pm2_5_q10"),
                "pm2_5_q90": row.get("pm2_5_q90"),
                "forecast_confidence": row.get("forecast_confidence"),
                "air_pressure_at_sea_level": row.get("air_pressure_at_sea_level"),
                "air_temperature": row.get("air_temperature"),
                "cloud_area_fraction": row.get("cloud_area_fraction"),
                "precipitation_amount": row.get("precipitation_amount"),
                "relative_humidity": row.get("relative_humidity"),
                "wind_from_direction": row.get("wind_from_direction"),
                "wind_speed": row.get("wind_speed"),
                "created_at": pd.Timestamp(row["created_at"]).to_pydatetime(),
            }
            records.append(
                {key: value for key, value in document.items() if not pd.isna(value)}
            )

        try:
            retention_cutoff_days = int(
                configuration.SITE_HOURLY_FORECAST_RETENTION_CUT_OFF_DAY or 2
            )
        except (TypeError, ValueError) as exc:
            raise ValueError(
                "SITE_HOURLY_FORECAST_RETENTION_CUT_OFF_DAY must be a valid integer."
            ) from exc
        if retention_cutoff_days < 0:
            raise ValueError(
                "SITE_HOURLY_FORECAST_RETENTION_CUT_OFF_DAY cannot be negative."
            )

        retention_cutoff = (
            pd.Timestamp.now(tz="UTC").normalize()
            - pd.Timedelta(days=retention_cutoff_days)
        ).to_pydatetime()
        configured_batch_size = int(
            getattr(configuration, "MONGO_BULK_WRITE_BATCH_SIZE", 5000) or 5000
        )
        batch_size = max(configured_batch_size, 5000)
        deleted_rows = 0
        inserted_rows = 0
        insert_batches = 0

        with pm.MongoClient(
            configuration.MONGO_URI, serverSelectionTimeoutMS=5000
        ) as client:
            mongo_db = client[configuration.MONGO_DATABASE_NAME]
            collection = mongo_db[collection_name]
            collection.create_index(
                [("site_id", 1), ("timestamp", 1)],
                background=True,
            )
            if site_ids:
                deleted_rows += collection.delete_many(
                    {"site_id": {"$in": site_ids}}
                ).deleted_count
            if records:
                for i in range(0, len(records), batch_size):
                    result = collection.insert_many(
                        records[i : i + batch_size], ordered=False
                    )
                    inserted_rows += len(result.inserted_ids)
                    insert_batches += 1
                deleted_rows += collection.delete_many(
                    {"timestamp": {"$lt": retention_cutoff}}
                ).deleted_count

        return {
            "rows": len(records),
            "collection": collection_name,
            "deleted_rows": deleted_rows,
            "inserted_rows": inserted_rows,
            "insert_batches": insert_batches,
            "bulk_batch_size": batch_size,
        }

    @staticmethod
    def save_site_daily_forecasts_to_mongo(data: pd.DataFrame) -> Dict[str, Any]:
        """Public wrapper for persisting site forecasts to MongoDB only."""
        if data.empty:
            raise ValueError("No site forecasts available to persist.")
        return ForecastModelTrainer._save_site_daily_forecasts_to_mongo(data)

    @staticmethod
    def save_site_hourly_forecasts_to_mongo(data: pd.DataFrame) -> Dict[str, Any]:
        """Public wrapper for persisting site hourly forecasts to MongoDB only."""
        if data.empty:
            raise ValueError("No site hourly forecasts available to persist.")
        return ForecastModelTrainer._save_site_hourly_forecasts_to_mongo(data)

    @staticmethod
    def fetch_site_daily_prediction_data_for_run(run_time: datetime) -> pd.DataFrame:
        """Fetch the site history for the daily forecast of ``run_time``, for the configured number of days, or for 30 days without a setting."""
        return ForecastModelTrainer.fetch_site_prediction_data(
            execution_date=run_time,
            lookback_days=int(configuration.DAILY_FORECAST_PREDICTION_JOB_SCOPE or 30),
        )

    @staticmethod
    def fetch_site_hourly_prediction_data_for_run(run_time: datetime) -> pd.DataFrame:
        """Fetch the site history for the hourly forecast of ``run_time``, for the configured number of days, or for 14 days without a setting."""
        return ForecastModelTrainer.fetch_site_hourly_prediction_data(
            execution_date=run_time,
            lookback_days=int(configuration.SITE_HOURLY_FORECAST_LOOKBACK_DAYS or 14),
            min_hours=2,
        )

    @staticmethod
    def generate_site_daily_forecasts_from(
        data: pd.DataFrame, current_date: datetime
    ) -> pd.DataFrame:
        """Generate the site daily forecasts from the day of ``current_date``, for the configured number of days, or for 7 days without a setting."""
        return ForecastModelTrainer.generate_site_daily_forecasts(
            data,
            horizon=int(configuration.DAILY_FORECAST_HORIZON or 7),
            forecast_start_date=DateUtils.date_to_str(
                current_date, str_format="%Y-%m-%d"
            ),
            include_met_no_weather=False,
        )

    @staticmethod
    def generate_site_hourly_forecasts_for_horizon(data: pd.DataFrame) -> pd.DataFrame:
        """Generate the site hourly forecasts for the configured number of hours, or for 240 hours without a setting."""
        return ForecastModelTrainer.generate_site_hourly_forecasts(
            data,
            horizon_hours=int(configuration.SITE_HOURLY_FORECAST_HORIZON_HOURS or 240),
            include_met_no_weather=False,
        )

    @staticmethod
    def update_site_daily_forecasts_with_met(
        data: Optional[pd.DataFrame],
    ) -> Dict[str, Any]:
        """Save the site daily forecasts that carry weather data and report the update, or report ``met_unavailable`` when ``data`` is ``None``."""
        if data is None:
            return {"updated": False, "reason": "met_unavailable"}
        details = ForecastModelTrainer.save_site_daily_forecasts_to_mongo(data)
        return {"updated": True, "details": details}

    @staticmethod
    def update_site_hourly_forecasts_with_met(
        data: Optional[pd.DataFrame],
    ) -> Dict[str, Any]:
        """Save the site hourly forecasts that carry weather data and report the update, or report ``met_unavailable`` when ``data`` is ``None``."""
        if data is None:
            return {"updated": False, "reason": "met_unavailable"}
        details = ForecastModelTrainer.save_site_hourly_forecasts_to_mongo(data)
        return {"updated": True, "details": details}

    @staticmethod
    def save_site_daily_forecasts_best_effort(data: pd.DataFrame) -> Dict[str, Any]:
        """Write site forecasts to every configured target, failing only if all fail.

        Forecasts are dual-written to BigQuery and MongoDB because they serve
        different consumers: BigQuery is the analytics read path (dashboards,
        exports, historical queries) while MongoDB is the low-latency API
        serving path (mobile app, public API). If one target fails — e.g. a
        transient BigQuery quota error — the other still receives data so
        end-user forecast availability is maintained. An exception is raised
        only when every target fails, ensuring the Airflow task marks the run
        as failed and triggers an alert.
        """
        if data.empty:
            raise ValueError("No site forecasts available to persist.")

        outcomes: Dict[str, Any] = {}
        errors: Dict[str, str] = {}

        writers = {
            "bigquery": ForecastModelTrainer._save_site_daily_forecasts_to_bigquery,
            "mongo": ForecastModelTrainer._save_site_daily_forecasts_to_mongo,
        }

        for target, writer in writers.items():
            try:
                outcomes[target] = writer(data.copy())
            except Exception as exc:
                logger.exception(
                    "Failed to save site daily forecasts to %s: %s", target, exc
                )
                errors[target] = str(exc)

        if not outcomes:
            raise RuntimeError(
                f"Failed to save site daily forecasts to any target. Errors: {errors}"
            )

        return {
            "saved_to": list(outcomes.keys()),
            "details": outcomes,
            "errors": errors,
        }

    @staticmethod
    def _build_site_forecast_features(raw_data: pd.DataFrame) -> pd.DataFrame:
        """Engineer lag/rolling features and encode site IDs for model training.

        ``roll_shift=1`` shifts the rolling window so it never includes the
        current day's value — this prevents look-ahead leakage where the model
        would otherwise see a partial aggregate that includes the target it is
        trying to predict.

        ``dropna=True`` removes the leading rows of each site's history where
        lag features cannot be computed (e.g. the first 14 days have no
        ``pm25_mean_lag_14``). Keeping these rows would introduce systematic
        null patterns that the model might overfit.

        Site IDs are encoded as integers using the alphabetically sorted
        mapping from :meth:`_build_site_id_mapping` so the codes are stable
        across training runs and match the mapping stored in the artifact.

        Args:
            raw_data: DataFrame with 'day', 'site_id', and 'pm25_mean' columns.

        Returns:
            Feature-engineered DataFrame with a numeric ``site_id_code`` column.

        Raises:
            ValueError: If feature engineering produces an empty result.
        """
        featured_data = ForecastSiteUtils.add_time_lag_roll_features(
            raw_data,
            date_col="day",
            site_col="site_id",
            target_col="pm25_mean",
            lags=(1, 2, 3, 7, 14),
            rolling_window=(7, 14),
            roll_shift=1,
            dropna=True,
        )

        if featured_data.empty:
            raise ValueError("Feature engineering produced an empty dataframe.")

        featured_data = featured_data.copy()
        site_mapping = ForecastModelTrainer._build_site_id_mapping(
            featured_data["site_id"]
        )
        featured_data["site_id_code"] = featured_data["site_id"].map(site_mapping)

        return featured_data

    @staticmethod
    def _select_numeric_training_features(featured_data: pd.DataFrame) -> List[str]:
        """Return the numeric column names to use as model inputs.

        Target columns (``pm25_mean`` and variants) are excluded to prevent
        target leakage — including them would let the model trivially learn to
        copy the answer. Date (``day``) and identifier (``site_id``,
        ``site_name``) columns are excluded because gradient-boosted trees
        cannot extract meaningful ordinal or pattern information from raw dates
        or string IDs. The numeric ``site_id_code`` column is included instead,
        having been added by :meth:`_build_site_forecast_features`.

        Raises:
            ValueError: If no numeric features remain after exclusions.
        """
        excluded = {
            "day",
            "site_id",
            "site_name",
            "pm25_mean",
            "pm25_low",
            "pm25_min",
            "pm25_high",
            "pm25_max",
            "n_hours",
        }
        features = [
            col
            for col in featured_data.columns
            if col not in excluded and pd.api.types.is_numeric_dtype(featured_data[col])
        ]

        if not features:
            raise ValueError("No numeric features available for training.")

        return features

    @staticmethod
    def _get_model_bucket_config() -> Dict[str, str]:
        """Return project and bucket names from configuration.

        Raises:
            ValueError: If either value is missing.
        """
        project_name = configuration.GOOGLE_CLOUD_PROJECT_ID
        bucket_name = configuration.FORECAST_MODELS_BUCKET
        if not project_name or not bucket_name:
            raise ValueError(
                "Missing required config: GOOGLE_CLOUD_PROJECT_ID or FORECAST_MODELS_BUCKET."
            )
        return {"project_name": project_name, "bucket_name": bucket_name}
