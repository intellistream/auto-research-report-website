"""Workspace hierarchy on isolated SQLite and controlled execution; no paid model."""

import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing, contextmanager

import pytest
from engine_fixture import CONFIG
from test_research import env as source_env
from test_research import error, website

from research_workbench.research import ResearchStore


@pytest.fixture
def env(tmp_path):
    yield from source_env.__wrapped__(tmp_path)


def conversation(env, project=None, name="报告对话", owner="A", key="conversation"):
    return env.store.create_conversation(owner, name, project, idempotency_key=key)[0]


def submit(env, item, query="相同的研究问题", key="request", **kwargs):
    return env.store.enqueue_conversation("A", item["id"], query, idempotency_key=key, **kwargs)[0]


def test_original_study_is_project_and_conversations_share_stable_project(env):
    project = env.study()
    first = conversation(env, project["id"], key="first")
    second = conversation(env, project["id"], key="second")
    a = submit(env, first, key="a")
    b = submit(env, second, key="b")
    assert a["id"] != b["id"]  # Equal questions in different conversations do not collapse.
    assert a["studyId"] == b["studyId"] == project["id"]
    assert [a["number"], b["number"]] == [1, 2]
    assert env.store.list_studies("A")["total"] == 1
    assert env.store.list_conversation_jobs("A", first["id"])["jobs"][0]["id"] == a["id"]
    assert env.store.list_conversation_jobs("A", second["id"])["jobs"][0]["id"] == b["id"]
    error("not_found", lambda: env.store.get_conversation_job("A", first["id"], b["id"]))
    assert env.store.usage("A")["charged"] == 2


def test_independent_conversations_are_persistent_without_creating_projects(env):
    first = conversation(env, name="独立甲", key="first")
    second = conversation(env, name="独立乙", key="second")
    assert first["projectId"] is second["projectId"] is None
    assert first["storageStudyId"] == second["storageStudyId"]
    assert env.store.list_studies("A")["total"] == 0
    assert env.store.usage("A")["charged"] == 0
    reopened = ResearchStore(
        env.store.path,
        member_resolver=env.store.member_resolver,
        config=env.store.config,
        clock=env.store.clock,
    )
    assert {row["id"] for row in reopened.list_conversations("A")["conversations"]} == {
        first["id"],
        second["id"],
    }
    error(
        "not_found",
        lambda: env.store.create_conversation(
            "A", "伪项目", first["storageStudyId"], idempotency_key="hidden-root"
        ),
    )


def test_legacy_reports_are_virtual_conversation_without_rewriting_id_or_question(env):
    project = env.study()
    old = env.job(project)
    item = env.store.list_conversations("A")["conversations"][0]
    assert item["id"] == "legacy-" + project["id"] and item["projectId"] == project["id"]
    assert item["name"] == "历史报告" and item["legacy"]
    assert env.store.get_conversation_job("A", item["id"], old["id"])["query"] == old["query"]
    with closing(sqlite3.connect(env.store.path)) as conn, conn:
        assert conn.execute("SELECT COUNT(*) FROM wb_research_conversation_jobs").fetchone()[0] == 0


def test_conversation_pages_agree_with_owner_detail_across_all_kinds(env):
    store = env.store
    project = store.create_study("A", "Vergleich Straße", idempotency_key="s")[0]
    old = env.job(project)
    env.finish(old)
    linked = conversation(env, project["id"], key="linked")
    independent = conversation(env, name="STRASSE", key="independent")
    sibling = conversation(env, project["id"], key="sibling")
    deleted = conversation(env, project["id"], key="deleted")
    store.delete_conversation("A", deleted["id"])
    conversation(env, owner="B", key="another-owner")
    env.finish(submit(env, linked, key="first"), pdf=None)
    submit(env, independent, key="separate")
    submit(env, linked, key="second")

    ids = (linked["id"], independent["id"], sibling["id"], "legacy-" + project["id"])
    details = [store.get_conversation("A", key) for key in ids]
    details.sort(key=lambda row: (row["updatedAt"], row["id"]), reverse=True)
    for offset in (0, 2, 4, 100):
        page = store.list_conversations("A", search="strasse", offset=offset, limit=2)
        assert page["total"] == len(ids)
        assert page["conversations"] == details[offset : offset + 2]
    assert store.list_conversations("A")["conversations"] == details
    assert store.list_conversations("M")["total"] == 0


def test_reading_a_larger_conversation_page_does_not_issue_one_query_per_row(env, monkeypatch):
    project = env.study()
    for i in range(24):
        conversation(env, project["id"], key=f"c-{i}")
    connect = env.store._connection
    queries = []

    @contextmanager
    def observed(*args, **kwargs):
        with connect(*args, **kwargs) as db:
            db.set_trace_callback(queries.append)
            yield db

    monkeypatch.setattr(env.store, "_connection", observed)
    assert len(env.store.list_conversations("A", limit=1)["conversations"]) == 1
    small = len(queries)
    queries.clear()
    assert len(env.store.list_conversations("A", limit=24)["conversations"]) == 24
    assert len(queries) <= small + 1


@pytest.mark.parametrize("owner", ["B", "M"])
def test_conversation_owner_boundary_including_admin(env, owner):
    project = env.study()
    item = conversation(env, project["id"])
    job = submit(env, item)
    error("not_found", lambda: env.store.get_conversation(owner, item["id"]))
    error("not_found", lambda: env.store.list_conversation_jobs(owner, item["id"]))
    error("not_found", lambda: env.store.get_conversation_job(owner, item["id"], job["id"]))
    error(
        "not_found",
        lambda: env.store.create_conversation(
            owner, "跨成员项目", project["id"], idempotency_key="foreign-project"
        ),
    )


def test_lost_creation_and_submission_reuse_original_identity_and_charge(env):
    item = conversation(env)
    repeated, reused = env.store.create_conversation(
        "A", "报告对话", idempotency_key="conversation"
    )
    assert reused and repeated["id"] == item["id"]

    def same_request(_):
        return env.store.enqueue_conversation("A", item["id"], "原问题", idempotency_key="same")

    with ThreadPoolExecutor(max_workers=2) as pool:
        receipts = list(pool.map(same_request, range(2)))
    assert receipts[0][0]["id"] == receipts[1][0]["id"]
    assert env.store.usage("A")["charged"] == 1
    sibling = conversation(env, key="sibling")
    error(
        "idempotency_conflict",
        lambda: env.store.enqueue_conversation(
            "A", sibling["id"], "原问题", idempotency_key="same"
        ),
    )


def test_retry_remains_in_original_conversation_and_keeps_parameters(env):
    project = env.study()
    first = conversation(env, project["id"], key="first")
    second = conversation(env, project["id"], key="second")
    old = submit(env, first, query="历史问题", days=90)
    with env.store._connection(write=True) as conn:
        conn.execute(
            "UPDATE wb_research_jobs SET status='failed',retryable=1 WHERE id=?", (old["id"],)
        )
    error(
        "not_found",
        lambda: env.store.enqueue_conversation(
            "A", second["id"], retry_of=old["id"], idempotency_key="wrong"
        ),
    )
    retry, _ = env.store.enqueue_conversation(
        "A", first["id"], retry_of=old["id"], idempotency_key="retry"
    )
    assert retry["query"] == old["query"] and retry["days"] == 90 and retry["retryOf"] == old["id"]
    assert env.store.list_conversation_jobs("A", second["id"])["total"] == 0


def test_owner_report_directory_has_context_quality_and_exact_cutoff(env):
    project = env.study()
    item = conversation(env, project["id"], name="问题对话")
    job = submit(env, item)
    env.finish(job, pdf=None)
    row = env.store.list_owner_reports("A")["reports"][0]
    assert row["projectId"] == project["id"] and row["conversationId"] == item["id"]
    assert row["conversationName"] == "问题对话" and row["query"] == job["query"]
    assert row["createdAt"] == job["createdAt"] and row["createdAt"] != row["finishedAt"]
    assert row["quality"]["reviewStatus"] == "needs_revision"
    assert "pdf" not in row["report"]
    assert env.store.list_owner_reports("B")["reports"] == []
    assert env.store.list_owner_reports("M")["reports"] == []  # No admin elevation on owner path.
    env.clock[0] = (
        __import__("datetime")
        .datetime.fromisoformat(row["userReadableUntil"].replace("Z", "+00:00"))
        .timestamp()
    )
    assert env.store.list_owner_reports("A")["reports"] == []
    error("not_found", lambda: env.store.get_owner_report("A", job["id"]))
    assert env.store.list_archives("A")["reports"][0]["reportId"] == job["id"]


def test_delete_one_conversation_preserves_project_and_siblings(env):
    project = env.study()
    first = conversation(env, project["id"], key="first")
    second = conversation(env, project["id"], key="second")
    job = submit(env, first)
    error("active_jobs", lambda: env.store.delete_conversation("A", first["id"]))
    env.finish(job)
    env.store.delete_conversation("A", first["id"])
    error("not_found", lambda: env.store.get_conversation("A", first["id"]))
    assert env.store.get_conversation("A", second["id"])["projectId"] == project["id"]
    assert env.store.get_study("A", project["id"])["id"] == project["id"]
    assert env.store.list_owner_reports("A")["reports"] == []
    assert env.store.usage("A")["charged"] == 1


def test_http_routes_apply_csrf_owner_and_body_validation(env):
    clients, _ = website(env)
    client = clients()
    project = env.study()
    created = client.post(
        "/api/research/conversations",
        json={"name": "HTTP对话", "projectId": project["id"]},
        headers={"Idempotency-Key": "create"},
    )
    assert created.status_code == 201
    item = created.json()
    path = "/api/research/conversations/" + item["id"]
    result = client.post(
        path + "/jobs",
        json={"query": "HTTP报告问题", "days": 30},
        headers={"Idempotency-Key": "submit"},
    )
    assert result.status_code == 202
    assert clients("b").get(path).status_code == 404
    assert clients("m").get(path).status_code == 404
    assert clients("none").get("/api/research/conversations").status_code == 401
    assert (
        client.post(
            path + "/jobs", json={"query": "短"}, headers={"Idempotency-Key": "invalid"}
        ).status_code
        == 422
    )
    assert (
        client.post(
            path + "/jobs",
            json={"query": "非法字段", "messages": []},
            headers={"Idempotency-Key": "invalid-body"},
        ).status_code
        == 422
    )
    assert client.get("/api/research/reports").json()["reports"] == []


def test_deleted_conversation_does_not_return_after_restoring_an_older_database(env, tmp_path):
    item = conversation(env, name="删除后不恢复的私人标题")
    old = tmp_path / "before-delete.sqlite3"
    with (
        closing(sqlite3.connect(env.store.path)) as source,
        source,
        closing(sqlite3.connect(old)) as target,
        target,
    ):
        source.backup(target)
    env.store.delete_conversation("A", item["id"])
    with (
        closing(sqlite3.connect(old)) as source,
        source,
        closing(sqlite3.connect(env.store.path)) as target,
        target,
    ):
        source.backup(target)
    reopened = ResearchStore(
        env.store.path,
        member_resolver=env.store.member_resolver,
        config=env.store.config,
        clock=env.store.clock,
    )
    error("not_found", lambda: reopened.get_conversation("A", item["id"]))
    error(
        "content_gone",
        lambda: reopened.create_conversation(
            "A", "删除后不恢复的私人标题", idempotency_key="conversation"
        ),
    )


def test_owner_scope_survives_ack_only_with_original_publication(env):
    project = env.study()
    job = env.job(project, model={"generationConfig": CONFIG})
    assert "researchScope" not in job
    env.finish(job, pdf=None)
    with env.store._connection() as db:
        assert (
            db.execute("SELECT remote_state FROM wb_research_deliveries").fetchone()[0] == "cleared"
        )
    assert env.store.get_job("A", project["id"], job["id"])["researchScope"] == "public_only"
    assert env.store.get_owner_report("A", job["id"])["researchScope"] == "public_only"
    with env.store._connection(write=True) as db:
        db.execute("UPDATE wb_artifact_operations SET manifest_hash='wrong'")
    assert "researchScope" not in env.store.get_owner_report("A", job["id"])
