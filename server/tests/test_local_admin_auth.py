"""Real local credentials, HTTP boundaries, bounded abuse and private offline operations."""

import asyncio
import json
import os
import sqlite3
import stat
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from dataclasses import replace

import httpx
import pytest
from fastapi import Depends, FastAPI
from fastapi.testclient import TestClient

from research_workbench import operations
from research_workbench.auth import (
    AuthConfig,
    AuthService,
    AuthStore,
    GitHubIdentity,
    passwords,
    require_member,
)
from research_workbench.auth.local_admin import manage_local_admin
from research_workbench.auth.rate_limit import LocalLoginGuard
from research_workbench.auth.security import fingerprint

ORIGIN = "https://local-login.example.test"
PASSWORD = "controlled-password-for-tests"


def test_password_format_strength_and_random_salts():
    first, second = passwords.hash_password(PASSWORD), passwords.hash_password(PASSWORD)
    assert first.startswith("scrypt$16384$8$1$")
    assert bool(first != second)
    assert passwords.verify_password(PASSWORD, first)
    assert not passwords.verify_password("wrong", first)
    generated = passwords.generate_local_password()
    assert len(generated) == 43 and all(c.isalnum() or c in "-_" for c in generated)


@pytest.mark.parametrize("value", ["short", "x" * 15, "x" * 257, " " * 16, "x" * 16 + "\x00"])
def test_password_creation_rejects_invalid_values(value):
    with pytest.raises(ValueError):
        passwords.hash_password(value)


@pytest.mark.parametrize(
    "value",
    ["", "scrypt", "scrypt$2$8$1$a$b", "scrypt$1073741824$8$1$a$b", "scrypt$16384$8$1$!$!", None],
)
def test_malformed_hashes_fail_closed(value):
    assert not passwords.verify_password(PASSWORD, value)


def test_hash_parser_refuses_noncanonical_lengths_and_work_factors():
    parts = passwords.hash_password(PASSWORD).split("$")
    for index, value in (
        (1, "016384"),
        (2, "1"),
        (3, "100"),
        (4, "a" * 22),
        (5, "a" * 42),
        (5, parts[5] + "="),
    ):
        changed = parts.copy()
        changed[index] = value
        assert not passwords.verify_password(PASSWORD, "$".join(changed))
    assert not passwords.verify_password("\ud800", passwords.DUMMY_PASSWORD_HASH)


def test_username_validation_and_normalization():
    assert passwords.validate_local_username("IntelliStream") == "IntelliStream"
    assert passwords.normalize_local_username(" IntelliStream ") == "intellistream"
    for value in ("A", "a.b-c_d", "admin-", "a" * 64):
        assert passwords.validate_local_username(value) == value
    for value in ("", "a" * 65, "a b", "a\x00b", "_admin", "a" * 63 + "-", "管理员"):
        with pytest.raises(ValueError):
            passwords.validate_local_username(value)


@pytest.fixture
def local(tmp_path):
    output = tmp_path / "password"
    receipt = manage_local_admin(tmp_path / "site", "IntelliStream", password_out=output)
    now = [1800000000.0]
    config = AuthConfig(ORIGIN, "controlled", "controlled", bootstrap_github_id=101)
    store = AuthStore(tmp_path / "site/workbench.sqlite3", clock=lambda: now[0])
    service = AuthService(config, store)
    app = FastAPI()
    service.install(app)

    @app.post("/api/protected-write")
    def write(member=Depends(require_member)):
        return {"user_id": member.user_id}

    return service, store, now, TestClient(app, base_url=ORIGIN), receipt, output


def login(client, password, username="IntelliStream", **kwargs):
    return client.post(
        "/auth/local/login",
        json={"username": username, "password": password},
        headers={"Origin": ORIGIN},
        **kwargs,
    )


def audit_rows(store):
    with store.connection() as connection:
        return connection.execute(
            "SELECT actor_user_id,action,target_user_id,result FROM wb_auth_audit"
        ).fetchall()


def test_login_cookies_csrf_members_and_session_rotation(local):
    service, store, _, client, receipt, output = local
    password = output.read_text().strip()
    first = login(client, password)
    assert first.status_code == 200
    member = first.json()["member"]
    assert member["github_id"] is None and member["auth_kind"] == "local" and member["is_admin"]
    assert member["user_id"] == receipt["userId"]
    assert set(member) == {
        "user_id",
        "github_id",
        "github_login",
        "is_admin",
        "status",
        "daily_generation_limit",
        "active_job_limit",
        "auth_kind",
        "auth_provider",
        "username",
        "display_name",
    }
    token = client.cookies.get("__Host-workbench_session")
    cookies = first.headers.get_list("set-cookie")
    session_cookie = next(c for c in cookies if c.startswith("__Host-workbench_session="))
    assert all(part in session_cookie for part in ("HttpOnly", "Secure", "SameSite=lax", "Path=/"))
    assert len(token) == 43 and "no-store" in first.headers["cache-control"]
    assert client.get("/api/session").json()["member"] == member
    members = client.get("/api/admin/members")
    assert members.status_code == 200 and "password_hash" not in members.text
    headers = {"Origin": ORIGIN, "X-CSRF-Token": first.json()["csrf_token"]}
    assert client.post("/api/protected-write", headers=headers).status_code == 200
    assert client.post("/api/protected-write", headers={"Origin": ORIGIN}).status_code == 403
    second = login(client, password)
    assert second.status_code == 200 and client.cookies.get(service._name("session")) != token
    with store.connection() as connection:
        assert connection.execute(
            "SELECT revoke_reason FROM wb_auth_sessions WHERE token_hash=?", (fingerprint(token),)
        ).fetchone() == ("session_replaced",)
        assert (
            connection.execute(
                "SELECT last_login_at FROM wb_auth_members WHERE user_id=?", (receipt["userId"],)
            ).fetchone()[0]
            == store.clock()
        )
    headers["X-CSRF-Token"] = second.json()["csrf_token"]
    assert client.post("/api/session/logout", headers=headers).status_code == 204
    assert client.get("/api/session").status_code == 401
    assert any(
        row[1:] == ("auth.local.login", receipt["userId"], "success") for row in audit_rows(store)
    )


@pytest.mark.parametrize(
    "condition",
    ["wrong", "credential_disabled", "member_disabled", "nonadmin", "github"],
)
def test_uniform_failures_dummy_work_and_existing_session_preserved(local, monkeypatch, condition):
    service, store, _, client, receipt, output = local
    previous = store.create_session(GitHubIdentity(101, "admin"), 1000)
    client.cookies.set(service._name("session"), previous)
    with store.transaction() as connection:
        if condition == "credential_disabled":
            connection.execute("UPDATE wb_auth_local_credentials SET disabled_at=1")
        elif condition == "member_disabled":
            connection.execute(
                "UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (receipt["userId"],)
            )
        elif condition == "nonadmin":
            connection.execute(
                "UPDATE wb_auth_members SET is_admin=0 WHERE user_id=?", (receipt["userId"],)
            )
        elif condition == "github":
            connection.execute(
                "UPDATE wb_auth_members SET auth_provider='github',github_id=202 WHERE user_id=?",
                (receipt["userId"],),
            )
    calls = []

    def verify(password, encoded):
        calls.append(encoded == passwords.DUMMY_PASSWORD_HASH)
        return False

    monkeypatch.setattr(passwords, "verify_password", verify)
    # A caller must not be able to distinguish account states by the response.
    unknown = login(client, "wrong", "unknown")
    response = login(client, "wrong")
    assert unknown.status_code == response.status_code == 401
    assert not unknown.headers.get_list("set-cookie")
    assert response.json() == unknown.json()
    detail = response.json()["detail"]
    assert detail["code"] == "invalid_credentials" and detail["message"].strip()
    assert set(detail) == {"code", "message"}
    assert response.headers["cache-control"] == "no-store" and response.headers["vary"] == "Cookie"
    assert calls == [True, condition == "github"]
    assert not response.headers.get_list("set-cookie")
    assert client.get("/api/session").status_code == 200
    assert audit_rows(store)[-1][3] == "invalid_credentials"


@pytest.mark.parametrize("kind", ["ip", "username"])
def test_dual_rate_limits_block_hashing_bound_audits_and_recover(local, monkeypatch, kind):
    service, store, now, client, _, _ = local
    config = replace(service.config, local_login_ip_rate_limit=3, local_login_account_rate_limit=3)
    for name, limit in (
        ("local_login_ip", config.local_login_ip_rate_limit),
        ("local_login_account", config.local_login_account_rate_limit),
    ):
        service._rate_limits[name].limit = limit
    calls = []
    monkeypatch.setattr(passwords, "verify_password", lambda *args: calls.append(True) or False)

    def send(i):
        peer = (
            client
            if kind == "ip"
            else TestClient(client.app, base_url=ORIGIN, client=(f"192.0.2.{i}", 1234))
        )
        return login(peer, "bad", f"missing-{i}" if kind == "ip" else "IntelliStream")

    for i in range(3):
        assert send(i).status_code == 401
    # Repeated denials must not repeat the password check or audit entry.
    for i in range(2):
        response = send(i + 3)
        assert response.status_code == 429
        assert (
            int(response.headers["retry-after"]) > 0
            and response.headers["cache-control"] == "no-store"
        )
        assert response.json()["detail"]["code"] == "rate_limited"
    assert len(calls) == 3
    assert sum(row[3] == "rate_limited" for row in audit_rows(store)) == 1
    now[0] += 301
    assert send(0).status_code == 401 and len(calls) == 4


def test_guard_global_capacity_concurrency_and_success_reset():
    now = [100.0]
    config = AuthConfig(
        ORIGIN,
        local_login_ip_rate_limit=3,
        local_login_username_rate_limit=2,
        rate_limit_max_keys=6,
    )
    guard = LocalLoginGuard(config, clock=lambda: now[0])
    for _ in range(3):
        ticket, _, _ = guard.check("same-ip", "same-name")
        assert ticket is not None
        guard.finish(ticket, success=True)
    assert guard.check("same-ip", "different-name")[0] is None
    guard.reset()
    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(lambda i: guard.check(str(i), str(i)), range(100)))
    assert sum(r[0] is not None for r in results) == 3 and len(guard.buckets) <= 6
    assert sum(r[2] for r in results) == 1
    now[0] += 301
    assert guard.check("new", "new")[0] is not None
    guard = LocalLoginGuard(replace(config, rate_limit_max_keys=1000), clock=lambda: now[0])
    results = [guard.check(str(i), str(i)) for i in range(100)]
    assert sum(r[0] is not None for r in results) == 30
    assert sum(r[2] for r in results) == 1


@pytest.mark.parametrize(
    "field",
    [
        "local_login_ip_rate_limit",
        "local_login_username_rate_limit",
        "local_login_window_seconds",
        "local_login_lockout_seconds",
    ],
)
def test_positive_integer_configuration(field):
    for value in (0, -1, True, 1.5, "10"):
        with pytest.raises(ValueError):
            AuthConfig(ORIGIN, **{field: value})


@pytest.mark.parametrize(
    "change,status,code",
    [
        ({"headers": {}}, 403, "origin_rejected"),
        ({"headers": {"Origin": "https://wrong.example"}}, 403, "origin_rejected"),
        ({"headers": {"Origin": ORIGIN, "Sec-Fetch-Site": "cross-site"}}, 403, "origin_rejected"),
        ({"headers": [("Origin", ORIGIN), ("Origin", ORIGIN)]}, 403, "origin_rejected"),
        ({"headers": {"Origin": ORIGIN, "Host": "wrong.example"}}, 400, "invalid_host"),
        (
            {"content": "plain", "headers": {"Origin": ORIGIN, "Content-Type": "text/plain"}},
            415,
            "json_required",
        ),
        (
            {
                "content": "x" * 4097,
                "headers": {"Origin": ORIGIN, "Content-Type": "application/json"},
            },
            413,
            "input_too_large",
        ),
        (
            {"json": {"username": "x", "password": "secret", "extra": "private"}},
            400,
            "invalid_input",
        ),
        ({"json": {"username": 123, "password": "secret"}}, 400, "invalid_input"),
        ({"json": {"username": "x", "password": "x" * 257}}, 400, "invalid_input"),
    ],
)
def test_standalone_service_request_boundary(local, change, status, code):
    service = local[0]
    # No middleware: prove AuthService itself enforces Host/Origin/body constraints.
    app = FastAPI()
    app.state.workbench_auth = service
    app.include_router(service.router)
    client = TestClient(app, base_url=ORIGIN)
    request = {
        "json": {"username": "IntelliStream", "password": "secret"},
        "headers": {"Origin": ORIGIN},
    }
    if "content" in change:
        request.pop("json")
    request.update(change)
    response = client.post("/auth/local/login", **request)
    assert response.status_code == status and response.json()["detail"]["code"] == code
    assert "secret" not in response.text and "private" not in response.text


def test_scrypt_runs_off_event_loop_and_rotation_during_verification_is_rejected(
    local, monkeypatch
):
    service, store, _, client, _, output = local
    started, release = threading.Event(), threading.Event()
    original = passwords.verify_password

    def slow(*args):
        started.set()
        assert release.wait(5)
        return original(*args)

    monkeypatch.setattr(passwords, "verify_password", slow)

    async def exercise():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=client.app), base_url=ORIGIN
        ) as peer:
            pending = asyncio.create_task(
                peer.post(
                    "/auth/local/login",
                    json={"username": "IntelliStream", "password": output.read_text().strip()},
                    headers={"Origin": ORIGIN},
                )
            )
            try:
                assert await asyncio.to_thread(started.wait, 2)
                assert (await asyncio.wait_for(peer.get("/api/session"), 1)).status_code == 401
                with store.transaction() as connection:
                    connection.execute("UPDATE wb_auth_local_credentials SET disabled_at=1")
            finally:
                release.set()
            assert (await pending).status_code == 403

    asyncio.run(exercise())


def test_cli_receipt_rotation_disable_and_no_secret_output(local, monkeypatch, capsys):
    service, store, _, client, receipt, output = local
    previous_password = output.read_text().strip()
    assert login(client, previous_password).status_code == 200
    token = client.cookies.get(service._name("session"))
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "operations",
            "local-admin",
            "rotate-password",
            "--data-dir",
            str(store.database_path.parent),
            "--username",
            "intellistream",
            "--password-out",
            str(output),
        ],
    )
    operations.main()
    captured = capsys.readouterr()
    data = json.loads(captured.out)
    new_password = output.read_text().strip()
    assert data["userId"] == receipt["userId"] and data["rotated"]
    assert data["passwordOutMode"] == "0600" and data["authKind"] == "local"
    assert bool(previous_password != new_password)
    assert not any(
        secret in captured.out + captured.err
        for secret in (previous_password, new_password, "scrypt$")
    )
    assert not list(output.parent.glob(".local-admin-*.tmp"))
    if os.name == "posix":
        assert stat.S_IMODE(output.stat().st_mode) == 0o600
    with store.connection() as connection:
        assert connection.execute(
            "SELECT revoke_reason FROM wb_auth_sessions WHERE token_hash=?", (fingerprint(token),)
        ).fetchone() == ("password_rotated",)
    assert login(client, previous_password).status_code == 401
    assert login(client, new_password).status_code == 200
    manage_local_admin(store.database_path.parent, "IntelliStream", action="disable")
    assert client.get("/api/session").status_code == 403
    assert login(client, new_password).status_code == 403
    result = manage_local_admin(
        store.database_path.parent, "IntelliStream", password_out=output, rotate=True
    )
    assert result["rotated"] and result["status"] == "active"
    assert login(client, output.read_text().strip()).status_code == 200
    events = audit_rows(store)
    assert {
        "local_admin.provision",
        "local_admin.rotate_password",
        "local_admin.disable",
        "auth.local.login",
    } <= {r[1] for r in events}
    assert not any(secret in str(events) for secret in (previous_password, new_password, "scrypt$"))


def test_cli_refuses_existing_user_last_admin_and_bad_paths(tmp_path):
    output = tmp_path / "password"
    root = tmp_path / "site"
    manage_local_admin(root, "IntelliStream", password_out=output)
    original = output.read_bytes()
    with pytest.raises(ValueError):
        manage_local_admin(root, "INTELLISTREAM", password_out=output)
    assert bool(output.read_bytes() == original)
    with pytest.raises(ValueError):
        manage_local_admin(root, "IntelliStream", action="disable")
    for destination in (
        "relative-password",
        tmp_path / ".." / "password",
        tmp_path,
        root / "workbench.sqlite3",
    ):
        with pytest.raises(ValueError):
            manage_local_admin(root, "new-admin", password_out=destination)
    assert not list(tmp_path.glob(".local-admin-*.tmp"))


@pytest.mark.skipif(
    os.name != "posix", reason="Linux ownership, symlinks and private mode enforcement"
)
def test_password_file_rejects_symlink_parents_public_directories_and_wrong_owner(
    tmp_path, monkeypatch
):
    root = tmp_path / "site"
    private = tmp_path / "private"
    private.mkdir(mode=0o700)
    target = private / "output"
    target.write_text("untouched")
    linked = tmp_path / "linked"
    linked.symlink_to(private, target_is_directory=True)
    file_link = private / "link"
    file_link.symlink_to(target)
    for path in (linked / "output", file_link):
        with pytest.raises(ValueError):
            manage_local_admin(root, "IntelliStream", password_out=path)
    for mode in (0o755, 0o777, 0o710):
        private.chmod(mode)
        with pytest.raises(ValueError):
            manage_local_admin(root, "IntelliStream", password_out=target)
    private.chmod(0o700)
    monkeypatch.setattr(os, "geteuid", lambda: private.stat().st_uid + 1)
    with pytest.raises(ValueError):
        manage_local_admin(root, "IntelliStream", password_out=target)
    assert target.read_text() == "untouched" and not root.exists()


def test_database_guards_are_read_only_and_temp_file_is_cleaned_on_transaction_failure(
    tmp_path, monkeypatch
):
    output = tmp_path / "password"
    for kind in ("legacy", "v2", "pending"):
        root = tmp_path / kind
        root.mkdir(mode=0o700)
        database = root / "workbench.sqlite3"
        with closing(sqlite3.connect(database)) as connection, connection:
            connection.executescript(
                "CREATE TABLE jobs(id TEXT);"
                if kind == "legacy"
                else "CREATE TABLE wb_research_meta(version INT); INSERT INTO wb_research_meta VALUES(2);"
            )
        if kind == "pending":
            (root / "restore-pending.json").write_text("{}")
        before = database.read_bytes()
        with pytest.raises(ValueError):
            manage_local_admin(root, "IntelliStream", password_out=output)
        assert database.read_bytes() == before and not output.exists()

    def fail(*args, **kwargs):
        raise RuntimeError("controlled database failure")

    monkeypatch.setattr(AuthStore, "_audit", fail)
    with pytest.raises(RuntimeError):
        manage_local_admin(tmp_path / "new", "IntelliStream", password_out=output)
    assert not output.exists() and not list(tmp_path.glob(".local-admin-*.tmp"))
    with closing(sqlite3.connect(tmp_path / "new/workbench.sqlite3")) as connection, connection:
        assert connection.execute("SELECT count(*) FROM wb_auth_members").fetchone()[0] == 0


@pytest.mark.parametrize("versions", [[0], [-1], [4], [1, 2], []])
def test_unknown_auth_versions_never_mutate_database(tmp_path, versions):
    database = tmp_path / "future.sqlite3"
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.execute("CREATE TABLE wb_auth_schema(version INTEGER)")
        connection.executemany("INSERT INTO wb_auth_schema VALUES(?)", [(v,) for v in versions])
    before = database.read_bytes()
    with pytest.raises(ValueError):
        AuthStore(database).initialize()
    assert database.read_bytes() == before


def test_bootstrap_before_after_local_admin_and_schema_identity_constraints(tmp_path):
    output = tmp_path / "password"
    manage_local_admin(tmp_path / "site", "IntelliStream", password_out=output)
    store = AuthStore(tmp_path / "site/workbench.sqlite3")
    config = AuthConfig(ORIGIN, "test", "test", bootstrap_github_id=101)
    store.bootstrap_admin(config)
    store.bootstrap_admin(config)
    with store.connection() as connection:
        assert (
            connection.execute(
                "SELECT count(*) FROM wb_auth_members WHERE github_id=101"
            ).fetchone()[0]
            == 1
        )
        for kind, github in (("local", 1), ("github", None), ("github", 0), ("github", -1)):
            with pytest.raises(sqlite3.IntegrityError):
                connection.execute(
                    "INSERT INTO wb_auth_members(user_id,github_id,github_login,is_admin,status,daily_generation_limit,active_job_limit,created_at,last_login_at,auth_provider) VALUES('bad',?,'bad',1,'active',5,1,0,NULL,?)",
                    (github, kind),
                )
        assert not connection.execute("PRAGMA foreign_key_check").fetchall()


def test_cli_provision_config_rotate_flag_disable_and_safe_rejection(tmp_path, monkeypatch, capsys):
    config = tmp_path / "config.json"
    root, output = tmp_path / "site", tmp_path / "password"
    config.write_text(
        json.dumps(
            {
                "WORKBENCH_ORIGIN": ORIGIN,
                "WORKBENCH_DATA_DIR": str(root),
                "WORKBENCH_WEB_DIR": str(tmp_path / "web"),
            }
        )
    )
    config.chmod(0o600)

    def run(action, *extra):
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "operations",
                "local-admin",
                action,
                "--config",
                str(config),
                "--username",
                "IntelliStream",
                *extra,
            ],
        )
        operations.main()
        captured = capsys.readouterr()
        assert "scrypt$" not in captured.out + captured.err
        if output.exists():
            assert output.read_text().strip() not in captured.out + captured.err
        return json.loads(captured.out)

    first = run("provision", "--password-out", str(output))
    assert first["operation"] == "local-admin.provision" and not first["rotated"]
    assert first["username"] == "IntelliStream" and first["isAdmin"]
    with pytest.raises(SystemExit) as error:
        run("provision", "--password-out", str(output))
    assert error.value.code == 2
    assert "Operation refused" in capsys.readouterr().err
    assert run("provision", "--password-out", str(output), "--rotate")["rotated"]
    store = AuthStore(root / "workbench.sqlite3")
    store.bootstrap_admin(AuthConfig(ORIGIN, "controlled", "controlled", bootstrap_github_id=101))
    receipt = run("disable")
    assert receipt["status"] == "disabled" and "passwordOut" not in receipt


def test_local_audit_classification_exposes_only_safe_fields(local):
    from research_workbench.admin import audit_page

    _, store, _, _, receipt, _ = local
    with store.transaction() as connection:
        connection.execute(
            "CREATE TABLE wb_research_audit(sequence INT,actor_user_id TEXT,action TEXT,study_id TEXT,job_id TEXT,at REAL,result TEXT)"
        )
        for action in ("local_admin.rotate_password", "local_admin.disable"):
            store._audit(connection, None, action, receipt["userId"])
        for result in ("invalid_credentials", "rate_limited", "local_disabled", "admin_required"):
            store._audit(connection, None, "auth.local.login", result=result)
    system = audit_page(store.database_path, limit=100, offset=0, actor="系统")
    assert {"local_admin.provision", "local_admin.rotate_password", "local_admin.disable"} <= {
        r["action"] for r in system["events"]
    }
    assert all(row["actorType"] == "system" for row in system["events"])
    denied = audit_page(store.database_path, limit=100, offset=0, result="denied")
    assert denied["total"] == 4 and "password_hash" not in json.dumps(denied)


@pytest.mark.skipif(
    os.name != "posix", reason="Exact private output mode and directory fsync on Linux"
)
def test_password_output_is_synced_before_transaction_and_atomically_replaced(
    tmp_path, monkeypatch
):
    from research_workbench.auth import local_admin

    sync, replace_file = os.fsync, os.replace
    events = []

    def fsync(fd):
        metadata = os.fstat(fd)
        events.append("directory" if stat.S_ISDIR(metadata.st_mode) else "file")
        if stat.S_ISREG(metadata.st_mode):
            assert stat.S_IMODE(metadata.st_mode) == 0o600
        return sync(fd)

    def replace_output(source, destination, **kwargs):
        assert kwargs["src_dir_fd"] == kwargs["dst_dir_fd"]
        assert events[-1] == "file"
        with (
            closing(sqlite3.connect(tmp_path / "site/workbench.sqlite3")) as connection,
            connection,
        ):
            assert (
                connection.execute("SELECT count(*) FROM wb_auth_local_credentials").fetchone()[0]
                == 1
            )
        events.append("replace")
        return replace_file(source, destination, **kwargs)

    monkeypatch.setattr(local_admin.os, "fsync", fsync)
    monkeypatch.setattr(local_admin.os, "replace", replace_output)
    output = tmp_path / "output"
    manage_local_admin(tmp_path / "site", "IntelliStream", password_out=output)
    assert events == ["file", "replace", "directory"]
    assert stat.S_IMODE(output.stat().st_mode) == 0o600
