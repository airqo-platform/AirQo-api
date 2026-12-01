"""Statistics for collocation, following the US EPA sensor performance
conventions: a sensor is regressed on the reference (sensor = a + b·ref),
errors are measured against the reference directly, and precision is the
spread between collocated units at each time point."""
import math
from typing import Any, Dict, List, Optional, Sequence

import numpy as np

from app.services.diagnostics.indicators import agreement_stats
from app.services.diagnostics.profile_model import RedundantPair


def _r(value: Optional[float], digits: int = 4) -> Optional[float]:
    if value is None:
        return None
    value = float(value)
    if math.isnan(value) or math.isinf(value):
        return None
    return round(value, digits)


def _paired(x: Sequence[float], y: Sequence[float]):
    x = np.asarray(x, dtype=float)
    y = np.asarray(y, dtype=float)
    ok = ~(np.isnan(x) | np.isnan(y))
    return x[ok], y[ok]


def ols(x: Sequence[float], y: Sequence[float]) -> Optional[Dict[str, Any]]:
    """Least squares y = intercept + slope·x over the pairs where both exist."""
    x, y = _paired(x, y)
    n = len(x)
    if n < 3 or float(np.var(x)) == 0.0:
        return None
    slope, intercept = np.polyfit(x, y, 1)
    if float(np.var(y)) == 0.0:
        r = 0.0
    else:
        r = float(np.corrcoef(x, y)[0, 1])
    return {
        "slope": _r(slope), "intercept": _r(intercept), "r": _r(r), "r2": _r(r * r), "n": int(n),
    }


def pearson(x: Sequence[float], y: Sequence[float], min_n: int = 3) -> Optional[float]:
    x, y = _paired(x, y)
    if len(x) < min_n or float(np.std(x)) == 0.0 or float(np.std(y)) == 0.0:
        return None
    return _r(np.corrcoef(x, y)[0, 1])


def error_metrics(y: Sequence[float], x: Sequence[float]) -> Optional[Dict[str, Any]]:
    """Errors of a sensor ``y`` against a reference ``x``."""
    x, y = _paired(x, y)
    if len(x) == 0:
        return None
    diff = y - x
    mean_ref = float(np.mean(x))
    rmse = float(np.sqrt(np.mean(diff ** 2)))
    return {
        "rmse": _r(rmse),
        "nrmse_pct": _r(100.0 * rmse / mean_ref) if mean_ref > 0 else None,
        "mae": _r(np.mean(np.abs(diff))),
        "bias": _r(np.mean(diff)),
        "relative_bias": _r(np.mean(diff) / mean_ref) if mean_ref > 0 else None,
        "mean_reference": _r(mean_ref),
        "n": int(len(x)),
    }


def accuracy(y: Sequence[float], x: Sequence[float]) -> Optional[Dict[str, Any]]:
    """Fit and errors of a sensor against a reference."""
    fit = ols(x, y)
    err = error_metrics(y, x)
    if fit is None and err is None:
        return None
    out: Dict[str, Any] = {"n": (err or fit)["n"]}
    for part in (fit, err):
        if part:
            out.update({k: v for k, v in part.items() if k != "n"})
    return out


def suggest_correction(fit: Optional[Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """The linear correction that maps raw readings onto the reference:
    corrected = (raw − a) / b. Only meaningful for a positive, well-fitted slope."""
    if not fit or fit.get("slope") is None or fit["slope"] <= 0.05:
        return None
    return {
        "a": fit["intercept"], "b": fit["slope"], "r2": fit.get("r2"), "n": fit.get("n"),
        "formula": "corrected = (raw - a) / b",
    }


def loo_median(values: np.ndarray) -> np.ndarray:
    """For each device and hour, the median of the OTHER devices' values,
    needing at least two others. (D, T) -> (D, T)."""
    D, T = values.shape
    out = np.full((D, T), np.nan)
    if D < 3:
        return out
    for t in range(T):
        col = values[:, t]
        ok = ~np.isnan(col)
        n = int(ok.sum())
        if n < 3:
            # a valid device needs two other valid ones; an invalid device needs two
            if n == 2:
                idx = np.where(ok)[0]
                out[~ok, t] = float(np.mean(col[idx]))
            continue
        order = np.argsort(np.where(ok, col, np.inf), kind="stable")
        sorted_vals = col[order[:n]]
        rank = np.empty(D, dtype=int)
        rank[order] = np.arange(D)
        # devices without a value: the median of all valid values
        out[~ok, t] = float(np.median(sorted_vals))
        m = n - 1
        k1, k2 = (m - 1) // 2, m // 2
        for i in np.where(ok)[0]:
            r = rank[i]
            a = sorted_vals[k1 if k1 < r else k1 + 1]
            b = sorted_vals[k2 if k2 < r else k2 + 1]
            out[i, t] = (a + b) / 2.0
    return out


def peer_metrics(y: Sequence[float], peers: Sequence[float], tol_abs: float = 5.0, tol_rel: float = 0.20) -> Optional[Dict[str, Any]]:
    """A device against the median of the other collocated devices."""
    m, y = _paired(peers, y)
    if len(m) < 3:
        return None
    fit = ols(m, y)
    diff = y - m
    mean_peer = float(np.mean(m))
    allowed = np.maximum(tol_abs, tol_rel * np.abs(m))
    return {
        "n": int(len(m)),
        "slope": fit["slope"] if fit else None,
        "intercept": fit["intercept"] if fit else None,
        "r2": fit["r2"] if fit else None,
        "mae": _r(np.mean(np.abs(diff))),
        "bias": _r(np.mean(diff)),
        "relative_bias": _r(np.mean(diff) / mean_peer) if mean_peer > 0 else None,
        "within_tolerance_rate": _r(np.mean(np.abs(diff) <= allowed)),
    }


def precision(values: np.ndarray, min_devices: int = 3, coverage: float = 0.75) -> Optional[Dict[str, Any]]:
    """Between-unit spread of collocated devices (EPA): the pooled standard
    deviation around each time point's mean, and its coefficient of variation.

    EPA asks for every unit at every time point; to keep large fleets usable
    a point counts when at least ``coverage`` of the devices (and at least
    ``min_devices``) report.
    """
    if values.ndim != 2 or values.shape[0] < min_devices:
        return None
    D = values.shape[0]
    need = max(min_devices, int(math.ceil(coverage * D)))
    ok = ~np.isnan(values)
    counts = ok.sum(axis=0)
    cols = np.where(counts >= need)[0]
    if len(cols) == 0:
        return None
    sub = values[:, cols]
    means = np.nanmean(sub, axis=0)
    dev2 = np.nansum((sub - means[None, :]) ** 2)
    # One degree of freedom is spent on each time point's mean.
    dof = float(counts[cols].sum() - len(cols))
    if dof <= 0:
        return None
    sd = math.sqrt(dev2 / dof)
    grand = float(np.mean(means))
    return {
        "sd": _r(sd),
        "cv_pct": _r(100.0 * sd / grand) if grand > 0 else None,
        "n_points": int(len(cols)),
        "n_devices": int(D),
        "devices_required": int(need),
        "mean_level": _r(grand),
    }


def pairwise_r(values: np.ndarray, device_ids: List[str], min_periods: int = 24, max_devices: int = 60) -> Dict[str, Any]:
    """Pearson r between every pair of devices (hourly)."""
    D = values.shape[0]
    if D > max_devices:
        return {"device_ids": [], "r": [], "n": [], "truncated": True}
    import pandas as pd

    frame = pd.DataFrame(values.T, columns=device_ids)
    corr = frame.corr(min_periods=min_periods)
    ok = (~np.isnan(values)).astype(int)
    overlap = ok @ ok.T
    r = [[_r(corr.iat[i, j], 3) if i != j else 1.0 for j in range(D)] for i in range(D)]
    return {"device_ids": list(device_ids), "r": r, "n": overlap.astype(int).tolist(), "truncated": False}


def lag_scan(y: Sequence[float], x: Sequence[float], lags: Sequence[int] = range(-3, 4), min_n: int = 24) -> Optional[Dict[str, Any]]:
    """Correlation of ``y`` against ``x`` shifted by each lag (hours).
    A positive best lag means ``y`` runs that many hours behind ``x``."""
    y = np.asarray(y, dtype=float)
    x = np.asarray(x, dtype=float)
    results: Dict[int, Optional[float]] = {}
    for k in lags:
        if k >= 0:
            a, b = y[k:], x[: len(x) - k]
        else:
            a, b = y[: len(y) + k], x[-k:]
        results[int(k)] = pearson(b, a, min_n=min_n)
    scored = {k: v for k, v in results.items() if v is not None}
    if not scored:
        return None
    best = max(scored, key=lambda k: (scored[k], -abs(k)))
    return {"r_by_lag": {str(k): v for k, v in results.items()}, "best_lag": best, "best_r": scored[best], "r_at_zero": results.get(0)}


def intra_sensor(s1: Sequence[float], s2: Sequence[float], tol_abs: float, tol_rel: float) -> Optional[Dict[str, Any]]:
    """Agreement between a device's own two sensors, using the diagnosis
    engine's agreement statistics so both report the same numbers."""
    records = [
        {"pm2_5_sensor1": float(a), "pm2_5_sensor2": float(b)}
        for a, b in zip(s1, s2)
        if a is not None and b is not None and not (math.isnan(a) or math.isnan(b))
    ]
    if len(records) < 3:
        return None
    pair = RedundantPair("sensor_1", "pm2_5_sensor1", "sensor_2", "pm2_5_sensor2", tol_abs, tol_rel)
    stats = agreement_stats(records, pair)
    if stats is None:
        return None
    return {
        "paired_count": stats["paired_count"],
        "correlation": stats["correlation"],
        "mean_abs_error": stats["mean_abs_error"],
        "p95_abs_error": stats["p95_abs_error"],
        "bias": stats["bias"],
        "relative_error": stats["relative_error"],
        "within_tolerance_rate": stats["within_tolerance_rate"],
    }
