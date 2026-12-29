"""Offline end-to-end through HTTP, authorization, simulated SSE and private SQLite."""

import json
import sqlite3
from contextlib import closing
from pathlib import Path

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
            "UPDATE kb_nodes SET body='We evaluate throughput. We keep all other runtime conditions fixed and repeat the comparison under identical workloads.' WHERE node_id='node'"
        )
    preview = lib.post(runs, [paper], requestKey="p" + key)
    assert preview.status_code == 201, preview.text
    response = lib.confirm(
        runs, preview.json(), requestKey="c" + key, workflowVersion="research-v2", skillKey=skill
    )
    assert response.status_code == 202, response.text
    return lib.wf.get(runs, response.json()).json()


def reading_body(go, stage, other="核对"):
    if stage != "causal_chain_reading":
        return other
    sid = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]["sid"]
    return nature.body(stage).replace("### 核心想法\n", f"### 核心想法\n[{sid}] ", 1)


def mock(go):
    def respond(key):
        span = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        claim = dict(role="fact", statement="We evaluate throughput", spanIds=[span["sid"]])
        hypothesis = claim | dict(role="hypothesis", statement="test prediction")
        text = reading_body(go, key, nature.body(key))
        if key == "route_card_drafting":
            # This fixture exercises a complete, reusable four-skill chain.
            text += (
                "\n\n- 基线：同预算独立调优的现有分配器\n- 干预变量：只改变分配粒度"
                "\n- 指标：相同显存下的有效容量及等待时间\n- 决策规则：容量无改善即停止"
                "\n- 研究决定：继续"
            )
        return nature.response(
            text + "\n```research\n" + json.dumps(dict(claims=[claim, hypothesis])) + "\n```"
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


@pytest.mark.parametrize("extra", ["brace", "trailing-prose"])
def test_repaired_fact_crosses_skills_then_revocation_erases_four_tables(
    runs, paper, enabled, go, env, extra
):
    from research_workbench.agent_skills.claim_checks import verified_fact

    raw = (Path(__file__).parent / "fixtures/sarathi/12.txt").read_text(encoding="utf-8")
    quote = "We leave this exploration for future work."
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE kb_nodes SET body=? WHERE node_id='node'", (raw,))

    def respond(key):
        items = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        span = next(s for s in items if s["text"] == quote)
        data = dict(claims=[dict(role="fact", statement=quote, spanIds=[span["sid"]])])
        encoded = json.dumps(data) + ("}" if extra == "brace" else "")
        return nature.response(
            reading_body(go, key, "已核对")
            + " ["
            + span["sid"]
            + "]\n```research\n"
            + encoded
            + "\n```\n尾随说明。"
        )

    go.failure = respond
    preview = lib.post(runs, [paper], requestKey="real-parent").json()
    result = lib.confirm(
        runs, preview, workflowVersion="research-v2", requestKey="real-parent-start"
    ).json()
    parent = lib.wf.get(runs, result).json()
    assert parent["state"] == "completed", parent
    assert lib.pins.call(runs, "GET", url(parent)).json()["facts"][0]["statement"] == quote
    go.payloads.clear()
    go.failure = lambda key: nature.response("仅使用本次注入的原文事实分析，额外条件仍待核查。")
    preview = lib.post(runs, [paper], requestKey="real-child").json()
    result = lib.confirm(
        runs,
        preview,
        workflowVersion="research-v2",
        skillKey="method_design",
        requestKey="real-child-start",
    ).json()
    child = lib.wf.get(runs, result).json()
    assert child["state"] == "completed", child
    injected = json.loads(go.payloads[0]["messages"][1]["content"])["authorizedExcerpts"]
    selected = {s["sid"] for s in injected}
    facts = [c for s in injected for c in s.get("原文事实", [])]
    assert facts and all(c["statement"] == quote and set(c["spanIds"]) <= selected for c in facts)
    with env.kb.transaction(OWNER) as db:
        bodies = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT body_json FROM research_dossier WHERE run_id=?", (parent["id"],)
            )
        ]
        assert any(
            verified_fact(c, {s["sid"]: s for s in injected}) for b in bodies for c in b["claims"]
        )
        assert db.execute(
            "SELECT 1 FROM research_parent WHERE child_run=?", (child["id"],)
        ).fetchone()
        cp = json.loads(
            db.execute(
                "SELECT checkpoint_json FROM agent_skill_runs WHERE run_id=?", (child["id"],)
            ).fetchone()[0]
        )
        assert cp["parents"]
        count = next(iter(cp["coverage"].values())).pop("inheritedFacts")
        assert count == 1 and f"已沿用 {count} 条历史已核事实" in child["receipts"][0]["reason"]
        assert "暂无沿用" in parent["receipts"][0]["reason"]
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?",
            (json.dumps(cp), child["id"]),
        )
    legacy = lib.wf.get(runs, result).json()
    assert "沿用" not in legacy["receipts"][0]["reason"]
    with env.kb.transaction(OWNER) as db:
        revoke_runs(db, [parent["id"]], reason="source_deleted")
        for table in (
            "research_parent",
            "research_stage_record",
            "research_dossier",
            "agent_skill_artifacts",
        ):
            assert not db.execute("SELECT 1 FROM " + table).fetchone(), table
    assert lib.pins.call(runs, "GET", url(parent)).status_code == 404
    assert lib.pins.call(runs, "GET", url(child)).status_code == 404
    assert go.model_calls == 0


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
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            (first + ". " + second + ". " + "Unrelated methods detail. " * 10,),
        )

    def respond(key):
        span = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        claims = [dict(role="fact", statement=t, spanIds=[span["sid"]]) for t in (first, second)]
        return nature.response(
            reading_body(go, key, "results")
            + " ["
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


files = lib.files
DERIVED = ("research_dossier", "research_parent", "research_stage_record", "agent_skill_artifacts")


def snapshot(env):
    with env.kb.connection(OWNER) as db:
        return [list(map(tuple, db.execute(f"SELECT * FROM {t} ORDER BY rowid"))) for t in DERIVED]


def job_for(env, paper, version):
    job = dict(job_id="retry", file_id=paper["fileId"], parse_version=version, claim_token="owner")
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO local_file_jobs(job_id,file_id,parse_version,state,claim_token,created_at,updated_at) VALUES(:job_id,:file_id,:parse_version,'running',:claim_token,1,1)",
            job,
        )
    return job


PUBLISHED = dict(
    ok=True,
    result=dict(
        coverage=dict(totalPages=1, usablePages=[1]),
        segments=[
            dict(
                location=dict(kind="pdf", page=1),
                text="The new version is available.",
                title="New",
                representation="native",
                aiReviewed=False,
            )
        ],
    ),
)


@pytest.mark.parametrize("action", ["reparse", "unbind", "delete", "pin", "cold"])
def test_synchronous_erasure_before_get(runs, paper, enabled, go, env, files, monkeypatch, action):
    from research_workbench.agent_storage import apply_report_cold_archive

    mock(go)
    chain = [start(runs, paper, str(i), skill) for i, skill in enumerate(nature.WORKFLOWS)]
    with env.kb.transaction(OWNER) as db:
        binding = db.execute(
            "SELECT binding_id FROM local_file_bindings WHERE file_id=?", (paper["fileId"],)
        ).fetchone()[0]
        for part, kind in [
            (-1, "call_cursor"),
            (-3, "call_cursor"),
            (1, "partial_draft"),
            (2, "content_part"),
        ]:
            db.execute(
                "INSERT INTO research_stage_record VALUES(?,'extra',1,?,NULL,?,'{}',?)",
                (chain[-1]["id"], part, kind, env.clock() + 600),
            )
    assert list(map(len, snapshot(env))) == [10, 6, 24, 10]
    monkeypatch.delenv("WORKBENCH_RESEARCH_V2")
    fid = paper["fileId"]
    if action == "reparse":
        assert files[2].publish(OWNER, job_for(env, paper, "v-next"), PUBLISHED)
    elif action == "unbind":
        files[1].unbind(OWNER, fid, binding)
    elif action == "delete":
        files[1].delete(OWNER, fid)
    elif action == "pin":
        eid = chain[0]["receipts"][0]["evidenceId"]
        assert (
            lib.pins.call(
                runs, "DELETE", lib.pins.endpoint(env) + "/" + eid, headers={"If-Match": "1"}
            ).status_code
            == 204
        )
    else:
        report = lib.pins.report_source(runs, env)["sourceKey"]
        with env.kb.transaction(OWNER) as db:
            db.execute("UPDATE kb_sources SET readable_until=1 WHERE source_key=?", (report,))
            db.execute(
                "INSERT INTO agent_source_refs VALUES(?,'source',?)", (report, "local_file:" + fid)
            )
        assert apply_report_cold_archive(env.kb, OWNER, report, now=env.clock())
    # No GET before these assertions: reads can otherwise hide a missed publication hook.
    assert list(map(len, snapshot(env))) == [0, 0, 0, 0]
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute(
                "SELECT count(*) FROM agent_skill_runs WHERE state='revoked' AND checkpoint_json='{}'"
            ).fetchone()[0]
            == 4
        )
        assert not db.execute(
            "SELECT 1 FROM agent_research_dependencies WHERE target_kind='artifact'"
        ).fetchone()
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
    for run in chain:
        for artifact in run["artifacts"]:
            response = lib.pins.call(
                runs, "GET", f"/api/agent/skill-runs/{run['id']}/artifacts/{artifact['id']}"
            )
            assert response.status_code == 409 and "source_revoked" in response.text
        assert lib.pins.call(runs, "GET", url(run)).status_code == 404


@pytest.mark.parametrize("case", ["same", "failed", "rollback", "stale"])
def test_no_erasure_without_version_commit(runs, paper, enabled, go, env, files, case):
    mock(go)
    start(runs, paper)
    start(runs, paper, "child", "problem_definition")
    before = snapshot(env)
    job = job_for(env, paper, paper["parseVersion"] if case == "same" else "v-next")
    publish = files[2].publish
    if case == "rollback":
        with env.kb.transaction(OWNER) as db:
            db.execute(
                "CREATE TRIGGER stop_publish BEFORE UPDATE OF parse_version ON local_files BEGIN SELECT raise(ABORT,'rollback'); END"
            )
        with pytest.raises(sqlite3.IntegrityError, match="rollback"):
            publish(OWNER, job, PUBLISHED)
    elif case == "failed":
        assert publish(OWNER, job, dict(ok=False, error=dict(code="parse_failed")))
    else:
        if case == "stale":
            job["claim_token"] = "stale"
        assert not publish(OWNER, job, PUBLISHED)
    assert snapshot(env) == before
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute("SELECT parse_version FROM local_files").fetchone()[0]
            == paper["parseVersion"]
        )
        assert (
            db.execute(
                "SELECT source_version FROM kb_sources WHERE source_type='local_file'"
            ).fetchone()[0]
            == paper["parseVersion"]
        )


@pytest.mark.parametrize("skill", list(nature.WORKFLOWS))
def test_visual_gap_overrides_historical_full(runs, env, enabled, go, paper, skill):
    mock(go)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE local_file_versions SET coverage_json=json_set(coverage_json,'$.totalPages',1)"
        )
    run = start(runs, paper, skill=skill)
    for stale in (False, True):
        if stale:
            with env.kb.transaction(OWNER) as db:
                for table, column in (
                    ("agent_skill_runs", "checkpoint_json"),
                    ("research_dossier", "body_json"),
                ):
                    for rid, raw in db.execute(f"SELECT rowid,{column} FROM {table}").fetchall():
                        body = json.loads(raw)
                        for stat in body["coverage"].values():
                            stat["full"] = True
                        db.execute(
                            f"UPDATE {table} SET {column}=? WHERE rowid=?", (json.dumps(body), rid)
                        )
        response = lib.pins.call(runs, "GET", url(run))
        stat = next(iter(response.json()["coverage"].values()))
        assert stat["visualPendingPages"] == [1] and not stat["full"]
        receipt = lib.wf.get(runs, run).json()["receipts"][0]["reason"]
        assert "全文已读" not in receipt and "仅核对文字层" in receipt


def run_claims(runs, paper, go, statements, key):
    def respond(stage):
        span = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        claims = [dict(role="fact", statement=t, spanIds=[span["sid"]]) for t in statements]
        return nature.response(
            reading_body(go, stage) + "\n```research\n" + json.dumps(dict(claims=claims)) + "\n```"
        )

    go.failure = respond
    preview = lib.post(runs, [paper], requestKey="p" + key).json()
    result = lib.confirm(runs, preview, requestKey="c" + key, workflowVersion="research-v2").json()
    run = lib.wf.get(runs, result).json()
    assert run["state"] == "completed", run
    return run


@pytest.mark.parametrize(
    "original,cut",
    [
        ("No improvement was observed.", "improvement was observed."),
        ("We did not measure speedup", "measure speedup"),
        ("未观察到显著加速", "观察到显著加速"),
    ],
)
def test_whole_sentence_only_in_projection_and_reuse(runs, env, paper, go, enabled, original, cut):
    text = (
        original
        + ("" if original.endswith(".") else ".")
        + " "
        + "Additional evidence in unrelated settings. " * 5
    )
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE kb_nodes SET body=? WHERE node_id='node'", (text,))
    parent = run_claims(runs, paper, go, [original, cut], "parent")
    # Simulate an old snapshot from before the matching fix.
    with env.kb.transaction(OWNER) as db:
        for rid, raw in db.execute("SELECT rowid,body_json FROM research_dossier").fetchall():
            body = json.loads(raw)
            assert {c["statement"] for c in body["claims"] if c["status"] == "supported"} == {
                original
            }
            for c in body["claims"]:
                c["status"] = "supported"
            db.execute(
                "UPDATE research_dossier SET body_json=? WHERE rowid=?", (json.dumps(body), rid)
            )
    go.payloads.clear()
    child = run_claims(runs, paper, go, [], "child")
    injected = json.loads(go.payloads[0]["messages"][1]["content"])["authorizedExcerpts"][0]
    assert {c["statement"] for c in injected["原文事实"]} == {original}
    for run in [parent, child]:
        response = lib.pins.call(runs, "GET", url(run))
        assert [c["statement"] for c in response.json()["facts"]] == [original]


@pytest.mark.parametrize("many", [False, True])
def test_shared_public_page_budget(runs, env, paper, go, enabled, many):
    statements = (
        [("Evidence " + chr(65 + i) + " describes the observed effect.") for i in range(20)]
        if many
        else ["Z" * 857 + "."]
    )
    text = " ".join(statements)
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE kb_nodes SET body=? WHERE node_id='node'", (text,))
    parent = run_claims(runs, paper, go, statements[::2], "parent")
    child = run_claims(runs, paper, go, statements[1:] + [statements[0]], "child")
    for run in (parent, child):
        response = lib.pins.call(runs, "GET", url(run))
        assert response.status_code == 200 and text not in response.text
        data = response.json()
        assert data["locations"] and any(f.get("locatorOnly") for f in data["facts"])
        quotes = [c["statement"] for c in data["facts"] if not c.get("locatorOnly")]
        assert len(quotes) == len(set(quotes))
        assert sum(map(len, quotes)) <= min(192, (len(text) - 1) // 4)
        assert all(len(q) <= 96 for q in quotes)
        assert bool(quotes) == many
        for f in data["facts"]:
            assert data["locations"][f["spanIds"][0]]["page"] == 1


def test_only_complete_clean_page_can_be_labeled_full(runs, env, enabled, go, paper):
    mock(go)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE local_file_versions SET coverage_json=?",
            (json.dumps(dict(totalPages=1, usablePages=[1])),),
        )
    run = start(runs, paper)
    assert "全文已读" in run["receipts"][0]["reason"]
    response = lib.pins.call(runs, "GET", url(run))
    assert next(iter(response.json()["coverage"].values()))["full"] is True


@pytest.mark.parametrize(
    "case",
    [
        "No \nimprovement was observed.",
        "We did not \nmeasure speedup.",
        "未\n观察到显著加速。",
        "≤",
        "±",
        " was not evaluated, 66b vllm",
        " and 66b vllm",
        " and 66B vLlM",
    ],
)
def test_recheck_all_fact_channels(case, runs, env, paper, go, enabled):
    from test_research_claims import conditions

    wrapped = "\n" in case
    if wrapped:
        original = case
        valid = case.replace("\n", "")
        invalid = case.split("\n")[1]
        wrong = right = {}
    else:
        result = " chat LongBench tightening P99 90% A100 TP4 "
        right = conditions
        if case in ("≤", "±"):
            original = "66B vLLM" + result + case + "12.6×."
            invalid = "12.6×"
            wrong = conditions
        else:
            original = "175B MII" + case + result + "12.6×."
            invalid = original
            wrong = conditions | dict(model="175B", baseline="MII")
        valid = "12.6×"
        original += "\n66b vllm" + result + valid + "."
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            (original + " Additional unrelated evidence. " * 30,),
        )

    def excerpts(payload):
        return json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]

    def respond(stage):
        lines = sorted(excerpts(go.payloads[-1]), key=lambda s: s["paragraph"])
        ids = [s["sid"] for s in lines]
        claims = [
            dict(
                role="fact",
                statement=invalid,
                spanIds=ids[-1:] if wrapped else ids[:1],
                conditions=wrong,
            ),
            dict(
                role="fact", statement=valid, spanIds=ids if wrapped else ids[-1:], conditions=right
            ),
        ]
        if wrapped:
            claims.extend([claims[0] | dict(spanIds=ids), claims[1] | dict(spanIds=ids[-1:])])
        return nature.response(
            reading_body(go, stage) + "\n```research\n" + json.dumps(dict(claims=claims)) + "\n```"
        )

    def run(key, skill):
        preview = lib.post(runs, [paper], requestKey="p" + key).json()
        result = lib.confirm(
            runs, preview, requestKey="c" + key, workflowVersion="research-v2", skillKey=skill
        ).json()
        saved = lib.wf.get(runs, result).json()
        assert saved["state"] == "completed"
        return saved

    def verify(saved):
        response = lib.pins.call(runs, "GET", url(saved))
        assert response.status_code == 200
        (fact,) = response.json()["facts"]
        assert (fact["statement"], fact["conditions"]) == (valid, right)
        assert len(fact["spanIds"]) == (2 if wrapped else 1)

    go.failure = respond
    parent = run("read", "paper_reading")
    verify(parent)
    with env.kb.transaction(OWNER) as db:
        for rid, raw in db.execute("SELECT rowid,body_json FROM research_dossier").fetchall():
            body = json.loads(raw)
            for c in body["claims"]:
                assert (c["status"] == "supported") == (
                    c["statement"] == valid
                    and len(c["spanIds"]) == (2 if wrapped else 1)
                    and (wrapped or c["spanIds"] == body["directory"][-1:])
                )
                c["status"] = "supported"
            db.execute(
                "UPDATE research_dossier SET body_json=? WHERE rowid=?", (json.dumps(body), rid)
            )
    verify(parent)
    go.payloads.clear()
    go.failure = lambda stage: nature.response("待查")
    child = run("next", "problem_definition" if wrapped else "method_design")
    facts = [f for s in excerpts(go.payloads[0]) for f in s.get("原文事实", [])]
    assert [(f["statement"], f["conditions"]) for f in facts] == [(valid, right)]
    verify(child)
    assert go.model_calls == 0


def test_pre_link_index_digest_still_rechecks_live_sentence(
    runs, env, paper, go, enabled, monkeypatch
):
    from research_workbench.agent_skills import paper_index

    current = paper_index.scan

    def legacy(*args):
        lines, issues = current(*args)
        for line in lines:
            line.pop("continuesFrom", None)
            line.pop("continuesTo", None)
        return lines, issues

    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            ("No \nimprovement was observed. " + "Unrelated evidence. " * 20,),
        )

    def respond(stage):
        items = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        tail = next(s for s in items if s["paragraph"] == 2)
        claim = dict(role="fact", statement="improvement was observed.", spanIds=[tail["sid"]])
        return nature.response(
            reading_body(go, stage) + "\n```research\n" + json.dumps(dict(claims=[claim])) + "\n```"
        )

    with monkeypatch.context() as context:
        context.setattr(paper_index, "scan", legacy)
        go.failure = respond
        preview = lib.post(runs, [paper]).json()
        result = lib.confirm(runs, preview, workflowVersion="research-v2").json()
        parent = lib.wf.get(runs, result).json()
        assert lib.pins.call(runs, "GET", url(parent)).json()["facts"]
    response = lib.pins.call(runs, "GET", url(parent))
    assert response.status_code == 200 and response.json()["facts"] == []


@pytest.mark.parametrize(
    "case,skill",
    [
        ("heading", "problem_definition"),
        ("heading", "method_design"),
        ("legacy", "problem_definition"),
        ("relations", "method_design"),
        ("roles", "method_design"),
        ("table", "method_design"),
        ("sentence-single", "method_design"),
        ("sentence-both", "method_design"),
        ("column-single", "method_design"),
        ("column-both", "method_design"),
        ("fixed-model", "method_design"),
        *(
            (f"{metric}-{mode}", "method_design")
            for metric in ("latency", "attainment")
            for mode in ("forward", "reverse", "both", "cell")
        ),
        *(
            (f"attainment-{mode}-{space}", "method_design")
            for space in ("left", "right")
            for mode in ("forward", "reverse", "both")
        ),
    ],
)
def test_review3_only_grounded_facts_survive(
    case, skill, runs, env, paper, go, enabled, monkeypatch
):
    from test_research_claims import conditions, swaps

    from research_workbench.agent_skills import paper_index

    proposals = []

    def propose(indices, text, c=None, *, valid=False):
        proposals.append((indices, text, c or {}, valid))

    target = "66B vLLM chat LongBench tightening P99 90% A100 TP4 "
    if case in ("heading", "legacy"):
        lines = [
            "Results do not establish that",
            "throughput improved.",
            "实验并未证明",
            "吞吐量有所提升。",
            "4. Results",
            "Independent finding.",
            "实验设置",
            "独立结论。",
        ]
        propose([1], lines[1])
        propose([3], lines[3])
        if case == "heading":
            propose([0, 1], " ".join(lines[:2]), valid=True)
            propose([2, 3], "".join(lines[2:4]), valid=True)
        propose([5], lines[5], valid=True)
        propose([7], lines[7], valid=True)
    elif case == "relations":
        operators = "≠ ∼ ≃ ≲ ≳ ≡ ≢ ∝ ≪ ≫ ≅ != ≤ ± ≈ ~ = ! ≥ ∓ < > <= >= +/-".split()
        lines = [target + op + gap + "12.6×." for op in operators for gap in ("", " ")]
        for n in range(len(lines)):
            propose([n], "12.6×", conditions)
        propose([len(lines)], "12.6×", conditions, valid=True)
        lines.append(target + "12.6×.")
    elif case.startswith(("latency-", "attainment-")):
        metric, mode, *space = case.split("-")
        limit, actual, unit = ("100", "75", "ms") if metric == "latency" else ("90", "95", "%")
        left = limit + (" " if "left" in space else "") + unit
        right = actual + (" " if "right" in space else "") + unit
        header = f"vLLM chat LongBench {metric} P99 {left} A100 TP4"
        lines = (
            [f"model|{header}", f"66B|{right}"] if mode == "cell" else [f"66B {header} {right}."]
        )
        for direction, slo, value in [("forward", left, actual), ("reverse", right, limit)]:
            if mode in (direction, "both", "cell"):
                c = conditions | dict(metric=metric, SLO=slo, value=value, unit=unit)
                quote = value + unit if mode == "cell" else lines[0]
                propose([len(lines) - 1], quote, c, valid=mode == "cell" and direction == "forward")
        propose([len(lines)], "1.8×", conditions | dict(value="1.8"), valid=True)
        lines.append(target + "1.8×.")
    elif case.startswith(("sentence-", "column-")) or case == "fixed-model":
        pair = conditions | dict(model="baseline-7B", baseline="baseline-13B")
        reverse = pair | dict(model=pair["baseline"], baseline=pair["model"])
        suffix = "LongBench tightening P99 90% A100 TP4"
        if case.startswith("sentence-"):
            quote = f"175B MII was not evaluated, baseline-7B baseline-13B chat {suffix} 12.6×."
            lines = [quote]
        elif case.startswith("column-"):
            lines = [f"task|baseline-7B baseline-13B {suffix}", "chat|12.6×"]
            quote = "12.6×"
        else:
            lines = [f"model|baseline-13B chat {suffix}", "baseline-7B|12.6×"]
            quote = "12.6×"
        propose([len(lines) - 1], quote, pair, valid=case == "fixed-model")
        if not case.endswith("single"):
            propose([len(lines) - 1], quote, reverse)
        # One overlapping token alone does not make a second complete assignment.
        propose(
            [len(lines)], "1.8×", conditions | dict(model="baseline-7B", value="1.8"), valid=True
        )
        lines.append(f"baseline-7B vLLM chat {suffix} 1.8×.")
    else:
        if case == "table":
            lines = ["model|" + target[4:].strip(), "66B|12.6×"]
            quote = "12.6×"
        else:
            quote = "175B MII was not evaluated, 66b vllm chat LongBench tightening P99 90% A100 TP4 12.6×."
            lines = [quote]
        for c in [conditions, *swaps()]:
            propose([len(lines) - 1], quote, c, valid=c == conditions)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body=? WHERE node_id='node'",
            ("\n".join(lines) + "\n\n" + "Unrelated evidence. " * 35,),
        )

    def excerpts(payload):
        return json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]

    expected = []

    def respond(stage):
        ids = {s["paragraph"] - 1: s["sid"] for s in excerpts(go.payloads[-1])}
        claims = []
        expected.clear()
        for indices, text, c, valid in proposals:
            refs = [ids[i] for i in indices]
            claims.append(dict(role="fact", statement=text, conditions=c, spanIds=refs))
            if valid:
                expected.append((refs, text, c))
        return nature.response(
            reading_body(go, stage) + "\n```research\n" + json.dumps(dict(claims=claims)) + "\n```"
        )

    def run(key, skill_key):
        preview = lib.post(runs, [paper], requestKey="p" + key).json()
        result = lib.confirm(
            runs, preview, requestKey="c" + key, workflowVersion="research-v2", skillKey=skill_key
        ).json()
        saved = lib.wf.get(runs, result).json()
        assert saved["state"] == "completed"
        return saved

    def project(saved):
        response = lib.pins.call(runs, "GET", url(saved))
        assert response.status_code == 200
        facts = response.json()["facts"]
        assert sorted(f["spanIds"] for f in facts) == sorted(e[0] for e in expected)
        if case == "roles":
            assert facts[0]["locatorOnly"]
        else:
            assert sorted(map(identity, facts)) == sorted(expected)

    def identity(fact):
        return fact["spanIds"], fact["statement"], fact["conditions"]

    with monkeypatch.context() as context:
        if case == "legacy":
            classify = paper_index.classify
            context.setattr(paper_index, "classify", lambda line, legacy: classify(line, True))
        go.failure = respond
        parent = run("read", "paper_reading")
        if case == "legacy":
            assert len(lib.pins.call(runs, "GET", url(parent)).json()["facts"]) == 4
    project(parent)
    with env.kb.transaction(OWNER) as db:
        for rid, raw in db.execute("SELECT rowid,body_json FROM research_dossier").fetchall():
            body = json.loads(raw)
            for c in body["claims"]:
                valid = case == "legacy" or identity(c) in expected
                assert c["status"] == ("supported" if valid else "unverified")
                c["status"] = "supported"
            db.execute(
                "UPDATE research_dossier SET body_json=? WHERE rowid=?", (json.dumps(body), rid)
            )
    project(parent)
    go.payloads.clear()
    go.failure = lambda stage: nature.response("待查")
    child = run("child", skill)
    facts = [f for s in excerpts(go.payloads[0]) for f in s.get("原文事实", [])]
    assert sorted(map(identity, facts)) == sorted(expected)
    project(child)
    assert go.model_calls == 0


def resolution(runs, preview, **patch):
    return lib.pins.call(
        runs,
        "POST",
        f"/api/agent/sessions/{runs.session}/material-manifests/{preview['manifestId']}/resolve-start",
        json=dict(
            skillKey="problem_definition",
            workflowVersion="research-v2",
            confirmExplicit=True,
            expectedRevision=preview["revision"],
            expectedDigest=preview["scopeDigest"],
            requestKey="child-start",
        )
        | patch,
    )


@pytest.mark.parametrize("loss", ["expired", "revoked"])
def test_resolve_rechecks_parent_and_redacts_without_execution(runs, env, paper, enabled, go, loss):
    mock(go)
    parent = start(runs, paper)
    preview = lib.post(runs, [paper], requestKey="child-preview").json()
    child = lib.confirm(
        runs,
        preview,
        skillKey="problem_definition",
        workflowVersion="research-v2",
        requestKey="child-start",
    ).json()
    before = len(go.calls), len(nature.calls(runs)), env.control.get_daily_usage_summary(OWNER)
    for patch in [
        dict(requestKey="foreign"),
        dict(workflowVersion="v1"),
        dict(expectedRevision=99),
    ]:
        assert resolution(runs, preview, **patch).status_code == 409
    valid = resolution(runs, preview).json()["run"]
    assert valid["id"] == child["id"] and valid["state"] == "completed"
    with env.kb.transaction(OWNER) as db:
        assert db.execute(
            "SELECT 1 FROM research_parent WHERE child_run=? AND parent_run=?",
            (child["id"], parent["id"]),
        ).fetchone()
        if loss == "expired":
            db.execute(
                "UPDATE research_dossier SET readable_until=0 WHERE run_id=?", (parent["id"],)
            )
        else:
            db.execute(
                "UPDATE agent_skill_runs SET state='revoked' WHERE run_id=?", (parent["id"],)
            )
    for _ in range(2):
        receipt = resolution(runs, preview).json()["run"]
        assert receipt["id"] == child["id"] and receipt["state"] == "revoked"
        assert receipt["sourceRedacted"] and not receipt["receipts"] and not receipt["artifacts"]
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT count(*) FROM agent_skill_runs").fetchone()[0] == 2
    assert before == (
        len(go.calls),
        len(nature.calls(runs)),
        env.control.get_daily_usage_summary(OWNER),
    )


def test_resolve_reconciles_interrupted_v2_without_retry(
    runs, env, paper, enabled, go, monkeypatch
):
    import httpx

    def timeout(key):
        raise httpx.ConnectTimeout("offline")

    def interrupt(*args, **kwargs):
        raise RuntimeError("private connection lost")

    go.failure = timeout
    preview = lib.post(runs, [paper]).json()
    with monkeypatch.context() as patch:
        patch.setattr(runs.runs, "record_model_billing", interrupt)
        run = lib.confirm(
            runs,
            preview,
            skillKey="problem_definition",
            workflowVersion="research-v2",
            requestKey="child-start",
        ).json()
    with env.kb.connection(OWNER) as db:
        assert db.execute(
            "SELECT 1 FROM research_stage_record WHERE record_kind='call_cursor'"
        ).fetchone()
    final = resolution(runs, preview).json()["run"]
    assert final["id"] == run["id"]
    assert all(item["status"] != "consumed" for item in final["receipts"])
    assert nature.attempts(runs)[0]["billing_state"] == "none"
    assert len(go.calls) == 1
    assert env.control.get_daily_usage_summary(OWNER) == dict(turns=0, tokens=0, cost_nusd=0)


def test_resolve_unstarted_v2_rejects_late_delivery(runs, env, paper, enabled, go):
    preview = lib.post(runs, [paper]).json()
    result = resolution(runs, preview)
    assert result.json() == {"state": "not_started", "run": None}
    late = lib.confirm(
        runs,
        preview,
        skillKey="problem_definition",
        workflowVersion="research-v2",
        requestKey="child-start",
    )
    assert late.status_code == 409
    assert resolution(runs, preview).json() == result.json()
    with env.kb.connection(OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_skill_runs").fetchone()
    assert not nature.calls(runs) and not go.calls


def test_resolve_v2_respects_lease_and_unknown_settlement(
    runs, env, paper, enabled, go, monkeypatch
):
    def interrupt(*args, **kwargs):
        raise RuntimeError("site interrupted")

    preview = lib.post(runs, [paper]).json()
    with monkeypatch.context() as patch:
        patch.setattr(runs.runs.ledger, "_settle_site", interrupt)
        run = lib.confirm(
            runs,
            preview,
            skillKey="problem_definition",
            workflowVersion="research-v2",
            requestKey="child-start",
        ).json()
    before = env.control.get_daily_usage_summary(OWNER), env.control.site_budget.summary()
    with env.kb.transaction(OWNER) as db:
        db.execute(
            """UPDATE agent_skill_runs SET lease_until=?,
                    checkpoint_json=json_set(checkpoint_json,'$.errorCode','stage_execution_failed')
                    WHERE run_id=?""",
            (env.clock() + 10, run["id"]),
        )
    assert resolution(runs, preview).json()["run"]["errorCode"] == "stage_execution_failed"
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_skill_runs SET lease_until=NULL WHERE run_id=?", (run["id"],))
    for _ in range(2):
        receipt = resolution(runs, preview).json()["run"]
        assert receipt["errorCode"] == "billing_unknown" and receipt["state"] == "failed"
        assert nature.attempts(runs)[0]["billing_state"] == "unknown_pending"
        assert len(go.calls) == len(nature.calls(runs)) == 1
        assert before == (
            env.control.get_daily_usage_summary(OWNER),
            env.control.site_budget.summary(),
        )
