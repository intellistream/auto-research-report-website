import sqlite3
from contextlib import closing

from research_workbench.restore import _remote_dispatch_changed


def test_restore_cannot_roll_back_remote_attempt_or_cancel_fact():
    with (
        closing(sqlite3.connect(":memory:")) as current,
        current,
        closing(sqlite3.connect(":memory:")) as backup,
        backup,
    ):
        for conn in [current, backup]:
            conn.executescript(
                "CREATE TABLE wb_research_deliveries(job_id TEXT,attempted INT,revision INT,cancelled INT); INSERT INTO wb_research_deliveries VALUES('id',1,2,0);"
            )
        assert not _remote_dispatch_changed(current, backup)
        current.execute("UPDATE wb_research_deliveries SET revision=3,cancelled=1")
        assert _remote_dispatch_changed(current, backup)


def test_restore_refuses_missing_execution_mapping_but_allows_empty_migration():
    with (
        closing(sqlite3.connect(":memory:")) as current,
        current,
        closing(sqlite3.connect(":memory:")) as backup,
        backup,
    ):
        current.execute("CREATE TABLE wb_research_deliveries(job_id TEXT,attempted INT)")
        assert not _remote_dispatch_changed(current, backup)
        current.execute("INSERT INTO wb_research_deliveries VALUES('new-id',1)")
        assert _remote_dispatch_changed(current, backup)
