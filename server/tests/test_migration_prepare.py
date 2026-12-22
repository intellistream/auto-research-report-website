import json
import sqlite3
from contextlib import closing

import pytest

from research_workbench.migration import inspect, stage
from research_workbench.runtime import InstanceLock


def old_fixture(tmp_path):
    data = tmp_path / "source"
    data.mkdir(mode=0o700)
    with closing(sqlite3.connect(data / "workbench.sqlite3")) as conn, conn:
        conn.executescript("""
          CREATE TABLE wb_auth_members(user_id TEXT,secret_hash TEXT);
          INSERT INTO wb_auth_members VALUES('controlled-id','controlled-hash');
          CREATE TABLE wb_research_jobs(id TEXT,status TEXT,pdf BLOB);
          INSERT INTO wb_research_jobs VALUES('controlled-job','complete',x'25504446');
          CREATE TABLE wb_research_tombstones(kind TEXT,object_id TEXT,owner_user_id TEXT,study_id TEXT,deleted_at REAL,reason TEXT);
          CREATE TABLE wb_runtime_meta(key TEXT,value TEXT);
          INSERT INTO wb_runtime_meta VALUES('origin','https://controlled.example');
        """)
    journal = data / "deletions.jsonl"
    journal.write_text("")
    journal.chmod(0o600)
    return data, journal


def test_transition_default_dry_run_and_executed_snapshot_preserve_rows(tmp_path):
    data, journal = old_fixture(tmp_path)
    target = tmp_path / "stage"
    before = inspect(data)
    plan = stage(data, target, journal, source_commit="a" * 40)
    assert plan["dryRun"] and not target.exists()
    result = stage(data, target, journal, source_commit="a" * 40, execute=True)
    assert result["allExistingTableRowsPreserved"] and result["sessionsIntentionallyPreserved"]
    assert inspect(target)["tables"] == before["tables"]
    assert inspect(data)["tables"] == before["tables"]
    assert json.loads((target / "transition-receipt.json").read_text())["promotedToLive"] is False


def test_transition_refuses_live_lock_and_active_work(tmp_path):
    data, journal = old_fixture(tmp_path)
    with InstanceLock(data):
        with pytest.raises(RuntimeError):
            stage(data, tmp_path / "locked", journal, source_commit="a" * 40, execute=True)
    with closing(sqlite3.connect(data / "workbench.sqlite3")) as conn, conn:
        conn.execute("UPDATE wb_research_jobs SET status='running'")
    with pytest.raises(ValueError):
        stage(data, tmp_path / "active", journal, source_commit="a" * 40)
    assert not (tmp_path / "active").exists()
