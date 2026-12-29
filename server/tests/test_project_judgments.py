"""Offline REST/CAS/privacy tests using production cookies, resolver and SQLite."""

import hashlib
import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing

import pytest
import test_project_evidence as pins
from fastapi import Request

from research_workbench.agent_notes import NotesService
from research_workbench.agent_storage import apply_report_cold_archive, purge_deleted_report
from research_workbench.auth.security import cookie, fingerprint
from research_workbench.project_judgments import build_project_judgments_router
from research_workbench.research_contracts import CONDITION_FIELDS, RouteFields

env, evidence, no_network = pins.env, pins.evidence, pins.no_network
OWNER, OTHER, ADMIN, VIEWER = pins.OWNER, pins.OTHER, pins.ADMIN, pins.VIEWER
CONDITIONS = {name: "fixed" for name in CONDITION_FIELDS} | {"unknownFields": []}


@pytest.fixture
def judgments(evidence, env):
    def member(request: Request):
        token = cookie(request, "__Host-workbench_session")
        with env.control.connection() as db:
            row = db.execute(
                "SELECT user_id FROM wb_auth_sessions WHERE token_hash=?",
                (fingerprint(token or ""),),
            ).fetchone()
        return env.members[row[0]] if row else None

    router = build_project_judgments_router(
        access=evidence.store.session_access,
        resolver=evidence.store.resolver,
        member_dependency=member,
    )
    evidence.client.app.include_router(router)
    return evidence


def endpoint(env, project=None):
    return f"/api/agent/projects/{project or env.studies[OWNER]}/judgments"


def call(judgments, method="GET", path=None, **kwargs):
    return pins.call(judgments, method, path or endpoint(judgments.env), **kwargs)


def body(item=None, **patch):
    return (
        dict(
            mechanismKey="offload",
            claim="A falsifiable claim",
            conditions=CONDITIONS,
            epistemicStatus="hypothesis",
            lifecycle="active",
            readiness="ready",
            route={name: "explicit private detail" for name in RouteFields.model_fields},
            experiment=dict(
                baseline="tuned baseline",
                intervention="offload",
                metric="p99",
                decisionRule="withdraw if no improvement",
                executionEvidenceIds=[],
            ),
            supportingEvidenceIds=[item["id"]] if item else [],
            counterEvidenceIds=[],
        )
        | patch
    )


def create(judgments, item=None, **patch):
    item = item or pins.pin(judgments, locator=pins.LOCATOR | {"page": 1}, conditions=CONDITIONS)
    response = call(judgments, "POST", json=body(item, **patch))
    assert response.status_code == 201, response.text
    assert response.headers["ETag"] == '"1"'
    return response.json(), item


def revise(judgments, card, item, **patch):
    return call(
        judgments,
        "PATCH",
        endpoint(judgments.env) + "/" + card["id"],
        headers={"If-Match": f'"{card["revision"]}"'},
        json=body(item, **patch),
    )


def test_create_read_no_automatic_memory_and_structured_ready_errors(judgments, env):
    result = call(judgments, "POST", json=body(route={}, experiment=None))
    assert result.status_code == 422, result.text
    fields = {error["field"] for error in result.json()["detail"]["errors"]}
    assert fields == {
        *(f"route.{key}" for key in RouteFields.model_fields),
        "supportingEvidenceIds",
        *(f"experiment.{key}" for key in ("baseline", "intervention", "metric", "decisionRule")),
    }
    draft = call(judgments, "POST", json=body(route={}, experiment=None, readiness="draft"))
    assert draft.status_code == 201
    card, item = create(judgments)
    page = call(judgments).json()
    assert len(page["items"]) == 2
    assert card["revision"] == 1 and card["memoryId"] is None
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT COUNT(*) FROM agent_memories").fetchone()[0] == 0
        assert (
            db.execute(
                "SELECT source_key FROM agent_research_dependencies WHERE target_id=?",
                (card["id"],),
            ).fetchone()[0]
            == item["sourceKey"]
        )


@pytest.mark.parametrize("field", list(RouteFields.model_fields))
def test_each_route_field_required(judgments, field):
    item = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1})
    route = body()["route"] | {field: " \n "}
    response = call(judgments, "POST", json=body(item, route=route))
    assert response.status_code == 422
    assert response.json()["detail"]["errors"][0]["field"] == f"route.{field}"


@pytest.mark.parametrize("field", ["baseline", "intervention", "metric", "decisionRule"])
def test_each_experiment_field_required(judgments, field):
    item = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1})
    response = call(
        judgments, "POST", json=body(item, experiment=body()["experiment"] | {field: " "})
    )
    assert response.status_code == 422
    assert response.json()["detail"]["errors"][0]["field"] == f"experiment.{field}"


def test_support_locator_must_resolve_and_be_in_project(judgments, env):
    item = pins.pin(judgments)
    assert call(judgments, "POST", json=body(item)).status_code == 422
    item = pins.pin(judgments, pins.second_project(env), locator=pins.LOCATOR | {"page": 1})
    assert call(judgments, "POST", json=body(item)).status_code == 404
    assert (
        call(
            judgments, "POST", json=body(readiness="draft", supportingEvidenceIds=["missing"])
        ).status_code
        == 404
    )


@pytest.mark.parametrize("match", [None, "0", "2", 'W/"1"', "*", '"1', '1"', '"1", "1"'])
def test_patch_requires_exact_if_match(judgments, match):
    card, item = create(judgments)
    response = call(
        judgments,
        "PATCH",
        endpoint(judgments.env) + "/" + card["id"],
        headers={} if match is None else {"If-Match": match},
        json=body(item),
    )
    assert response.status_code == 409
    assert call(judgments).json()["items"][0]["revision"] == 1


def test_atomic_concurrent_revisions_refutation_retraction_history(judgments, env):
    card, item = create(judgments)
    with ThreadPoolExecutor(2) as pool:
        responses = list(
            pool.map(
                lambda _: revise(
                    judgments,
                    card,
                    None,
                    counterEvidenceIds=[item["id"]],
                    epistemicStatus="refuted",
                ),
                range(2),
            )
        )
    assert sorted(result.status_code for result in responses) == [200, 409]
    card = next(result.json() for result in responses if result.status_code == 200)
    result = revise(
        judgments,
        card,
        None,
        lifecycle="retracted",
        counterEvidenceIds=[item["id"]],
        epistemicStatus="refuted",
    )
    assert result.status_code == 200 and result.json()["revision"] == 3
    current = call(judgments).json()["items"]
    assert len(current) == 1 and current[0]["lifecycle"] == "retracted"
    history = call(judgments, params={"includeHistory": "true"}).json()["items"]
    assert [value["lifecycle"] for value in history] == ["superseded", "superseded", "retracted"]
    assert history[0]["supportingEvidenceIds"] == [item["id"]]
    assert all(value["counterEvidenceIds"] == [item["id"]] for value in history[1:])
    assert [value["supersedesRevision"] for value in history] == [None, 1, 2]
    matrix = call(judgments, path=endpoint(env).replace("judgments", "mechanism-matrix")).json()[
        "items"
    ]
    assert matrix[0]["judgmentLifecycle"] == "retracted"
    assert matrix[0]["epistemicStatus"] == "refuted"
    history_matrix = call(
        judgments,
        path=endpoint(env).replace("judgments", "mechanism-matrix"),
        params={"includeHistory": "true"},
    ).json()["items"]
    assert len(history_matrix) == 3
    assert [entry["judgmentLifecycle"] for entry in history_matrix] == [
        "superseded",
        "superseded",
        "retracted",
    ]
    assert (
        call(judgments, params={"epistemicStatus": "refuted"}).json()["items"][0]["revision"] == 3
    )
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT COUNT(*) FROM agent_mechanism_entries").fetchone()[0] == 3
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_rejected_revision_rolls_back_old_active(judgments):
    card, item = create(judgments)
    assert revise(judgments, card, item, route={}).status_code == 422
    assert revise(judgments, card, item, expectedRevision=2).status_code == 409
    assert call(judgments).json()["items"] == [card]


def test_paging_filters_bound_to_owner_project_and_history(judgments, env):
    for index in range(3):
        create(judgments, mechanismKey="m" + str(index % 2))
    page = call(judgments, params={"limit": 1}).json()
    cursor = page["nextCursor"]
    seen = {page["items"][0]["id"]}
    while page["nextCursor"]:
        page = call(judgments, params={"limit": 1, "cursor": page["nextCursor"]}).json()
        seen.add(page["items"][0]["id"])
    assert len(seen) == 3
    assert len(call(judgments, params={"mechanismKey": "m0"}).json()["items"]) == 2
    assert call(judgments, params={"lifecycle": "retracted"}).json()["items"] == []
    for params in [
        {"cursor": cursor, "mechanismKey": "m0"},
        {"cursor": "!!!"},
        {"includeHistory": "yes"},
        {"limit": 101},
        {"limit": 0},
        {"epistemicStatus": "unknown"},
        {"lifecycle": "deleted"},
        {"ownerId": OWNER},
    ]:
        assert call(judgments, params=params).status_code == 422
    assert (
        call(
            judgments, path=endpoint(env, pins.second_project(env)), params={"cursor": cursor}
        ).status_code
        == 422
    )


def test_matrix_relations_conditions_and_filters_never_merge(judgments):
    one = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1}, conditions=CONDITIONS)
    two = pins.pin(
        judgments,
        pinnedRevision="v3",
        locator=pins.LOCATOR | {"page": 2},
        conditions=CONDITIONS | {"hardware": "different"},
    )
    three = pins.pin(judgments, pinnedRevision="v4", locator=pins.LOCATOR | {"page": 3})
    create(
        judgments,
        one,
        counterEvidenceIds=[two["id"]],
        mechanismEntries=[
            {"evidenceId": three["id"], "relation": "unknown", "unknownReason": "No measurement"}
        ],
    )
    matrix_url = endpoint(judgments.env).replace("judgments", "mechanism-matrix")
    result = call(judgments, path=matrix_url).json()["items"]
    assert len(result) == 3
    relations = {entry["relation"]: entry for entry in result}
    assert relations["supports"]["comparable"] is True
    assert relations["refutes"]["comparable"] is False
    assert relations["refutes"]["conditionMismatch"] == ["hardware"]
    assert relations["unknown"]["unknownReason"] == "No measurement"
    assert relations["unknown"]["comparable"] is False
    assert set(relations["unknown"]["conditionMismatch"]) == set(CONDITION_FIELDS)
    assert call(judgments, path=matrix_url, params={"hardware": "different"}).json()["items"] == []
    assert (
        len(
            call(
                judgments, path=matrix_url, params={"mechanismKey": "offload", "metric": "fixed"}
            ).json()["items"]
        )
        == 3
    )


@pytest.mark.parametrize("owner", [OTHER, ADMIN, VIEWER])
@pytest.mark.parametrize("method", ["GET", "POST", "PATCH", "DELETE"])
def test_other_accounts_and_admin_cannot_read_private_cards(judgments, env, owner, method):
    card, item = create(judgments)
    url = endpoint(env) + ("/" + card["id"] if method in {"PATCH", "DELETE"} else "")
    result = call(
        judgments,
        method,
        url,
        owner=owner,
        headers={"If-Match": '"1"'},
        json=body(item) if method in {"PATCH", "POST"} else None,
    )
    assert result.status_code == (403 if owner == VIEWER and method != "GET" else 404)
    assert card["claim"] not in result.text
    assert (
        call(
            judgments, path=endpoint(env).replace("judgments", "mechanism-matrix"), owner=owner
        ).status_code
        == 404
    )


def test_auth_epoch_disabled_deleted_project_csrf_and_spoofing(judgments, env):
    item = pins.pin(judgments)
    assert call(judgments, "POST", json=body(item, ownerId=OTHER)).status_code == 422
    assert call(judgments, "POST", json=body(item, claim=False)).status_code == 422
    assert call(judgments, "POST", json=body(item, lifecycle="superseded")).status_code == 422
    assert judgments.client.get(endpoint(env)).status_code == 401
    headers = pins.harness.headers(env)
    headers.pop("X-CSRF-Token")
    assert judgments.client.post(endpoint(env), headers=headers, json=body(item)).status_code == 403
    assert (
        call(
            judgments, "POST", endpoint(env, env.studies[VIEWER]), owner=VIEWER, json=body()
        ).status_code
        == 403
    )
    with env.control.transaction() as db:
        db.execute(
            "UPDATE wb_auth_members SET authz_version=authz_version+1 WHERE user_id=?", (OWNER,)
        )
    assert call(judgments).status_code == 401
    assert call(judgments, "POST", json=body()).status_code == 401


@pytest.mark.parametrize(
    "change", ["blocked", "deleted", "local_permission", "expired", "cold", "purged"]
)
def test_source_changes_hide_every_revision_and_matrix_before_cleanup(judgments, env, change):
    if change == "local_permission":
        file_id, source = pins.local_source(env)
    elif change in {"expired", "cold", "purged"}:
        source = pins.report_source(judgments, env)
    else:
        source = {"locator": pins.LOCATOR | {"page": 1}}
    item = pins.pin(judgments, **source)
    card, _ = create(judgments, item)
    assert revise(judgments, card, item).status_code == 200
    if change in {"blocked", "deleted"}:
        with env.kb.transaction(OWNER) as db:
            db.execute("UPDATE kb_sources SET state=?", (change,))
    elif change == "local_permission":
        with env.kb.transaction(OWNER) as db:
            db.execute("DELETE FROM local_file_bindings WHERE file_id=?", (file_id,))
    elif change == "purged":
        purge_deleted_report(env.kb, OWNER, item["sourceKey"], now=env.clock())
    else:
        env.clock.now += 30 * 86400
        with env.control.transaction() as db:
            db.execute("UPDATE wb_auth_sessions SET expires_at=?", (env.clock() + 3600,))
        if change == "cold":
            apply_report_cold_archive(env.kb, OWNER, item["sourceKey"], now=env.clock())
    response = call(judgments, params={"includeHistory": "true"})
    assert response.status_code == 200 and response.json()["items"] == []
    assert "explicit private detail" not in response.text
    assert (
        call(judgments, path=endpoint(env).replace("judgments", "mechanism-matrix")).json()["items"]
        == []
    )
    if change in {"cold", "purged"}:
        with env.kb.connection(OWNER) as db:
            assert db.execute("SELECT count(*) FROM agent_research_judgments").fetchone()[0] == 0


def test_unlink_marks_review_without_deleting_other_pin_and_later_revokes(judgments, env):
    file_id, source = pins.local_source(env)
    item = pins.pin(judgments, **source)
    other = pins.pin(judgments, pins.second_project(env), **source)
    card, _ = create(judgments, item)
    assert (
        pins.call(
            judgments, "DELETE", pins.endpoint(env) + "/" + item["id"], headers={"If-Match": "1"}
        ).status_code
        == 204
    )
    result = call(judgments).json()["items"][0]
    assert result["needsReview"] and result["dependencyIssues"] == ["evidence_unlinked"]
    assert result["lifecycle"] == "active" and result["route"] == card["route"]
    assert result["supportingEvidenceIds"] == card["supportingEvidenceIds"]
    assert result["unlinkedRelations"][0]["relation"] == "supports"
    assert (
        pins.call(judgments, "GET", pins.endpoint(env, other["projectId"])).json()["items"][0]["id"]
        == other["id"]
    )
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute(
                "SELECT count(*) FROM agent_research_dependencies WHERE target_id=?", (card["id"],)
            ).fetchone()[0]
            == 1
        )
    # Production revocation replay, not a direct call to the PR-4 helper.
    env.kb._record_revocation(OWNER, "local_file", file_id)
    assert call(judgments).json()["items"] == []
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT count(*) FROM agent_research_judgments").fetchone()[0] == 0


def study_memory(env, item, scope="study"):
    session = env.kb.create_session(OWNER, study_id=env.studies[OWNER])
    identity = env.kb.propose_memory(
        OWNER, session, "private memory text", source_ids=[item["sourceKey"]]
    )
    env.kb.confirm_memory(OWNER, identity)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO agent_memory_meta VALUES(?, 'explicit_fact', ?, ?, 'slot', 'condition', 'lineage', 'turn', 'message', 1, 'manual', 'v1', '{}', 'manual', NULL, NULL, 'manual', 1)",
            (identity, scope, env.studies[OWNER] if scope == "study" else None),
        )
    return identity


@pytest.mark.parametrize("action", ["delete", "undo", "rollback"])
def test_deleted_memory_erases_only_linked_judgment_history(judgments, env, action):
    from test_agent_memory_conflicts import memories

    from research_workbench.agent_storage.user_kb_store import SourceDeletedError

    card, item = create(judgments)
    other, _ = create(judgments, item, claim="Independent claim")
    memory = study_memory(env, item)
    linked = revise(judgments, card, item, memoryId=memory, confirmed=True)
    assert linked.status_code == 200
    assert revise(judgments, linked.json(), item).status_code == 200
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO kb_sources VALUES(?,?,'judgment','1',NULL,'','ready',NULL,1,1)",
            ("judgment:" + card["id"], card["id"]),
        )
        db.execute(
            "INSERT INTO kb_nodes(node_id,source_id,level,kind,body,search_text,retention_class,created_at,updated_at) "
            "VALUES('derived',?,3,'paragraph','erasedclaim','erasedclaim','source_excerpt',1,1)",
            ("judgment:" + card["id"],),
        )
        assert db.execute(
            "SELECT 1 FROM kb_nodes_fts WHERE kb_nodes_fts MATCH 'erasedclaim'"
        ).fetchone()
    if action == "rollback":
        from research_workbench.agent_storage.memory_records import erase_memory, suppress_memory

        with pytest.raises(RuntimeError, match="simulated crash"):
            with env.kb.transaction(OWNER) as db:
                suppress_memory(env.kb, db, OWNER, memory, env.clock())
                erase_memory(env.kb, db, OWNER, memory, now=env.clock())
                raise RuntimeError("simulated crash")
    else:
        memories(env).transition(env.control.get_member_authz(OWNER), memory, action)

    history = call(judgments, params={"includeHistory": "true"}).json()["items"]
    assert [row["id"] for row in history] == [other["id"]]
    with env.kb.connection(OWNER) as db:
        for key in ("judgment:" + card["id"], "memory:" + memory):
            with pytest.raises(SourceDeletedError):
                env.kb._source(db, key, env.clock(), excerpt=True)
        assert not db.execute("SELECT 1 FROM kb_nodes WHERE node_id='derived'").fetchone()
        assert not db.execute(
            "SELECT 1 FROM kb_nodes_fts WHERE kb_nodes_fts MATCH 'erasedclaim'"
        ).fetchone()
        assert not db.execute(
            "SELECT 1 FROM agent_source_refs WHERE target_id=?", (memory,)
        ).fetchone()
        for table in ("agent_research_judgments", "agent_mechanism_entries"):
            assert not db.execute(
                f"SELECT 1 FROM {table} WHERE judgment_id=?", (card["id"],)
            ).fetchone()
        assert not db.execute(
            "SELECT 1 FROM agent_research_dependencies WHERE target_kind='judgment' AND target_id=?",
            (card["id"],),
        ).fetchone()


def test_deleted_memory_erases_lineage_but_not_another_revisions_memory(judgments, env):
    from test_agent_memory_conflicts import memories

    card, item = create(judgments)
    old = study_memory(env, item)
    linked = revise(judgments, card, item, memoryId=old, confirmed=True)
    assert linked.status_code == 200
    independent = study_memory(env, item)
    assert (
        revise(judgments, linked.json(), item, memoryId=independent, confirmed=True).status_code
        == 200
    )
    memories(env).transition(env.control.get_member_authz(OWNER), old, "delete")
    assert call(judgments, params={"includeHistory": "true"}).json()["items"] == []
    with env.kb.connection(OWNER) as db:
        assert db.execute(
            "SELECT body,state FROM agent_memories WHERE memory_id=?", (independent,)
        ).fetchone()[:] == ("private memory text", "committed")


def test_memory_link_explicit_confirmation_and_privacy_deletion_all_revisions(judgments, env):
    card, item = create(judgments)
    memory = study_memory(env, item)
    assert revise(judgments, card, item, memoryId=memory).status_code == 422
    linked = revise(judgments, card, item, memoryId=memory, confirmed=True)
    assert linked.status_code == 200, linked.text
    card = linked.json()
    assert card["memoryId"] == memory
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute(
                "SELECT count(*) FROM kb_nodes_fts WHERE kb_nodes_fts MATCH 'private'"
            ).fetchone()[0]
            >= 1
        )
    response = call(
        judgments, "DELETE", endpoint(env) + "/" + card["id"], headers={"If-Match": '"2"'}
    )
    assert response.status_code == 204, response.text
    assert call(judgments, params={"includeHistory": "true"}).json()["items"] == []
    assert revise(judgments, card, item).status_code == 404
    with env.kb.connection(OWNER) as db:
        for table in (
            "agent_research_judgments",
            "agent_mechanism_entries",
            "agent_research_dependencies",
            "agent_memory_meta",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0
        assert db.execute("SELECT count(*) FROM agent_memory_suppressions").fetchone()[0] >= 1
        memory_row = db.execute(
            "SELECT body,source_refs_json,state FROM agent_memories WHERE memory_id=?", (memory,)
        ).fetchone()
        assert tuple(memory_row) == ("", "[]", "retracted")
        assert (
            db.execute(
                "SELECT count(*) FROM kb_nodes_fts WHERE kb_nodes_fts MATCH 'private'"
            ).fetchone()[0]
            == 0
        )
        receipt = db.execute(
            "SELECT * FROM kb_tombstones WHERE source_type='judgment' AND source_id=?",
            (card["id"],),
        ).fetchone()
        assert receipt is not None and "explicit private detail" not in str(tuple(receipt))
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_global_memory_and_create_memory_links_rejected(judgments, env):
    card, item = create(judgments)
    memory = study_memory(env, item, scope="global")
    assert revise(judgments, card, item, memoryId=memory, confirmed=True).status_code == 404
    assert (
        call(judgments, "POST", json=body(item, memoryId=memory, confirmed=True)).status_code == 422
    )


def test_missing_top_level_field_returns_structured_path(judgments):
    value = body()
    del value["experiment"]
    response = call(judgments, "POST", json=value)
    assert response.status_code == 422
    assert response.json()["detail"]["errors"][0]["field"] == "experiment"


def test_unlinked_public_locator_still_revalidated_before_read(judgments, env):
    source, file = pins.sealed_daily(judgments)
    item = pins.pin(judgments, **source)
    card, _ = create(judgments, item)
    assert (
        pins.call(
            judgments, "DELETE", pins.endpoint(env) + "/" + item["id"], headers={"If-Match": "1"}
        ).status_code
        == 204
    )
    assert call(judgments).json()["items"][0]["needsReview"]
    file.write_text("{}")
    response = call(judgments, params={"includeHistory": "true"})
    assert response.json()["items"] == [] and card["claim"] not in response.text


def test_unknown_relations_survive_card_only_scientific_revision(judgments):
    one = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1})
    two = pins.pin(judgments, pinnedRevision="v3", locator=pins.LOCATOR | {"page": 2})
    card, _ = create(
        judgments,
        one,
        mechanismEntries=[
            {"evidenceId": two["id"], "relation": "unknown", "unknownReason": "Still unmeasured"}
        ],
    )
    assert revise(judgments, card, one, epistemicStatus="inconclusive").status_code == 200
    matrix = call(
        judgments, path=endpoint(judgments.env).replace("judgments", "mechanism-matrix")
    ).json()["items"]
    assert (
        next(item for item in matrix if item["relation"] == "unknown")["unknownReason"]
        == "Still unmeasured"
    )
    card = call(judgments).json()["items"][0]
    assert revise(judgments, card, one, mechanismEntries=[]).status_code == 200
    history_matrix = call(
        judgments,
        path=endpoint(judgments.env).replace("judgments", "mechanism-matrix"),
        params={"includeHistory": "true"},
    ).json()["items"]
    assert [item["unknownReason"] for item in history_matrix if item["relation"] == "unknown"] == [
        "Still unmeasured",
        "Still unmeasured",
    ]


def test_judgment_privacy_receipt_replays_after_database_rollback(judgments, env):
    card, _ = create(judgments)
    with closing(sqlite3.connect(":memory:")) as backup:
        with env.kb.connection(OWNER) as db:
            db.backup(backup)
        assert call(judgments, "DELETE", endpoint(env) + "/" + card["id"]).status_code == 204
        with env.kb.connection(OWNER) as db:
            backup.backup(db)
        assert call(judgments, params={"includeHistory": "true"}).json()["items"] == []
        with env.kb.connection(OWNER) as db:
            assert db.execute("SELECT count(*) FROM agent_research_judgments").fetchone()[0] == 0


@pytest.mark.parametrize("state", ["disabled", "study_deleted"])
def test_disabled_members_and_deleted_studies_fail_closed(judgments, env, state):
    create(judgments)
    with env.control.transaction() as db:
        if state == "disabled":
            db.execute("UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (OWNER,))
        else:
            db.execute("DELETE FROM wb_research_studies WHERE id=?", (env.studies[OWNER],))
    assert call(judgments).status_code == (403 if state == "disabled" else 404)


def test_active_local_source_revocation_purges_all_scientific_revisions(judgments, env):
    file_id, source = pins.local_source(env)
    item = pins.pin(judgments, **source)
    card, _ = create(judgments, item)
    assert (
        revise(
            judgments, card, None, counterEvidenceIds=[item["id"]], epistemicStatus="refuted"
        ).status_code
        == 200
    )
    env.kb._record_revocation(OWNER, "local_file", file_id)
    assert call(judgments, params={"includeHistory": "true"}).json()["items"] == []
    with env.kb.connection(OWNER) as db:
        for table in (
            "agent_research_judgments",
            "agent_mechanism_entries",
            "agent_research_dependencies",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []


def test_unlink_preserves_original_unknown_reason_in_scientific_history(judgments, env):
    supporting = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1})
    unknown = pins.pin(judgments, pinnedRevision="v3", locator=pins.LOCATOR | {"page": 2})
    card, _ = create(
        judgments,
        supporting,
        mechanismEntries=[
            {
                "evidenceId": unknown["id"],
                "relation": "unknown",
                "unknownReason": "No experiment yet",
            }
        ],
    )
    assert (
        pins.call(
            judgments, "DELETE", pins.endpoint(env) + "/" + unknown["id"], headers={"If-Match": "1"}
        ).status_code
        == 204
    )
    history = call(judgments, params={"includeHistory": "true"}).json()["items"][0]
    assert history["route"] == card["route"]
    assert history["unlinkedRelations"] == [
        {"evidenceId": unknown["id"], "relation": "unknown", "unknownReason": "No experiment yet"}
    ]


@pytest.mark.parametrize("relation", ["unknown", "refutes"])
def test_unknown_reason_and_conflicting_evidence_relations_rejected(judgments, relation):
    item = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1})
    result = call(
        judgments,
        "POST",
        json=body(item, mechanismEntries=[{"evidenceId": item["id"], "relation": relation}]),
    )
    assert result.status_code == 422


def test_combined_evidence_limit_keeps_future_unlink_snapshots_valid(judgments):
    response = call(
        judgments,
        "POST",
        json=body(
            readiness="draft",
            supportingEvidenceIds=[f"support-{index}" for index in range(1000)],
            counterEvidenceIds=[f"counter-{index}" for index in range(1000)],
        ),
    )
    assert response.status_code == 422
    assert response.json()["detail"]["code"] == "too_many_evidence_dependencies"


def test_study_memory_link_uses_existing_provenance_visibility_policy(judgments, env):
    from research_workbench.agent_runtime.memory_policy import claim_context_manifest

    card, item = create(judgments)
    memory = study_memory(env, item)
    with env.kb.transaction(OWNER) as db:
        sources = [
            dict(
                db.execute(
                    "SELECT * FROM kb_sources WHERE source_key=?", (item["sourceKey"],)
                ).fetchone()
            )
        ]
        node = db.execute(
            "SELECT node_id,body FROM kb_nodes WHERE memory_id=?", (memory,)
        ).fetchone()
        manifest = dict(
            support_schema=2,
            sources=sources,
            context=claim_context_manifest(db, sources),
            node_id=node["node_id"],
            node_hash=hashlib.sha256(node["body"].encode()).hexdigest(),
        )
        db.execute(
            "UPDATE agent_memory_meta SET kind='research_finding',evidence_status='source_supported',evidence_manifest_json=? WHERE memory_id=?",
            (json.dumps(manifest), memory),
        )
    result = revise(judgments, card, item, memoryId=memory, confirmed=True)
    assert result.status_code == 200, result.text
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE kb_sources SET source_version='changed' WHERE source_key=?",
            (item["sourceKey"],),
        )
    assert (
        revise(judgments, result.json(), item, memoryId=memory, confirmed=True).status_code == 404
    )


@pytest.mark.parametrize("kind", ["sealed_public", "local_permission"])
def test_removed_citation_does_not_bypass_ancestor_source_revocation(judgments, env, kind):
    if kind == "sealed_public":
        source, file = pins.sealed_daily(judgments)
    else:
        file_id, source = pins.local_source(env)
    item = pins.pin(judgments, **source)
    card, _ = create(judgments, item)
    assert (
        revise(judgments, card, item, readiness="draft", supportingEvidenceIds=[]).status_code
        == 200
    )
    assert len(call(judgments).json()["items"]) == 1
    if kind == "sealed_public":
        file.write_text("{}")
    else:
        with env.kb.transaction(OWNER) as db:
            db.execute("DELETE FROM local_file_bindings WHERE file_id=?", (file_id,))
    response = call(judgments, params={"includeHistory": "true"})
    assert response.json()["items"] == [] and "explicit private detail" not in response.text


def test_unlink_marks_descendant_revision_for_review_even_after_citation_removal(judgments, env):
    card, item = create(judgments)
    assert (
        revise(judgments, card, item, readiness="draft", supportingEvidenceIds=[]).status_code
        == 200
    )
    assert (
        pins.call(
            judgments, "DELETE", pins.endpoint(env) + "/" + item["id"], headers={"If-Match": "1"}
        ).status_code
        == 204
    )
    current = call(judgments).json()["items"][0]
    assert current["revision"] == 2 and current["needsReview"]
    assert current["route"] == card["route"]


def test_privacy_deletion_during_read_never_returns_cached_card_body(judgments, monkeypatch):
    from research_workbench.project_judgments.revocation import erase_judgment
    from research_workbench.project_judgments.store import ProjectJudgmentsStore

    create(judgments)
    original = ProjectJudgmentsStore._check_visible
    erased = False

    def erase_after_check(self, owner, project, db, control, card):
        nonlocal erased
        result = original(self, owner, project, db, control, card)
        if not erased:
            erased = True
            erase_judgment(self.kb, db, owner, card.id, self.clock())
        return result

    monkeypatch.setattr(ProjectJudgmentsStore, "_check_visible", erase_after_check)
    response = call(judgments)
    assert response.status_code == 200 and response.json()["items"] == []
    assert "explicit private detail" not in response.text


def test_project_writes_keep_sql_authorization_off_the_event_loop(judgments, env, monkeypatch):
    import asyncio

    authorize = env.ledger.authorize
    checked = []

    def authorize_off_loop(*args, **kwargs):
        with pytest.raises(RuntimeError):
            asyncio.get_running_loop()
        checked.append(True)
        return authorize(*args, **kwargs)

    monkeypatch.setattr(env.ledger, "authorize", authorize_off_loop)
    card, item = create(judgments)
    assert revise(judgments, card, item).status_code == 200
    assert checked


def test_history_and_matrix_cursors_stay_on_the_requested_card(judgments, env):
    card, item = create(judgments)
    unrelated, _ = create(judgments)
    for index in range(2):
        response = revise(judgments, card, item, claim=f"revision {index + 2}")
        assert response.status_code == 200
        card = response.json()
    params = {"judgmentId": card["id"], "limit": 1, "includeHistory": "true"}
    matrix = endpoint(env).replace("judgments", "mechanism-matrix")
    first = call(judgments, params=params).json()
    assert [row["revision"] for row in first["items"]] == [1]
    resume = params | {"cursor": first["nextCursor"]}
    assert call(judgments, path=matrix, params=resume).status_code == 422
    for extra in ({"judgmentId": unrelated["id"]}, {"includeHistory": "false"}):
        assert call(judgments, params=resume | extra).status_code == 422
    current = call(judgments, params={"judgmentId": card["id"]}).json()
    assert current["items"] == [card]
    for path in (endpoint(env), matrix):
        values, cursor = [], {}
        for _ in range(3):
            result = call(judgments, path=path, params=params | cursor).json()
            values.extend(result["items"])
            cursor = {"cursor": result["nextCursor"]}
            if not cursor["cursor"]:
                break
            if path == matrix:
                assert (
                    call(
                        judgments, path=path, params=params | cursor | {"hardware": "other"}
                    ).status_code
                    == 422
                )
        assert cursor["cursor"] is None
        assert [row.get("revision", row.get("judgmentRevision")) for row in values] == [1, 2, 3]
        assert all(row.get("id", row.get("judgmentId")) == card["id"] for row in values)


def test_later_page_and_matrix_cannot_skip_a_revoked_ancestor(judgments, env):
    source, file = pins.sealed_daily(judgments)
    first, _ = create(judgments, pins.pin(judgments, **source))
    other = pins.pin(judgments, locator=pins.LOCATOR | {"page": 2})
    assert revise(judgments, first, other, mechanismKey="new").status_code == 200
    params = {"judgmentId": first["id"], "includeHistory": "true", "limit": 1}
    routes = (endpoint(env), endpoint(env).replace("judgments", "mechanism-matrix"))
    cursors = {url: call(judgments, path=url, params=params).json()["nextCursor"] for url in routes}
    assert all(cursors.values())
    file.write_text("{}")
    for url in routes:
        for extra in ({"cursor": cursors[url]}, {"mechanismKey": "new"}):
            result = call(judgments, path=url, params=params | extra)
            assert result.status_code == 200 and result.json()["items"] == []


@pytest.mark.parametrize("matrix", [False, True])
def test_deletion_during_final_pass_discards_all_previously_projected_rows(
    judgments, env, monkeypatch, matrix
):
    from research_workbench.project_judgments.revocation import erase_judgment
    from research_workbench.project_judgments.store import ProjectJudgmentsStore

    first, item = create(judgments)
    assert revise(judgments, first, item).status_code == 200
    original = ProjectJudgmentsStore._check_visible
    checked = 0

    def erase_late(self, owner, project, db, control, card):
        nonlocal checked
        result = original(self, owner, project, db, control, card)
        if card.revision == 2:
            checked += 1
            if checked == 2:
                erase_judgment(self.kb, db, owner, card.id, self.clock())
        return result

    monkeypatch.setattr(ProjectJudgmentsStore, "_check_visible", erase_late)
    path = endpoint(env)
    if matrix:
        path = path.replace("judgments", "mechanism-matrix")
    response = call(judgments, path=path, params={"includeHistory": "true"})
    assert checked >= 2
    assert response.status_code == 200 and response.json()["items"] == []
    assert "explicit private detail" not in response.text


def test_current_cursor_does_not_repeat_a_card_updated_between_pages(judgments):
    create(judgments)
    _, item = create(judgments)
    page = call(judgments, params={"limit": 1}).json()
    displayed = page["items"][0]
    assert revise(judgments, displayed, item).status_code == 200
    following = call(judgments, params={"cursor": page["nextCursor"]}).json()
    assert len(following["items"]) == 1
    assert following["items"][0]["id"] != displayed["id"]


@pytest.mark.parametrize("revoke", [False, True])
def test_project_page_finishes_during_unrelated_writes_but_hides_deleted_rows(
    judgments, env, monkeypatch, revoke
):
    from research_workbench.project_judgments.store import ProjectJudgmentsStore

    card, _ = create(judgments)
    original = ProjectJudgmentsStore._check_visible
    with env.kb.connection(OWNER) as db:
        path = db.execute("PRAGMA database_list").fetchone()[2]
    attempts = 0

    def change_during_check(self, owner, project, db, control, item):
        nonlocal attempts
        result = original(self, owner, project, db, control, item)
        # Another task keeps committing to this owner's WAL during every
        # optimistic read. Never allow a changed source to slip through.
        if not db.in_transaction:
            attempts += 1
            with closing(sqlite3.connect(path, timeout=1)) as writer, writer:
                writer.execute("UPDATE agent_kb_meta SET change_seq=change_seq+1")
                if revoke and attempts == 2:
                    writer.execute(
                        "DELETE FROM agent_mechanism_entries WHERE judgment_id=?", (card["id"],)
                    )
                    writer.execute(
                        "DELETE FROM agent_research_judgments WHERE judgment_id=?", (card["id"],)
                    )
        return result

    monkeypatch.setattr(ProjectJudgmentsStore, "_check_visible", change_during_check)
    response = call(judgments)
    assert attempts >= 2
    assert response.status_code == 200 and response.json()["items"] == ([] if revoke else [card])
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_kb_meta SET change_seq=change_seq+1")


def test_changed_public_bytes_in_a_page_never_reuse_a_verified_projection(judgments, monkeypatch):
    from research_workbench.project_judgments.store import ProjectJudgmentsStore

    source, file = pins.sealed_daily(judgments)
    card, item = create(judgments, pins.pin(judgments, **source))
    assert revise(judgments, card, item).status_code == 200
    original = ProjectJudgmentsStore._check_visible

    def change_file_after_first(self, owner, project, db, control, current):
        result = original(self, owner, project, db, control, current)
        if current.revision == 1:
            file.write_bytes(file.read_bytes().replace(b"source", b"edited"))
        return result

    monkeypatch.setattr(ProjectJudgmentsStore, "_check_visible", change_file_after_first)
    response = call(judgments, params={"includeHistory": "true"})
    assert response.status_code == 200 and response.json()["items"] == []


def project_note(env, *, owner=OWNER, project=None, version=1, target=None):
    service = NotesService(
        member_dependency=None, control_store=env.control, kb_store=env.kb, clock=env.clock
    )
    event = dict(
        sourceApp="workbench",
        externalNoteId="seqmoe",
        version=version,
        projectId=project or env.studies[owner],
        operation="upsert",
        visibility="private",
        target=target or {"dailyReportId": "daily-2026-12-01", "anchor": "paper-one"},
        highlightText="",
        noteMarkdown=f"private note {version}",
        tags=[],
        color="yellow",
        createdAt="2026-12-01T09:00:00Z",
        updatedAt="2026-12-01T10:00:00Z",
    )
    with env.kb.transaction(owner) as db:
        service._preflight(db, owner, event)
        outcome = service._commit(db, env.control.get_member_authz(owner), event)
    assert outcome["status"] == "applied"
    return outcome["noteId"]


def test_note_link_cas_detach_and_privacy_delete(judgments, env):
    identity = project_note(env)
    card, item = create(judgments, noteId=identity, expectedNoteVersion=1)
    assert card["noteId"] == identity
    assert project_note(env, version=2) == identity
    assert revise(judgments, card, item, noteId=identity, expectedNoteVersion=1).status_code == 409
    retained = revise(judgments, card, item).json()
    assert retained["noteId"] == identity and retained["revision"] == 2
    detached = revise(judgments, retained, item, noteId=None).json()
    assert detached["noteId"] is None
    history = call(judgments, params={"includeHistory": "true"}).json()["items"]
    assert [entry["noteId"] for entry in history] == [identity, identity, None]
    assert "private note" not in json.dumps(history)
    env.kb.delete_highlight_note(OWNER, identity, version=3)
    with env.kb.connection(OWNER) as db:
        for table in (
            "agent_research_judgments",
            "agent_mechanism_entries",
            "agent_research_dependencies",
        ):
            assert db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] == 0
    assert call(judgments, "POST", json=body(noteId=identity, readiness="draft")).status_code == 404


@pytest.mark.parametrize("scope", ["other_owner", "other_project", "missing", "version"])
def test_note_scope_and_version_fail_closed(judgments, env, scope):
    identity = project_note(
        env,
        owner=OTHER if scope == "other_owner" else OWNER,
        project=pins.second_project(env) if scope == "other_project" else None,
    )
    if scope == "missing":
        identity = "missing"
    if scope == "version":
        with env.kb.transaction(OWNER) as db:
            db.execute("UPDATE kb_sources SET source_version='3' WHERE source_type='note'")
    assert call(judgments, "POST", json=body(noteId=identity, readiness="draft")).status_code == 404
    assert not call(judgments).json()["items"]


@pytest.mark.parametrize(
    "status,ok",
    [
        ("refuted", True),
        ("inconclusive", True),
        ("hypothesis", False),
        ("supported_in_scope", False),
    ],
)
def test_ready_counter_only_requires_appropriate_status(judgments, status, ok):
    item = pins.pin(judgments, locator=pins.LOCATOR | {"section": "8.3"})
    payload = body(epistemicStatus=status, counterEvidenceIds=[item["id"]])
    response = call(judgments, "POST", json=payload)
    assert response.status_code == (201 if ok else 422), response.text
    for patch in ({"route": {}}, {"experiment": None}, {"counterEvidenceIds": []}):
        assert call(judgments, "POST", json=payload | patch).status_code == 422
    if status == "refuted":
        assert call(judgments, "POST", json=body(item, epistemicStatus=status)).status_code == 422


@pytest.mark.parametrize("change", ["revoked", "cold", "version", "project"])
def test_note_report_revocation_cleans_entire_lineage(judgments, env, change):
    report = pins.report_source(judgments, env)["sourceKey"].split(":")[1]
    identity = project_note(
        env,
        target={"reportId": report, "reportVersion": "r1", "sectionId": "Results", "anchor": "8.3"},
    )
    card, item = create(judgments, noteId=identity)
    assert revise(judgments, card, item, noteId=None).status_code == 200
    if change == "revoked":
        env.kb._record_revocation(OWNER, "report", report)
    elif change == "cold":
        env.clock.now += 30 * 86400
        with env.control.transaction() as db:
            db.execute("UPDATE wb_auth_sessions SET expires_at=?", (env.clock() + 3600,))
        apply_report_cold_archive(env.kb, OWNER, "report:" + report, now=env.clock())
    else:
        other = pins.second_project(env)
        with env.control.transaction() as db:
            if change == "project":
                db.execute("UPDATE wb_research_reports SET study_id=?", (other,))
            else:
                db.execute("UPDATE wb_research_reports SET report_version='r2'")
    assert not call(judgments, params={"includeHistory": "true"}).json()["items"]
    assert not call(judgments, path=endpoint(env).replace("judgments", "mechanism-matrix")).json()[
        "items"
    ]
    if change in {"revoked", "cold"}:
        with env.kb.connection(OWNER) as db:
            assert not db.execute("SELECT 1 FROM agent_research_judgments").fetchone()


def test_note_revocation_replays_without_exposing_history(judgments, env):
    identity = project_note(env)
    create(judgments, noteId=identity)
    env.kb._record_revocation(OWNER, "note", identity)
    assert not call(judgments).json()["items"]
    with env.kb.connection(OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_research_judgments").fetchone()


def test_unknown_or_unlocated_counter_cannot_refute(judgments):
    item = pins.pin(judgments)
    response = call(
        judgments, "POST", json=body(epistemicStatus="refuted", counterEvidenceIds=[item["id"]])
    )
    assert response.status_code == 422
    assert response.json()["detail"]["errors"][0]["code"] == "counter_locator_required"
    located = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1})
    unknown = dict(evidenceId=located["id"], relation="unknown", unknownReason="not read")
    response = call(
        judgments, "POST", json=body(epistemicStatus="refuted", mechanismEntries=[unknown])
    )
    assert response.status_code == 422


@pytest.mark.parametrize("status", ["refuted", "inconclusive", "hypothesis", "supported_in_scope"])
@pytest.mark.parametrize("same_direction", [True, False])
def test_every_ready_relation_needs_its_own_locator(judgments, status, same_direction):
    located = pins.pin(judgments, locator=pins.LOCATOR | {"section": "8.3"})
    missing = pins.pin(judgments, pinnedRevision="v3")
    support, counter = "supportingEvidenceIds", "counterEvidenceIds"
    primary, opposite = (counter, support) if status == "refuted" else (support, counter)
    field = primary if same_direction else opposite
    payload = body(epistemicStatus=status)
    payload[primary].append(located["id"])
    payload[field].append(missing["id"])
    response = call(judgments, "POST", json=payload)
    assert response.status_code == 422
    errors = response.json()["detail"]["errors"]
    assert [e["field"] for e in errors] == [f"{field}.{int(same_direction)}"]
    assert errors[0]["code"] == (
        "support_locator_required" if field == support else "counter_locator_required"
    )
    assert call(judgments).json()["items"] == []
    payload[field].pop()
    assert call(judgments, "POST", json=payload).status_code == 201


def test_legacy_unlocated_relations_readable_and_repairable(judgments, env):
    located = pins.pin(judgments, locator=pins.LOCATOR | {"page": 1})
    one = pins.pin(judgments, pinnedRevision="v3")
    two = pins.pin(judgments, pinnedRevision="v4")
    links = dict(supportingEvidenceIds=[one["id"], located["id"]], counterEvidenceIds=[two["id"]])
    card, _ = create(judgments, located, readiness="draft", **links)
    assert call(judgments).json()["items"] == [card]
    # Simulate a ready row accepted before per-reference validation.
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE agent_research_judgments SET body_json=json_set(body_json,'$.readiness','ready') WHERE judgment_id=?",
            (card["id"],),
        )
    old = call(judgments).json()["items"][0]
    assert old["readiness"] == "ready"
    response = revise(judgments, old, None, **links)
    assert response.status_code == 422
    assert [e["field"] for e in response.json()["detail"]["errors"]] == [
        "supportingEvidenceIds.0",
        "counterEvidenceIds.0",
    ]
    unknown = dict(evidenceId=one["id"], relation="unknown", unknownReason="not read")
    response = revise(
        judgments,
        old,
        None,
        epistemicStatus="refuted",
        counterEvidenceIds=[located["id"]],
        mechanismEntries=[unknown],
    )
    assert response.status_code == 200
    assert response.json()["revision"] == 2
    history = call(judgments, params={"includeHistory": "true"}).json()["items"]
    assert [row["lifecycle"] for row in history] == ["superseded", "active"]
    assert history[0]["counterEvidenceIds"] == [two["id"]]
    matrix = call(judgments, path=endpoint(env).replace("judgments", "mechanism-matrix")).json()[
        "items"
    ]
    assert {entry["relation"]: entry["unknownReason"] for entry in matrix} == {
        "unknown": "not read",
        "refutes": None,
    }
