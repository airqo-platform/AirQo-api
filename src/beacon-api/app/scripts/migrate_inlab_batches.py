"""Move in-lab batches into collocation sessions.

The Alembic migration does this once at deploy time. Run this afterwards if
the AirQo organisation wasn't synced then, or to move batches created since:

    python -m app.scripts.migrate_inlab_batches
"""
import logging

from app.db.session import engine
from app.services.collocation.legacy import migrate_inlab_batches


def main() -> None:
    logging.basicConfig(level=logging.INFO)
    with engine.begin() as conn:
        summary = migrate_inlab_batches(conn)
    print(summary)


if __name__ == "__main__":  # pragma: no cover
    main()
