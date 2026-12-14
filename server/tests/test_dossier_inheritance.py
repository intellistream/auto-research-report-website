"""Offline end-to-end through HTTP, authorization, simulated SSE and private SQLite."""

import json
import sqlite3
from contextlib import closing

import pytest
import test_library_preview as lib
import test_nature_skill_executor as nature
import test_research_schema_v2 as old

from research_workbench.agent_skills.run_revocation import revoke_runs
from research_workbench.agent_storage.recovery import _verify_private
from research_workbench.agent_storage.research_schema import ensure_research_schema

env, evidence, manifests, runs, no_network, paper, go = (
    lib.env,
    lib.evidence,
    lib.manifests,
    lib.runs,
    lib.no_network,
    lib.paper,
    nature.go,
)
OWNER = lib.OWNER


@pytest.fixture
def enabled(monkeypatch):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")


def start(runs, paper, key="0", skill="paper_reading"):
    with runs.env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body='We evaluate throughput under identical workloads.' WHERE node_id='node'"
        )
    preview = lib.post(runs, [paper], requestKey="p" + key)
    assert preview.status_code == 201, preview.text
    response = lib.confirm(
        runs, preview.json(), requestKey="c" + key, workflowVersion="research-v2", skillKey=skill
    )
    assert response.status_code == 202, response.text
    return lib.wf.get(runs, response.json()).json()


def mock(go):
    def respond(key):
        span = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        claim = dict(role="fact", statement="We evaluate throughput", spanIds=[span["sid"]])
        hypothesis = claim | dict(role="hypothesis", statement="test prediction")
        return nature.response(
            nature.body(key)
            + "\n```research\n"
            + json.dumps(dict(claims=[claim, hypothesis]))
            + "\n```"
        )

    go.failure = respond


def url(run):
    a = run["artifacts"][-1]
    return (
        f"/api/agent/projects/{run['projectId']}/paper-dossiers/{a['id']}?revision={a['revision']}"
    )


@pytest.mark.parametrize("skill", list(nature.WORKFLOWS))
def test_no_prerequisite(runs, paper, enabled, go, skill):
    mock(go)
    run = start(runs, paper, skill=skill)
    assert run["state"] == "completed", run
    assert "程序扫描" in run["receipts"][0]["reason"]
    response = lib.pins.call(runs, "GET", url(run))
    assert response.status_code == 200, response.text
    assert response.json()["facts"][0]["statement"] == "We evaluate throughput"
    assert "test prediction" not in response.text and "identical workloads" not in response.text
    assert (
        lib.pins.call(runs, "GET", url(run).replace(run["projectId"], "foreign")).status_code == 404
    )
    assert lib.pins.call(runs, "GET", url(run), owner=lib.wf.OTHER).status_code in (403, 404)
    assert go.model_calls == 0


def test_chain(runs, paper, enabled, go, env, monkeypatch):
    mock(go)
    chain = []
    for i, skill in enumerate(nature.WORKFLOWS):
        go.payloads.clear()
        run = start(runs, paper, str(i), skill)
        assert run["state"] == "completed", run
        text = go.payloads[0]["messages"][1]["content"]
        assert ("前次推断" in text) == bool(i)
        assert ("原文事实" in text) == bool(i)
        chain.append(run)
    monkeypatch.setenv("WORKBENCH_RESEARCH_REUSE", "0")
    go.payloads.clear()
    independent = start(runs, paper, "off")
    assert "前次推断" not in go.payloads[0]["messages"][1]["content"]
    monkeypatch.delenv("WORKBENCH_RESEARCH_V2")
    assert lib.pins.call(runs, "GET", url(chain[-1])).status_code == 200
    with env.kb.transaction(OWNER) as db:
        assert db.execute("SELECT count(*) FROM research_parent").fetchone()[0] >= 3
        revoke_runs(db, [chain[0]["id"]], reason="source_deleted")
        for table in ("research_dossier", "research_stage_record"):
            assert not db.execute(
                f"SELECT 1 FROM {table} WHERE run_id!=?", (independent["id"],)
            ).fetchone()
        assert not db.execute("SELECT 1 FROM research_parent").fetchone()
    for run in chain:
        assert lib.pins.call(runs, "GET", url(run)).status_code == 404
    assert lib.pins.call(runs, "GET", url(independent)).status_code == 200


def test_upgrade_twice_restart_rollback(tmp_path):
    path = tmp_path / "private.db"
    with closing(sqlite3.connect(path, isolation_level=None)) as db:
        old.seed(db)
        ensure_research_schema(db, dossiers=False)
        _verify_private(db, old.v1.OWNER)
        before = list(db.iterdump())
    for enabled in (True, True, False, True):
        with closing(sqlite3.connect(path, isolation_level=None)) as db:
            ensure_research_schema(db, dossiers=enabled)
            _verify_private(db, old.v1.OWNER)
            assert [
                s
                for s in db.iterdump()
                if "research_parent" not in s and "research_dossier" not in s
            ] == before


@pytest.mark.parametrize("action", ["expire", "unbind", "reparse", "delete", "archive"])
def test_live_gate(runs, paper, enabled, go, env, action):
    mock(go)
    parent = start(runs, paper)
    child = start(runs, paper, "child", "method_design")
    with env.kb.transaction(OWNER) as db:
        if action == "expire":
            db.execute(
                "UPDATE research_dossier SET readable_until=0 WHERE run_id=?", (parent["id"],)
            )
        elif action == "unbind":
            db.execute("DELETE FROM local_file_bindings")
        elif action == "reparse":
            db.execute("UPDATE local_files SET parse_version='other'")
        elif action == "delete":
            db.execute("UPDATE local_files SET deleted_at=1")
        else:
            db.execute("UPDATE kb_sources SET readable_until=1")
    response = lib.pins.call(runs, "GET", url(child))
    assert response.status_code in (404, 409) and "throughput" not in response.text
    with env.kb.connection(OWNER) as db:
        assert not db.execute(
            "SELECT 1 FROM research_dossier WHERE run_id=?", (child["id"],)
        ).fetchone()


def test_default_off_and_changed_text(runs, paper, go, env, monkeypatch):
    preview = lib.post(runs, [paper]).json()
    assert lib.confirm(runs, preview, workflowVersion="research-v2").status_code == 422
    assert not go.calls
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    mock(go)
    run = start(runs, paper)
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE kb_nodes SET body='unrelated' WHERE node_id='node'")
    response = lib.pins.call(runs, "GET", url(run))
    assert response.status_code == 404 and "throughput" not in response.text


def test_cycle_guard(runs, paper, go, enabled, env):
    mock(go)
    a = start(runs, paper)
    b = start(runs, paper, "b")
    with env.kb.transaction(OWNER) as db:
        artifact = b["artifacts"][-1]
        edge = [b["id"], artifact["id"], artifact["revision"]]
        db.execute("INSERT INTO research_parent VALUES(?,?,?,?)", (a["id"], *edge))
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=json_set(checkpoint_json,'$.parents',json(?)) WHERE run_id=?",
            (json.dumps([edge]), a["id"]),
        )
    assert lib.pins.call(runs, "GET", url(a)).status_code == 404
    assert lib.pins.call(runs, "GET", url(b)).status_code == 404


def test_no_reuse_when_paper_identity_changes(runs, paper, enabled, go, env):
    mock(go)
    a = start(runs, paper)
    go.payloads.clear()
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE local_file_versions SET parse_version='parse-v2'")
        db.execute("UPDATE local_files SET parse_version='parse-v2'")
        db.execute("UPDATE local_file_locations SET parse_version='parse-v2'")
        db.execute("UPDATE local_file_pages SET parse_version='parse-v2'")
        db.execute("UPDATE kb_sources SET source_version='parse-v2' WHERE source_type='local_file'")
    assert lib.pins.call(runs, "GET", url(a)).status_code == 404
    b = start(runs, paper | dict(parseVersion="parse-v2"), "new")
    assert b["state"] == "completed"
    assert "前次推断" not in go.payloads[0]["messages"][1]["content"]


def test_opposing_facts_are_preserved_in_second_skill(runs, paper, go, enabled, env):
    first = "Latency rose in the short run"
    second = "Latency fell in the long run"
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'", (first + ". " + second + ".",)
        )

    def respond(key):
        span = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        claims = [dict(role="fact", statement=t, spanIds=[span["sid"]]) for t in (first, second)]
        return nature.response(
            "results ["
            + span["sid"]
            + "]\n```research\n"
            + json.dumps(dict(claims=claims))
            + "\n```"
        )

    go.failure = respond
    preview = lib.post(runs, [paper]).json()
    lib.confirm(runs, preview, workflowVersion="research-v2")
    go.failure = lambda key: nature.response("待复核")
    later = lib.post(runs, [paper], requestKey="new").json()
    run = lib.confirm(
        runs,
        later,
        workflowVersion="research-v2",
        requestKey="later",
        skillKey="problem_definition",
    ).json()
    result = lib.wf.get(runs, run).json()
    data = lib.pins.call(runs, "GET", url(result)).json()
    assert {c["statement"] for c in data["facts"]} == {first, second}
    assert not any(row["cited"] for row in data["coverage"].values())
