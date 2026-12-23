"""Sidebar delivery, using real per-user stores and authenticated requests."""

import hashlib
from uuid import uuid4

import pytest
import test_agent_runtime_and_sse as fixture
from test_agent_runtime_and_sse import (
    ORIGIN,
    OTHER,
    OWNER,
    OfflineClient,
    app_for,
    headers,
    service,
)

from research_workbench.agent_runtime import AgentRuntimeError, session_service
from research_workbench.agent_runtime.workspace_index import workspace_index
from research_workbench.agent_storage import UserKBStore
from research_workbench.agent_storage.cold_retention import archive_inactive_sessions

env = fixture.env
no_network = fixture.no_network
PATH = "/api/agent/workspace"


def seed(env, count=121):
    studies = [str(uuid4()) for _ in range(29)]
    with env.control.transaction() as db:
        for i, study in enumerate(studies):
            db.execute(
                "INSERT INTO wb_research_studies VALUES (?,?,?,?,?,?,1)",
                (study, OWNER, f"样例{i:02d}", "", env.clock(), env.clock() + i),
            )
    ids = []
    with env.kb.transaction(OWNER):
        for i in range(count):
            ids.append(
                env.kb.create_session(
                    OWNER,
                    title=f"检索{i:03d}",
                    study_id=studies[0] if i % 2 else None,
                    now=env.clock() + i // 5,
                )
            )
    return studies, ids


def test_only_an_authorized_detail_can_join_the_confirmed_login(env):
    _, ids = seed(env, 1)
    foreign = env.kb.create_session(OTHER, title="OTHER_THREAD")
    app, _ = app_for(env)
    with OfflineClient(app, base_url=ORIGIN, headers=headers(env)) as client:
        response = client.get(f"/api/agent/sessions/{ids[0]}")
        assert response.status_code == 200
        assert "no-store" in response.headers["Cache-Control"]
        preview = client.post(PATH, json={"sessionId": ids[0]})
        assert preview.status_code == 200
        assert response.headers["X-Workspace-Binding"] == preview.headers["X-Workspace-Binding"]
        denied = client.get(f"/api/agent/sessions/{foreign}")
        assert denied.status_code == 404
        assert "X-Workspace-Binding" not in denied.headers
        assert "OTHER_THREAD" not in denied.text


def test_authenticated_workspace_is_bounded_and_never_counts_archives(env, monkeypatch):
    studies, ids = seed(env)
    env.kb.create_session(OTHER, title="NOT_SHARED")
    assert archive_inactive_sessions(env.kb, OWNER, now=env.clock() + 500, inactive_seconds=0)
    monkeypatch.setattr(
        session_service, "iter_cold_session", lambda *a, **k: pytest.fail("unneeded cold read")
    )
    app, _ = app_for(env)
    with OfflineClient(app, base_url=ORIGIN, headers=headers(env)) as client:
        response = client.get(PATH)
        assert response.status_code == 200, response.text
        assert "no-store" in response.headers["Cache-Control"]
        expected = hashlib.sha256(
            ("workspace-v1:" + headers(env)["X-CSRF-Token"]).encode()
        ).hexdigest()
        assert response.headers["X-Workspace-Binding"] == expected
        result = response.json()
        assert len(result["sessions"]) == 40
        assert len(result["projects"]) == 21
        seen, projects, cursors = set(), set(), set()
        while True:
            projects.update(p["id"] for p in result["projects"])
            for item in result["sessions"]:
                assert "messageCount" not in item and "messages" not in item
                assert item["sessionId"] not in seen
                assert not item["studyId"] or item["studyId"] in projects
                seen.add(item["sessionId"])
            cursor = result["nextCursor"]
            if not cursor:
                break
            assert cursor not in cursors
            cursors.add(cursor)
            result = client.post(PATH, json={"cursor": cursor}).json()
        assert set(ids) == seen
        assert projects == set(studies) | {env.studies[OWNER]}
        assert client.post(PATH, headers={"X-CSRF-Token": "wrong"}, json={}).status_code == 403
        assert client.get(PATH + "?search=something").status_code == 400


def test_search_continues_across_empty_batches_and_pins_off_page_deep_links(env):
    studies, ids = seed(env)
    runtime = service(env)
    window = workspace_index(runtime, OWNER, {"sessionId": ids[0], "projectId": studies[1]})
    assert ids[0] in {s["sessionId"] for s in window["sessions"]}
    assert studies[1] in {p["id"] for p in window["projects"]}
    first = workspace_index(runtime, OWNER, {"search": "检索000"})
    assert not first["sessions"] and not first["projects"] and first["nextCursor"]
    second = workspace_index(runtime, OWNER, {"search": "检索000", "cursor": first["nextCursor"]})
    assert [s["sessionId"] for s in second["sessions"]] == [ids[0]]
    assert not second["nextCursor"]
    for user, query in [(OTHER, "检索000"), (OWNER, "检索001")]:
        with pytest.raises(AgentRuntimeError, match="invalid_request"):
            workspace_index(runtime, user, {"search": query, "cursor": first["nextCursor"]})
    project = workspace_index(runtime, OWNER, {"search": "样例00"})
    assert [p["id"] for p in project["projects"]] == [studies[0]]
    assert len(project["sessions"]) == 40
    rest = workspace_index(runtime, OWNER, {"search": "样例00", "cursor": project["nextCursor"]})
    assert {s["sessionId"] for s in project["sessions"] + rest["sessions"]} == set(ids[1::2])


@pytest.mark.parametrize("update", ["rename", "erase", "change_member"])
def test_page_rechecks_after_an_independent_commit(env, monkeypatch, update):
    runtime = service(env)
    _, ids = seed(env, count=2)
    writer = UserKBStore(env.kb.data_dir, clock=env.clock)
    original = runtime.sessions.summaries
    committed = False

    def race(*args, **kwargs):
        nonlocal committed
        if not committed:
            committed = True
            if update == "change_member":
                with env.control.transaction() as db:
                    db.execute(
                        "UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (OWNER,)
                    )
            else:
                with writer.transaction(OWNER) as db:
                    if update == "rename":
                        db.execute(
                            "UPDATE agent_sessions SET title=? WHERE session_id=?",
                            ("changed", ids[0]),
                        )
                    else:
                        db.execute(
                            "INSERT INTO kb_tombstones VALUES('session',?,1,1,?)",
                            (ids[0], env.clock()),
                        )
        return original(*args, **kwargs)

    monkeypatch.setattr(runtime.sessions, "summaries", race)
    try:
        if update == "rename":
            result = workspace_index(runtime, OWNER, {"search": "changed"})
            assert [s["sessionId"] for s in result["sessions"]] == ids[:1]
        else:
            with pytest.raises(AgentRuntimeError) as denied:
                workspace_index(runtime, OWNER, {})
            assert denied.value.code == ("forbidden" if update == "change_member" else "not_found")
        assert committed
    finally:
        writer.pool.close_all()


def test_unavailable_titles_do_not_match_or_leak_in_search(env, monkeypatch):
    runtime = service(env)
    _, ids = seed(env, count=2)
    original = runtime.sessions.summaries

    def redact(*args, **kwargs):
        items = original(*args, **kwargs)
        for item in items:
            if item["sessionId"] == ids[1]:
                item["title"] = ""
        return items

    monkeypatch.setattr(runtime.sessions, "summaries", redact)
    assert workspace_index(runtime, OWNER, {"search": "检索001"}) == dict(
        projects=[], sessions=[], nextCursor=None
    )
    assert (
        workspace_index(runtime, OWNER, {"search": "检索000"})["sessions"][0]["sessionId"] == ids[0]
    )


@pytest.mark.parametrize(
    "body", [{"search": ["name"]}, {"search": "x" * 121}, {"cursor": "??"}, {"projectId": 1}]
)
def test_invalid_queries_are_rejected_without_a_scan(env, body):
    with pytest.raises(AgentRuntimeError, match="invalid_request"):
        workspace_index(service(env), OWNER, body)


def test_private_workspace_rejects_unreviewed_fields_before_delivery(env, monkeypatch):
    import importlib

    module = importlib.import_module("research_workbench.agent_runtime.workspace_index")
    original = module.workspace_index

    def overbroad_projection(*args):
        page = original(*args)
        page["sessions"][0]["internal"] = "not-a-client-field"
        return page

    seed(env, count=1)
    monkeypatch.setattr(module, "workspace_index", overbroad_projection)
    app, _ = app_for(env)
    with OfflineClient(app, base_url=ORIGIN, headers=headers(env)) as client:
        for reply in (client.get(PATH), client.post(PATH, json={})):
            assert reply.status_code == 500
            assert "not-a-client-field" not in reply.text
