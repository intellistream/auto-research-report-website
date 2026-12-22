"""Real SQLite/files/locks; research purge is isolated in these common-layer unit checks."""

import hashlib
import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from research_workbench import archive_backup as backup
from research_workbench.archive_contract import ARTIFACT_DIRECTORY, artifact_operation_lock
from research_workbench.operations import consistent_backup, file_sha256


@pytest.fixture
def state(tmp_path, monkeypatch):
    root = tmp_path / "current"
    root.mkdir(mode=0o700)
    artifacts = root / ARTIFACT_DIRECTORY
    artifacts.mkdir(mode=0o700)
    revocations = root / "revocations"
    revocations.mkdir(mode=0o700)
    journal = revocations / "research-deletions.jsonl"
    journal.write_text("")
    journal.chmod(0o600)
    database = root / "workbench.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.executescript("""
        CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT);
        INSERT INTO wb_runtime_meta VALUES('origin','https://controlled-backup.example');
        CREATE TABLE wb_research_meta(version INTEGER NOT NULL);
        INSERT INTO wb_research_meta VALUES(3);
        CREATE TABLE wb_research_reports(report_id TEXT PRIMARY KEY,delete_requested_at REAL,content_state TEXT);
        CREATE TABLE wb_research_artifacts(report_id TEXT,format TEXT,storage_key TEXT,byte_length INT,sha256 TEXT,artifact_version INT,content_type TEXT,state TEXT,PRIMARY KEY(report_id,format));
        CREATE TABLE wb_artifact_operations(operation_id TEXT,kind TEXT,state TEXT);
        CREATE TABLE wb_research_tombstones(kind TEXT,object_id TEXT,owner_user_id TEXT,study_id TEXT,deleted_at REAL,reason TEXT);
        CREATE TABLE wb_research_jobs(id TEXT PRIMARY KEY,query TEXT);
        INSERT INTO wb_research_jobs VALUES('original-job','controlled-original-question');
        CREATE TABLE wb_research_usage(job_id TEXT,charged INT,refunded INT);
        INSERT INTO wb_research_usage VALUES('original-job',1,0);
        CREATE TABLE wb_research_keys(key_hash TEXT,target_id TEXT);
        INSERT INTO wb_research_keys VALUES('original-key','original-job');
        CREATE TABLE wb_research_deliveries(job_id TEXT,execution_id TEXT,remote_revision INT);
        INSERT INTO wb_research_deliveries VALUES('original-job','fixed-execution',8);
        CREATE TABLE wb_auth_schema(version INT);
        INSERT INTO wb_auth_schema VALUES(2);
        CREATE TABLE wb_auth_local_credentials(user_id TEXT,password_hash TEXT);
        CREATE TABLE wb_auth_audit(id TEXT);
        CREATE TABLE wb_research_studies(id TEXT);
        CREATE TABLE wb_research_audit(id TEXT);
        CREATE TABLE wb_auth_members(user_id TEXT,status TEXT);
        INSERT INTO wb_auth_members VALUES('controlled-owner','active');
        CREATE TABLE wb_auth_sessions(token_hash TEXT);
        INSERT INTO wb_auth_sessions VALUES('controlled-session-hash');
        CREATE TABLE wb_auth_oauth(id TEXT);
        CREATE TABLE wb_auth_invitations(id TEXT);
        CREATE TABLE wb_auth_notices(id TEXT);
        """)
    database.chmod(0o600)
    monkeypatch.setattr(backup, "_apply_latest_deletions", lambda *a, **k: None)
    return root, artifacts, database, journal


def add_report(state, number=1):
    root, artifacts, database, journal = state
    report_id = f"00000000-0000-0000-0000-{number:012d}"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.execute("INSERT INTO wb_research_reports VALUES(?,NULL,'ready')", (report_id,))
        for fmt, raw in [
            ("html", b"<h1>controlled immutable HTML</h1>"),
            ("json", b'{"version":"controlled"}'),
            ("pdf", b"%PDF-controlled"),
        ]:
            key = f"objects/{report_id}/{'a' * 64}/report.{fmt}"
            file = artifacts / key
            file.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            file.write_bytes(raw)
            file.chmod(0o600)
            conn.execute(
                "INSERT INTO wb_research_artifacts VALUES(?,?,?,?,?,1,?,'ready')",
                (
                    report_id,
                    fmt,
                    key,
                    len(raw),
                    hashlib.sha256(raw).hexdigest(),
                    {"html": "text/html", "json": "application/json", "pdf": "application/pdf"}[
                        fmt
                    ],
                ),
            )
    return report_id


def saved(state, tmp_path):
    return backup.backup_archive(
        state[0], tmp_path / "backups", source_commit="a" * 40, execute=True
    )


def test_archive_backup_copies_all_formats_and_verifies_complete_manifest(state, tmp_path):
    add_report(state)
    before = file_sha256(state[2])
    result = saved(state, tmp_path)
    path, receipt, database, root = backup._verified_backup(result["receipt"])
    assert result["files"] == 3 and len(receipt["artifacts"]) == 3
    for item in receipt["artifacts"]:
        assert file_sha256(root / item["key"]) == item["sha256"]
    assert file_sha256(state[2]) == before
    assert not (path.parent / "backup-pending.json").exists()
    with pytest.raises(ValueError):
        consistent_backup(
            state[2],
            tmp_path / "sqlite-only",
            role="workbench",
            source_commit="a" * 40,
            execute=True,
        )


def test_dry_run_creates_no_backup_files(state, tmp_path):
    add_report(state)
    assert backup.backup_archive(state[0], tmp_path / "unused", source_commit="a" * 40)["dryRun"]
    assert not (tmp_path / "unused").exists()


def test_corrupt_format_leaves_pending_copy_and_never_a_success_receipt(state, tmp_path):
    add_report(state)
    file = next(state[1].rglob("report.html"))
    file.write_bytes(b"bad bytes")
    with pytest.raises(ValueError):
        saved(state, tmp_path)
    assert not list((tmp_path / "backups").rglob(backup.BACKUP_RECEIPT))
    assert list((tmp_path / "backups").rglob("backup-pending.json"))


def test_file_copy_failure_does_not_change_source_or_declare_success(state, tmp_path, monkeypatch):
    add_report(state)
    before = file_sha256(state[2])
    monkeypatch.setattr(
        backup,
        "_copy_format",
        lambda *a, **k: (_ for _ in ()).throw(OSError("controlled disk fault")),
    )
    with pytest.raises(OSError):
        saved(state, tmp_path)
    assert file_sha256(state[2]) == before
    assert not list((tmp_path / "backups").rglob(backup.BACKUP_RECEIPT))


def test_backup_holds_same_lock_as_physical_purge(state, tmp_path, monkeypatch):
    add_report(state)
    original = backup._copy_format
    attempts = []

    def checked(*args):
        with pytest.raises(BlockingIOError):
            with artifact_operation_lock(state[1], blocking=False):
                pytest.fail("purge acquired the source file lock while backup fixed references")
        attempts.append(True)
        return original(*args)

    monkeypatch.setattr(backup, "_copy_format", checked)
    saved(state, tmp_path)
    assert len(attempts) == 3
    with artifact_operation_lock(state[1], blocking=False):
        pass


def test_restore_keeps_newer_jobs_keys_ledger_and_files_and_revokes_old_sessions(state, tmp_path):
    original_id = add_report(state)
    result = saved(state, tmp_path)
    add_report(state, 2)
    with closing(sqlite3.connect(state[2])) as conn, conn:
        conn.execute("INSERT INTO wb_research_jobs VALUES('new-job','controlled-new-question')")
        conn.execute("INSERT INTO wb_research_usage VALUES('new-job',1,0)")
        conn.execute("INSERT INTO wb_research_keys VALUES('new-key','new-job')")
        conn.execute("INSERT INTO wb_research_deliveries VALUES('new-job','new-fixed-execution',3)")
    missing = next((state[1] / "objects" / original_id).rglob("report.html"))
    missing.unlink()
    target = tmp_path / "restored"
    restored = backup.restore_archive(result["receipt"], state[2], state[3], target, execute=True)
    assert restored["filesRecoveredFromBackup"] == 1 and restored["newerFilesKept"] == 5
    assert restored["generationStillBlocked"]
    assert (target / backup.RECOVERY_GENERATION_BLOCK).exists()
    with closing(sqlite3.connect(target / "workbench.sqlite3")) as conn, conn:
        assert conn.execute("SELECT COUNT(*) FROM wb_research_jobs").fetchone()[0] == 2
        assert conn.execute("SELECT COUNT(*) FROM wb_research_usage").fetchone()[0] == 2
        assert conn.execute("SELECT COUNT(*) FROM wb_research_keys").fetchone()[0] == 2
        assert (
            conn.execute(
                "SELECT remote_revision FROM wb_research_deliveries WHERE job_id='new-job'"
            ).fetchone()[0]
            == 3
        )
        assert conn.execute("SELECT COUNT(*) FROM wb_auth_sessions").fetchone()[0] == 0
    with closing(sqlite3.connect(state[2])) as conn, conn:
        assert conn.execute("SELECT COUNT(*) FROM wb_auth_sessions").fetchone()[0] == 1


def test_old_backup_never_reintroduces_deleted_report(state, tmp_path):
    identifier = add_report(state)
    result = saved(state, tmp_path)
    with closing(sqlite3.connect(state[2])) as conn, conn:
        conn.execute("DELETE FROM wb_research_artifacts WHERE report_id=?", (identifier,))
        conn.execute("DELETE FROM wb_research_reports WHERE report_id=?", (identifier,))
        conn.execute(
            "INSERT INTO wb_research_tombstones VALUES('report',?,'A','S',1,'deleted')",
            (identifier,),
        )
    state[3].write_text(
        json.dumps(
            {
                "kind": "report",
                "objectId": identifier,
                "ownerUserId": "A",
                "studyId": "S",
                "at": 1,
                "reason": "deleted",
            }
        )
        + "\n"
    )
    target = tmp_path / "deleted-restore"
    backup.restore_archive(result["receipt"], state[2], state[3], target, execute=True)
    with closing(sqlite3.connect(target / "workbench.sqlite3")) as conn, conn:
        assert conn.execute("SELECT COUNT(*) FROM wb_research_reports").fetchone()[0] == 0
    assert not list((target / ARTIFACT_DIRECTORY).rglob("report.*"))


def test_missing_newer_file_not_in_old_backup_refuses_instead_of_losing_new_work(state, tmp_path):
    add_report(state)
    result = saved(state, tmp_path)
    identifier = add_report(state, 2)
    new_file = next((state[1] / "objects" / identifier).rglob("report.html"))
    new_file.unlink()
    target = tmp_path / "refused"
    with pytest.raises(ValueError):
        backup.restore_archive(result["receipt"], state[2], state[3], target, execute=True)
    assert (target / "restore-pending.json").exists()
    assert not (target / "restore-complete.json").exists()


def test_backup_manifest_tampering_and_unsafe_target_refuse(state, tmp_path):
    add_report(state)
    result = saved(state, tmp_path)
    with pytest.raises(ValueError):
        backup.restore_archive(
            result["receipt"], state[2], state[3], state[0] / "nested", execute=True
        )
    receipt = Path(result["receipt"])
    content = json.loads(receipt.read_text())
    content["artifacts"][0]["key"] = "../../outside"
    receipt.write_text(json.dumps(content))
    with pytest.raises(ValueError):
        backup._verified_backup(receipt)


def prepare_recovery(state):
    root = state[0]
    backup._private_json(root / "restore-complete.json", {"schema": 3})
    backup._private_json(
        root / backup.RECOVERY_GENERATION_BLOCK, {"requiresEngineReconciliation": True}
    )
    with closing(sqlite3.connect(state[2])) as conn, conn:
        for name, kind, default in [
            ("request_digest", "TEXT", "'" + "d" * 64 + "'"),
            ("generation_config", "TEXT", "'default'"),
            ("attempted", "INT", "1"),
            ("remote_started", "INT", "1"),
            ("cancel_requested", "INT", "0"),
            ("finalized", "INT", "1"),
            ("remote_state", "TEXT", "'complete'"),
        ]:
            conn.execute(
                f"ALTER TABLE wb_research_deliveries ADD COLUMN {name} {kind} DEFAULT {default}"
            )
    return {
        "executionId": "fixed-execution",
        "requestDigest": "d" * 64,
        "generationConfig": "default",
        "revision": 9,
        "started": True,
        "cancelRequested": False,
        "status": "cleared",
    }


@pytest.mark.parametrize(
    "changed", [None, {"revision": 7}, {"started": False}, {"status": "running"}]
)
def test_recovery_cannot_enable_generation_from_lost_or_regressed_engine_facts(state, changed):
    snapshot = prepare_recovery(state)
    value = None if changed is None else {**snapshot, **changed}

    class Client:
        def get(self, *args):
            return value

    with pytest.raises(ValueError):
        backup.reconcile_archive_recovery(state[0], Client(), execute=True)
    assert (state[0] / backup.RECOVERY_GENERATION_BLOCK).exists()
    assert not (state[0] / "recovery-reconciled.json").exists()


def test_verified_recovery_uses_only_original_status_reads_and_explicit_execution(state):
    snapshot = prepare_recovery(state)
    calls = []

    class Client:
        def get(self, *args):
            calls.append(args)
            return snapshot

    before = file_sha256(state[2])
    plan = backup.reconcile_archive_recovery(state[0], Client())
    assert plan["dryRun"] and (state[0] / backup.RECOVERY_GENERATION_BLOCK).exists()
    result = backup.reconcile_archive_recovery(state[0], Client(), execute=True)
    assert result["generationBlockRemoved"] and result["engineWrites"] == 0
    assert not (state[0] / backup.RECOVERY_GENERATION_BLOCK).exists()
    assert all(args == ("fixed-execution", "d" * 64, "default") for args in calls)
    assert file_sha256(state[2]) == before
