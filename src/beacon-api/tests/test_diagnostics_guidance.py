import unittest
from datetime import date

from app.schemas.diagnostics import FleetIssueResponse
from app.services.diagnostics.guidance import check_from_code, issue_action, issue_guidance, issue_impact


class TestIssueImpact(unittest.TestCase):
    def test_sensor_findings_concern_accuracy_unless_the_reading_never_arrived(self):
        self.assertEqual(issue_impact("SENSOR_DISAGREEMENT", "sensor"), "accuracy")
        self.assertEqual(issue_impact("METRIC_STUCK", "sensor"), "accuracy")
        self.assertEqual(issue_impact("METRIC_ABOVE_MAX", "Sensor"), "accuracy")
        self.assertEqual(issue_impact("METRIC_MISSING", "sensor"), "gaps")

    def test_power_and_connection_findings_concern_gaps(self):
        self.assertEqual(issue_impact("METRIC_BELOW_MIN", "battery"), "gaps")
        self.assertEqual(issue_impact("LOW_CHARGE_OUTAGE", "battery"), "gaps")
        self.assertEqual(issue_impact("DATA_GAPS", "connectivity"), "gaps")
        self.assertEqual(issue_impact("DEGRADING_TREND", "battery"), "gaps")

    def test_a_stuck_battery_reading_and_unknown_parts_are_other(self):
        self.assertEqual(issue_impact("METRIC_STUCK", "battery"), "other")
        self.assertEqual(issue_impact("METRIC_ABOVE_MAX", "cooling"), "other")
        self.assertEqual(issue_impact(None, None), "other")

    def test_paired_checks_concern_accuracy_on_any_part(self):
        self.assertEqual(issue_impact("SENSOR_ERROR_MARGIN", "probe"), "accuracy")


class TestIssueAction(unittest.TestCase):
    def test_specific_action_for_known_part_and_check(self):
        self.assertTrue(issue_action("METRIC_BELOW_MIN", "battery").startswith("Check the charging"))
        self.assertTrue(issue_action("metric_below_min", " Battery ").startswith("Check the charging"))
        self.assertIn("antenna", issue_action("METRIC_BELOW_MIN", "connectivity"))

    def test_check_wide_action_names_the_part(self):
        self.assertIn("the cooling unit's connection", issue_action("METRIC_STUCK", "cooling_unit"))
        self.assertEqual(
            issue_action("DEGRADING_TREND", "sensor"),
            "Getting worse over the last few days: plan a check of the sensor on the next visit.",
        )

    def test_general_action_never_fails(self):
        self.assertEqual(
            issue_action("SOMETHING_NEW", "unknown", "gps_module"),
            "Look at the gps module on the next visit and compare with the device's recent days.",
        )
        action, impact = issue_guidance(None, None)
        self.assertTrue(action)
        self.assertEqual(impact, "other")

    def test_check_from_code(self):
        self.assertEqual(check_from_code("METRIC_BELOW_MIN:device_battery.battery_voltage"), "METRIC_BELOW_MIN")
        self.assertEqual(check_from_code(None), "")


class TestIssueResponseCarriesGuidance(unittest.TestCase):
    def test_action_and_impact_are_serialised(self):
        issue = FleetIssueResponse(
            issue_code="SENSOR_DISAGREEMENT:pm_sensor1.pm2_5",
            check_type="SENSOR_DISAGREEMENT",
            component_name="pm_sensor1",
            title="Sensor 1 PM2.5 and Sensor 2 PM2.5 disagree",
            subsystem="sensor",
            severity="HIGH",
            is_new=True,
            streak_days=1,
            streak_start_date=date(2026, 11, 30),
            device_id="aq_1",
            diagnosis_date=date(2026, 11, 30),
        ).model_dump()
        self.assertEqual(issue["impact"], "accuracy")
        self.assertTrue(issue["action"].startswith("Clean both sensor inlets"))


if __name__ == "__main__":
    unittest.main()
