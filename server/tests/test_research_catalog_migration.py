"""Frozen schema2 program bytes, explicit offline candidate conversion and safeguards."""

import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

import pytest

from research_workbench.archive_contract import ARCHIVE_MIGRATION_PENDING, ArchiveMigrationRequired
from research_workbench.research import ResearchConfig, ResearchStore
from research_workbench.research.catalog_migration import (
    finalize_legacy_catalog,
    stage_legacy_catalog,
    verify_legacy_catalog,
)
from research_workbench.runtime import InstanceLock

FIXTURES = Path(__file__).parent / "fixtures"


def candidate(tmp_path):
    tmp_path.chmod(0o700)
    info = json.loads((FIXTURES / "archive_v2.json").read_text())
    sql = (FIXTURES / "archive_v2.sql").read_text()
    assert hashlib.sha256(sql.encode()).hexdigest() == info["sqlSha256"]
    database = tmp_path / "workbench.sqlite3"
    with closing(sqlite3.connect(database)) as c, c:
        c.executescript(sql)
        c.execute("PRAGMA user_version=37")
    database.chmod(0o600)
    journal = tmp_path / "deletions.jsonl"
    journal.write_bytes((FIXTURES / "archive_v2.deletions.jsonl").read_bytes())
    journal.chmod(0o600)
    return database, tmp_path / "report-artifacts", journal, info


def resolver(owner, *, connection):
    return SimpleNamespace(
        user_id=owner,
        status="active",
        is_admin=owner == "M",
        daily_generation_limit=50,
        active_job_limit=10,
    )


def test_schema2_is_unchanged_on_startup_refusal_and_requires_explicit_export(tmp_path):
    database, root, journal, info = candidate(tmp_path)
    before = database.read_bytes()
    with pytest.raises(ArchiveMigrationRequired):
        ResearchStore(
            database,
            member_resolver=resolver,
            config=ResearchConfig(artifact_root=root, deletion_journal=journal),
        )
    assert database.read_bytes() == before and not root.exists()
    staged = stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    assert staged["reports"] == 2 and staged["artifacts"] == 5 and staged["phase"] == "staged"
    assert (tmp_path / ARCHIVE_MIGRATION_PENDING).exists()
    assert (
        verify_legacy_catalog(database, root, deletion_journal=journal, now=info["now"]) == staged
    )
    # A second stage is a verification of the same IDs/files, never another export or execution.
    assert stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"]) == staged
    store = ResearchStore(
        database,
        member_resolver=resolver,
        clock=lambda: info["now"],
        config=ResearchConfig(artifact_root=root, deletion_journal=journal),
    )
    reports = store.admin_reports("M")["reports"]
    assert len(reports) == 2 and {r["reportArchived"] for r in reports} == {False, True}
    cold = info["ids"]["cold-retained"]
    online = info["ids"]["online"]
    with pytest.raises(Exception) as caught:
        store.open_artifact("A", cold["job"], "html", study_id=cold["study"])
    assert caught.value.code == "report_archived"
    for label in ("cold-retained", "online"):
        identity = info["ids"][label]["job"]
        for fmt, expected in info["artifacts"][label].items():
            stream, item = store.open_artifact("M", identity, fmt, admin=True)
            with stream:
                raw = stream.read()
            assert (
                len(raw) == expected["bytes"]
                and hashlib.sha256(raw).hexdigest() == expected["sha256"]
            )
    assert "pdf" not in store.admin_report("M", online["job"])["formats"]
    assert store.admin_record("M", info["ids"]["failed"]["job"])["status"] == "failed"
    assert (
        len(store.admin_records("M")["jobs"]) == 4
    )  # legacy-cleared question history stays within retention
    for label in ("deleted", "legacy-cleared"):
        identity = info["ids"][label]["job"]
        assert not (root / "objects" / identity).exists()
        with closing(sqlite3.connect(database)) as c, c:
            assert (
                c.execute(
                    "SELECT 1 FROM wb_research_reports WHERE report_id=?", (identity,)
                ).fetchone()
                is None
            )
    with closing(sqlite3.connect(database)) as c, c:
        assert (
            c.execute(
                "SELECT COUNT(*) FROM wb_research_jobs WHERE report_json IS NOT NULL"
            ).fetchone()[0]
            == 2
        )
        usage = c.execute("SELECT * FROM wb_research_usage ORDER BY job_id").fetchall()
        assert c.execute("PRAGMA user_version").fetchone()[0] == 37
    final = finalize_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    assert final["phase"] == "finalized"
    assert (
        finalize_legacy_catalog(database, root, deletion_journal=journal, now=info["now"]) == final
    )
    with closing(sqlite3.connect(database)) as c, c:
        assert (
            c.execute(
                "SELECT COUNT(*) FROM wb_research_jobs WHERE report_json IS NOT NULL OR html IS NOT NULL OR pdf IS NOT NULL"
            ).fetchone()[0]
            == 0
        )
        assert c.execute("SELECT * FROM wb_research_usage ORDER BY job_id").fetchall() == usage
    # Module does not remove the gate; public orchestrator must perform final auth/consistency checks.
    assert (tmp_path / ARCHIVE_MIGRATION_PENDING).exists()


def test_candidate_live_lock_inflight_unsafe_path_and_corrupt_file_refuse_before_finalization(
    tmp_path,
):
    database, root, journal, info = candidate(tmp_path)
    before = database.read_bytes()
    with InstanceLock(tmp_path), pytest.raises(RuntimeError):
        stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    assert database.read_bytes() == before and not root.exists()
    with closing(sqlite3.connect(database)) as c, c:
        c.execute(
            "UPDATE wb_research_jobs SET status='running' WHERE id=?",
            (info["ids"]["online"]["job"],),
        )
    with pytest.raises(ValueError, match="in-flight"):
        stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    assert not root.exists()
    with closing(sqlite3.connect(database)) as c, c:
        c.execute(
            "UPDATE wb_research_jobs SET status='complete' WHERE id=?",
            (info["ids"]["online"]["job"],),
        )
    with pytest.raises(ValueError, match="isolated"):
        stage_legacy_catalog(
            database,
            tmp_path.parent / "unsafe-other-root",
            deletion_journal=journal,
            now=info["now"],
        )
    stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    artifact = next(root.glob("objects/*/*/report.html"))
    artifact.write_bytes(b"controlled corruption")
    with pytest.raises(Exception):
        finalize_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    with closing(sqlite3.connect(database)) as c, c:
        assert (
            c.execute(
                "SELECT COUNT(*) FROM wb_research_jobs WHERE report_json IS NOT NULL"
            ).fetchone()[0]
            == 2
        )


def test_latest_authoritative_delete_wins_older_schema2_payload_without_recreating_it(tmp_path):
    database, root, journal, info = candidate(tmp_path)
    # The valid latest fact is created by the original schema2 program in its fixture,
    # then applied to an older backup with copied complete bytes for that same ID.
    deleted = info["ids"]["deleted"]
    online = info["ids"]["online"]
    with closing(sqlite3.connect(database)) as c, c:
        c.execute("DELETE FROM wb_research_tombstones WHERE object_id=?", (deleted["job"],))
        c.execute(
            "INSERT INTO wb_research_jobs SELECT ?,?,owner_user_id,1,'controlled deleted backup',days,fingerprint,model_json,retry_of,status,stage,stages_json,created_at,updated_at,finished_at,started_at,error_code,retryable,report_expires_at,report_json,html,pdf,report_version,synthesis_status,review_status FROM wb_research_jobs WHERE id=?",
            (deleted["job"], deleted["study"], online["job"]),
        )
    stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
    with closing(sqlite3.connect(database)) as c, c:
        assert (
            c.execute("SELECT 1 FROM wb_research_jobs WHERE id=?", (deleted["job"],)).fetchone()
            is None
        )
        assert (
            c.execute(
                "SELECT 1 FROM wb_research_reports WHERE report_id=?", (deleted["job"],)
            ).fetchone()
            is None
        )
    assert not (root / "objects" / deleted["job"]).exists()


def test_orchestrator_pending_marker_and_explicit_held_candidate_lock_are_preserved(tmp_path):
    database, root, journal, info = candidate(tmp_path)
    marker = tmp_path / ARCHIVE_MIGRATION_PENDING
    caller = {"sourceCommit": "4b7df1f0dcc52182d5b41397105dce050419192f"}
    marker.write_text(json.dumps(caller))
    marker.chmod(0o600)
    with InstanceLock(tmp_path) as held:
        with pytest.raises(RuntimeError):
            stage_legacy_catalog(database, root, deletion_journal=journal, now=info["now"])
        staged = stage_legacy_catalog(
            database, root, deletion_journal=journal, now=info["now"], candidate_lock=held
        )
        assert staged["reports"] == 2
        outer = json.loads(marker.read_text())
        assert (
            outer["sourceCommit"] == caller["sourceCommit"]
            and outer["researchCatalog"]["phase"] == "staged"
        )
        verify_legacy_catalog(
            database, root, deletion_journal=journal, now=info["now"], candidate_lock=held
        )
        final = finalize_legacy_catalog(
            database, root, deletion_journal=journal, now=info["now"], candidate_lock=held
        )
        assert (
            final["phase"] == "finalized"
            and json.loads(marker.read_text())["sourceCommit"] == caller["sourceCommit"]
        )
        with pytest.raises(RuntimeError):
            with InstanceLock(tmp_path):
                pass
    with pytest.raises(ValueError, match="held"):
        verify_legacy_catalog(
            database, root, deletion_journal=journal, now=info["now"], candidate_lock=held
        )
