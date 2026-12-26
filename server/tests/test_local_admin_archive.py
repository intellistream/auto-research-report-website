"""Read-only old archive gates and latest local credentials in offline recovery."""

import hashlib
import json
import os
import sqlite3
import sys
from contextlib import closing
from pathlib import Path

import pytest

from research_workbench.archive_contract import (
    EXPECTED_WEBSITE_TABLES,
    OPTIONAL_PRE_LOCAL_AUTH_TABLES,
    require_archive_schema,
)
from research_workbench.auth import AuthStore
from research_workbench.auth.local_admin import manage_local_admin
from research_workbench.auth.passwords import verify_password


@pytest.mark.parametrize("upgraded", [False, True])
def test_read_only_archive_and_runner_check_accept_both_table_contracts(
    tmp_path, monkeypatch, capsys, upgraded
):
    from research_workbench import runner

    root = tmp_path / "data"
    root.mkdir(mode=0o700)
    database = root / "workbench.sqlite3"
    tables = (
        EXPECTED_WEBSITE_TABLES
        if upgraded
        else EXPECTED_WEBSITE_TABLES - OPTIONAL_PRE_LOCAL_AUTH_TABLES
    )
    with closing(sqlite3.connect(database)) as connection, connection:
        for name in tables - {"wb_research_meta"}:
            connection.execute(f"CREATE TABLE {name}(id TEXT)")
        connection.executescript(
            "CREATE TABLE wb_research_meta(version INT); INSERT INTO wb_research_meta VALUES(3);"
        )
    before = database.read_bytes()
    assert require_archive_schema(database, website=True) == 3
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_bytes(b"controlled website")
    (web / "workbench-release.json").write_text(
        json.dumps(
            {
                "format": "research-workbench-web-v1",
                "api": "same-origin",
                "base": "/",
                "mode": "workbench",
                "sourceCommit": "a" * 40,
                "files": {"index.html": hashlib.sha256(b"controlled website").hexdigest()},
            }
        )
    )
    config = tmp_path / "config.json"
    config.write_text(
        json.dumps(
            {
                "WORKBENCH_ORIGIN": "https://archive-check.example",
                "WORKBENCH_DATA_DIR": str(root),
                "WORKBENCH_WEB_DIR": str(web),
                "WORKBENCH_GITHUB_CLIENT_ID": "controlled",
                "WORKBENCH_GITHUB_CLIENT_SECRET": "controlled",
                "WORKBENCH_BOOTSTRAP_GITHUB_ID": "101",
            }
        )
    )
    config.chmod(0o600)
    home = Path.home()
    monkeypatch.setattr(Path, "home", classmethod(lambda cls: home))
    monkeypatch.setattr(os, "environ", dict(os.environ))
    monkeypatch.setattr(sys, "argv", ["runner", "--config", str(config), "--check"])
    runner.main()
    assert "database unchanged" in capsys.readouterr().out
    assert database.read_bytes() == before
    assert not list(root.glob("*-wal"))
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute("CREATE TABLE unknown_extension(id TEXT)")
    with pytest.raises(ValueError):
        require_archive_schema(database, website=True)
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute("DROP TABLE unknown_extension")
        connection.execute("DROP TABLE wb_auth_sessions")
    with pytest.raises(ValueError):
        require_archive_schema(database, website=True)


@pytest.mark.skipif(
    os.name != "posix", reason="Actual archive storage requires Linux fcntl and POSIX modes"
)
def test_backup_restore_and_stage_restore_keep_latest_local_credentials(tmp_path):
    from fastapi.testclient import TestClient
    from test_archive_joint_operations import ORIGIN, OfflineDispatcher, auth_config

    from research_workbench.app import create_app
    from research_workbench.archive_backup import backup_archive, restore_archive
    from research_workbench.archive_validation import _original_state
    from research_workbench.config import WorkbenchConfig
    from research_workbench.operations import file_sha256
    from research_workbench.restore import stage_restore

    root = tmp_path / "current"
    with TestClient(
        create_app(
            config=WorkbenchConfig(ORIGIN, root),
            auth_config=auth_config(),
            dispatcher_factory=OfflineDispatcher,
        )
    ):
        pass
    output = tmp_path / "password"
    first = manage_local_admin(root, "IntelliStream", password_out=output)
    old_password = output.read_text().strip()
    second = manage_local_admin(root, "SecondAdmin", password_out=output)
    database = root / "workbench.sqlite3"
    auth = AuthStore(database)
    auth.create_session_for_user(first["userId"], 3600)
    assert require_archive_schema(database, website=True) == 3
    saved = backup_archive(root, tmp_path / "backup", source_commit="a" * 40, execute=True)
    backup_db = Path(saved["receipt"]).parent / "workbench.sqlite3"
    # Also exercise the legacy metadata restore entry with a controlled empty catalog.
    stage_receipt = backup_db.parent / "metadata-receipt.json"
    stage_receipt.write_text(
        json.dumps(
            {
                "format": "workbench-backup-v1",
                "role": "workbench",
                "integrity": "ok",
                "database": backup_db.name,
                "sha256": file_sha256(backup_db),
            }
        )
    )
    manage_local_admin(root, "IntelliStream", action="rotate-password", password_out=output)
    new_password = output.read_text().strip()
    manage_local_admin(root, "SecondAdmin", action="disable")
    auth.create_session_for_user(first["userId"], 3600)
    journal = root / "revocations/research-deletions.jsonl"
    restored, staged = tmp_path / "restored", tmp_path / "staged"
    restore_archive(saved["receipt"], database, journal, restored, execute=True)
    stage_restore(stage_receipt, database, journal, staged, execute=True)
    with closing(sqlite3.connect(database)) as current, current:
        credentials = current.execute(
            "SELECT * FROM wb_auth_local_credentials ORDER BY user_id"
        ).fetchall()
        members = current.execute("SELECT * FROM wb_auth_members ORDER BY user_id").fetchall()
    for candidate in (restored, staged):
        assert require_archive_schema(candidate / "workbench.sqlite3", website=True) == 3
        with closing(sqlite3.connect(candidate / "workbench.sqlite3")) as connection, connection:
            assert bool(
                connection.execute(
                    "SELECT * FROM wb_auth_local_credentials ORDER BY user_id"
                ).fetchall()
                == credentials
            )
            assert (
                connection.execute("SELECT * FROM wb_auth_members ORDER BY user_id").fetchall()
                == members
            )
            assert connection.execute("SELECT count(*) FROM wb_auth_sessions").fetchone()[0] == 0
            encoded = connection.execute(
                "SELECT password_hash FROM wb_auth_local_credentials WHERE user_id=?",
                (first["userId"],),
            ).fetchone()[0]
            assert verify_password(new_password, encoded) and not verify_password(
                old_password, encoded
            )
            assert (
                connection.execute(
                    "SELECT disabled_at FROM wb_auth_local_credentials WHERE user_id=?",
                    (second["userId"],),
                ).fetchone()[0]
                is not None
            )
    with (
        closing(sqlite3.connect(database)) as current,
        current,
        closing(sqlite3.connect(database)) as identical,
        identical,
    ):
        _original_state(current, identical)


@pytest.mark.skipif(
    os.name != "posix", reason="Real archive permission probe requires Linux storage"
)
def test_permission_probe_accepts_local_report_owners_and_detects_changed_credentials(tmp_path):
    from test_archive_joint_operations import ORIGIN, migrate

    from research_workbench.archive_validation import _original_state, permission_probe
    from research_workbench.auth.passwords import hash_password

    root, info, _ = migrate(tmp_path)
    database = root / "workbench.sqlite3"
    auth = AuthStore(database)
    auth.initialize()
    with auth.transaction() as connection:
        connection.execute(
            "UPDATE wb_auth_members SET auth_provider='local',github_id=NULL,is_admin=1 WHERE user_id='A'"
        )
        connection.execute(
            "INSERT INTO wb_auth_local_credentials VALUES('A','IntelliStream','intellistream',?,1,1,1,NULL,0,NULL)",
            (hash_password("controlled-local-password"),),
        )
    proof = permission_probe(
        database,
        root / "report-artifacts",
        root / "revocations/research-deletions.jsonl",
        ORIGIN,
        clock=lambda: info["now"],
    )
    assert proof["sampleReports"] == 2 and proof["actualCookieAndCsrf"]
    with (
        closing(sqlite3.connect(database)) as original,
        original,
        closing(sqlite3.connect(":memory:")) as candidate,
        candidate,
    ):
        original.backup(candidate)
        candidate.execute("UPDATE wb_auth_local_credentials SET disabled_at=2")
        with pytest.raises(ValueError):
            _original_state(original, candidate)
