"""Add scheduled_job_run so only one replica runs each night's sync

Revision ID: 3094e7abbb71
Revises: d6f2a8c1e947
Create Date: 2026-12-14 10:00:00.000000

"""
from typing import Sequence, Union

import sqlalchemy as sa
from alembic import op


# revision identifiers, used by Alembic.
revision: str = '3094e7abbb71'
down_revision: Union[str, None] = 'd6f2a8c1e947'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    op.create_table(
        'scheduled_job_run',
        sa.Column('job_name', sa.String(length=64), nullable=False),
        sa.Column('run_key', sa.String(length=32), nullable=False),
        sa.Column('claimed_by', sa.String(length=255), nullable=True),
        sa.Column('claimed_at', sa.DateTime(timezone=True), server_default=sa.text('now()'), nullable=False),
        sa.PrimaryKeyConstraint('job_name', 'run_key'),
    )


def downgrade() -> None:
    op.drop_table('scheduled_job_run')
