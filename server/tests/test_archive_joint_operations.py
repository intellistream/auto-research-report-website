"""Actual composed v3 migration, auth, file purge and old-backup recovery.

The only legacy input is the committed schema2 controlled fixture. No catalog,
authorization, migration or purge function is stubbed in these checks.
"""

import hashlib
import json
import os
import re
import secrets
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from fastapi.testclient import TestClient

from research_workbench import archive_backup
from research_workbench.app import create_app
from research_workbench.archive_contract import ARCHIVE_MIGRATION_PENDING
from research_workbench.archive_retirement import retire_archive_backup
from research_workbench.archive_transition import REHEARSAL_MARKER, finalize_archive, stage_archive
from research_workbench.archive_validation import permission_probe, verify_archive
from research_workbench.auth import AuthConfig, AuthStore
from research_workbench.auth.security import csrf_token, fingerprint
from research_workbench.config import WorkbenchConfig
from research_workbench.migration import inspect, table_fingerprints
from research_workbench.operations import file_sha256
from research_workbench.research import ResearchConfig, ResearchStore
from research_workbench.research.errors import ResearchError
from research_workbench.runtime import InstanceLock

FIXTURES = Path(__file__).parent / "fixtures"
SOURCE_SHA = "4b7df1f0dcc52182d5b41397105dce050419192f"
ORIGIN = "https://controlled-archive-joint.example"


def private_json(path, value):
    path.write_text(json.dumps(value))
    path.chmod(0o600)


def old_site(root):
    """Sixteen real website tables, original schema2 program bytes and old sessions."""
    root.mkdir(mode=0o700)
    info = json.loads((FIXTURES / "archive_v2.json").read_text())
    sql = (FIXTURES / "archive_v2.sql").read_text()
    assert hashlib.sha256(sql.encode()).hexdigest() == info["sqlSha256"]
    database = root / "workbench.sqlite3"
    with closing(sqlite3.connect(database)) as conn, conn:
        conn.executescript(sql)
        conn.execute("CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT)")
        conn.executemany(
            "INSERT INTO wb_runtime_meta VALUES(?,?)",
            (("origin", ORIGIN), ("audience", "private-workbench")),
        )
    database.chmod(0o600)
    # Reproduce committed pre-local auth schema independently of today's initializer.
    legacy = (FIXTURES / "auth/legacy-auth-v1.sql").read_text()
    tokens = {}
    with closing(sqlite3.connect(database)) as conn, conn:
        for statement in re.findall(r"CREATE TABLE wb_auth_.*?;", legacy, re.DOTALL):
            conn.execute(statement)
        conn.execute("INSERT INTO wb_auth_schema VALUES(1)")
        for user, github, admin in (("A", 201, 0), ("B", 202, 0), ("M", 101, 1)):
            conn.execute(
                "INSERT INTO wb_auth_members (user_id,github_id,github_login,is_admin,status,daily_generation_limit,active_job_limit,created_at,last_login_at) VALUES(?,?,?,?, 'active',50,10,?,NULL)",
                (user, github, "controlled-" + user.lower(), admin, info["now"]),
            )
            token = tokens[user] = secrets.token_urlsafe(32)
            conn.execute(
                "INSERT INTO wb_auth_sessions VALUES(?,?,?,?,?,NULL,NULL)",
                (fingerprint(token), user, info["now"], info["now"], info["now"] + 365 * 86400),
            )
    (root / "revocations").mkdir(mode=0o700)
    journal = root / "revocations/research-deletions.jsonl"
    journal.write_bytes((FIXTURES / "archive_v2.deletions.jsonl").read_bytes())
    journal.chmod(0o600)
    private_json(
        root / REHEARSAL_MARKER, {"testOnly": True, "purpose": "archive-schema3-rehearsal"}
    )
    (root / ".workbench-initialized").touch(mode=0o600)
    assert len(inspect(root)["tables"]) == 16
    return info, tokens, journal


def migrate(root):
    source, target = root / "legacy", root / "candidate"
    info, tokens, journal = old_site(source)
    before = file_sha256(source / "workbench.sqlite3")

    def clock():
        return info["now"]

    staged = stage_archive(
        source, target, journal, source_commit=SOURCE_SHA, execute=True, clock=clock
    )
    assert staged["pendingPermissionValidation"]
    assert (target / ARCHIVE_MIGRATION_PENDING).exists()
    verified = verify_archive(target, clock=clock)
    assert verified["originalFormatsVerified"] == 5
    assert verified["permissionProof"]["sampleReports"] == 2
    assert verified["permissionProof"]["exactCutoffWithoutMaintenance"] == 1
    finalized = finalize_archive(
        target, target / "archive-validation.json", execute=True, clock=clock
    )
    assert finalized["sessionsIntentionallyPreserved"]
    assert not (target / ARCHIVE_MIGRATION_PENDING).exists()
    assert file_sha256(source / "workbench.sqlite3") == before
    assert (
        len(inspect(target)["tables"]) == 23
    )  # Includes the additive four-table conversation workspace.
    with closing(sqlite3.connect(target / "workbench.sqlite3")) as conn, conn:
        assert (
            conn.execute(
                "SELECT count(*) FROM wb_research_jobs WHERE report_json IS NOT NULL OR html IS NOT NULL OR pdf IS NOT NULL"
            ).fetchone()[0]
            == 0
        )
    return target, info, tokens


class OfflineDispatcher:
    """No execution side effects: the migration source is already drained."""

    def __init__(self, *args, **kwargs):
        pass

    def start(self):
        pass

    def stop(self):
        pass

    def ready(self):
        return True


def auth_config():
    return AuthConfig(
        ORIGIN,
        "controlled",
        "controlled-test-only",
        bootstrap_github_id=101,
        session_absolute_seconds=365 * 86400,
        session_idle_seconds=365 * 86400,
    )


def request_headers(token):
    return {
        "Cookie": auth_config().cookie_prefix + "session=" + token,
        "Origin": ORIGIN,
        "X-CSRF-Token": csrf_token(token),
    }


def research_store(target, info):
    database = target / "workbench.sqlite3"
    auth = AuthStore(database, clock=lambda: info["now"])
    auth.initialize()
    return ResearchStore(
        database,
        member_resolver=auth.require_active_member,
        config=ResearchConfig(
            artifact_root=target / "report-artifacts",
            deletion_journal=target / "revocations/research-deletions.jsonl",
        ),
        clock=lambda: info["now"],
    )


def test_actual_full_site_migration_preserves_old_cookie_csrf_bytes_and_roles(tmp_path):
    target, info, tokens = migrate(tmp_path)
    app = create_app(
        config=WorkbenchConfig(ORIGIN, target, minimum_free_bytes=0),
        auth_config=auth_config(),
        dispatcher_factory=OfflineDispatcher,
        clock=lambda: info["now"],
    )
    with TestClient(app, base_url=ORIGIN) as client:
        assert client.get("/api/session", headers=request_headers(tokens["A"])).status_code == 200
        online, cold = info["ids"]["online"], info["ids"]["cold-retained"]
        for sample, expected in ((online, 200), (cold, 410)):
            member_path = (
                f"/api/research/studies/{sample['study']}/jobs/{sample['job']}/report.html"
            )
            admin_path = f"/api/admin/research/reports/{sample['job']}/report.html"
            for method in ("GET", "HEAD"):
                assert (
                    client.request(
                        method, member_path, headers=request_headers(tokens["A"])
                    ).status_code
                    == expected
                )
                assert (
                    client.request(
                        method, member_path, headers=request_headers(tokens["B"])
                    ).status_code
                    == 404
                )
                assert (
                    client.request(
                        method, admin_path, headers=request_headers(tokens["M"])
                    ).status_code
                    == 200
                )
        failed = client.get(
            "/api/admin/research/records/" + info["ids"]["failed"]["job"],
            headers=request_headers(tokens["M"]),
        )
        assert failed.status_code == 200 and failed.json()["status"] == "failed"
        assert not failed.json().get("reportId")
        deletion = client.delete(
            "/api/research/archives/" + online["job"], headers=request_headers(tokens["A"])
        )
        assert deletion.status_code == 202 and deletion.json()["deleteState"] == "pending"
        assert (
            client.get(
                f"/api/admin/research/reports/{online['job']}/report.html",
                headers=request_headers(tokens["M"]),
            ).status_code
            == 404
        )
        app.state.research_store.process_artifact_operations()
        assert not (target / "report-artifacts/objects" / online["job"]).exists()


def test_real_backup_purge_and_old_backup_recovery_preserve_latest_facts(tmp_path):
    target, info, tokens = migrate(tmp_path)

    def clock():
        return info["now"]

    store = research_store(target, info)
    saved = archive_backup.backup_archive(
        target,
        tmp_path / "backups",
        source_commit=SOURCE_SHA,
        execute=True,
        clock=clock,
    )
    assert saved["files"] == 5
    cold, online = info["ids"]["cold-retained"]["job"], info["ids"]["online"]["job"]
    assert store.delete_archive("A", cold)["deleteState"] == "pending"
    # Denial commits before physical purge. Same ID, one durable operation on retry.
    with pytest.raises(ResearchError) as caught:
        store.open_artifact("M", cold, "html", admin=True)
    assert caught.value.status == 404
    store.process_artifact_operations()
    assert store.delete_archive("A", cold)["deleteState"] == "complete"
    assert not (target / "report-artifacts/objects" / cold).exists()
    missing = next((target / "report-artifacts/objects" / online).glob("*/report.html"))
    original_hash = file_sha256(missing)
    missing.unlink()
    with closing(sqlite3.connect(target / "workbench.sqlite3")) as conn, conn:
        before = table_fingerprints(conn)
        assert conn.execute("SELECT count(*) FROM wb_auth_sessions").fetchone()[0] == len(tokens)
    restored = tmp_path / "recovered"
    result = archive_backup.restore_archive(
        saved["receipt"],
        target / "workbench.sqlite3",
        target / "revocations/research-deletions.jsonl",
        restored,
        execute=True,
        clock=clock,
    )
    assert result["filesRecoveredFromBackup"] == 1 and result["newerFilesKept"] == 1
    assert result["generationStillBlocked"]
    assert not (restored / "report-artifacts/objects" / cold).exists()
    assert (
        file_sha256(next((restored / "report-artifacts/objects" / online).glob("*/report.html")))
        == original_hash
    )
    with closing(sqlite3.connect(restored / "workbench.sqlite3")) as conn, conn:
        after = table_fingerprints(conn)
        for name in (
            "wb_auth_members",
            "wb_research_usage",
            "wb_research_keys",
            "wb_research_deliveries",
            "wb_research_tombstones",
        ):
            assert after[name] == before[name]
        assert conn.execute("SELECT count(*) FROM wb_auth_sessions").fetchone()[0] == 0
        assert (
            conn.execute(
                "SELECT count(*) FROM wb_research_reports WHERE report_id=?", (cold,)
            ).fetchone()[0]
            == 0
        )
    assert research_store(restored, info).admin_report("M", online)["reportId"] == online


def test_actual_delete_commits_while_backup_protects_files_and_scrubs_snapshot(
    tmp_path, monkeypatch
):
    target, info, _ = migrate(tmp_path)
    store = research_store(target, info)
    report = info["ids"]["cold-retained"]["job"]
    original = archive_backup._copy_format
    confirmed = []

    def delete_during_copy(*args):
        if not confirmed:
            confirmed.append(store.delete_archive("A", report))
            assert confirmed[0]["deleteState"] == "pending"
            with pytest.raises(ResearchError) as caught:
                store.open_artifact("M", report, "html", admin=True)
            assert caught.value.status == 404
        return original(*args)

    monkeypatch.setattr(archive_backup, "_copy_format", delete_during_copy)
    saved = archive_backup.backup_archive(
        target,
        tmp_path / "backups",
        source_commit=SOURCE_SHA,
        execute=True,
        clock=lambda: info["now"],
    )
    assert saved["files"] == 2
    snapshot = Path(saved["receipt"]).parent
    assert not (snapshot / "report-artifacts/objects" / report).exists()
    assert not (snapshot / "backup-pending.json").exists()
    store.process_artifact_operations()
    assert not (target / "report-artifacts/objects" / report).exists()


def test_real_migration_refuses_live_lock_or_unproven_exclusive_mode_without_target(tmp_path):
    source = tmp_path / "legacy"
    _, _, journal = old_site(source)
    before = file_sha256(source / "workbench.sqlite3")
    for mode in ("rehearsal", "exclusive"):
        target = tmp_path / mode
        with InstanceLock(source), pytest.raises((ValueError, RuntimeError)):
            stage_archive(
                source, target, journal, source_commit=SOURCE_SHA, mode=mode, execute=True
            )
        assert not target.exists()
        assert not target.with_name(target.name + ".source-backup").exists()
        assert file_sha256(source / "workbench.sqlite3") == before


def test_backup_retirement_requires_intact_replacement_then_resumes_partial_cleanup(
    tmp_path, monkeypatch
):
    target, info, _ = migrate(tmp_path)

    def clock():
        return info["now"]

    store = research_store(target, info)
    inventory = tmp_path / "backups"
    old = archive_backup.backup_archive(
        target, inventory, source_commit=SOURCE_SHA, execute=True, clock=clock
    )
    cold = info["ids"]["cold-retained"]["job"]
    store.delete_archive("A", cold)
    store.process_artifact_operations()
    replacement = archive_backup.backup_archive(
        target, inventory, source_commit=SOURCE_SHA, execute=True, clock=clock
    )
    args = (
        old["receipt"],
        replacement["receipt"],
        target / "workbench.sqlite3",
        target / "revocations/research-deletions.jsonl",
    )
    old_directory = Path(old["receipt"]).parent
    assert retire_archive_backup(*args)["dryRun"] and old_directory.exists()
    survivor = next((Path(replacement["receipt"]).parent / "report-artifacts").rglob("report.html"))
    original_bytes = survivor.read_bytes()
    survivor.write_bytes(b"controlled corruption")
    with pytest.raises(ValueError):
        retire_archive_backup(*args, execute=True)
    assert old_directory.exists() and not list(inventory.glob("*.retirement.json"))
    survivor.write_bytes(original_bytes)
    from research_workbench import archive_retirement

    original_remove = archive_retirement.shutil.rmtree

    def interrupted(path):
        next((path / "report-artifacts").rglob("report.html")).unlink()
        raise OSError("controlled interrupted cleanup")

    monkeypatch.setattr(archive_retirement.shutil, "rmtree", interrupted)
    with pytest.raises(OSError):
        retire_archive_backup(*args, execute=True)
    assert old_directory.exists()
    with pytest.raises(ValueError):
        archive_backup._verified_backup(old["receipt"])
    assert json.loads(next(inventory.glob("*.retirement.json")).read_text())["state"] == "pending"
    monkeypatch.setattr(archive_retirement.shutil, "rmtree", original_remove)
    result = retire_archive_backup(*args, execute=True)
    assert result["state"] == "complete" and not old_directory.exists()
    assert retire_archive_backup(*args, execute=True)["state"] == "complete"
    assert archive_backup._verified_backup(replacement["receipt"])[1]["artifacts"]


def test_fresh_process_umask_does_not_make_copied_catalog_directories_public(tmp_path):
    target, info, _ = migrate(tmp_path)

    def clock():
        return info["now"]

    previous = os.umask(0o022)
    try:
        proof = permission_probe(
            target / "workbench.sqlite3",
            target / "report-artifacts",
            target / "revocations/research-deletions.jsonl",
            ORIGIN,
            clock=clock,
        )
        assert proof["sampleReports"] == 2
        saved = archive_backup.backup_archive(
            target,
            tmp_path / "backups",
            source_commit=SOURCE_SHA,
            execute=True,
            clock=clock,
        )
        restored = tmp_path / "restored"
        archive_backup.restore_archive(
            saved["receipt"],
            target / "workbench.sqlite3",
            target / "revocations/research-deletions.jsonl",
            restored,
            execute=True,
            clock=clock,
        )
        for root in (
            Path(saved["receipt"]).parent / "report-artifacts",
            restored / "report-artifacts",
        ):
            assert all(path.stat().st_mode & 0o077 == 0 for path in root.rglob("*"))
    finally:
        os.umask(previous)
