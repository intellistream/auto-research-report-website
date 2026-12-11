"""Real-cookie, real-SQLite offline confirmation and consumption security tests."""

import copy
import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import pytest
import test_project_evidence as pins
from fastapi import HTTPException, Request

from research_workbench.agent_skills.material_manifest_api import build_material_manifest_router
from research_workbench.agent_storage import apply_report_cold_archive, purge_deleted_report
from research_workbench.auth.security import cookie, fingerprint
from research_workbench.public_content_source import PublicSourceResolver
from research_workbench.research_contracts import compute_manifest_digest

env, evidence, no_network = pins.env, pins.evidence, pins.no_network
OWNER, OTHER, ADMIN, VIEWER = pins.OWNER, pins.OTHER, pins.ADMIN, pins.VIEWER


@pytest.fixture
def manifests(evidence, env):
    def member(request: Request):
        token = cookie(request, "__Host-workbench_session")
        with env.control.connection() as db:
            row = db.execute(
                "SELECT user_id FROM wb_auth_sessions WHERE token_hash=?",
                (fingerprint(token or ""),),
            ).fetchone()
        return env.members[row[0]] if row else None

    runtime = SimpleNamespace(
        authenticate=evidence.store.authenticate,
        service=SimpleNamespace(
            kb_store=env.kb,
            ledger=evidence.store.ledger,
            control_store=env.control,
        ),
    )
    router = build_material_manifest_router(
        runtime_router=runtime,
        member_dependency=member,
        research_store=env.research,
        public_resolver=PublicSourceResolver(evidence.static),
        clock=env.clock,
    )
    evidence.client.app.include_router(router)
    evidence.manifests = router.service
    evidence.session = env.kb.create_session(OWNER, study_id=env.studies[OWNER])
    return evidence


def selection(item, use="public_lookup"):
    return dict(evidenceId=item["id"], pinnedRevision=item["pinnedRevision"], expectedUse=use)


def create(manifests, items=None, *, owner=OWNER, session=None, **patch):
    items = [selection(pins.pin(manifests))] if items is None else items
    body = (
        dict(
            projectId=manifests.env.studies[OWNER],
            query="public research question",
            days=7,
            selections=items,
            mode="deep_research",
        )
        | patch
    )
    return pins.call(
        manifests,
        "POST",
        f"/api/agent/sessions/{session or manifests.session}/material-manifests",
        owner=owner,
        json=body,
    )


def draft(manifests, *args, **kwargs):
    response = create(manifests, *args, **kwargs)
    assert response.status_code == 201, response.text
    return response.json()


def read(manifests, view, **kwargs):
    return pins.call(manifests, "GET", f"/api/agent/material-manifests/{view['id']}", **kwargs)


def gate(
    manifests, view, *, consume=False, digest=None, revision=None, key="confirm-once", epoch=1
):
    env = manifests.env
    with env.kb.transaction(OWNER) as db, env.control.connection() as control:
        context = dict(
            db=db,
            control=control,
            owner=OWNER,
            authz_version=epoch,
            auth_session_hash=fingerprint(env.tokens[OWNER]),
        )
        args = (
            view["id"],
            digest or view["manifest"]["digest"],
            revision if revision is not None else view["revision"],
        )
        method = (
            manifests.manifests.verify_manifest_before_consume
            if consume
            else manifests.manifests.confirm_manifest
        )
        return method(*args, **context) if consume else method(*args, key, **context)


def assert_conflict(action):
    with pytest.raises(HTTPException) as caught:
        action()
    assert caught.value.status_code == 409
    assert caught.value.detail["rebuildRequired"] is True


def test_phase_one_receipts_and_scope_never_copy_pdf_into_query(manifests, env):
    file_id, body = pins.local_source(env)
    private, public = pins.pin(manifests, **body), pins.pin(manifests)
    view = draft(manifests, [selection(private, "private_context"), selection(public)])
    assert view["state"] == "draft" and view["canConfirm"]
    assert view["manifest"]["query"] == "public research question"
    assert view["unsupported"] == [
        dict(
            evidenceId=private["id"],
            status="not_sent",
            reason="engine_materials_unsupported",
            consumedDigest=None,
            consumerStage=None,
        )
    ]
    assert all(r["status"] == "not_sent" for r in view["receipts"])
    gate(manifests, view)
    verified = gate(manifests, view, consume=True)
    eligible = [m for m in verified.manifest.materials if m.exclusionReason is None]
    assert [m.evidenceId for m in eligible] == [public["id"]]
    assert verified.manifest.query == "public research question"
    with env.kb.connection(OWNER) as db:
        dependencies = db.execute(
            "SELECT * FROM agent_research_dependencies WHERE target_kind='manifest'"
        ).fetchall()
        assert {r["source_key"] for r in dependencies} == {
            private["sourceKey"],
            public["sourceKey"],
        }
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    assert file_id not in verified.manifest.query


def test_local_skill_authorizes_only_fixed_locator_without_claiming_consumption(manifests, env):
    _, body = pins.local_source(env)
    item = pins.pin(manifests, **body)
    view = draft(manifests, [selection(item, "private_context")], mode="local_skill")
    assert view["unsupported"] == []
    gate(manifests, view)
    result = gate(manifests, view, consume=True)
    assert result.manifest.materials[0].locator.model_dump() == item["locator"]
    assert result.manifest.materials[0].exclusionReason is None
    assert result.receipts[0].status == "not_sent"
    assert result.receipts[0].reason == "local_consumption_pending"
    assert result.receipts[0].consumerStage == "local_skill"
    assert create(manifests, [selection(item)]).status_code == 422


def test_digest_same_inputs_different_order_and_server_ids(manifests):
    one = pins.pin(manifests)
    two = pins.pin(manifests, sourceKey="arxiv:2610.35869")
    a = draft(manifests, [selection(one), selection(two)])
    b = draft(manifests, [selection(two), selection(one)])
    assert a["id"] != b["id"]
    assert a["manifest"]["digest"] == b["manifest"]["digest"]
    for field, value in [
        ("query", "other"),
        ("days", 8),
        ("revision", 2),
        ("authzVersion", 2),
        ("mode", "local_skill"),
        ("ownerId", OTHER),
        ("projectId", "other"),
        ("sessionId", "other"),
    ]:
        changed = copy.deepcopy(a["manifest"])
        changed[field] = value
        assert compute_manifest_digest(changed) != a["manifest"]["digest"]
    for field, value in [
        ("pinnedRevision", "v3"),
        ("sourceKey", "other"),
        ("contentDigest", "b" * 64),
        ("expectedUse", "private_context"),
        ("locator", pins.LOCATOR | {"page": 2}),
        ("selected", False),
    ]:
        changed = copy.deepcopy(a["manifest"])
        changed["materials"][0][field] = value
        assert compute_manifest_digest(changed) != a["manifest"]["digest"]


def test_idempotent_confirmation_concurrency_replay_and_zero_charges(manifests, env):
    view = draft(manifests)
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(lambda _: gate(manifests, view), range(2)))
    assert results[0] == results[1]
    assert results[0].state == "confirmed"
    assert gate(manifests, view) == results[0]
    assert_conflict(lambda: gate(manifests, view, digest="a" * 64))
    assert_conflict(lambda: gate(manifests, view, revision=2))
    assert_conflict(lambda: gate(manifests, view, key="another-key"))
    another = draft(manifests)
    assert_conflict(lambda: gate(manifests, another))
    assert_conflict(lambda: gate(manifests, another, consume=True))
    with env.control.connection() as db:
        assert db.execute("SELECT COUNT(*) FROM wb_agent_usage_ledger").fetchone()[0] == 0
        assert db.execute("SELECT COUNT(*) FROM wb_agent_calls").fetchone()[0] == 0


@pytest.mark.parametrize("consume", [False, True])
@pytest.mark.parametrize(
    "change",
    [
        "digest",
        "query",
        "revision",
        "authz",
        "source_version",
        "local_version",
        "local_digest",
        "local_permission",
        "deleted",
        "blocked",
        "unlink",
        "expired",
        "cold",
        "purged",
        "revoked",
        "dependencies",
    ],
)
def test_drift_rejected_at_both_gates(manifests, env, consume, change):
    if change in {"expired", "cold", "purged"}:
        source = pins.report_source(manifests, env)
        file_id = None
    else:
        file_id, source = pins.local_source(env)
    item = pins.pin(manifests, **source)
    view = draft(manifests, [selection(item, "private_context")])
    if consume:
        gate(manifests, view)
    epoch = 1
    if change in {"digest", "query", "revision"}:
        with env.kb.transaction(OWNER) as db:
            if change == "digest":
                db.execute("UPDATE agent_material_manifests SET digest=?", ("f" * 64,))
            elif change == "revision":
                db.execute("UPDATE agent_material_manifests SET revision=2")
            else:
                db.execute(
                    "UPDATE agent_material_manifests SET body_json=json_set(body_json,'$.query','tampered')"
                )
    elif change == "authz":
        epoch = 2
        with env.control.transaction() as db:
            db.execute("UPDATE wb_auth_members SET authz_version=2 WHERE user_id=?", (OWNER,))
        env.tokens[OWNER] = env.control.create_v4_session(OWNER)
        env.members[OWNER] = replace(env.members[OWNER], authz_version=2)
    elif change in {
        "source_version",
        "local_version",
        "local_digest",
        "local_permission",
        "deleted",
        "blocked",
        "dependencies",
    }:
        with env.kb.transaction(OWNER) as db:
            if change == "source_version":
                db.execute("UPDATE kb_sources SET source_version='v2'")
            elif change == "local_version":
                db.execute("UPDATE local_files SET parse_version='parse-v2'")
            elif change == "local_digest":
                db.execute("UPDATE local_files SET sha256=?", ("f" * 64,))
            elif change == "local_permission":
                db.execute("DELETE FROM local_file_bindings")
            elif change == "dependencies":
                db.execute("DELETE FROM agent_research_dependencies")
            else:
                db.execute("UPDATE kb_sources SET state=?", (change,))
    elif change == "unlink":
        assert (
            pins.call(
                manifests,
                "DELETE",
                pins.endpoint(env) + "/" + item["id"],
                headers={"If-Match": "1"},
            ).status_code
            == 204
        )
        with env.kb.connection(OWNER) as db:
            assert (
                db.execute("SELECT state FROM agent_material_manifests").fetchone()[0] == "revoked"
            )
    elif change == "revoked":
        env.kb._record_revocation(OWNER, "local_file", file_id)
    elif change == "purged":
        purge_deleted_report(env.kb, OWNER, item["sourceKey"], now=env.clock())
    else:
        env.clock.now += 30 * 86400
        with env.control.transaction() as db:
            db.execute("UPDATE wb_auth_sessions SET expires_at=?", (env.clock() + 3600,))
        if change == "cold":
            apply_report_cold_archive(env.kb, OWNER, item["sourceKey"], now=env.clock())
    assert_conflict(lambda: gate(manifests, view, consume=consume, epoch=epoch))
    result = read(manifests, view)
    assert result.status_code == 200, result.text
    assert result.json()["state"] == "revoked"
    assert result.json()["manifest"] is None and not result.json()["canConfirm"]
    assert "tampered" not in result.text
    with env.kb.connection(OWNER) as db:
        body = db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
        assert "public research question" not in body and item["sourceKey"] not in body


@pytest.mark.parametrize("owner", [OTHER, ADMIN, VIEWER])
def test_other_accounts_including_admin_cannot_read_private_manifests(manifests, owner):
    view = draft(manifests)
    assert read(manifests, view, owner=owner).status_code == 404
    expected = 403 if owner == VIEWER else 404
    assert create(manifests, [], owner=owner).status_code == expected


def test_viewer_own_project_write_and_cross_project_evidence_session(manifests, env):
    session = env.kb.create_session(VIEWER, study_id=env.studies[VIEWER])
    assert (
        create(
            manifests, [], owner=VIEWER, session=session, projectId=env.studies[VIEWER]
        ).status_code
        == 403
    )
    project = pins.second_project(env)
    other_pin = pins.pin(manifests, project)
    assert create(manifests, [selection(other_pin)]).status_code == 404
    assert create(manifests, [], projectId=project).status_code == 404
    assert create(manifests, [], session=str(uuid4())).status_code == 404


@pytest.mark.parametrize(
    "patch",
    [
        dict(ownerId=OWNER),
        dict(days=True),
        dict(days=0),
        dict(query=" "),
        dict(mode="private_materials"),
        dict(selections=[dict(evidenceId="no", pinnedRevision="v1", expectedUse="bad")]),
    ],
)
def test_strict_inputs(manifests, patch):
    assert create(manifests, [], **patch).status_code == 422


def test_auth_sessions_csrf_epoch_member_and_deleted_context(manifests, env):
    view = draft(manifests)
    path = f"/api/agent/material-manifests/{view['id']}"
    assert manifests.client.get(path).status_code == 401
    assert read(manifests, view, params={"ownerId": OWNER}).status_code == 422
    body = dict(
        projectId=env.studies[OWNER], query="q", days=1, selections=[], mode="deep_research"
    )
    assert (
        pins.call(
            manifests,
            "POST",
            f"/api/agent/sessions/{manifests.session}/material-manifests",
            headers={"X-CSRF-Token": "forged"},
            json=body,
        ).status_code
        == 403
    )
    with env.control.transaction() as db:
        db.execute("UPDATE wb_auth_members SET authz_version=2 WHERE user_id=?", (OWNER,))
    assert read(manifests, view).status_code == 401


@pytest.mark.parametrize("kind", ["member", "study", "session", "archived_session"])
def test_deleted_or_disabled_context_fail_closed(manifests, env, kind):
    view = draft(manifests)
    if kind in {"session", "archived_session"}:
        with env.kb.transaction(OWNER) as db:
            column = "deleted_at" if kind == "session" else "archived_at"
            db.execute(f"UPDATE agent_sessions SET {column}=?", (env.clock(),))
    else:
        with env.control.transaction() as db:
            if kind == "member":
                db.execute("UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (OWNER,))
            else:
                db.execute("DELETE FROM wb_research_studies WHERE id=?", (env.studies[OWNER],))
    assert read(manifests, view).status_code == (403 if kind == "member" else 404)


def test_privacy_replay_erases_snapshot_before_read(manifests, env):
    file_id, body = pins.local_source(env)
    private = pins.pin(manifests, **body)
    view = draft(
        manifests, [selection(private, "private_context")], query="private secret user query"
    )
    env.kb._record_revocation(OWNER, "local_file", file_id)
    with env.kb.connection(OWNER) as db:
        row = db.execute("SELECT * FROM agent_material_manifests").fetchone()
        assert row["state"] == "revoked"
        assert "private secret" not in row["body_json"]
        assert private["sourceKey"] not in row["body_json"]
        assert json.loads(row["body_json"])["materials"] == []
    assert read(manifests, view).json()["manifest"] is None


def test_confirmation_mutation_rolls_back_with_callers_transaction(manifests, env):
    view = draft(manifests)
    with (
        pytest.raises(RuntimeError),
        env.kb.transaction(OWNER) as db,
        env.control.connection() as control,
    ):
        manifests.manifests.confirm_manifest(
            view["id"],
            view["manifest"]["digest"],
            1,
            "transaction",
            db=db,
            control=control,
            owner=OWNER,
            authz_version=1,
            auth_session_hash=fingerprint(env.tokens[OWNER]),
        )
        raise RuntimeError("later tool creation failed")
    assert read(manifests, view).json()["state"] == "draft"


def test_stale_pin_duplicate_selection_and_expired_session(manifests, env):
    item = pins.pin(manifests)
    selected = selection(item)
    assert create(manifests, [selected | {"pinnedRevision": "v3"}]).status_code == 409
    assert create(manifests, [selected, selected]).status_code == 422
    view = draft(manifests, [selected])
    with env.control.transaction() as db:
        db.execute("UPDATE wb_auth_sessions SET expires_at=?", (env.clock() - 1,))
    assert read(manifests, view).status_code == 401


@pytest.mark.parametrize("consume", [False, True])
def test_revocation_during_resolution_never_confirms_cached_snapshot(
    manifests, env, monkeypatch, consume
):
    from research_workbench.agent_skills.material_manifest import revoke_manifests

    item = pins.pin(manifests)
    view = draft(manifests, [selection(item)])
    if consume:
        gate(manifests, view)
    original = manifests.manifests.resolver.resolve

    def resolve_then_revoke(owner, project, db, control, source, revision, locator):
        projection = original(owner, project, db, control, source, revision, locator)
        revoke_manifests(db, {source})
        return projection

    monkeypatch.setattr(manifests.manifests.resolver, "resolve", resolve_then_revoke)
    assert_conflict(lambda: gate(manifests, view, consume=consume))
    result = read(manifests, view)
    assert result.status_code == 200 and result.json()["manifest"] is None
    assert result.json()["state"] == "revoked"


def test_gates_require_owner_writer_transaction_and_valid_request_key(manifests, env):
    view = draft(manifests)
    for key in ("", "contains space", "a" * 129):
        with pytest.raises(HTTPException) as caught:
            gate(manifests, view, key=key)
        assert caught.value.status_code == 422
    with env.kb.connection(OWNER) as db, env.control.connection() as control:
        with pytest.raises(ValueError, match="writer transaction"):
            manifests.manifests.confirm_manifest(
                view["id"],
                view["manifest"]["digest"],
                1,
                "key",
                db=db,
                control=control,
                owner=OWNER,
                authz_version=1,
                auth_session_hash=fingerprint(env.tokens[OWNER]),
            )
