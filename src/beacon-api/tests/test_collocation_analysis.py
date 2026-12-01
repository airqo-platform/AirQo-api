import math
import unittest
from datetime import date, datetime, timedelta, timezone

import numpy as np

from app.services.collocation import constants as C
from app.services.collocation import alignment as A
from app.services.collocation import evaluate as E
from app.services.collocation import explain as X
from app.services.collocation import screening as S
from app.services.collocation import stats as ST
from app.services.collocation.targets import TargetsError, merge_options, merge_targets

UTC = timezone.utc
OPTS = C.default_options()


def t(*args):
    return datetime(*args, tzinfo=UTC)


class TestTargets(unittest.TestCase):
    def test_defaults_and_nested_overrides(self):
        targets = merge_targets({"averaging": "1h", "reference": {"r2_min": 0.8}})
        self.assertEqual(targets["averaging"], "1h")
        self.assertEqual(targets["reference"]["r2_min"], 0.8)
        self.assertEqual(targets["reference"]["slope_min"], 0.65)
        self.assertEqual(C.DEFAULT_TARGETS["reference"]["r2_min"], 0.70)  # defaults untouched
        again = merge_targets({"warn_margin": 0.05}, base=targets)
        self.assertEqual(again["averaging"], "1h")
        self.assertEqual(merge_targets({"min_data": {"valid_days": 10}})["min_data"]["valid_days"], 10)

    def test_invalid_targets(self):
        bad = [
            {"nope": 1}, {"reference": 3}, {"reference": {"r2_min": "high"}}, {"reference": {"r2_min": 1.5}},
            {"reference": {"slope_min": 1.4}}, {"averaging": "2h"}, {"pollutant": "pm10"}, {"pollutant": ""},
            {"min_data": {"valid_days": 0}}, {"min_data": {"valid_days": 2.5}}, {"warn_margin": 0.9},
            {"reference": {"rmse_max": 0}}, {"precision": {"sd_max": -1}}, {"inter_device": {"relative_bias_max": 0}},
            {"intra_sensor": {"relative_error_max": 0}}, {"min_data": {"min_devices_for_precision": 1}},
            {"completeness_min_pct": float("nan")}, {"reference": {"intercept_abs_max": True}},
        ]
        for overrides in bad:
            with self.assertRaises(TargetsError, msg=str(overrides)):
                merge_targets(overrides)

    def test_options(self):
        self.assertFalse(merge_options({"exclude_engine_failing_days": False})["exclude_engine_failing_days"])
        for overrides in ({"value_min": 2000}, {"reference_value_min": 990}, {"sensor_split_abs": -1},
                          {"stuck_hours": 1}, {"exclude_engine_failing_days": "yes"}):
            with self.assertRaises(TargetsError, msg=str(overrides)):
                merge_options(overrides)


class TestScreening(unittest.TestCase):
    def test_dual_sensor_hours(self):
        self.assertEqual(S.screen_member_hour(10, 12, "dual", OPTS), (11.0, 0))
        value, flags = S.screen_member_hour(10, None, "dual", OPTS)
        self.assertEqual((value, flags), (10.0, C.S2_MISSING))
        value, flags = S.screen_member_hour(5000, 12, "dual", OPTS)
        self.assertEqual((value, flags), (12.0, C.S1_RANGE))
        value, flags = S.screen_member_hour(None, -3, "dual", OPTS)
        self.assertIsNone(value)
        self.assertTrue(flags & C.NO_VALUE and flags & C.S1_MISSING and flags & C.S2_RANGE)

    def test_split_needs_both_absolute_and_relative_gap(self):
        _, flags = S.screen_member_hour(10, 40, "dual", OPTS)       # gap 30, 120% of mean
        self.assertTrue(flags & C.SENSOR_SPLIT)
        _, flags = S.screen_member_hour(200, 230, "dual", OPTS)     # gap 30 but only 14% of mean
        self.assertFalse(flags & C.SENSOR_SPLIT)
        _, flags = S.screen_member_hour(1, 4, "dual", OPTS)         # 120% but only 3 µg/m³
        self.assertFalse(flags & C.SENSOR_SPLIT)
        self.assertFalse(S.is_valid(C.SENSOR_SPLIT, "member"))
        self.assertTrue(S.is_valid(C.S2_MISSING, "member"))

    def test_single_sensor_layout_ignores_sensor_two(self):
        self.assertEqual(S.screen_member_hour(15, None, "single", OPTS), (15.0, 0))
        value, flags = S.screen_member_hour("x", None, "single", OPTS)
        self.assertIsNone(value)
        self.assertEqual(flags, C.S1_MISSING | C.NO_VALUE)
        self.assertEqual(S.screen_member_hour(float("inf"), True, "dual", OPTS)[1] & C.NO_VALUE, C.NO_VALUE)

    def test_reference_hours(self):
        self.assertEqual(S.screen_reference_hour(20, "ok", OPTS), (20.0, 0))
        self.assertEqual(S.screen_reference_hour(20, None, OPTS), (20.0, 0))
        self.assertEqual(S.screen_reference_hour(20, "fault", OPTS)[1], C.REF_STATUS_FAULT)
        self.assertEqual(S.screen_reference_hour(20, "undecoded", OPTS)[1], C.REF_STATUS_UNDECODED)
        self.assertEqual(S.screen_reference_hour(999, "ok", OPTS)[1], C.REF_RANGE)
        self.assertEqual(S.screen_reference_hour(None, "ok", OPTS), (None, C.NO_VALUE))
        self.assertFalse(S.is_valid(C.REF_STATUS_FAULT, "reference"))
        self.assertIn("reference_fault", S.flag_names(C.REF_STATUS_FAULT | C.LOW_COUNT))

    def test_stuck_runs(self):
        values = [1, 2, 5, 5, 5.001, 5, 5, 5, 3, None, 3, 3]
        stuck = S.flag_stuck(values, run=6)
        self.assertEqual(stuck.tolist(), [False, False] + [True] * 6 + [False] * 4)
        self.assertFalse(S.flag_stuck([4, 4, None, 4, 4, 4], run=4).any())


class TestAlignment(unittest.TestCase):
    def test_window_counts_only_elapsed_and_synced_hours(self):
        self.assertIsNone(A.analysis_window(None, None, None, t(2026, 11, 30), None))
        waiting = A.analysis_window(t(2026, 11, 1, 8, 30), None, None, t(2026, 11, 30), None)
        self.assertTrue(waiting.waiting_for_data)
        self.assertEqual(waiting.hours, 0)

        w = A.analysis_window(t(2026, 11, 1, 8, 30), None, None, t(2026, 11, 2, 15, 20), t(2026, 11, 1, 21))
        self.assertEqual(w.start, t(2026, 11, 1, 9))
        self.assertEqual(w.horizon, t(2026, 11, 1, 22))   # the sync hasn't delivered later hours
        self.assertEqual(w.hours, 13)

        planned = A.analysis_window(t(2026, 11, 1), t(2026, 12, 31), None, t(2026, 11, 3, 12), t(2026, 11, 3, 11))
        self.assertEqual(planned.end, t(2026, 11, 3, 12))  # a future end date doesn't count future hours
        ended = A.analysis_window(t(2026, 11, 1), t(2026, 12, 31), t(2026, 11, 2), t(2026, 11, 30), t(2026, 11, 29))
        self.assertEqual(ended.end, t(2026, 11, 2))
        future = A.analysis_window(t(2026, 12, 5), None, None, t(2026, 11, 30), t(2026, 11, 29))
        self.assertEqual(future.hours, 0)

    def frame(self, **kw):
        window = A.Window(start=t(2026, 11, 1), end=t(2026, 11, 1, 10), horizon=t(2026, 11, 1, 10))
        windows = {
            "a": [(t(2026, 11, 1), None)],
            "b": [(t(2026, 11, 1, 2, 30), t(2026, 11, 1, 6))],   # joins after 02:30, leaves at 06:00
        }
        rows = [
            {"device_id": "a", "hour_start": t(2026, 11, 1, h), "role": "member", "s1": 10 + h, "s2": 11 + h,
             "value": 10.5 + h, "flags": 0, "valid": h != 4}
            for h in range(10)
        ]
        rows += [
            {"device_id": "b", "hour_start": t(2026, 11, 1, h), "role": "member", "s1": 9, "s2": 9, "value": 9,
             "flags": 0, "valid": True}
            for h in range(10)
        ]
        rows += [
            {"device_id": "bam", "hour_start": t(2026, 11, 1, h), "role": "reference", "value": 20 + h,
             "flags": C.REF_STATUS_FAULT if h == 3 else 0, "valid": h != 3}
            for h in range(10)
        ]
        rows.append({"device_id": "ghost", "hour_start": t(2026, 11, 1, 1), "role": "member", "value": 1})
        rows.append({"device_id": "a", "hour_start": t(2026, 11, 2, 1), "role": "member", "value": 1})
        return A.build_frame(window, windows, rows, **kw)

    def test_frame_respects_membership_and_validity(self):
        f = self.frame()
        self.assertEqual(f.device_ids, ["a", "b"])
        self.assertEqual(len(f.hours), 10)
        self.assertTrue(np.isnan(f.values[0, 4]))
        self.assertEqual(f.s1[0, 4], 14.0)            # raw values kept even when the hour is invalid
        self.assertEqual(f.in_window[1].tolist(), [False] * 3 + [True] * 3 + [False] * 4)
        self.assertTrue(np.isnan(f.values[1, 1]))     # outside its membership
        self.assertEqual(A.completeness(f, 0), {"elapsed_hours": 10, "valid_hours": 9, "excluded_hours": 0, "pct": 90.0})
        self.assertEqual(A.completeness(f, 1)["pct"], 100.0)
        self.assertIsNone(f.reference)

    def test_reference_offset_and_health(self):
        f = self.frame(reference_id="bam", reference_offset_hours=-1)
        # the row stamped 01:00 lands on 00:00; the row stamped 00:00 falls before the window
        self.assertEqual(f.reference[0], 21.0)
        self.assertTrue(np.isnan(f.reference[2]))   # the 03:00 fault row, shifted to 02:00
        self.assertFalse(f.reference_present[9])
        health = A.reference_completeness(f)
        self.assertEqual(health["valid_hours"], 8)
        self.assertEqual(health["status_fault_hours"], 1)
        self.assertEqual(A.reference_completeness(self.frame()), {})

    def test_exclusions_count_against_completeness(self):
        f = self.frame()
        mask = np.zeros(f.values.shape, dtype=bool)
        mask[0, :5] = True
        mask[1, 0] = True     # outside b's membership: ignored
        g = f.with_exclusions(mask)
        self.assertEqual(A.completeness(g, 0)["valid_hours"], 5)   # hours 5-9; hour 4 was already invalid
        self.assertEqual(A.completeness(g, 0)["excluded_hours"], 5)
        self.assertEqual(A.completeness(g, 1)["excluded_hours"], 0)
        self.assertEqual(int(np.isnan(f.values[0]).sum()), 1)   # the original is untouched

    def test_daily_means_need_three_quarters_of_the_day(self):
        start = t(2026, 11, 1)
        window = A.Window(start=start, end=start + timedelta(days=3), horizon=start + timedelta(days=3))
        rows = []
        for h in range(72):
            day = h // 24
            hour_of_day = h % 24
            if day == 1 and hour_of_day >= 17:       # day 2 has only 17 hours
                continue
            rows.append({"device_id": "a", "hour_start": start + timedelta(hours=h), "value": float(day + 1)})
            rows.append({"device_id": "r", "role": "reference", "hour_start": start + timedelta(hours=h), "value": 10.0})
        f = A.build_frame(window, {"a": [(start, None)]}, rows, reference_id="r")
        daily = A.daily_means(f, "UTC")
        self.assertEqual(daily.dates, [date(2026, 11, 1), date(2026, 11, 2), date(2026, 11, 3)])
        self.assertEqual(daily.values[0, 0], 1.0)
        self.assertTrue(np.isnan(daily.values[0, 1]))
        self.assertEqual(daily.values[0, 2], 3.0)
        self.assertEqual(daily.reference.tolist()[0], 10.0)

    def test_daily_means_use_local_days_across_dst(self):
        # London springs forward on 2026-03-29: that local day has 23 hours, so 18 are needed (ceil 17.25).
        start = t(2026, 3, 29, 0)                      # 00:00 UTC = 00:00 GMT
        window = A.Window(start=start, end=start + timedelta(hours=23), horizon=start + timedelta(hours=23))
        rows = [{"device_id": "a", "hour_start": start + timedelta(hours=h), "value": 5.0} for h in range(18)]
        f = A.build_frame(window, {"a": [(start, None)]}, rows)
        daily = A.daily_means(f, "Europe/London")
        self.assertEqual(daily.dates, [date(2026, 3, 29)])
        self.assertEqual(daily.values[0, 0], 5.0)
        self.assertIs(A.safe_zone("Not/AZone"), timezone.utc)
        self.assertIs(A.safe_zone(None), timezone.utc)


class TestStats(unittest.TestCase):
    def test_ols_recovers_a_known_line(self):
        rng = np.random.default_rng(7)
        x = rng.uniform(5, 80, 500)
        y = 1.2 * x + 3 + rng.normal(0, 0.5, 500)
        fit = ST.ols(x, y)
        self.assertAlmostEqual(fit["slope"], 1.2, delta=0.02)
        self.assertAlmostEqual(fit["intercept"], 3.0, delta=0.5)
        self.assertGreater(fit["r2"], 0.99)
        self.assertIsNone(ST.ols([1, 2], [1, 2]))
        self.assertIsNone(ST.ols([3, 3, 3], [1, 2, 3]))
        self.assertEqual(ST.ols([1, 2, 3], [5, 5, 5])["r2"], 0.0)
        corr = ST.suggest_correction(fit)
        self.assertAlmostEqual(corr["b"], fit["slope"])
        self.assertIsNone(ST.suggest_correction({"slope": -0.2, "intercept": 1}))
        self.assertIsNone(ST.suggest_correction(None))

    def test_error_metrics_by_hand(self):
        m = ST.error_metrics([12, 18, 33, np.nan], [10, 20, 30, 40])
        self.assertAlmostEqual(m["rmse"], math.sqrt(17 / 3), places=4)
        self.assertAlmostEqual(m["nrmse_pct"], 100 * math.sqrt(17 / 3) / 20, places=3)
        self.assertAlmostEqual(m["mae"], 7 / 3, places=4)
        self.assertAlmostEqual(m["bias"], 1.0, places=4)
        self.assertAlmostEqual(m["relative_bias"], 0.05, places=4)
        self.assertEqual(m["n"], 3)
        self.assertIsNone(ST.error_metrics([np.nan], [1]))
        self.assertIsNone(ST.error_metrics([1, 2], [-1, -1])["nrmse_pct"])
        acc = ST.accuracy([12, 18, 33], [10, 20, 30])
        self.assertIn("slope", acc)
        self.assertIn("rmse", acc)
        self.assertNotIn("slope", ST.accuracy([1], [1]))
        self.assertIsNone(ST.accuracy([], []))

    def test_loo_median_matches_brute_force(self):
        rng = np.random.default_rng(3)
        values = rng.uniform(0, 50, (6, 40))
        values[rng.random((6, 40)) < 0.25] = np.nan
        fast = ST.loo_median(values)
        for i in range(6):
            for j in range(40):
                others = [values[k, j] for k in range(6) if k != i and not np.isnan(values[k, j])]
                expected = float(np.median(others)) if len(others) >= 2 else np.nan
                if np.isnan(expected):
                    self.assertTrue(np.isnan(fast[i, j]), (i, j))
                else:
                    self.assertAlmostEqual(fast[i, j], expected, places=9, msg=(i, j))
        self.assertTrue(np.isnan(ST.loo_median(np.ones((2, 5)))).all())

    def test_peer_metrics(self):
        peers = np.array([10.0, 20, 30, 40, 50])
        p = ST.peer_metrics(peers * 1.5, peers)
        self.assertAlmostEqual(p["slope"], 1.5)
        self.assertAlmostEqual(p["relative_bias"], 0.5)
        self.assertEqual(p["within_tolerance_rate"], 0.2)   # only the 10 µg/m³ hour is within ±5
        self.assertIsNone(ST.peer_metrics([1, 2], [1, 2]))

    def test_precision_by_hand(self):
        values = np.array([[10.0, 20.0], [12.0, 20.0], [14.0, 23.0]])
        p = ST.precision(values)
        # 6 readings around 2 time-point means leave 4 degrees of freedom.
        self.assertAlmostEqual(p["sd"], math.sqrt(14 / 4), places=4)
        self.assertAlmostEqual(p["cv_pct"], 100 * math.sqrt(14 / 4) / 16.5, places=3)
        self.assertEqual(p["n_points"], 2)
        sparse = values.copy()
        sparse[0, 0] = np.nan
        self.assertEqual(ST.precision(sparse)["n_points"], 1)
        self.assertIsNone(ST.precision(values[:2]))
        self.assertIsNone(ST.precision(np.full((3, 4), np.nan)))

    def test_pairwise_and_lag(self):
        base = np.sin(np.linspace(0, 12, 200)) * 10 + 20
        values = np.vstack([base, base * 2, -base])
        pw = ST.pairwise_r(values, ["a", "b", "c"])
        self.assertEqual(pw["r"][0][1], 1.0)
        self.assertEqual(pw["r"][0][2], -1.0)
        self.assertEqual(pw["n"][0][0], 200)
        self.assertTrue(ST.pairwise_r(values, ["a", "b", "c"], max_devices=2)["truncated"])

        x = np.random.default_rng(1).normal(20, 5, 300)
        y = np.roll(x, 2)                 # y runs two hours behind x
        scan = ST.lag_scan(y, x)
        self.assertEqual(scan["best_lag"], 2)
        self.assertGreater(scan["best_r"], 0.99)
        self.assertIsNone(ST.lag_scan([1, 2, 3], [1, 2, 3]))
        self.assertIsNone(ST.pearson([1, 1, 1, 1], [1, 2, 3, 4]))

    def test_intra_sensor_uses_engine_stats(self):
        s1 = [10.0, 20, 30, 40, 50, np.nan]
        s2 = [11.0, 19, 32, 41, 49, 5]
        intra = ST.intra_sensor(s1, s2, 5.0, 0.2)
        self.assertEqual(intra["paired_count"], 5)
        self.assertGreater(intra["correlation"], 0.99)
        self.assertEqual(intra["within_tolerance_rate"], 1.0)
        self.assertIsNone(ST.intra_sensor([1.0, 2.0], [1.0, 2.0], 5, 0.2))


TARGETS = merge_targets()


def good_metrics(**over):
    m = {
        "completeness": {"elapsed_hours": 720, "valid_hours": 700, "pct": 97.2},
        "intra": {"paired_count": 700, "correlation": 0.97, "relative_error": 0.08, "within_tolerance_rate": 0.95},
        "peer": {"n": 700, "r2": 0.95, "relative_bias": 0.05},
        "reference": {"n": 30, "r2": 0.9, "slope": 1.05, "intercept": 1.2, "rmse": 3.0, "nrmse_pct": 12.0},
        "diagnosed_days": 30, "excluded_days": 0,
    }
    m.update(over)
    return m


CTX = {"layout": "dual", "same_location": True, "has_reference": True, "device_count": 5, "reference_reliable": True}


class TestEvaluateDevice(unittest.TestCase):
    def verdict(self, metrics=None, **ctx):
        return E.evaluate_device(metrics or good_metrics(), {**CTX, **ctx}, TARGETS)

    def test_pass(self):
        result = self.verdict()
        self.assertEqual(result["verdict"], C.PASS)
        groups = {r["group"] for r in result["reasons"]}
        self.assertEqual(groups, {"completeness", "intra_sensor", "inter_device", "reference"})

    def test_failures(self):
        cases = [
            {"completeness": {"elapsed_hours": 100, "valid_hours": 50, "pct": 50.0}},
            {"intra": {"paired_count": 700, "correlation": 0.4, "relative_error": 0.1, "within_tolerance_rate": 0.9}},
            {"peer": {"n": 700, "r2": 0.9, "relative_bias": -0.45}},
            {"reference": {"n": 30, "r2": 0.9, "slope": 1.6, "intercept": 0.0, "rmse": 3.0, "nrmse_pct": 10.0}},
            {"reference": {"n": 30, "r2": 0.9, "slope": 1.0, "intercept": -7.0, "rmse": 3.0, "nrmse_pct": 10.0}},
            {"reference": {"n": 30, "r2": 0.9, "slope": 1.0, "intercept": 0.0, "rmse": 9.0, "nrmse_pct": 40.0}},
        ]
        for over in cases:
            self.assertEqual(self.verdict(good_metrics(**over))["verdict"], C.FAIL, msg=str(over))

    def test_rmse_or_nrmse_is_enough(self):
        ref = {"n": 30, "r2": 0.9, "slope": 1.0, "intercept": 0.0, "rmse": 12.0, "nrmse_pct": 15.0}
        result = self.verdict(good_metrics(reference=ref))
        self.assertEqual(result["verdict"], C.PASS)
        error = next(r for r in result["reasons"] if r["code"] == "reference_error")
        self.assertIn("NRMSE", error["message"])

    def test_insufficient_data(self):
        self.assertEqual(self.verdict(good_metrics(completeness={"elapsed_hours": 0}))["verdict"], C.INSUFFICIENT)
        self.assertEqual(self.verdict(good_metrics(intra=None))["verdict"], C.INSUFFICIENT)
        self.assertEqual(self.verdict(good_metrics(peer={"n": 10}))["verdict"], C.INSUFFICIENT)
        self.assertEqual(self.verdict(good_metrics(reference={"n": 3}))["verdict"], C.INSUFFICIENT)

    def test_warnings(self):
        near = good_metrics(completeness={"elapsed_hours": 100, "valid_hours": 76, "pct": 76.0})
        self.assertEqual(self.verdict(near)["verdict"], C.WARN)
        edge_slope = good_metrics(reference={"n": 30, "r2": 0.9, "slope": 0.67, "intercept": 0, "rmse": 2, "nrmse_pct": 5})
        self.assertEqual(self.verdict(edge_slope)["verdict"], C.WARN)
        short = good_metrics(reference={"n": 10, "r2": 0.9, "slope": 1.0, "intercept": 0, "rmse": 2, "nrmse_pct": 5})
        result = self.verdict(short)
        self.assertEqual(result["verdict"], C.WARN)
        self.assertIn("provisional", [r["code"] for r in result["reasons"]])
        self.assertEqual(self.verdict(reference_reliable=False)["verdict"], C.WARN)
        excluded = self.verdict(good_metrics(excluded_days=10))
        self.assertEqual(excluded["verdict"], C.WARN)
        one_day = self.verdict(good_metrics(excluded_days=1))
        self.assertEqual(one_day["verdict"], C.PASS)
        self.assertIn("1 day set aside", one_day["reasons"][-1]["message"])

    def test_what_applies(self):
        single = self.verdict(good_metrics(intra=None), layout="single")
        self.assertNotIn("intra_sensor", {r["group"] for r in single["reasons"]})
        self.assertEqual(single["verdict"], C.PASS)
        few = self.verdict(device_count=2)
        self.assertNotIn("inter_device", {r["group"] for r in few["reasons"]})
        no_ref = self.verdict(has_reference=False)
        self.assertNotIn("reference", {r["group"] for r in no_ref["reasons"]})

    def test_reference_only_informs_when_devices_are_apart(self):
        bad_ref = good_metrics(reference={"n": 30, "r2": 0.2, "slope": 3.0, "intercept": 20, "rmse": 30, "nrmse_pct": 90})
        result = self.verdict(bad_ref, same_location=False)
        self.assertEqual(result["verdict"], C.PASS)
        ref_statuses = {r["status"] for r in result["reasons"] if r["group"] == "reference"}
        self.assertEqual(ref_statuses, {C.INFO})
        thin = self.verdict(good_metrics(reference=None), same_location=False)
        self.assertEqual(thin["verdict"], C.PASS)

    def test_reference_without_a_fit_is_insufficient_when_it_decides(self):
        flat = {"n": 30, "r2": None, "slope": None, "intercept": None, "rmse": 2.0, "nrmse_pct": 8.0}
        self.assertEqual(self.verdict(good_metrics(reference=flat))["verdict"], C.INSUFFICIENT)
        self.assertEqual(self.verdict(good_metrics(reference=flat), same_location=False)["verdict"], C.PASS)

    def test_missing_values_are_na(self):
        ref = {"n": 30, "r2": None, "slope": None, "intercept": None, "rmse": None, "nrmse_pct": None}
        result = self.verdict(good_metrics(reference=ref, peer={"n": 700, "r2": None, "relative_bias": None}))
        statuses = {r["code"]: r["status"] for r in result["reasons"]}
        self.assertEqual(statuses["reference_r2"], C.NA)
        self.assertEqual(statuses["reference_slope"], C.NA)
        self.assertEqual(statuses["reference_error"], C.NA)
        self.assertEqual(statuses["inter_device_bias"], C.NA)


class TestEvaluateSession(unittest.TestCase):
    PREC_OK = {"sd": 2.0, "cv_pct": 10.0, "n_points": 30}

    def session(self, verdicts, precision=PREC_OK, same_location=True, targets=TARGETS):
        return E.evaluate_session(verdicts, precision, {"same_location": same_location}, targets)

    def test_pass_and_warn(self):
        self.assertEqual(self.session([C.PASS] * 4)["verdict"], C.PASS)
        self.assertEqual(self.session([C.PASS] * 4 + [C.WARN])["verdict"], C.WARN)
        self.assertEqual(self.session([C.PASS] * 4 + [C.FAIL])["verdict"], C.WARN)       # 20% failed
        self.assertEqual(self.session([C.PASS] * 3 + [C.INSUFFICIENT])["verdict"], C.WARN)

    def test_fail(self):
        self.assertEqual(self.session([C.PASS] * 3 + [C.FAIL])["verdict"], C.FAIL)        # 25% failed
        result = self.session([C.PASS] * 4, precision={"sd": 9.0, "cv_pct": 45.0, "n_points": 30})
        self.assertEqual(result["verdict"], C.FAIL)
        self.assertEqual(result["precision_status"], C.FAIL)

    def test_precision_sd_or_cv(self):
        result = self.session([C.PASS] * 4, precision={"sd": 9.0, "cv_pct": 12.0, "n_points": 30})
        self.assertEqual(result["precision_status"], C.PASS)

    def test_insufficient(self):
        self.assertEqual(self.session([])["verdict"], C.INSUFFICIENT)
        self.assertEqual(self.session([C.INSUFFICIENT] * 3)["verdict"], C.INSUFFICIENT)
        self.assertEqual(self.session([C.PASS] * 4, precision={"sd": 1, "cv_pct": 1, "n_points": 2})["verdict"], C.INSUFFICIENT)
        self.assertEqual(self.session([C.PASS] * 4, precision=None)["verdict"], C.INSUFFICIENT)

    def test_precision_only_for_collocated_groups(self):
        result = self.session([C.PASS] * 4, precision=None, same_location=False)
        self.assertIsNone(result["precision_status"])
        self.assertEqual(result["verdict"], C.PASS)
        self.assertIsNone(self.session([C.PASS] * 2, precision=None)["precision_status"])
        hourly = merge_targets({"averaging": "1h"})
        self.assertEqual(self.session([C.PASS] * 4, precision={"sd": 1, "cv_pct": 1, "n_points": 30}, targets=hourly)["verdict"],
                         C.INSUFFICIENT)



class TestReasonsReadPlainly(unittest.TestCase):
    def reasons(self, **over):
        return {r["code"]: r for r in E.evaluate_device(good_metrics(**over), CTX, TARGETS)["reasons"]}

    def test_every_reason_has_a_title_short_and_message(self):
        for r in E.evaluate_device(good_metrics(), CTX, TARGETS)["reasons"]:
            for key in ("label", "title", "short", "message"):
                self.assertTrue(r.get(key), msg=f"{r['code']} has no {key}")

    def test_failures_say_what_they_mean(self):
        comp = self.reasons(completeness={"elapsed_hours": 215, "valid_hours": 142, "pct": 66.05})["completeness"]
        self.assertEqual(comp["title"], "Too little data")
        self.assertEqual(comp["short"], "66% of hours, needs 75%")
        self.assertIn("142 of 215 hours", comp["message"])
        self.assertIn("power or network outages", comp["message"])

        peer = self.reasons(peer={"n": 700, "r2": 0.0018, "relative_bias": -0.45})
        self.assertEqual(peer["inter_device_r2"]["title"], "Doesn't follow the other devices")
        self.assertEqual(peer["inter_device_r2"]["short"], "R² 0.002, needs 0.7")
        self.assertIn("isn't at the same place", peer["inter_device_r2"]["message"])
        self.assertEqual(peer["inter_device_bias"]["title"], "Reads lower than the other devices")
        self.assertTrue(peer["inter_device_bias"]["short"].startswith("−45%"))

        intra = self.reasons(intra={"paired_count": 700, "correlation": 0.41, "relative_error": 0.5,
                                    "within_tolerance_rate": 0.3})
        self.assertEqual(intra["intra_sensor_r"]["title"], "Its two sensors disagree")
        self.assertIn("only 0.41", intra["intra_sensor_r"]["message"])
        self.assertEqual(intra["intra_sensor_error"]["short"], "50% apart, at most 35%")

        ref = self.reasons(reference={"n": 30, "r2": 0.9, "slope": 1.6, "intercept": -7.0, "rmse": 9.0, "nrmse_pct": 40.0})
        self.assertEqual(ref["reference_slope"]["title"], "Over-reads as pollution rises")
        self.assertIn("rises by 16", ref["reference_slope"]["message"])
        self.assertEqual(ref["reference_intercept"]["title"], "Reads too low in clean air")
        self.assertEqual(ref["reference_error"]["title"], "Too far from the reference")

    def test_passes_and_warnings_are_named_plainly(self):
        self.assertEqual(self.reasons()["completeness"]["title"], "Data completeness")
        near = self.reasons(completeness={"elapsed_hours": 100, "valid_hours": 76, "pct": 76.0})["completeness"]
        self.assertEqual(near["status"], C.WARN)
        self.assertEqual(near["title"], "Data completeness close to the limit")

    def test_values_near_a_limit_keep_their_decimals(self):
        result = E.evaluate_session([C.FAIL] * 5, {"sd": 10.2399, "cv_pct": 30.0455, "n_points": 135},
                                    {"same_location": True}, merge_targets({"averaging": "1h"}))
        precision = {r["code"]: r for r in result["reasons"]}["precision"]
        self.assertEqual(precision["status"], C.FAIL)
        self.assertIn("CV 30.05%", precision["short"])
        self.assertIn("SD 10.2 µg/m³", precision["short"])
        comp = self.reasons(completeness={"elapsed_hours": 1000, "valid_hours": 749, "pct": 74.98})["completeness"]
        self.assertEqual(comp["short"], "74.98% of hours, needs 75%")

    def test_session_says_how_many_devices_failed(self):
        prec = {"sd": 2.0, "cv_pct": 26.6, "n_points": 30}
        failed = E.evaluate_session([C.FAIL] * 5, prec, {"same_location": True}, TARGETS)
        reasons = {r["code"]: r for r in failed["reasons"]}
        self.assertEqual(reasons["failed_devices"]["status"], C.FAIL)
        self.assertEqual(reasons["failed_devices"]["title"], "Too many devices failed")
        self.assertIn("5 of 5 devices failed", reasons["failed_devices"]["message"])
        self.assertEqual(reasons["precision"]["status"], C.PASS)
        some = E.evaluate_session([C.PASS] * 4 + [C.FAIL], prec, {"same_location": True}, TARGETS)
        self.assertEqual({r["code"]: r for r in some["reasons"]}["failed_devices"]["status"], C.WARN)


class TestExplain(unittest.TestCase):
    LAGOS = (6.62, 3.51)
    PORT_HARCOURT = (4.85, 7.01)

    def coords(self):
        return {
            "a": (*self.LAGOS, "s1", "Ikorodu"), "b": (*self.LAGOS, "s1", "Ikorodu"),
            "c": (*self.PORT_HARCOURT, "s2", "Rumuchita"),
        }

    def test_placement_finds_devices_far_apart(self):
        names = {"a": "dev_a", "b": "dev_b", "c": "dev_c"}
        place = X.placement(self.coords(), names, ["a", "b", "c", "d"])
        self.assertTrue(place["apart"])
        self.assertGreater(place["max_km"], 400)
        self.assertEqual([s["site_name"] for s in place["sites"]], ["Ikorodu", "Rumuchita"])
        self.assertEqual(place["sites"][0]["devices"], ["dev_a", "dev_b"])
        self.assertEqual(place["per_device"]["a"]["nearest_km"], 0)
        reason = X.placement_reason(place)
        self.assertEqual(reason["code"], "devices_apart")
        self.assertIn("Ikorodu (dev_a, dev_b)", reason["message"])
        self.assertIn("1 device has no registered site", reason["message"])

        reasons = [{"code": "inter_device_r2", "group": "inter_device", "status": C.FAIL, "message": "Low R²."}]
        X.note_placement(reasons, place["per_device"]["c"])
        self.assertIn("registered at Rumuchita", reasons[0]["message"])

    def test_placement_together_or_unknown(self):
        same = {"a": (*self.LAGOS, "s1", "Ikorodu"), "b": (*self.LAGOS, "s1", "Ikorodu")}
        self.assertFalse(X.placement(same, {}, ["a", "b"])["apart"])
        self.assertIsNone(X.placement({"a": same["a"]}, {}, ["a", "b"]))

    def test_why_groups_failures_by_cause(self):
        def device(i, r2, pct=90.0):
            m = good_metrics(peer={"n": 700, "r2": r2, "relative_bias": 0.05},
                             completeness={"elapsed_hours": 200, "valid_hours": int(pct * 2), "pct": pct})
            judged = E.evaluate_device(m, CTX, TARGETS)
            return {"device_id": f"d{i}", "device_name": f"dev_{i}", **judged}

        devices = [device(1, 0.21, 66.0), device(2, 0.09), device(3, 0.34, 55.0), device(4, 0.95)]
        session = E.evaluate_session([d["verdict"] for d in devices], {"sd": 2.0, "cv_pct": 20.0, "n_points": 30},
                                     {"same_location": True}, TARGETS)
        place = X.placement(self.coords(), {}, ["a", "b", "c"])
        why = X.why(session["verdict"], devices, session["reasons"], place)
        self.assertEqual(session["verdict"], C.FAIL)
        self.assertTrue(why["headline"].startswith("Failed because 3 of 4 devices failed their checks"))
        self.assertIn("Most common cause: doesn't follow the other devices (3 of 4 devices)", why["headline"])
        self.assertIn("up to", why["headline"])
        keys = [c["key"] for c in why["causes"]]
        self.assertEqual(keys, ["not_following_peers", "too_little_data"])
        peers = why["causes"][0]
        self.assertEqual([d["device_name"] for d in peers["devices"]], ["dev_1", "dev_2", "dev_3"])
        self.assertEqual(peers["devices"][0]["short"], "R² 0.21, needs 0.7")
        self.assertTrue(peers["meaning"] and peers["action"])
        self.assertEqual([r["code"] for r in why["session_reasons"]], ["failed_devices"])

    def test_why_for_passing_and_short_sessions(self):
        self.assertEqual(X.why(C.PASS, [], [], None)["headline"], "Passed: every device met its targets.")
        short = {"device_id": "d1", "device_name": "dev_1", "verdict": C.INSUFFICIENT,
                 "reasons": [{"code": "reference", "status": C.NA, "title": "Not enough time alongside the reference",
                              "short": "3 days, needs 7", "message": "m"}]}
        why = X.why(C.INSUFFICIENT, [short], [], None)
        self.assertIn("not enough time alongside the reference for 1 of 1 device", why["headline"])


if __name__ == "__main__":
    unittest.main()
