"""Move in-lab batches into collocation sessions

Each live in-lab batch becomes a session owned by the AirQo organisation;
its device links become memberships. The batch tables stay until a later
cleanup. If the AirQo organisation isn't synced yet nothing is moved; run
``python -m app.scripts.migrate_inlab_batches`` once it is.

Revision ID: d6f2a8c1e947
Revises: c4d1e7a90b35
Create Date: 2026-11-30 13:00:00.000000

"""
from typing import Sequence, Union

from alembic import op


# revision identifiers, used by Alembic.
revision: str = 'd6f2a8c1e947'
down_revision: Union[str, None] = 'c4d1e7a90b35'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    from app.services.collocation.legacy import migrate_inlab_batches
    migrate_inlab_batches(op.get_bind())


def downgrade() -> None:
    # Memberships, snapshots and results go with their sessions (ON DELETE CASCADE).
    op.execute("DELETE FROM collocation_sessions WHERE source = 'inlab_batch'")
