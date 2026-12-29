import asyncio
import sqlite3
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest
import test_dossier_inheritance as fx

from research_workbench.agent_skills.run_revocation import revoke_runs
from research_workbench.agent_storage.read_fence import _FencedConnection

env, evidence, manifests, runs, no_network, paper, go, enabled = (
    fx.env,
    fx.evidence,
    fx.manifests,
    fx.runs,
    fx.no_network,
    fx.paper,
    fx.go,
    fx.enabled,
)
call = fx.lib.pins.call


@pytest.fixture
def draft(runs, paper, enabled, go):
    fx.mock(go)
    run = fx.start(runs, paper)
    aid = run["artifacts"][-1]
    url = f"/api/agent/sessions/{run['sessionId']}/research-turns"
    ref = dict(runId=run["id"], artifactId=aid["id"], revision=aid["revision"], blockId="b1")
    return url, dict(
        ref=ref,
        query="调整实验条件",
        requestKey="rev1",
        expectedRevision=aid["revision"],
        intent="revise",
    )


def test_accept(runs, draft, go, env, monkeypatch):
    url, payload = draft

    def post(key, after=""):
        path = url + ("?after=" + after if after else "")
        r = call(runs, "POST", path, json=payload | dict(requestKey=key))
        assert r.status_code == 202, r.text
        return r.json()["id"]

    one = post("first")
    assert one == post("first")
    two = post("second", one)

    def accept(rid):
        return call(
            runs,
            "POST",
            f"/api/agent/research-turns/{rid}/accept",
            json=dict(requestKey="a" + rid, expectedRevision=payload["expectedRevision"]),
        )

    page = call(runs, "GET", url).json()
    assert len(page["items"]) == 3, page
    assert len([i for i in page["items"] if i.get("diff")]) == 2, [
        (i["state"], i["errorCode"]) for i in page["items"]
    ]
    with ThreadPoolExecutor(2) as pool:
        results = list(pool.map(accept, [one, two]))
    result, conflict = sorted(results, key=lambda r: r.status_code)
    assert result.status_code == 200, result.text
    assert result.json() == accept(result.json()["runId"]).json()
    assert conflict.status_code == 409 and conflict.json()["detail"]["diff"]
    monkeypatch.delenv("WORKBENCH_RESEARCH_V2")
    page = call(runs, "GET", url).json()
    assert not page["writable"] and any(i["accepted"] and i["recheck"] for i in page["items"])
    assert call(runs, "POST", url, json=payload).status_code == 409
    with env.kb.transaction(fx.OWNER) as db:
        revoke_runs(db, [payload["ref"]["runId"]], reason="source_deleted")
        for table in (
            "research_parent",
            "research_stage_record",
            "research_dossier",
            "agent_skill_artifacts",
        ):
            assert not db.execute("SELECT 1 FROM " + table).fetchone()
    assert call(runs, "GET", url).json()["items"] == []
    assert accept(two).json()["detail"]["code"] == "source_revoked"
    assert go.model_calls == 0


def test_export(runs, draft, env, go, monkeypatch):
    from research_workbench.agent_skills import slide_export

    url, payload = draft
    ref = payload["ref"]
    path = f"/api/agent/skill-runs/{ref['runId']}/artifacts/{ref['artifactId']}/export?revision={ref['revision']}&format="
    assert call(runs, "GET", path + "md", owner=fx.lib.wf.OTHER).status_code in (403, 404)
    assert call(runs, "GET", url, owner=fx.lib.wf.OTHER).json().get("items", []) == []
    assert call(runs, "GET", path.replace("revision=", "revision=9") + "pptx").status_code == 404
    for fmt in ("md", "pptx"):
        response = call(runs, "GET", path + fmt)
        assert response.status_code == 200, response.content[:200]
        assert response.headers["Cache-Control"] == "no-store"
        assert response.headers["Content-Disposition"].startswith("attachment;")
        if fmt == "pptx":
            assert response.content.startswith(b"PK")
        else:
            assert response.headers["Content-Type"] == "text/markdown; charset=utf-8"

    def revoke(text, *, reading):
        assert reading
        with env.kb.transaction(fx.OWNER) as db:
            revoke_runs(db, [ref["runId"]], reason="source_deleted")
        return b"private"

    monkeypatch.setattr(slide_export, "generate", revoke)
    assert call(runs, "GET", path + "pptx").json()["detail"]["code"] == "source_revoked"
    assert call(runs, "GET", path + "md").status_code == 409
    assert go.model_calls == 0


@pytest.mark.parametrize("state", ["failed", "running", "queued", "partial", "cancelled"])
def test_pptx_rejects_unfinished_run_but_keeps_markdown(runs, draft, env, go, monkeypatch, state):
    from research_workbench.agent_skills import slide_export

    ref = draft[1]["ref"]
    path = f"/api/agent/skill-runs/{ref['runId']}/artifacts/{ref['artifactId']}/export?revision={ref['revision']}&format="
    with env.kb.transaction(fx.OWNER) as db:
        db.execute("UPDATE agent_skill_runs SET state=? WHERE run_id=?", (state, ref["runId"]))
    rendered = []
    monkeypatch.setattr(slide_export, "generate", lambda text: rendered.append(text))
    assert call(runs, "GET", path + "md").status_code == 200
    response = call(runs, "GET", path + "pptx")
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "pptx_requires_completed"
    assert not rendered and go.model_calls == 0


@pytest.mark.parametrize(
    "error,status,code",
    [
        (RuntimeError("export_busy"), 503, "export_busy"),
        (RuntimeError("export_timeout"), 504, "export_timeout"),
        (ValueError("bad"), 422, "pptx_invalid_content"),
        (OSError("private machine path"), 503, "export_unavailable"),
    ],
)
def test_export_errors_are_distinct(runs, draft, monkeypatch, error, status, code):
    from research_workbench.agent_skills import slide_export

    ref = draft[1]["ref"]

    def fail_export(text, *, reading):
        assert reading
        raise error

    monkeypatch.setattr(slide_export, "generate", fail_export)
    path = f"/api/agent/skill-runs/{ref['runId']}/artifacts/{ref['artifactId']}/export?revision={ref['revision']}&format=pptx"
    response = call(runs, "GET", path)
    assert response.status_code == status
    assert response.json()["detail"]["code"] == code
    assert "private machine path" not in response.text


@pytest.mark.parametrize("intent", ["ask", "challenge", "append_ablation"])
def test_follow(runs, draft, intent, env, go):
    url, payload = draft
    assert call(runs, "POST", url, json=payload | dict(query="新增论文")).status_code == 422
    assert call(runs, "POST", url, json=payload | dict(query="查第 999 页")).status_code == 422
    assert call(runs, "POST", url, json=payload | dict(intent=intent)).status_code == 202
    page = call(runs, "GET", url).json()
    answer = next(i for i in page["items"] if i["intent"])
    assert answer["spanIds"] and answer["state"] == "completed"
    assert "target" in go.payloads[-1]["messages"][1]["content"]
    if intent == "append_ablation":
        assert answer["diff"]["op"] == "insert"
    with env.kb.transaction(fx.OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_messages").fetchone()
        db.execute("UPDATE research_stage_record SET readable_until=1")
    assert call(runs, "GET", url).json()["items"] == []
    assert go.model_calls == 0


@pytest.mark.parametrize("usage", [True, False])
def test_turn_loses_parent_eligibility_after_admission(runs, draft, env, go, usage):
    url, payload = draft

    def respond(key):
        with env.kb.transaction(fx.OWNER) as db:
            db.execute(
                "UPDATE agent_skill_artifacts SET state='partial',body_json=json_set(body_json,'$.state','partial') WHERE artifact_id=?",
                (payload["ref"]["artifactId"],),
            )
        return fx.nature.response("调整实验条件，补充固定负载下的对照。", usage=usage)

    go.failure = respond
    before = len(go.calls)
    initial = call(runs, "POST", url, json=payload).json()
    final = fx.lib.wf.get(runs, initial).json()
    assert final["state"] == "failed" and not final["artifacts"] and final["nextStage"] is None
    (attempt,) = [a for a in fx.nature.attempts(runs) if a["run_id"] == initial["id"]]
    assert attempt["state"] == "failed"
    if usage:
        assert final["errorCode"] == "draft_not_accepted"
        assert attempt["billing_state"] == "settled" and attempt["cost_units"] > 0
    else:
        assert attempt["billing_state"] == "unknown_pending"
        refusal = call(
            runs,
            "POST",
            f"/api/agent/skill-runs/{initial['id']}/resume",
            json=dict(requestKey="retry-unknown", expectedRevision=final["revision"]),
        )
        assert refusal.status_code == 409 and "billing_reconciliation_required" in refusal.text
        assert env.control.site_budget.summary()["reserved"]["cost_nusd"] > 0
    assert len(go.calls) == before + 1


def test_midstream_revocation(runs, draft, env, monkeypatch):
    from research_workbench.agent_skills import skill_run_api, slide_export

    _, payload = draft
    ref = payload["ref"]
    path = f"/api/agent/skill-runs/{ref['runId']}/artifacts/{ref['artifactId']}/export?revision={ref['revision']}&format=pptx"
    monkeypatch.setattr(slide_export, "generate", lambda text, *, reading: b"x" * 130000)
    real = skill_run_api.StreamingResponse
    sent = []

    def observe(chunks, **kwargs):
        async def consume():
            sent.append(await anext(chunks))

            def remove():
                with env.kb.transaction(fx.OWNER) as db:
                    revoke_runs(db, [ref["runId"]], reason="source_deleted")

            await asyncio.to_thread(remove)
            with pytest.raises(StopAsyncIteration):
                await anext(chunks)
            yield b""

        return real(consume())

    monkeypatch.setattr(skill_run_api, "StreamingResponse", observe)
    assert call(runs, "GET", path).status_code == 200
    assert list(map(len, sent)) == [65536]


def test_cursor(runs, draft, env):
    url, payload = draft
    parent = payload["ref"]["runId"]
    with env.kb.transaction(fx.OWNER) as db:
        for n in range(21):
            child = "same-time-" + str(n)
            db.execute(
                "INSERT INTO agent_skill_runs(run_id,study_id,session_id,manifest_id,skill_key,workflow_version,state,revision,request_key,checkpoint_json,created_at,updated_at) SELECT ?,study_id,session_id,manifest_id,skill_key,workflow_version,state,revision,?,checkpoint_json,created_at,updated_at FROM agent_skill_runs WHERE run_id=?",
                (child, child, parent),
            )
            db.execute(
                "INSERT INTO agent_research_dependencies SELECT source_key,'run',?,target_revision FROM agent_research_dependencies WHERE target_kind='run' AND target_id=?",
                (child, parent),
            )
    first = call(runs, "GET", url).json()
    second = call(runs, "GET", url, params={"cursor": first["cursor"]}).json()
    ids = [i["runId"] for i in first["items"] + second["items"]]
    assert len(ids) == 22 and ids == sorted(set(ids)) and not second["cursor"]
    assert call(runs, "GET", url, params={"cursor": "broken"}).status_code == 422


files = fx.files


@pytest.mark.parametrize("action", ["unbind", "delete", "reparse", "pin", "cold"])
def test_turn_erased_synchronously(action, runs, env, paper, draft, files):
    from research_workbench.agent_storage import apply_report_cold_archive

    url, body = draft
    proposal = call(runs, "POST", url, json=body)
    assert proposal.status_code == 202
    rid = proposal.json()["id"]
    path = f"/api/agent/research-turns/{rid}/accept"
    payload = dict(requestKey="apply", expectedRevision=body["expectedRevision"])
    result = call(runs, "POST", path, json=payload)
    assert result.status_code == 200, result.text
    accepted = result.json()
    follow = body | dict(
        ref=accepted | dict(blockId="b1"),
        intent="challenge",
        requestKey="follow",
        expectedRevision=accepted["revision"],
    )
    assert call(runs, "POST", url, json=follow).status_code == 202
    assert any(i.get("answer") for i in call(runs, "GET", url).json()["items"])
    fid = paper["fileId"]
    if action == "unbind":
        with env.kb.connection(fx.OWNER) as db:
            binding = db.execute(
                "SELECT binding_id FROM local_file_bindings WHERE file_id=?", (fid,)
            ).fetchone()[0]
        files[1].unbind(fx.OWNER, fid, binding)
    elif action == "delete":
        files[1].delete(fx.OWNER, fid)
    elif action == "reparse":
        assert files[2].publish(fx.OWNER, fx.job_for(env, paper, "v-next"), fx.PUBLISHED)
    elif action == "pin":
        eid = proposal.json()["receipts"][0]["evidenceId"]
        assert (
            call(
                runs, "DELETE", fx.lib.pins.endpoint(env) + "/" + eid, headers={"If-Match": "1"}
            ).status_code
            == 204
        )
    else:
        report = fx.lib.pins.report_source(runs, env)["sourceKey"]
        with env.kb.transaction(fx.OWNER) as db:
            db.execute("UPDATE kb_sources SET readable_until=1 WHERE source_key=?", (report,))
            db.execute(
                "INSERT INTO agent_source_refs VALUES(?,'source',?)", (report, "local_file:" + fid)
            )
        assert apply_report_cold_archive(env.kb, fx.OWNER, report, now=env.clock())
    assert list(map(len, fx.snapshot(env))) == [0, 0, 0, 0]
    with env.kb.connection(fx.OWNER) as db:
        assert not db.execute(
            "SELECT 1 FROM agent_research_dependencies WHERE target_kind IN ('artifact','run')"
        ).fetchone()
        assert not db.execute(
            "SELECT 1 FROM agent_skill_runs WHERE state!='revoked' OR checkpoint_json!='{}'"
        ).fetchone()
    assert call(runs, "POST", path, json=payload).json()["detail"]["code"] == "source_revoked"
    old = f"/api/agent/skill-runs/{rid}/artifacts/{accepted['artifactId']}"
    for endpoint in (old, old + f"/export?format=md&revision={accepted['revision']}"):
        assert call(runs, "GET", endpoint).json()["detail"]["code"] == "source_revoked"


def test_turn_and_download_are_off_loop(runs, draft, monkeypatch):
    original = sqlite3.connect
    counts = dict(connect=0, execute=0, close=0)

    def trace(op):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        counts[op] += 1

    class Connection(_FencedConnection):
        def close(self):
            trace("close")
            return super().close()

    def connect(*args, **kwargs):
        trace("connect")
        kwargs["factory"] = Connection
        db = original(*args, **kwargs)
        db.set_trace_callback(lambda _: trace("execute"))
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)
    url, body = draft
    rid = call(runs, "POST", url, json=body).json()["id"]
    assert call(runs, "GET", url).status_code == 200
    path = f"/api/agent/research-turns/{rid}/accept"
    accepted = call(
        runs, "POST", path, json=dict(requestKey="check", expectedRevision=body["expectedRevision"])
    ).json()
    export = f"/api/agent/skill-runs/{rid}/artifacts/{accepted['artifactId']}/export?format=pptx&revision={accepted['revision']}"
    assert call(runs, "GET", export).content.startswith(b"PK")
    assert counts == dict(connect=0, execute=0, close=0)
    assert not any(name.split(".")[0] == "isage" for name in sys.modules)


@pytest.mark.parametrize("skill", ["paper_reading", "review_diagnosis"])
def test_export_reader_labels(runs, paper, enabled, go, monkeypatch, skill):
    marker = "evidenceCoverage scannedPagesBySource directoryTruncated local_file:00000000-1111-4222-8333-444444444444"
    import io
    import zipfile

    body = fx.nature.body
    monkeypatch.setattr(fx.nature, "body", lambda key: body(key) + "\n\n" + marker)
    fx.mock(go)
    run = fx.start(runs, paper, skill=skill)
    assert run["state"] == "completed", run["state"]
    aid = run["artifacts"][-1]
    path = f"/api/agent/skill-runs/{run['id']}/artifacts/{aid['id']}/export?revision={aid['revision']}&format="
    for fmt in ("md", "pptx"):
        res = call(runs, "GET", path + fmt)
        assert res.status_code == 200, res.status_code
        text = res.text if fmt == "md" else ""
        if fmt == "pptx":
            with zipfile.ZipFile(io.BytesIO(res.content)) as archive:
                text = " ".join(
                    archive.read(n).decode()
                    for n in archive.namelist()
                    if n.startswith("ppt/slides/slide") and n.endswith(".xml")
                )
        assert not any(key in text for key in marker.split())
        assert all(
            word in text for word in ("证据覆盖范围", "各来源已扫描页码", "目录已截断", "本地文件")
        )
    assert go.model_calls == 0


def test_reading_scope_revalidated_before_pptx_delivery(runs, draft, monkeypatch):
    from research_workbench.agent_skills import slide_export
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    ref = draft[1]["ref"]
    path = (
        f"/api/agent/skill-runs/{ref['runId']}/artifacts/{ref['artifactId']}/export"
        f"?revision={ref['revision']}&format=pptx"
    )

    def render(text, *, reading):
        assert reading
        monkeypatch.setattr(
            ArtifactStore, "artifact_scope", lambda *args: ["阅读范围受限", "未选第 99 页"]
        )
        return b"private"

    monkeypatch.setattr(slide_export, "generate", render)
    response = call(runs, "GET", path)
    assert response.status_code == 409
    assert response.json()["detail"]["code"] == "revision_conflict"
    assert "private" not in response.text
