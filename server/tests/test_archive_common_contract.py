import os
import sqlite3
from contextlib import closing

import pytest

from research_workbench.archive_contract import (
    ARCHIVE_SCHEMA_VERSION,
    EXPECTED_WEBSITE_TABLES,
    ONLINE_REPORT_SECONDS,
    ArchiveMigrationRequired,
    artifact_operation_lock,
    private_artifact_root,
    require_archive_schema,
)


def test_missing_database_gate_never_creates_a_file(tmp_path):
    database = tmp_path / "missing.sqlite3"
    assert require_archive_schema(database) is None
    assert not database.exists()
    assert ONLINE_REPORT_SECONDS == 30 * 86400


def test_old_schema_rejected_before_any_mutation(tmp_path):
    database = tmp_path / "legacy.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("CREATE TABLE wb_research_meta(version INTEGER NOT NULL)")
        conn.execute("INSERT INTO wb_research_meta VALUES (2)")
    before = database.read_bytes()
    with pytest.raises(ArchiveMigrationRequired):
        require_archive_schema(database)
    assert database.read_bytes() == before
    assert not (tmp_path / "legacy.sqlite3-wal").exists()


def test_complete_schema_required_and_accepted_without_writes(tmp_path):
    database = tmp_path / "catalog.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("CREATE TABLE wb_research_meta(version INTEGER NOT NULL)")
        conn.execute("INSERT INTO wb_research_meta VALUES (?)", (ARCHIVE_SCHEMA_VERSION,))
    with pytest.raises(ArchiveMigrationRequired):
        require_archive_schema(database)
    with closing(sqlite3.connect(database)) as conn, conn:
        for name in EXPECTED_WEBSITE_TABLES - {"wb_research_meta"}:
            conn.execute(f"CREATE TABLE {name}(id TEXT)")
    before = database.read_bytes()
    assert require_archive_schema(database) == 3
    assert database.read_bytes() == before


def test_archive_paths_do_not_follow_links_or_world_readable_roots(tmp_path):
    root = private_artifact_root(tmp_path / "objects", create=True)
    linked = tmp_path / "linked"
    linked.symlink_to(root, target_is_directory=True)
    with pytest.raises(ValueError):
        private_artifact_root(linked)
    os.chmod(root, 0o755)
    with pytest.raises(ValueError):
        private_artifact_root(root)


def test_backup_lock_excludes_purge_then_releases(tmp_path):
    root = private_artifact_root(tmp_path / "objects", create=True)
    with artifact_operation_lock(root):
        with pytest.raises(BlockingIOError):
            with artifact_operation_lock(root, blocking=False):
                pytest.fail("a second file mutation acquired the backup lock")
    with artifact_operation_lock(root, blocking=False):
        pass


def test_symlink_lock_cannot_modify_its_target(tmp_path):
    root = private_artifact_root(tmp_path / "objects", create=True)
    target = tmp_path / "untouched"
    target.write_bytes(b"original")
    (root / ".artifact-operations.lock").symlink_to(target)
    with pytest.raises(OSError):
        with artifact_operation_lock(root):
            pytest.fail("a symbolic-link lock was accepted")
    assert target.read_bytes() == b"original"


def test_standalone_research_catalog_gate_and_complete_website_gate_are_distinct(tmp_path):
    database = tmp_path / "module.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("CREATE TABLE wb_research_meta(version INT)")
        conn.execute("INSERT INTO wb_research_meta VALUES(3)")
        for name in ("wb_research_reports", "wb_research_artifacts", "wb_artifact_operations"):
            conn.execute(f"CREATE TABLE {name}(id TEXT)")
    assert require_archive_schema(database) == 3
    with pytest.raises(ArchiveMigrationRequired):
        require_archive_schema(database, website=True)
