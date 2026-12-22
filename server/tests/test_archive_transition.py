"""Offline safety/ordering tests. The research-owned catalog is deliberately stubbed here."""

import json
import sqlite3
from contextlib import closing
from pathlib import Path
from types import SimpleNamespace

import pytest

from research_workbench import archive_transition as transition
from research_workbench.archive_contract import ARCHIVE_MIGRATION_PENDING, CATALOG_TABLES
from research_workbench.operations import file_sha256
from research_workbench.runtime import InstanceLock


@pytest.fixture
def source(tmp_path):
    root = tmp_path / "controlled-source"
    root.mkdir(mode=0o700)
    database = root / "workbench.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.executescript("""
        CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT);
        INSERT INTO wb_runtime_meta VALUES('origin','https://archive-controlled.example');
        CREATE TABLE wb_research_meta(version INTEGER NOT NULL);
        INSERT INTO wb_research_meta VALUES(2);
        CREATE TABLE wb_research_jobs(id TEXT PRIMARY KEY,status TEXT,report_json TEXT,html TEXT,pdf BLOB);
        INSERT INTO wb_research_jobs VALUES('fixed-id','complete','controlled-json','controlled-html',x'25504446');
        CREATE TABLE wb_research_deliveries(job_id TEXT PRIMARY KEY,finalized INT,cleaned INT,lease_token TEXT);
        INSERT INTO wb_research_deliveries VALUES('fixed-id',1,1,NULL);
        CREATE TABLE wb_research_tombstones(kind TEXT,object_id TEXT,owner_user_id TEXT,study_id TEXT,deleted_at REAL,reason TEXT);
        """)
        for name in [
            "wb_auth_schema",
            "wb_auth_members",
            "wb_auth_local_credentials",
            "wb_auth_sessions",
            "wb_auth_oauth",
            "wb_auth_invitations",
            "wb_auth_notices",
            "wb_auth_audit",
            "wb_research_studies",
            "wb_research_keys",
            "wb_research_usage",
            "wb_research_audit",
        ]:
            conn.execute(f"CREATE TABLE {name}(id TEXT)")
    database.chmod(0o600)
    journal = root / "deletions.jsonl"
    journal.write_text("")
    journal.chmod(0o600)
    transition._private_json(
        root / transition.REHEARSAL_MARKER,
        {"testOnly": True, "purpose": "archive-schema3-rehearsal"},
    )
    return root, journal


def stage(source, target, **extra):
    root, journal = source
    return transition.stage_archive(root, target, journal, source_commit="a" * 40, **extra)


def catalog_stub(monkeypatch, events):
    def initial(database, artifacts, **kwargs):
        assert (database.parent / ARCHIVE_MIGRATION_PENDING).exists()
        with closing(sqlite3.connect(database)) as conn, conn:
            assert (
                conn.execute("SELECT html FROM wb_research_jobs").fetchone()[0] == "controlled-html"
            )
            for table in CATALOG_TABLES:
                conn.execute(f"CREATE TABLE {table}(id TEXT)")
            conn.execute("UPDATE wb_research_meta SET version=3")
        artifacts.mkdir(mode=0o700)
        events.append("stage")

    def verify(database, artifacts, **kwargs):
        events.append("verify")
        return {"controlledStubOnly": True}

    def finish(database, artifacts, **kwargs):
        assert (database.parent / "archive-validation.json").exists()
        events.append("finalize")
        with closing(sqlite3.connect(database)) as conn, conn:
            conn.execute("UPDATE wb_research_jobs SET report_json=NULL,html=NULL,pdf=NULL")
        return {"controlledStubOnly": True}

    monkeypatch.setattr(transition, "_catalog_functions", lambda: (initial, verify, finish))


def validation(target, **extra):
    value = {
        "format": "workbench-archive-validation-v3",
        "candidateDirectory": str(target),
        "databaseSha256": file_sha256(target / "workbench.sqlite3"),
        "deletionJournalSha256": file_sha256(target / "revocations/research-deletions.jsonl"),
        "checks": dict.fromkeys(transition.REQUIRED_CHECKS, True),
        **extra,
    }
    transition._private_json(target / "archive-validation.json", value)
    return target / "archive-validation.json"


def test_dry_run_never_creates_candidate_or_backup(source, tmp_path):
    target = tmp_path / "dry"
    before = (source[0] / "workbench.sqlite3").read_bytes()
    assert stage(source, target)["dryRun"]
    assert not target.exists() and not target.with_name("dry.source-backup").exists()
    assert (source[0] / "workbench.sqlite3").read_bytes() == before


def test_rehearsal_cannot_be_used_against_an_unmarked_source(source, tmp_path):
    (source[0] / transition.REHEARSAL_MARKER).unlink()
    with pytest.raises((ValueError, FileNotFoundError)):
        stage(source, tmp_path / "refused", execute=True)
    assert not (tmp_path / "refused").exists()


@pytest.mark.parametrize(
    "change",
    ["UPDATE wb_research_jobs SET status='running'", "UPDATE wb_research_deliveries SET cleaned=0"],
)
def test_work_must_be_drained_before_any_candidate_write(source, tmp_path, change):
    with closing(sqlite3.connect(source[0] / "workbench.sqlite3")) as conn, conn:
        conn.execute(change)
    with pytest.raises(ValueError):
        stage(source, tmp_path / "active", execute=True)
    assert not (tmp_path / "active").exists()


def test_live_instance_lock_blocks_stage_even_for_a_controlled_copy(source, tmp_path, monkeypatch):
    catalog_stub(monkeypatch, [])
    with InstanceLock(source[0]), pytest.raises(RuntimeError):
        stage(source, tmp_path / "locked", execute=True)
    assert not (tmp_path / "locked").exists()


def test_backup_precedes_schema_and_validation_precedes_content_clear(
    source, tmp_path, monkeypatch
):
    events = []
    catalog_stub(monkeypatch, events)
    target = tmp_path / "candidate"
    result = stage(source, target, execute=True)
    assert Path(result["backupReceipt"]).is_file()
    assert result["legacyBigColumnsIntentionallyRetained"]
    assert (target / ARCHIVE_MIGRATION_PENDING).is_file()
    with closing(sqlite3.connect(target / "workbench.sqlite3")) as conn, conn:
        assert conn.execute("SELECT html FROM wb_research_jobs").fetchone()[0] == "controlled-html"
    evidence = validation(target)
    finished = transition.finalize_archive(target, evidence, execute=True)
    assert finished["readyForReviewedStartup"] and not finished["promotedToLive"]
    assert not (target / ARCHIVE_MIGRATION_PENDING).exists()
    assert events == ["stage", "verify", "verify", "finalize"]
    with closing(sqlite3.connect(source[0] / "workbench.sqlite3")) as conn, conn:
        assert conn.execute("SELECT html FROM wb_research_jobs").fetchone()[0] == "controlled-html"
        assert conn.execute("SELECT version FROM wb_research_meta").fetchone()[0] == 2


def test_incomplete_permission_evidence_never_clears_legacy_columns(source, tmp_path, monkeypatch):
    catalog_stub(monkeypatch, [])
    target = tmp_path / "unverified"
    stage(source, target, execute=True)
    evidence = validation(target, checks={"allOriginalFormatBytes": True})
    with pytest.raises(ValueError):
        transition.finalize_archive(target, evidence, execute=True)
    assert (target / ARCHIVE_MIGRATION_PENDING).exists()
    with closing(sqlite3.connect(target / "workbench.sqlite3")) as conn, conn:
        assert conn.execute("SELECT html FROM wb_research_jobs").fetchone()[0] == "controlled-html"


def test_journal_append_after_validation_blocks_finalization(source, tmp_path, monkeypatch):
    catalog_stub(monkeypatch, [])
    target = tmp_path / "stale"
    stage(source, target, execute=True)
    evidence = validation(target)
    source[1].write_text(
        json.dumps(
            {
                "kind": "report",
                "objectId": "fixed-id",
                "ownerUserId": "A",
                "studyId": "S",
                "at": 1,
                "reason": "deleted",
            }
        )
        + "\n"
    )
    with pytest.raises(ValueError):
        transition.finalize_archive(target, evidence, execute=True)
    assert (target / ARCHIVE_MIGRATION_PENDING).exists()


def test_real_mode_needs_current_stopped_and_masked_units_and_no_writer(
    source, tmp_path, monkeypatch
):
    root, journal = source
    state = transition._quiet_state(root, journal)
    evidence = tmp_path / "quiescence.json"
    transition._private_json(
        evidence,
        {
            "format": "workbench-quiescence-v1",
            "sourceDirectory": str(root),
            "sourceTablesHash": state["sourceTablesHash"],
            "deletionJournalSha256": state["deletionJournalSha256"],
            "businessWritesStopped": True,
            "maintenanceWritesStopped": True,
            "autoRestartPrevented": True,
            "verifiedAt": 100,
            "writerUnits": ["controlled-website.service"],
        },
    )
    monkeypatch.setattr(
        transition.subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(
            returncode=0, stdout="ActiveState=active\nMainPID=123\nUnitFileState=enabled\n"
        ),
    )
    with pytest.raises(ValueError):
        transition._preconditions(root, journal, state, "exclusive", evidence, lambda: 100)
    monkeypatch.setattr(
        transition.subprocess,
        "run",
        lambda *a, **k: SimpleNamespace(
            returncode=0, stdout="ActiveState=inactive\nMainPID=0\nUnitFileState=masked-runtime\n"
        ),
    )
    monkeypatch.setattr(transition, "_writer_pids", lambda _: [123])
    with pytest.raises(ValueError):
        transition._preconditions(root, journal, state, "exclusive", evidence, lambda: 100)
    monkeypatch.setattr(transition, "_writer_pids", lambda _: [])
    transition._preconditions(root, journal, state, "exclusive", evidence, lambda: 100)
    with pytest.raises(ValueError):
        transition._preconditions(root, journal, state, "exclusive", evidence, lambda: 1001)
