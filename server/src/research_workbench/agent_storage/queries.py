"""Short read transactions and bounded sets of SQLite bind parameters."""

from contextlib import contextmanager
from itertools import islice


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
