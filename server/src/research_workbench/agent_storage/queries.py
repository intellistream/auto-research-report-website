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


# SQLite matches the two individual states against the same partial index
# when its predicate is written as an OR. This also covers single-state
# sweeps. Completion markers free capacity without rewriting usage history.
UNSETTLED = "(state='reserved' OR state='running')"
EXECUTING_FOR_OWNER = (
    f"FROM wb_agent_usage_ledger WHERE owner_user_id=? AND {UNSETTLED} "
    "AND NOT EXISTS (SELECT 1 FROM wb_runtime_meta x "
    "WHERE x.key='agent_execution_finished:'||wb_agent_usage_ledger.turn_id)"
)


def active_execution_count(db, owner):
    return db.execute("SELECT COUNT(*) " + EXECUTING_FOR_OWNER, (owner,)).fetchone()[0]


def admin_agent_metrics(db, now):
    """One scan. Probe completion markers only for unsettled executions."""
    cursor = db.execute(
        """SELECT COUNT(*) turn_count,
                  COALESCE(SUM(actual_tokens),0) actual_tokens,
                  COALESCE(SUM(actual_cost_nusd),0) actual_cost_nusd,
                  COUNT(*) FILTER (
                      WHERE state IN ('reserved','running') AND NOT EXISTS (
                          SELECT 1 FROM wb_runtime_meta x
                          WHERE x.key='agent_execution_finished:'||ledger.turn_id
                      )
                  ) active_executions,
                  COUNT(error_code) error_count,
                  (SELECT COUNT(*) FROM wb_agent_stream_leases WHERE lease_until>?) active_streams
           FROM wb_agent_usage_ledger ledger""",
        (now,),
    )
    return dict(zip((column[0] for column in cursor.description), cursor.fetchone(), strict=True))
