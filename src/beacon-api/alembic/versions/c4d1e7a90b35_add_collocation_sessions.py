"""Add collocation sessions

An organisation collocates some of its devices for a period, optionally
beside reference monitors, and gets agreement, accuracy and a verdict per
device. Each session keeps its own hourly copy of the readings it is judged
on, because hourly readings are only kept 30 days. These tables replace the
in-lab batches, which a later migration moves into them.

Revision ID: c4d1e7a90b35
Revises: a7c3e9f1b2d4
Create Date: 2026-11-30 12:00:00.000000

"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa
from sqlalchemy.dialects import postgresql


# revision identifiers, used by Alembic.
revision: str = 'c4d1e7a90b35'
down_revision: Union[str, None] = 'a7c3e9f1b2d4'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _ts(name, **kw):
    return sa.Column(name, sa.DateTime(timezone=True), **kw)


def upgrade() -> None:
    op.create_table(
        'collocation_sessions',
        sa.Column('id', postgresql.UUID(as_uuid=True), server_default=sa.text('gen_random_uuid()'), nullable=False),
        sa.Column('owner_group_id', sa.String(length=100), nullable=False),
        sa.Column('owner_group_title', sa.String(length=255), nullable=True),
        sa.Column('name', sa.String(length=255), nullable=False),
        sa.Column('notes', sa.Text(), nullable=True),
        sa.Column('status', sa.String(length=20), server_default='draft', nullable=False),
        _ts('start_at', nullable=True),
        _ts('end_at', nullable=True),
        _ts('ended_at', nullable=True),
        sa.Column('same_location', sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column('location_site_id', sa.String(length=100), nullable=True),
        sa.Column('location_latitude', sa.Float(), nullable=True),
        sa.Column('location_longitude', sa.Float(), nullable=True),
        sa.Column('location_label', sa.String(length=255), nullable=True),
        sa.Column('timezone', sa.String(length=64), server_default='UTC', nullable=False),
        sa.Column('targets', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column('options', postgresql.JSONB(astext_type=sa.Text()), server_default=sa.text("'{}'::jsonb"), nullable=False),
        sa.Column('source', sa.String(length=20), server_default='session', nullable=False),
        sa.Column('legacy_batch_id', postgresql.UUID(as_uuid=True), nullable=True),
        sa.Column('created_by', sa.String(length=100), nullable=True),
        sa.Column('created_by_name', sa.String(length=255), nullable=True),
        sa.Column('updated_by', sa.String(length=100), nullable=True),
        _ts('snapshot_through', nullable=True),
        _ts('last_computed_at', nullable=True),
        sa.Column('compute_state', sa.String(length=20), server_default='idle', nullable=False),
        sa.Column('compute_error', sa.Text(), nullable=True),
        _ts('refresh_expires_at', nullable=True),
        sa.Column('is_deleted', sa.Boolean(), server_default=sa.false(), nullable=False),
        _ts('deleted_at', nullable=True),
        _ts('created_at', server_default=sa.text('now()'), nullable=True),
        _ts('updated_at', server_default=sa.text('now()'), nullable=True),
        sa.CheckConstraint(
            "status IN ('draft', 'running', 'completed', 'cancelled')",
            name='ck_collocation_session_status',
        ),
        sa.ForeignKeyConstraint(['location_site_id'], ['sync_site.site_id'], ondelete='SET NULL'),
        sa.PrimaryKeyConstraint('id'),
        sa.UniqueConstraint('legacy_batch_id'),
    )
    op.create_index('ix_collocation_sessions_owner_group_id', 'collocation_sessions', ['owner_group_id'])
    op.create_index('ix_collocation_session_owner_status', 'collocation_sessions', ['owner_group_id', 'status'])
    op.create_index(
        'uq_collocation_session_owner_name', 'collocation_sessions',
        ['owner_group_id', sa.text('lower(name)')],
        unique=True, postgresql_where=sa.text('is_deleted = false'),
    )

    op.create_table(
        'collocation_session_devices',
        sa.Column('id', postgresql.UUID(as_uuid=True), server_default=sa.text('gen_random_uuid()'), nullable=False),
        sa.Column('session_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('device_id', sa.String(length=100), nullable=False),
        sa.Column('device_name', sa.String(length=255), nullable=True),
        sa.Column('category', sa.String(length=50), nullable=True),
        sa.Column('network_id', sa.String(length=100), nullable=True),
        sa.Column('firmware_version', sa.String(length=100), nullable=True),
        sa.Column('sensor_layout', sa.String(length=10), server_default='dual', nullable=False),
        _ts('joined_at', nullable=False),
        _ts('left_at', nullable=True),
        sa.Column('is_running', sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column('added_by', sa.String(length=100), nullable=True),
        sa.Column('removed_by', sa.String(length=100), nullable=True),
        sa.Column('remove_reason', sa.String(length=255), nullable=True),
        _ts('created_at', server_default=sa.text('now()'), nullable=True),
        sa.ForeignKeyConstraint(['session_id'], ['collocation_sessions.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['device_id'], ['sync_device.device_id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('id'),
    )
    op.create_index('ix_collocation_session_devices_session_id', 'collocation_session_devices', ['session_id'])
    op.create_index('ix_collocation_session_devices_device_id', 'collocation_session_devices', ['device_id'])
    op.create_index(
        'uq_collocation_device_running', 'collocation_session_devices', ['device_id'],
        unique=True, postgresql_where=sa.text('is_running = true'),
    )
    op.create_index(
        'uq_collocation_session_device_open', 'collocation_session_devices', ['session_id', 'device_id'],
        unique=True, postgresql_where=sa.text('left_at IS NULL'),
    )

    op.create_table(
        'collocation_session_references',
        sa.Column('session_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('device_id', sa.String(length=100), nullable=False),
        sa.Column('device_name', sa.String(length=255), nullable=True),
        sa.Column('network_id', sa.String(length=100), nullable=True),
        sa.Column('is_primary', sa.Boolean(), server_default=sa.false(), nullable=False),
        sa.Column('access', sa.String(length=10), server_default='public', nullable=False),
        sa.Column('distance_m', sa.Float(), nullable=True),
        sa.Column('time_offset_hours', sa.SmallInteger(), server_default='0', nullable=False),
        _ts('added_at', server_default=sa.text('now()'), nullable=True),
        sa.ForeignKeyConstraint(['session_id'], ['collocation_sessions.id'], ondelete='CASCADE'),
        sa.ForeignKeyConstraint(['device_id'], ['sync_device.device_id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('session_id', 'device_id'),
    )
    op.create_index(
        'uq_collocation_reference_primary', 'collocation_session_references', ['session_id'],
        unique=True, postgresql_where=sa.text('is_primary = true'),
    )

    op.create_table(
        'collocation_hourly',
        sa.Column('session_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('device_id', sa.String(length=100), nullable=False),
        _ts('hour_start', nullable=False),
        sa.Column('role', sa.String(length=10), server_default='member', nullable=False),
        sa.Column('s1', sa.Float(), nullable=True),
        sa.Column('s2', sa.Float(), nullable=True),
        sa.Column('value', sa.Float(), nullable=True),
        sa.Column('record_count', sa.Integer(), nullable=True),
        sa.Column('humidity', sa.Float(), nullable=True),
        sa.Column('temperature', sa.Float(), nullable=True),
        sa.Column('ref_status', sa.Integer(), nullable=True),
        sa.Column('flags', sa.Integer(), server_default='0', nullable=False),
        sa.Column('valid', sa.Boolean(), server_default=sa.true(), nullable=False),
        sa.Column('source', sa.String(length=10), server_default='hourly', nullable=False),
        _ts('captured_at', server_default=sa.text('now()'), nullable=True),
        sa.ForeignKeyConstraint(['session_id'], ['collocation_sessions.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('session_id', 'device_id', 'hour_start'),
    )
    op.create_index('ix_collocation_hourly_session_hour', 'collocation_hourly', ['session_id', 'hour_start'])

    op.create_table(
        'collocation_session_results',
        sa.Column('session_id', postgresql.UUID(as_uuid=True), nullable=False),
        _ts('computed_at', nullable=False),
        sa.Column('engine_version', sa.String(length=30), nullable=False),
        sa.Column('is_final', sa.Boolean(), server_default=sa.false(), nullable=False),
        _ts('window_start', nullable=True),
        _ts('window_end', nullable=True),
        _ts('data_horizon', nullable=True),
        sa.Column('targets', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('verdict', sa.String(length=20), nullable=True),
        sa.Column('summary', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('pairwise', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('findings', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('data_notes', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.ForeignKeyConstraint(['session_id'], ['collocation_sessions.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('session_id'),
    )

    op.create_table(
        'collocation_device_results',
        sa.Column('session_id', postgresql.UUID(as_uuid=True), nullable=False),
        sa.Column('device_id', sa.String(length=100), nullable=False),
        sa.Column('role', sa.String(length=10), server_default='member', nullable=False),
        sa.Column('verdict', sa.String(length=20), nullable=True),
        sa.Column('reasons', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('metrics', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('diagnosis', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        sa.Column('findings', postgresql.JSONB(astext_type=sa.Text()), nullable=True),
        _ts('computed_at', nullable=True),
        sa.ForeignKeyConstraint(['session_id'], ['collocation_sessions.id'], ondelete='CASCADE'),
        sa.PrimaryKeyConstraint('session_id', 'device_id'),
    )


def downgrade() -> None:
    op.drop_table('collocation_device_results')
    op.drop_table('collocation_session_results')
    op.drop_index('ix_collocation_hourly_session_hour', table_name='collocation_hourly')
    op.drop_table('collocation_hourly')
    op.drop_index('uq_collocation_reference_primary', table_name='collocation_session_references')
    op.drop_table('collocation_session_references')
    op.drop_index('uq_collocation_session_device_open', table_name='collocation_session_devices')
    op.drop_index('uq_collocation_device_running', table_name='collocation_session_devices')
    op.drop_index('ix_collocation_session_devices_device_id', table_name='collocation_session_devices')
    op.drop_index('ix_collocation_session_devices_session_id', table_name='collocation_session_devices')
    op.drop_table('collocation_session_devices')
    op.drop_index('uq_collocation_session_owner_name', table_name='collocation_sessions')
    op.drop_index('ix_collocation_session_owner_status', table_name='collocation_sessions')
    op.drop_index('ix_collocation_sessions_owner_group_id', table_name='collocation_sessions')
    op.drop_table('collocation_sessions')
