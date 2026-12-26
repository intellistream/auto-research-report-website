"""Current actor authentication for explicit management reads and owner-only writes.

The test-only principal probe returns IDs, not reports, and is not a proposed
browser API. T02/T04 own archive authorization, content reads and durable audits.
"""

import sqlite3
from uuid import uuid4

import pytest
from fastapi import Depends, HTTPException
from fastapi.testclient import TestClient
from test_workbench_auth import ControlledGitHub, admit, csrf, login

from research_workbench.app import create_app
from research_workbench.auth import (
    AuthConfig,
    AuthError,
    CurrentMember,
    GitHubIdentity,
    require_admin,
)
from research_workbench.config import WorkbenchConfig

ORIGIN = "https://workbench.example.test"


@pytest.fixture
def contract(tmp_path):
    clock = [1800000000.0]
    config = WorkbenchConfig(ORIGIN, tmp_path / "private", minimum_free_bytes=0)
    auth_config = AuthConfig(
        ORIGIN, "controlled-client-id", "controlled-client-secret", bootstrap_github_id=101
    )
    github = ControlledGitHub()
    github.accounts["second-admin"] = GitHubIdentity(501, "second-admin")
    app = create_app(config=config, auth_config=auth_config, github=github, clock=lambda: clock[0])
    with TestClient(app, base_url=ORIGIN, follow_redirects=False) as admin:

        def device():
            # Shares the already-started application, not another dispatcher/lifespan.
            return TestClient(app, base_url=ORIGIN, follow_redirects=False)

        admin_identity = login(admin, github, "admin").json()["member"]
        alice_identity = admit(admin, "alice")
        bob_identity = admit(admin, "bob")
        second_identity = admit(admin, "second-admin")
        auth = app.state.workbench_auth
        # Controlled operator setup only. The product still has no role-promotion API.
        with auth.store.transaction() as connection:
            connection.execute(
                "UPDATE wb_auth_members SET is_admin=1 WHERE user_id=?",
                (second_identity["user_id"],),
            )
        alice, bob, second = device(), device(), device()
        login(alice, github, "alice")
        login(bob, github, "bob")
        login(second, github, "second-admin")

        def create_study(client, name):
            response = client.post(
                "/api/research/studies",
                json={"name": name},
                headers={**csrf(client), "Idempotency-Key": str(uuid4())},
            )
            assert response.status_code == 201
            return response.json()["id"]

        alice_study = create_study(alice, "CONTROLLED-PRIVATE-ALICE-TITLE")
        admin_study = create_study(admin, "CONTROLLED-PRIVATE-ADMIN-TITLE")

        @app.api_route("/api/_auth_contract/principal/{study_id}", methods=["GET", "HEAD"])
        def actor_probe(study_id: str, actor: CurrentMember = Depends(require_admin)):
            # This probe checks only the existing security dependency's actor
            # contract. Real content storage/audit is deliberately not simulated.
            with auth.store.transaction() as connection:
                fresh_actor = auth.store.require_active_member(actor.user_id, connection=connection)
                if not fresh_actor.is_admin:
                    raise HTTPException(403, "admin required")
                row = connection.execute(
                    "SELECT owner_user_id FROM wb_research_studies WHERE id=?", (study_id,)
                ).fetchone()
                if row is None:
                    raise HTTPException(404, "not found")
            return {"actor": fresh_actor.user_id, "owner": row[0], "is_admin": fresh_actor.is_admin}

        yield {
            "app": app,
            "admin": admin,
            "alice": alice,
            "bob": bob,
            "second": second,
            "admin_identity": admin_identity,
            "alice_identity": alice_identity,
            "bob_identity": bob_identity,
            "second_identity": second_identity,
            "alice_study": alice_study,
            "admin_study": admin_study,
            "device": device,
            "auth": auth,
            "config": config,
            "clock": clock,
            "github": github,
            "probe": "/api/_auth_contract/principal/" + alice_study,
        }


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_shared_browser_private_reads_are_bound_to_the_confirmed_login(contract, method):
    admin = contract["admin"]
    alice = contract["alice"].get("/api/session").json()
    current = admin.get("/api/session").json()
    assert alice["read_binding"] != current["read_binding"]
    header = "X-Workspace-Binding"
    assert (
        admin.request(
            method, contract["probe"], headers={header: current["read_binding"]}
        ).status_code
        == 200
    )
    for values in [[alice["read_binding"]], [current["csrf_token"]], [current["read_binding"]] * 2]:
        response = admin.request(
            method, contract["probe"], headers=[(header, value) for value in values]
        )
        assert response.status_code == 401
        assert contract["admin_identity"]["user_id"] not in response.text
    # A stale tab cannot revoke the other tab's new session.
    assert admin.get("/api/session").json()["read_binding"] == current["read_binding"]


@pytest.mark.parametrize("method", ["GET", "HEAD"])
@pytest.mark.parametrize("actor", ["alice", "bob", "anonymous"])
def test_explicit_management_dependency_rejects_members_and_anonymous(contract, method, actor):
    client = contract[actor] if actor != "anonymous" else contract["device"]()
    response = client.request(method, contract["probe"])
    assert response.status_code == (401 if actor == "anonymous" else 403)


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_valid_admin_identity_remains_distinct_from_content_owner(contract, method):
    response = contract["admin"].request(method, contract["probe"])
    assert response.status_code == 200
    assert response.headers["cache-control"] == "no-store"
    if method == "GET":
        assert response.json() == {
            "actor": contract["admin_identity"]["user_id"],
            "owner": contract["alice_identity"]["user_id"],
            "is_admin": True,
        }
        assert "CONTROLLED-PRIVATE" not in response.text


def test_target_disabled_does_not_revoke_current_admin_but_target_itself_is_denied(contract):
    admin, alice = contract["admin"], contract["alice"]
    target = contract["alice_identity"]["user_id"]
    response = admin.patch(
        "/api/admin/members/" + target, json={"status": "disabled"}, headers=csrf(admin)
    )
    assert response.status_code == 200
    assert alice.get("/api/research/studies").status_code == 403
    response = admin.get(contract["probe"])
    assert response.status_code == 200
    assert response.json()["actor"] == contract["admin_identity"]["user_id"]
    assert response.json()["owner"] == target
    # A content reader must not use this target qualification check as its gate.
    with pytest.raises(AuthError):
        contract["auth"].store.require_active_member(target)


@pytest.mark.parametrize("method", ["PATCH", "DELETE"])
@pytest.mark.parametrize("actor", ["admin", "bob"])
def test_actual_member_routes_keep_other_member_writes_forbidden(contract, actor, method):
    client = contract[actor]
    path = "/api/research/studies/" + contract["alice_study"]
    options = {"headers": csrf(client)}
    if method == "PATCH":
        options["json"] = {"name": "MUST-NOT-BE-SAVED"}
    response = client.request(method, path, **options)
    assert response.status_code == 404
    own = contract["alice"].get(path)
    assert own.status_code == 200
    assert own.json()["name"] == "CONTROLLED-PRIVATE-ALICE-TITLE"


def test_admin_owner_route_stays_owner_scoped_while_explicit_role_gate_can_read_identity(contract):
    path = "/api/research/studies/" + contract["alice_study"]
    assert contract["admin"].get(path).status_code == 404
    assert contract["admin"].get(contract["probe"]).status_code == 200
    own = "/api/research/studies/" + contract["admin_study"]
    response = contract["admin"].patch(
        own, json={"name": "OWN-UPDATE"}, headers=csrf(contract["admin"])
    )
    assert response.status_code == 200


def test_operator_disable_is_immediate_and_reenable_does_not_revive_old_session(contract):
    admin, second = contract["admin"], contract["second"]
    user_id = contract["admin_identity"]["user_id"]
    response = second.patch(
        "/api/admin/members/" + user_id, json={"status": "disabled"}, headers=csrf(second)
    )
    assert response.status_code == 200
    assert admin.get(contract["probe"]).status_code == 403
    response = second.patch(
        "/api/admin/members/" + user_id, json={"status": "active"}, headers=csrf(second)
    )
    assert response.status_code == 200
    assert admin.get(contract["probe"]).status_code == 401
    login(admin, contract["github"], "admin")
    assert admin.get(contract["probe"]).status_code == 200


def test_operator_role_is_read_live_and_again_inside_callers_transaction(contract):
    actor = contract["admin_identity"]["user_id"]
    assert contract["admin"].get(contract["probe"]).status_code == 200
    with contract["auth"].store.transaction() as connection:
        connection.execute("UPDATE wb_auth_members SET is_admin=0 WHERE user_id=?", (actor,))
        fresh = contract["auth"].store.require_active_member(actor, connection=connection)
        assert not fresh.is_admin
        assert connection.in_transaction
    assert contract["admin"].get(contract["probe"]).status_code == 403


def test_operator_idle_expiry_rejects_explicit_read(contract):
    contract["clock"][0] += 86400
    response = contract["admin"].get(contract["probe"])
    assert response.status_code == 401
    assert response.json()["detail"]["code"] == "session_expired"


@pytest.mark.parametrize("all_devices", [False, True])
def test_current_and_all_device_logout_apply_to_explicit_management_dependency(
    contract, all_devices
):
    first, second = contract["admin"], contract["device"]()
    login(second, contract["github"], "admin")
    assert first.get(contract["probe"]).status_code == 200
    endpoint = "/api/session/logout-all" if all_devices else "/api/session/logout"
    assert first.post(endpoint, headers=csrf(first)).status_code == 204
    assert first.get(contract["probe"]).status_code == 401
    assert second.get(contract["probe"]).status_code == (401 if all_devices else 200)


def test_actor_limits_zero_do_not_disable_admin_reads_and_policy_refresh_is_same_transaction(
    contract,
):
    admin, second = contract["admin"], contract["second"]
    actor = contract["admin_identity"]["user_id"]
    response = second.patch(
        "/api/admin/members/" + actor,
        json={"daily_generation_limit": 0, "active_job_limit": 2},
        headers=csrf(second),
    )
    assert response.status_code == 200
    with contract["auth"].store.transaction() as connection:
        connection.row_factory = sqlite3.Row
        fresh = contract["auth"].store.require_active_member(actor, connection=connection)
        assert fresh.is_admin and fresh.status == "active"
        assert (fresh.daily_generation_limit, fresh.active_job_limit) == (0, 2)
        assert connection.in_transaction
    assert admin.get(contract["probe"]).status_code == 200


def test_unsafe_owner_writes_still_require_current_csrf(contract):
    path = "/api/research/studies/" + contract["alice_study"]
    response = contract["alice"].patch(
        path, json={"name": "MUST-NOT-BE-SAVED"}, headers={"Origin": ORIGIN}
    )
    assert response.status_code == 403
    assert response.json()["detail"]["code"] == "csrf_failed"


def test_principal_and_auth_audit_do_not_copy_private_text_or_session_secret(contract, caplog):
    admin, second = contract["admin"], contract["second"]
    assert admin.get(contract["probe"]).status_code == 200
    target = contract["alice_identity"]["user_id"]
    assert (
        second.patch(
            "/api/admin/members/" + target, json={"daily_generation_limit": 0}, headers=csrf(second)
        ).status_code
        == 200
    )
    with contract["auth"].store.connection() as connection:
        audit = connection.execute(
            "SELECT actor_user_id,action,target_user_id,result FROM wb_auth_audit ORDER BY rowid DESC LIMIT 1"
        ).fetchone()
    assert audit == (
        contract["second_identity"]["user_id"],
        "member.limits.update",
        target,
        "success",
    )
    secret = admin.cookies.get(contract["auth"]._name("session"))
    for private in ("CONTROLLED-PRIVATE-ALICE-TITLE", secret, "controlled-client-secret"):
        assert private not in str(audit)
        assert private not in caplog.text
