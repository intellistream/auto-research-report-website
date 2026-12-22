"""Frozen production v1 / PR #103 v2 upgrades, live sessions, and CLI interoperability."""

import base64
import hashlib
import json
import sqlite3
import stat
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient
from test_local_auth_and_migration import FIXTURES, register, signin, snapshot, v1_database
from test_workbench_auth import ORIGIN, ControlledGitHub

from research_workbench import local_admin, operations
from research_workbench.auth import AuthConfig, AuthService, AuthStore, require_member
from research_workbench.auth.local_admin import manage_local_admin
from research_workbench.auth.security import csrf_token, fingerprint

NOW = 1800000000.0
PR103_PASSWORD = "PR103-existing-admin-password-0123456789"
LOCAL_TOKEN = "L" * 43


def pr103_hash(password):
    """Independent PR #103 algorithm, including fixed canonical URL-safe encoding."""
    salt = bytes(range(16))
    key = hashlib.scrypt(
        password.encode(), salt=salt, n=16384, r=8, p=1, dklen=32, maxmem=64 * 1024 * 1024
    )
    return "scrypt$16384$8$1$" + "$".join(
        base64.urlsafe_b64encode(value).decode().rstrip("=") for value in (salt, key)
    )


def production_database(path, version):
    v1_database(path)
    with closing(sqlite3.connect(path)) as connection:
        # This fixture has the full production website table set accepted by the offline CLI.
        connection.execute("DROP TABLE migration_unrelated_private_sentinel")
        connection.execute("CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT)")
        connection.execute("INSERT INTO wb_runtime_meta VALUES('origin',?)", (ORIGIN,))
        connection.execute("UPDATE wb_research_meta SET version=3")
        connection.commit()
        if version == 2:
            connection.executescript((FIXTURES / "auth/pr103-auth-v2.sql").read_text())
            for user, username, disabled in (
                ("pr103-admin", "IntelliStream", False),
                ("pr103-disabled", "DisabledAdmin", True),
            ):
                connection.execute(
                    "INSERT INTO wb_auth_members VALUES(?,NULL,?,1,?,9,2,?,?, 'local')",
                    (user, "old-" + username, "disabled" if disabled else "active", NOW - 30, NOW),
                )
                connection.execute(
                    "INSERT INTO wb_auth_local_credentials VALUES(?,?,?,?,?,?,?,?)",
                    (
                        user,
                        username,
                        username.casefold(),
                        pr103_hash(PR103_PASSWORD),
                        NOW - 30,
                        NOW - 20,
                        NOW - 10,
                        NOW - 5 if disabled else None,
                    ),
                )
                connection.execute(
                    "INSERT INTO wb_auth_audit VALUES(?,NULL,'local_admin.provision',?,?,'success')",
                    (user + "-provision", user, NOW - 30),
                )
            connection.execute(
                "INSERT INTO wb_auth_sessions VALUES(?,'pr103-admin',?,?,?,NULL,NULL)",
                (fingerprint(LOCAL_TOKEN), NOW, NOW, NOW + 86400),
            )
            connection.execute(
                "INSERT INTO wb_auth_audit VALUES('pr103-login','pr103-admin','local.login',"
                "'pr103-admin',?,'success')",
                (NOW,),
            )
        connection.commit()


def service_for(database):
    config = AuthConfig(ORIGIN, "controlled", "controlled", bootstrap_github_id=215941469)
    store = AuthStore(database, clock=lambda: NOW)
    auth = AuthService(config, store, ControlledGitHub())
    app = FastAPI()
    auth.install(app)

    @app.post("/api/migration-write")
    def write(member=Depends(require_member)):
        return {"user_id": member.user_id}

    return auth, TestClient(app, base_url=ORIGIN)


@pytest.mark.parametrize("version", [1, 2])
def test_dual_path_preserves_every_fact_and_live_cookie_csrf(tmp_path, version):
    database = tmp_path / "workbench.sqlite3"
    production_database(database, version)
    before = snapshot(database)
    auth, client = service_for(database)
    after = snapshot(database)
    for name, rows in before.items():
        if name not in {"wb_auth_schema", "wb_auth_members", "wb_auth_local_credentials"}:
            assert after[name] == rows, name
    assert after["wb_auth_schema"] == [(3,)]
    if version == 2:
        assert after["wb_auth_local_credentials"] == [
            (*row, 0, None) for row in before["wb_auth_local_credentials"]
        ]
    with auth.store.connection() as connection:
        assert connection.execute("PRAGMA user_version").fetchone() == (42,)
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        assert connection.execute("PRAGMA foreign_keys").fetchone() == (1,)
        for old in before["wb_auth_members"]:
            row = connection.execute(
                "SELECT * FROM wb_auth_members WHERE user_id=?", (old[0],)
            ).fetchone()
            provider = old[9] if version == 2 else "github"
            username = next(
                (c[1] for c in before.get("wb_auth_local_credentials", []) if c[0] == old[0]),
                old[2],
            )
            assert row == (
                old[0],
                provider,
                old[1],
                old[2] if provider == "github" else "",
                username,
                username,
                *old[3:9],
            )
        assert {
            r[0]
            for r in connection.execute(
                "SELECT github_id FROM wb_auth_members WHERE is_admin=1 AND github_id IS NOT NULL"
            )
        } == {215941469, 5267690, 276146974}
    original_bytes = database.read_bytes()
    auth.store.initialize()
    assert snapshot(database) == after and database.read_bytes() == original_bytes
    metadata = json.loads((FIXTURES / "auth/legacy-auth-v1.json").read_text())
    tokens = [(metadata["tokens"]["admin"], metadata["admin"]["user_id"])]
    if version == 2:
        tokens.append((LOCAL_TOKEN, "pr103-admin"))
    for token, user_id in tokens:
        client.cookies.clear()
        client.cookies.set(auth._name("session"), token, domain="workbench.example.test", path="/")
        payload = client.get("/auth/me").json()
        assert payload["member"]["user_id"] == user_id
        assert payload["csrf_token"] == csrf_token(token)
        assert len(payload["member"]) == 11
        response = client.post(
            "/api/migration-write", headers={"Origin": ORIGIN, "X-CSRF-Token": csrf_token(token)}
        )
        assert response.status_code == 200 and response.json()["user_id"] == user_id
    assert register(client, username="NewOrdinary", password="eight888").status_code == 201
    assert signin(client, username="newordinary", password="eight888").status_code == 200
    if version == 2:
        assert signin(client, "IntelliStream", PR103_PASSWORD).status_code == 200
        previous = client.cookies.get(auth._name("session"))
        assert signin(client, "DisabledAdmin", "wrong").status_code == 401
        assert client.cookies.get(auth._name("session")) == previous
        response = signin(client, "DisabledAdmin", PR103_PASSWORD)
        assert (
            response.status_code == 403 and response.json()["detail"]["code"] == "member_disabled"
        )
        assert client.cookies.get(auth._name("session")) is None
        with auth.store.connection() as connection:
            assert connection.execute(
                "SELECT revoke_reason FROM wb_auth_sessions WHERE token_hash=?",
                (fingerprint(previous),),
            ).fetchone() == ("local_account_rejected",)


def test_migrated_admin_rotates_through_both_real_cli_interfaces(tmp_path, monkeypatch, capsys):
    database = tmp_path / "workbench.sqlite3"
    production_database(database, 2)
    auth, client = service_for(database)
    assert signin(client, "IntelliStream", PR103_PASSWORD).status_code == 200
    # A later GitHub namesake must never redirect local admin lookup.
    with auth.store.transaction() as connection:
        connection.execute(
            "UPDATE wb_auth_members SET github_login='IntelliStream',username='IntelliStream',display_name='IntelliStream' WHERE github_id=5267690"
        )
    output = tmp_path / "password"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "operations",
            "local-admin",
            "rotate-password",
            "--data-dir",
            str(tmp_path),
            "--username",
            "intellistream",
            "--password-out",
            str(output),
        ],
    )
    operations.main()
    first_receipt = json.loads(capsys.readouterr().out)
    first_password = output.read_text().strip()
    assert first_receipt["userId"] == "pr103-admin" and first_receipt["username"] == "IntelliStream"
    assert first_receipt["passwordOutMode"] == "0600"
    assert len(first_password) == 43
    assert client.get("/auth/me").status_code == 401
    assert signin(client, "IntelliStream", PR103_PASSWORD).status_code == 401
    assert signin(client, "IntelliStream", first_password).status_code == 200
    assert (
        local_admin.main(
            [
                "bootstrap",
                "--username",
                "IntelliStream",
                "--password-file",
                str(output),
                "--database",
                str(database),
                "--rotate",
            ]
        )
        == 0
    )
    captured = capsys.readouterr()
    second_receipt = json.loads(captured.out)
    second_password = output.read_text().strip()
    assert second_receipt["user_id"] == "pr103-admin" and second_receipt["rotated"]
    assert (
        first_password not in captured.out + captured.err
        and second_password not in captured.out + captured.err
    )
    assert stat.S_IMODE(output.stat().st_mode) == 0o600
    assert client.get("/auth/me").status_code == 401
    assert signin(client, "IntelliStream", first_password).status_code == 401
    assert signin(client, "IntelliStream", second_password).status_code == 200
    assert register(client, "OrdinaryUser", "eight888").status_code == 201
    with pytest.raises(ValueError, match="not a local administrator"):
        manage_local_admin(tmp_path, "OrdinaryUser", password_out=output, rotate=True)
    manage_local_admin(tmp_path, "IntelliStream", action="disable")
    assert signin(client, "IntelliStream", second_password).status_code == 403
    with auth.store.connection() as connection:
        assert connection.execute(
            "SELECT status FROM wb_auth_members WHERE github_id=5267690"
        ).fetchone() == ("active",)
        assert connection.execute(
            "SELECT COUNT(*) FROM wb_auth_audit WHERE action='local.login'"
        ).fetchone() == (1,)
        assert connection.execute(
            "SELECT COUNT(*) FROM wb_auth_audit WHERE action='local_admin.rotate_password'"
        ).fetchone() == (2,)


def test_v2_migration_rollback_and_parallel_initializers(tmp_path):
    database = tmp_path / "workbench.sqlite3"
    production_database(database, 2)
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute(
            "UPDATE wb_auth_sessions SET user_id='missing' WHERE user_id='pr103-admin'"
        )
    before = snapshot(database)
    with pytest.raises(ValueError, match="foreign key"):
        AuthStore(database).initialize()
    assert snapshot(database) == before
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute(
            "UPDATE wb_auth_sessions SET user_id='pr103-admin' WHERE user_id='missing'"
        )
    with ThreadPoolExecutor(max_workers=4) as workers:
        list(workers.map(lambda _: AuthStore(database).initialize(), range(4)))
    assert snapshot(database)["wb_auth_schema"] == [(3,)]
    assert snapshot(database)["wb_auth_local_credentials"] == [
        (*row, 0, None) for row in before["wb_auth_local_credentials"]
    ]


@pytest.mark.parametrize("length", [16, 128, 129, 256])
def test_unified_login_accepts_entire_pr103_password_range(tmp_path, length):
    database = tmp_path / "workbench.sqlite3"
    production_database(database, 2)
    password = "p" * length
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute(
            "UPDATE wb_auth_local_credentials SET password_hash=? WHERE user_id='pr103-admin'",
            (pr103_hash(password),),
        )
    _, client = service_for(database)
    assert signin(client, "IntelliStream", password).status_code == 200


@pytest.mark.parametrize("password", ["a" * 16 + "\x00", "😀" * 129, "\ud800" * 16])
def test_canonical_password_limits_reject_nul_and_oversized_utf8(password):
    from research_workbench.auth import passwords

    with pytest.raises(ValueError):
        passwords.hash_password(password)
    assert not passwords.verify_password(password, passwords.DUMMY_PASSWORD_HASH)


def downgrade_auth_for_restore(database, version):
    """Freeze an older current-state schema; never exercise the new migration to build it."""
    with closing(sqlite3.connect(database)) as connection:
        connection.execute("PRAGMA foreign_keys=OFF")
        connection.execute("BEGIN IMMEDIATE")
        if version == 1:
            ddl = (FIXTURES / "auth/legacy-auth-v1.sql").read_text()
            start = ddl.index("CREATE TABLE wb_auth_members (")
            member_ddl = ddl[start : ddl.index(";", start)]
            connection.execute(member_ddl.replace("wb_auth_members (", "wb_auth_members_old ("))
            connection.execute(
                "INSERT INTO wb_auth_members_old SELECT user_id,github_id,github_login,is_admin,status,daily_generation_limit,active_job_limit,created_at,last_login_at FROM wb_auth_members WHERE auth_provider='github'"
            )
            connection.execute(
                "DELETE FROM wb_auth_sessions WHERE user_id IN (SELECT user_id FROM wb_auth_members WHERE auth_provider='local')"
            )
            connection.execute("DROP TABLE wb_auth_local_credentials")
        else:
            ddl = (FIXTURES / "auth/pr103-auth-v2.sql").read_text()
            start = ddl.index("CREATE TABLE wb_auth_members_pr103 (")
            connection.execute(
                ddl[start : ddl.index(";", start)].replace(
                    "wb_auth_members_pr103", "wb_auth_members_old"
                )
            )
            connection.execute(
                "INSERT INTO wb_auth_members_old SELECT user_id,github_id,CASE WHEN auth_provider='local' THEN username ELSE github_login END,is_admin,status,daily_generation_limit,active_job_limit,created_at,last_login_at,auth_provider FROM wb_auth_members"
            )
            start = ddl.index("CREATE TABLE IF NOT EXISTS wb_auth_local_credentials (")
            connection.execute(
                ddl[start : ddl.index(";", start)].replace(
                    "wb_auth_local_credentials", "wb_auth_local_credentials_old"
                )
            )
            connection.execute(
                "INSERT INTO wb_auth_local_credentials_old SELECT user_id,username,username_norm,password_hash,created_at,updated_at,password_rotated_at,disabled_at FROM wb_auth_local_credentials"
            )
            connection.execute("DROP TABLE wb_auth_local_credentials")
            connection.execute(
                "ALTER TABLE wb_auth_local_credentials_old RENAME TO wb_auth_local_credentials"
            )
        connection.execute("DROP TABLE wb_auth_members")
        connection.execute("ALTER TABLE wb_auth_members_old RENAME TO wb_auth_members")
        connection.execute("UPDATE wb_auth_schema SET version=?", (version,))
        connection.commit()


@pytest.mark.parametrize("latest_version", [1, 2, 3])
@pytest.mark.parametrize("backup_version", [1, 2, 3])
def test_restore_accepts_both_legacy_paths_without_resurrecting_credentials(
    tmp_path, latest_version, backup_version
):
    from test_local_auth_and_migration import standalone

    from research_workbench.auth import passwords
    from research_workbench.operations import file_sha256
    from research_workbench.research import ResearchStore
    from research_workbench.restore import stage_restore

    current = tmp_path / "current"
    current.mkdir(mode=0o700)
    database = current / "workbench.sqlite3"
    auth, client = standalone(database)
    ResearchStore(database, member_resolver=auth.store.require_active_member, clock=lambda: NOW)
    first = register(client, "RestoredLocal", "oldpass888").json()["member"]
    removed = register(client, "RemovedLocal", "oldpass888").json()["member"]
    with auth.store.transaction() as connection:
        connection.execute("CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT)")
        connection.execute("INSERT INTO wb_runtime_meta VALUES('origin',?)", (ORIGIN,))
    backup_dir = tmp_path / "backup"
    backup_dir.mkdir(mode=0o700)
    backup = backup_dir / "workbench.sqlite3"
    with auth.store.connection() as source, closing(sqlite3.connect(backup)) as destination:
        source.backup(destination)
    if backup_version != 3:
        downgrade_auth_for_restore(backup, backup_version)
    receipt = backup_dir / "receipt.json"
    receipt.write_text(
        json.dumps(
            dict(
                format="workbench-backup-v1",
                role="workbench",
                integrity="ok",
                database=backup.name,
                sha256=file_sha256(backup),
            )
        )
    )
    changed_hash = pr103_hash("current-password888")
    with auth.store.transaction() as connection:
        connection.execute(
            "UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (first["user_id"],)
        )
        connection.execute(
            "UPDATE wb_auth_local_credentials SET password_hash=?,disabled_at=17,failed_attempts=3,locked_until=2000000000 WHERE user_id=?",
            (changed_hash, first["user_id"]),
        )
        connection.execute(
            "DELETE FROM wb_auth_local_credentials WHERE user_id=?", (removed["user_id"],)
        )
    if latest_version != 3:
        downgrade_auth_for_restore(database, latest_version)
    before = snapshot(database)
    journal = current / "journal.jsonl"
    journal.write_text("")
    journal.chmod(0o600)
    target = tmp_path / "restored"
    assert stage_restore(receipt, database, journal, target, execute=True, clock=lambda: NOW)[
        "allSessionsRevoked"
    ]
    assert snapshot(database) == before
    restored = AuthStore(target / "workbench.sqlite3")
    with restored.connection() as connection:
        assert connection.execute("SELECT version FROM wb_auth_schema").fetchall() == [(3,)]
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        assert connection.execute("SELECT COUNT(*) FROM wb_auth_sessions").fetchone() == (0,)
        credentials = connection.execute("SELECT * FROM wb_auth_local_credentials").fetchall()
        if latest_version == 1:
            assert credentials == []
        else:
            assert len(credentials) == 1
            assert credentials[0][:8] == before["wb_auth_local_credentials"][0][:8]
            assert credentials[0][8:] == ((0, None) if latest_version == 2 else (3, 2000000000))
            assert passwords.verify_password("current-password888", credentials[0][3])
            assert not passwords.verify_password("oldpass888", credentials[0][3])
            assert connection.execute(
                "SELECT auth_provider,github_id,github_login,username,display_name,status FROM wb_auth_members WHERE user_id=?",
                (first["user_id"],),
            ).fetchone() == ("local", None, "", "RestoredLocal", "RestoredLocal", "disabled")


def test_v2_local_member_without_credential_preserves_fallback_name(tmp_path):
    database = tmp_path / "workbench.sqlite3"
    production_database(database, 2)
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute(
            "INSERT INTO wb_auth_members VALUES('no-credential',NULL,'FallbackName',0,'active',5,1,1,NULL,'local')"
        )
    auth, client = service_for(database)
    member = auth.store.require_active_member("no-credential").public()
    assert member["username"] == member["display_name"] == "FallbackName"
    assert member["github_id"] is member["github_login"] is None
    assert member["auth_provider"] == member["auth_kind"] == "local"
    assert signin(client, "FallbackName", PR103_PASSWORD).status_code == 401
