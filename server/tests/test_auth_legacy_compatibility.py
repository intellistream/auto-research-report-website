"""Synthetic v1 SQLite fixture produced by the pre-split auth implementation.

No upstream package or research engine is imported by this test or website auth.
The fixture contains only controlled identities, cookies and invented content.
"""

import json
import sqlite3
from contextlib import closing
from pathlib import Path

import pytest
from fastapi import Depends, FastAPI, HTTPException
from fastapi.testclient import TestClient

from research_workbench.auth import (
    AuthConfig,
    AuthError,
    AuthService,
    AuthStore,
    CurrentMember,
    GitHubIdentity,
    GitHubUnavailable,
    require_member,
)

FIXTURES = Path(__file__).parent / "fixtures" / "auth"


class LegacyIdentityProvider:
    def __init__(self, metadata):
        self.metadata = metadata
        self.calls = []
        self.identity = GitHubIdentity(201, "renamed-alice")

    def authorization_url(self, state, challenge):
        return "https://github.com/login/oauth/authorize?state=" + state

    async def identity_from_code(self, code, verifier):
        self.calls.append((code, verifier))
        if code != "controlled-legacy-code":
            raise GitHubUnavailable()
        return self.identity

    async def resolve_identity(self, login):
        raise GitHubUnavailable()


def rows(database):
    with closing(sqlite3.connect(database)) as connection, connection:
        names = connection.execute(
            "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
        ).fetchall()
        return {
            name: connection.execute('SELECT * FROM "' + name + '" ORDER BY rowid').fetchall()
            for (name,) in names
        }


@pytest.fixture
def legacy(tmp_path):
    metadata = json.loads((FIXTURES / "legacy-auth-v1.json").read_text())
    database = tmp_path / "old-workbench.sqlite3"
    with closing(sqlite3.connect(database)) as connection, connection:
        connection.executescript((FIXTURES / "legacy-auth-v1.sql").read_text())
    clock = [metadata["controlled_now"]]
    config = AuthConfig(
        metadata["origin"],
        "controlled-client-id",
        "controlled-client-secret",
        bootstrap_github_id=101,
    )
    return database, metadata, clock, config


def installed(legacy, *, config=None):
    database, metadata, clock, default_config = legacy
    config = config or default_config
    store = AuthStore(database, clock=lambda: clock[0])
    provider = LegacyIdentityProvider(metadata)
    service = AuthService(config, store, provider)
    app = FastAPI()
    service.install(app)

    # Test-only representative historical read, using the real session dependency.
    # T02 owns production study/report routes and its additional parent checks.
    @app.get("/api/compatibility-history/{record_id}")
    def history(record_id: str, member: CurrentMember = Depends(require_member)):
        with store.connection() as connection:
            record = connection.execute(
                "SELECT id,owner,title,body,charged FROM migration_unrelated_private_sentinel WHERE id=? AND owner=?",
                (record_id, member.user_id),
            ).fetchone()
        if not record:
            raise HTTPException(404, "not found")
        return {
            "id": record[0],
            "title": record[2],
            "report_bytes": list(record[3]),
            "charged": record[4],
        }

    @app.post("/api/compatibility-write")
    def write(member: CurrentMember = Depends(require_member)):
        return {"user_id": member.user_id}

    return (
        service,
        provider,
        TestClient(app, base_url=config.workbench_origin, follow_redirects=False),
    )


def send_legacy_cookie(client, service, token):
    # Exact original host-only cookie name, not a new session-creation shortcut.
    client.cookies.set(service.config.cookie_prefix + "session", token)


def original_csrf(metadata, token_name="alice_one"):
    import hashlib
    import hmac

    token = metadata["tokens"][token_name]
    return {
        "Origin": metadata["origin"],
        "X-CSRF-Token": hmac.new(
            token.encode("ascii"), b"workbench-csrf-v1", hashlib.sha256
        ).hexdigest(),
    }


def test_initialization_keeps_every_old_row_table_and_user_version(legacy):
    database = legacy[0]
    before = rows(database)
    installed(legacy)
    after = rows(database)
    assert after.pop("wb_auth_local_credentials") == []
    assert after.pop("wb_auth_schema") == [(3,)]
    before.pop("wb_auth_schema")
    old_members = before.pop("wb_auth_members")
    after.pop("wb_auth_members")
    assert after == before
    with closing(sqlite3.connect(database)) as connection, connection:
        assert (
            connection.execute(
                "SELECT user_id,github_id,github_login,is_admin,status,daily_generation_limit,active_job_limit,created_at,last_login_at FROM wb_auth_members ORDER BY rowid"
            ).fetchall()
            == old_members
        )
        assert connection.execute(
            "SELECT auth_provider,username,display_name FROM wb_auth_members ORDER BY rowid"
        ).fetchall() == [("github", row[2], row[2]) for row in old_members]
        assert connection.execute("PRAGMA foreign_key_check").fetchall() == []
        assert connection.execute("PRAGMA user_version").fetchone() == (42,)
        assert connection.execute("SELECT version FROM wb_auth_schema").fetchall() == [(3,)]


@pytest.mark.parametrize("token_name", ["alice_one", "alice_two"])
def test_original_live_cookie_and_csrf_are_accepted_without_relogin(legacy, token_name):
    _, metadata, _, _ = legacy
    service, _, client = installed(legacy)
    send_legacy_cookie(client, service, metadata["tokens"][token_name])
    response = client.get("/api/session")
    assert response.status_code == 200
    assert response.json()["member"]["user_id"] == metadata["members"]["alice"]["user_id"]
    assert response.json()["member"]["daily_generation_limit"] == 0
    assert response.json()["member"]["active_job_limit"] == 3
    headers = original_csrf(metadata, token_name)
    assert response.json()["csrf_token"] == headers["X-CSRF-Token"]
    assert client.post("/api/compatibility-write", headers=headers).status_code == 200
    history = client.get("/api/compatibility-history/legacy-study")
    assert history.status_code == 200
    assert history.json()["report_bytes"] == list(b"controlled old report bytes\x00\xff")
    assert history.json()["charged"] == 3


def test_same_loopback_cookie_convention_survives_runtime_path_change(legacy):
    _, metadata, _, _ = legacy
    config = AuthConfig(
        "http://127.0.0.1:8123",
        "controlled-client-id",
        "controlled-client-secret",
        bootstrap_github_id=101,
        development_http=True,
    )
    service, _, client = installed(legacy, config=config)
    assert service.config.cookie_prefix == "workbench_"
    send_legacy_cookie(client, service, metadata["tokens"]["alice_one"])
    assert client.get("/api/session").status_code == 200


@pytest.mark.parametrize(
    "token_name,code,status",
    [("bob_revoked", "session_revoked", 401), ("disabled", "member_disabled", 403)],
)
def test_legacy_revocation_and_disabled_facts_are_not_reset(legacy, token_name, code, status):
    _, metadata, _, _ = legacy
    service, _, client = installed(legacy)
    send_legacy_cookie(client, service, metadata["tokens"][token_name])
    response = client.get("/api/session")
    assert response.status_code == status
    assert response.json()["detail"]["code"] == code


def test_reenable_legacy_member_keeps_old_cookie_revoked(legacy):
    _, metadata, _, _ = legacy
    service, _, admin = installed(legacy)
    send_legacy_cookie(admin, service, metadata["tokens"]["admin"])
    target = metadata["members"]["disabled-member"]["user_id"]
    assert (
        admin.patch(
            "/api/admin/members/" + target,
            json={"status": "active"},
            headers=original_csrf(metadata, "admin"),
        ).status_code
        == 200
    )
    with pytest.raises(AuthError) as error:
        service.store.authenticate(metadata["tokens"]["disabled"], 86400)
    assert error.value.detail["code"] == "session_revoked"


def test_pending_oauth_cookie_state_and_pkce_continue_after_migration(legacy):
    _, metadata, _, _ = legacy
    service, provider, client = installed(legacy)
    pending = metadata["oauth"]
    client.cookies.set(service.config.cookie_prefix + "oauth", pending["binding"])
    response = client.get(
        "/auth/github/callback",
        params={"state": pending["state"], "code": "controlled-legacy-code"},
    )
    assert response.status_code == 303
    assert response.headers["location"] == "/research#/studies/legacy-study"
    assert provider.calls == [("controlled-legacy-code", pending["verifier"])]
    current = client.get("/api/session")
    assert current.status_code == 200
    assert current.json()["member"]["user_id"] == metadata["members"]["alice"]["user_id"]
    assert current.json()["member"]["github_login"] == "renamed-alice"
    assert current.json()["member"]["daily_generation_limit"] == 0
    client.cookies.set(service.config.cookie_prefix + "oauth", pending["binding"])
    client.get(
        "/auth/github/callback",
        params={"state": pending["state"], "code": "controlled-legacy-code"},
    )
    assert len(provider.calls) == 1
    assert client.get("/api/session").status_code == 401


def test_pending_admin_confirmation_and_original_audit_are_preserved(legacy):
    database, metadata, _, _ = legacy
    before = rows(database)["wb_auth_audit"]
    service, _, admin = installed(legacy)
    send_legacy_cookie(admin, service, metadata["tokens"]["admin"])
    response = admin.post(
        "/api/admin/members",
        json={"confirmation_token": metadata["pending_confirmation"]},
        headers=original_csrf(metadata, "admin"),
    )
    assert response.status_code == 200
    assert response.json()["member"]["github_id"] == 501
    assert (
        admin.post(
            "/api/admin/members",
            json={"confirmation_token": metadata["pending_confirmation"]},
            headers=original_csrf(metadata, "admin"),
        ).status_code
        == 409
    )
    after = rows(database)["wb_auth_audit"]
    assert after[: len(before)] == before
    assert after[-1][2] == "member.admit"
    assert after[-1][1] == metadata["admin"]["user_id"]
    for row in after:
        assert "controlled old private title" not in str(row)
        assert metadata["tokens"]["admin"] not in str(row)


def test_legacy_notice_is_consumed_once_with_same_safe_result(legacy):
    _, metadata, _, _ = legacy
    service, _, client = installed(legacy)
    client.cookies.set(service.config.cookie_prefix + "notice", metadata["notice"])
    response = client.get("/api/session")
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "member_not_allowed"
    assert response.json()["detail"]["github_login"] == "not-admitted"
    assert client.get("/api/session").status_code == 401


def test_existing_admin_keeps_owner_checks_on_the_member_history_route(legacy):
    _, metadata, _, _ = legacy
    service, _, admin = installed(legacy)
    send_legacy_cookie(admin, service, metadata["tokens"]["admin"])
    assert admin.get("/api/admin/members").status_code == 200
    response = admin.get("/api/compatibility-history/legacy-study")
    assert response.status_code == 404
    assert "controlled old private title" not in response.text


def test_quota_resolver_reads_original_current_policy_in_callers_transaction(legacy):
    _, metadata, _, _ = legacy
    service, _, _ = installed(legacy)
    user_id = metadata["members"]["alice"]["user_id"]
    with service.store.transaction() as connection:
        connection.row_factory = sqlite3.Row
        member = service.store.require_active_member(user_id, connection=connection)
        assert member.user_id == user_id
        assert member.daily_generation_limit == 0
        assert member.active_job_limit == 3
        assert connection.in_transaction


def test_save_both_limits_keeps_original_target_usage_and_safe_audit(legacy):
    database, metadata, _, _ = legacy
    service, _, admin = installed(legacy)
    send_legacy_cookie(admin, service, metadata["tokens"]["admin"])
    target = metadata["members"]["alice"]["user_id"]
    before_history = rows(database)["migration_unrelated_private_sentinel"]
    response = admin.patch(
        "/api/admin/members/" + target,
        json={"daily_generation_limit": 7, "active_job_limit": 2},
        headers=original_csrf(metadata, "admin"),
    )
    assert response.status_code == 200
    assert response.json()["member"]["user_id"] == target
    assert response.json()["member"]["daily_generation_limit"] == 7
    assert response.json()["member"]["active_job_limit"] == 2
    assert rows(database)["migration_unrelated_private_sentinel"] == before_history
    audit = rows(database)["wb_auth_audit"][-1]
    assert audit[1:4] == (metadata["admin"]["user_id"], "member.limits.update", target)
    assert audit[-1] == "success"
    assert metadata["tokens"]["admin"] not in str(audit)
    assert "controlled old private title" not in str(audit)
    with service.store.transaction() as connection:
        fresh = service.store.require_active_member(target, connection=connection)
        assert (fresh.daily_generation_limit, fresh.active_job_limit) == (7, 2)


def test_logout_all_revokes_both_original_device_tokens(legacy):
    _, metadata, _, config = legacy
    service, _, first = installed(legacy)
    second = TestClient(first.app, base_url=config.workbench_origin, follow_redirects=False)
    send_legacy_cookie(first, service, metadata["tokens"]["alice_one"])
    send_legacy_cookie(second, service, metadata["tokens"]["alice_two"])
    assert first.get("/api/session").status_code == 200
    assert second.get("/api/session").status_code == 200
    assert first.post("/api/session/logout-all", headers=original_csrf(metadata)).status_code == 204
    assert first.get("/api/session").status_code == 401
    assert second.get("/api/session").status_code == 401


def test_original_session_deadlines_still_apply_after_module_move(legacy):
    _, metadata, clock, _ = legacy
    service, _, client = installed(legacy)
    send_legacy_cookie(client, service, metadata["tokens"]["alice_one"])
    clock[0] += 86400
    response = client.get("/api/session")
    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "session_expired"
