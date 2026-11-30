"""Fix the lowcost profile's PM metric keys and pair its PM sensors

The seeded lowcost profile gave its PM sensors the metric keys `pm2_5` and
`pm2_5_sensor_2`, but its telemetry mappings name those readings
`pm2_5_sensor1` and `pm2_5_sensor2`. The diagnosis engine skips metrics that no
telemetry field maps to, so neither sensor was range, stuck or missing checked,
and with no MEASURES_SAME_AS relationship the two sensors were never compared.

This renames the keys where the old seed keys are still present and the
profile maps the new ones, and adds the MEASURES_SAME_AS relationship between
the two PM sensor components when there is none.

Revision ID: b4e8d2a6c1f9
Revises: d6f2a8c1e947
Create Date: 2026-11-30 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op


# revision identifiers, used by Alembic.
revision: str = 'b4e8d2a6c1f9'
down_revision: Union[str, None] = 'd6f2a8c1e947'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

PROFILE_NAMES = "('lowcost', 'AirQo-v5-DualPM')"
PRIMARY = 'pm_sensor_primary'
SECONDARY = 'pm_sensor_secondary'
# (component, key from the old seed, key the profile's telemetry mappings use)
PM_METRIC_KEYS = [
    (PRIMARY, 'pm2_5', 'pm2_5_sensor1'),
    (SECONDARY, 'pm2_5_sensor_2', 'pm2_5_sensor2'),
]
PM_TOLERANCE = '{"tolerance": {"absolute": 5, "relative": 0.2}}'


def _maps(key: str) -> str:
    """SQL condition: some telemetry slot of profile `p` carries this key."""
    return f"""jsonb_path_exists(p.telemetry_mappings, '$.* ? (@ == "{key}" || @.key == "{key}")')"""


def _rename(component: str, old: str, new: str, extra: str = '') -> None:
    op.execute(
        f"""
        UPDATE metric_definitions m
        SET key = '{new}'
        FROM component_definitions c
        JOIN device_profiles p ON p.id = c.profile_id
        WHERE m.component_id = c.id
          AND p.name IN {PROFILE_NAMES}
          AND c.name = '{component}'
          AND m.key = '{old}'
          AND NOT EXISTS (
              SELECT 1 FROM metric_definitions o WHERE o.component_id = c.id AND o.key = '{new}'
          )
          {extra}
        """
    )


def upgrade() -> None:
    # Only where the new key is what the profile maps, so a hand-edited profile is left alone.
    for component, old, new in PM_METRIC_KEYS:
        _rename(component, old, new, extra=f"AND {_maps(new)} AND NOT {_maps(old)}")

    op.execute(
        f"""
        INSERT INTO component_relationships
            (id, profile_id, source_component_id, target_component_id, relationship_type, metadata)
        SELECT gen_random_uuid(), p.id, c1.id, c2.id, 'MEASURES_SAME_AS', '{PM_TOLERANCE}'::jsonb
        FROM device_profiles p
        JOIN component_definitions c1 ON c1.profile_id = p.id AND c1.name = '{PRIMARY}'
        JOIN component_definitions c2 ON c2.profile_id = p.id AND c2.name = '{SECONDARY}'
        WHERE p.name IN {PROFILE_NAMES}
          AND NOT EXISTS (
              SELECT 1 FROM component_relationships r
              WHERE upper(r.relationship_type) = 'MEASURES_SAME_AS'
                AND ((r.source_component_id = c1.id AND r.target_component_id = c2.id)
                  OR (r.source_component_id = c2.id AND r.target_component_id = c1.id))
          )
        """
    )


def downgrade() -> None:
    # Restores the old keys only; the relationship stays (it pairs nothing once the keys are unmapped again).
    for component, old, new in PM_METRIC_KEYS:
        _rename(component, new, old)
