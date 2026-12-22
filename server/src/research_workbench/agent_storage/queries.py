"""Short read transactions and bounded sets of SQLite bind parameters."""

from contextlib import contextmanager
from itertools import islice


def read_version(db):
    """Compare on the same handle, outside snapshots, including native restores."""
    version = []
    for sql in ("PRAGMA data_version", "PRAGMA schema_version"):
        cursor = db.execute(sql)
        try:
            cursor.row_factory = None
            version.append(cursor.fetchone()[0])
        finally:
            cursor.close()
    return tuple(version)


def read_stamp(db):
    """Only comparable on one live handle, never across requests or connections."""
    return db, db.total_changes, read_version(db)


@contextmanager
def read_snapshot(db):
    owned = not db.in_transaction
    if owned:
        db.execute("BEGIN DEFERRED")
    try:
        yield
    finally:
        if owned and db.in_transaction:
            db.execute("ROLLBACK")


def bind_groups(values, size=256):
    """Keep IN clauses within older SQLite variable limits, with no temp writes."""
    iterator = iter(values)
    while group := tuple(islice(iterator, size)):
        yield ",".join("?" for _ in group), group


def registered_sources(db, identities):
    """Return exact FK targets. Never turn a bare identity into an alias."""
    return {
        row[0]
        for slots, group in bind_groups(identities)
        for row in db.execute(
            f"SELECT source_key FROM kb_sources WHERE source_key IN ({slots})", group
        )
    }
