"""Real host, cookie/CSRF, PDF parser, SQLite and Go SSE client. No external HTTP."""

import asyncio
import hashlib
import json
import sqlite3
import time
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pymupdf
import pytest
import test_nature_skill_executor as nature
import test_notes_memory_and_rbac_api as seed
from fastapi.testclient import TestClient

from research_workbench.agent_runtime import answer_llm
from research_workbench.app import create_app
from research_workbench.auth import AuthConfig
from research_workbench.auth.security import csrf_token
from research_workbench.config import WorkbenchConfig
from research_workbench.project_evidence.store import canonical

no_network = nature.no_network
OWNER, OTHER = seed.OWNER, seed.OTHER
AGENT = "/api/agent"
SKILL = dict(skillKey="paper_reading", workflowVersion="v1")


@pytest.fixture
def site(tmp_path, monkeypatch):
    config = WorkbenchConfig(
        seed.ORIGIN,
        tmp_path / "state",
        answer_llm=answer_llm.AnswerLLMConfig(api_key=nature.SECRET),
    )
    seed._build_baseline(config.database, 4)
    seed._seed_members(config.database, 4)
    go = nature.GoMock()
    monkeypatch.setattr(
        answer_llm, "_PublicTransport", lambda **kwargs: httpx.MockTransport(go.handle)
    )
    app = create_app(
        config=config,
        auth_config=AuthConfig(seed.ORIGIN, "offline", "offline", bootstrap_github_id=7003),
    )
    with TestClient(app, base_url=seed.ORIGIN) as client:
        auth = app.state.workbench_auth.store
        store = app.state.skill_runs.service

        def headers(owner):
            token = auth.create_session_for_user(owner, 3600)
            return {
                "Cookie": f"{seed.COOKIE}={token}",
                "Origin": seed.ORIGIN,
                "X-CSRF-Token": csrf_token(token),
            }

        client.headers.update(headers(OWNER))
        store.control.configure_agent_meta(
            OWNER,
            daily_turn_limit=200,
            daily_token_limit=100_000_000,
            daily_cost_nusd_limit=100_000_000_000,
            execution_limit=5,
            stream_limit=2,
            burst_60s_limit=1000,
        )
        project = app.state.research_store.create_study(
            OWNER, "Research", idempotency_key=str(uuid4())
        )[0]["id"]

        def session():
            result = client.post(AGENT + "/sessions", json={"studyId": project})
            assert result.status_code == 201, result.text
            return AGENT + "/sessions/" + result.json()["sessionId"]

        yield SimpleNamespace(
            client=client,
            go=go,
            store=store,
            project=project,
            path=session(),
            session=session,
            headers=headers,
        )
        assert go.model_calls == 0


@pytest.fixture
def pdf(site):
    with pymupdf.open() as doc:
        for i in range(1, 11):
            doc.new_page().insert_text(
                (60, 110),
                f"Observed latency on trial {i} was {i + 12} milliseconds under fixed load.",
            )
        data = doc.tobytes()
    resp = site.client.post(
        AGENT + "/local-files",
        params=dict(filename="measurements.pdf", studyId=site.project),
        headers={"Content-Type": "application/octet-stream", "Idempotency-Key": str(uuid4())},
        content=data,
    )
    assert resp.status_code == 202, resp.text
    file_id = resp.json()["file"]["fileId"]
    path = AGENT + "/local-files/" + file_id
    deadline = time.monotonic() + 30
    while True:
        file = site.client.get(path, params=dict(studyId=site.project)).json()["file"]
        if file["state"] == "ready":
            break
        assert time.monotonic() < deadline and file["state"] != "failed", file
        time.sleep(0.1)
    data = site.client.get(
        path + "/content",
        params=dict(sessionId=site.path.split("/")[-1], parseVersion=file["parseVersion"]),
    ).json()
    assert len(data["segments"]) == 10, data
    return data


def draft(site, pdf=None, *, exact=False, mode="local_skill"):
    payload = nature.pins.payload()
    if pdf:
        segment = pdf["segments"][-1]
        locator = nature.pins.LOCATOR | dict(parseVersion=segment["parseVersion"])
        if exact:
            locator.update(locationId=segment["locationId"], page=segment["location"]["page"])
        payload.update(
            sourceKey="local_file:" + segment["fileId"],
            pinnedRevision=segment["parseVersion"],
            locator=locator,
        )
    pin = site.client.post(f"{AGENT}/projects/{site.project}/evidence", json=payload)
    assert pin.status_code == 201, pin.text
    selection = nature.mm.selection(pin.json(), "private_context" if pdf else "public_lookup")
    result = site.client.post(
        site.path + "/material-manifests",
        json=dict(
            projectId=site.project,
            query="Measure latency",
            days=7,
            mode=mode,
            selections=[selection],
        ),
    )
    assert result.status_code == 201, result.text
    view = result.json()
    body = dict(
        expectedDigest=view["manifest"]["digest"],
        expectedRevision=view["revision"],
        requestKey=str(uuid4()),
        confirmExplicit=True,
    )
    return view["id"], body


def route(site, mid):
    return f"{site.path}/material-manifests/{mid}/confirm"


def read(site, mid):
    return site.client.get(f"{AGENT}/material-manifests/{mid}").json()


def empty_ledger(site):
    assert not site.go.calls
    with site.store.control.connection() as db:
        for table in ("wb_agent_calls", "wb_agent_usage_ledger"):
            assert db.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0] == 0
    with site.store.kb.connection(OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_skill_runs").fetchone()


def test_draft_clues_and_executor(site):
    mid, body = draft(site)
    old = SKILL | dict(manifestId=mid, requestKey=body["requestKey"])
    legacy = site.path + "/skill-runs"
    resp = site.client.post(legacy, json=old)
    assert resp.status_code == 409, resp.text
    assert resp.json()["detail"]["reason"] == "confirmation_required"
    url = route(site, mid)
    resp = site.client.post(url + "-and-start", json=body | SKILL)
    assert resp.status_code == 422 and resp.json()["detail"]["code"] == "no_readable_material", (
        resp.text
    )
    assert read(site, mid)["state"] == "draft"
    runner = site.client.app.state.skill_runs.runner
    executor, runner.executor = runner.executor, None
    resp = site.client.post(url + "-and-start", json=body | SKILL)
    assert resp.status_code == 503 and resp.json()["detail"]["code"] == "stage_executor_unavailable"
    assert read(site, mid)["state"] == "draft"
    runner.executor = executor
    resp = site.client.post(url, json=body)
    assert resp.status_code == 422 and resp.json()["detail"]["code"] == "no_readable_material"
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)


def test_deep_research_clue_confirmation_unchanged(site):
    mid, body = draft(site, mode="deep_research")
    resp = site.client.post(route(site, mid), json=body)
    assert resp.status_code == 200 and resp.json()["state"] == "confirmed"
    empty_ledger(site)


def test_confirmed_material_disappears_before_legacy_start(site, pdf):
    mid, body = draft(site, pdf)
    assert site.client.post(route(site, mid), json=body).status_code == 200
    with site.store.kb.transaction(OWNER) as db:
        db.execute("UPDATE kb_nodes SET body='' WHERE retention_class='source_excerpt'")
    resp = site.client.post(
        site.path + "/skill-runs", json=SKILL | dict(manifestId=mid, requestKey=body["requestKey"])
    )
    assert resp.status_code == 422 and resp.json()["detail"]["code"] == "no_readable_material"
    empty_ledger(site)


@pytest.mark.parametrize("bound", [True, False])
def test_confirmation_drift_before_first_run(site, pdf, bound):
    mid, body = draft(site, pdf)
    url = route(site, mid)
    assert site.client.post(url, json=body).status_code == 200
    attempt = body if bound else body | dict(requestKey=str(uuid4()))
    for patch in (dict(expectedDigest="0" * 64), dict(expectedRevision=2)):
        for path, payload in ((url, attempt), (url + "-and-start", attempt | SKILL)):
            resp = site.client.post(path, json=payload | patch)
            assert resp.status_code == 409, resp.text
            detail = resp.json()["detail"]
            if bound:
                assert detail["code"] == "request_key_conflict"
            else:
                assert detail["code"] == "manifest_rebuild_required"
                assert detail["reason"] == "confirmation_changed"
    assert site.client.post(url, json=body).status_code == 200
    assert read(site, mid)["state"] == "confirmed"
    empty_ledger(site)


@pytest.mark.parametrize("skill", list(nature.WORKFLOWS))
def test_pdf_to_artifacts(site, pdf, skill):
    exact = skill in ("paper_reading", "method_design")
    mid, body = draft(site, pdf, exact=exact)
    url = route(site, mid)
    if skill == "method_design":
        confirmed = site.client.post(url, json=body)
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["state"] == "confirmed" and not confirmed.json()["canConfirm"]
    data = body | SKILL | dict(skillKey=skill)
    result = site.client.post(url + "-and-start", json=data)
    assert result.status_code == 202, result.text
    run = AGENT + "/skill-runs/" + result.json()["id"]
    final = site.client.get(run).json()
    assert final["state"] == "completed", final
    assert "event: run." in site.client.get(run + "/events").text
    for artifact in final["artifacts"]:
        assert site.client.get(run + "/artifacts/" + artifact["id"]).json()["markdown"]
    expected = pdf["segments"][-1:] if exact else pdf["segments"][:8]
    for payload in site.go.payloads:
        excerpts = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        assert [e["locationId"] for e in excerpts] == [s["locationId"] for s in expected]
        assert [e["text"] for e in excerpts] == [s["text"] for s in expected]
        assert [e["page"] for e in excerpts] == [s["location"]["page"] for s in expected]
        assert "Observed latency" in excerpts[0]["text"]
        content = excerpts[0]["text"] if exact else canonical(excerpts)
        assert (
            final["receipts"][0]["consumedDigest"] == hashlib.sha256(content.encode()).hexdigest()
        )
    assert read(site, mid)["receipts"] == final["receipts"]
    assert site.client.post(url + "-and-start", json=data).json() == final
    clash = site.client.post(
        url + "-and-start",
        json=data | dict(skillKey="method_design" if skill != "method_design" else "paper_reading"),
    )
    assert clash.status_code == 409 and clash.json()["detail"]["code"] == "request_key_conflict"
    if skill == "paper_reading":
        another, other = draft(site, pdf)
        conflict = site.client.post(
            route(site, another) + "-and-start",
            json=other | SKILL | dict(requestKey=body["requestKey"]),
        )
        assert (
            conflict.status_code == 409
            and conflict.json()["detail"]["code"] == "request_key_conflict"
        )
        assert read(site, another)["state"] == "draft"
    assert site.go.calls == [s.stageKey for s in nature.WORKFLOWS[skill]]
    with site.store.control.connection() as db:
        assert db.execute("SELECT count(*) FROM wb_agent_calls").fetchone()[0] == len(site.go.calls)


@pytest.mark.parametrize("start", [False, True])
def test_explicit_cas_and_permissions(site, start):
    mid, body = draft(site)
    url = route(site, mid)
    if start:
        url += "-and-start"
        body.update(SKILL)
    for invalid in (False, 1, "true", None):
        assert site.client.post(url, json=body | dict(confirmExplicit=invalid)).status_code == 422
    for patch in (dict(requestKey="bad key"), dict(expectedRevision=True), dict(ownerId=OWNER)):
        assert site.client.post(url, json=body | patch).status_code == 422
    for patch in (dict(expectedDigest="0" * 64), dict(expectedRevision=2)):
        response = site.client.post(url, json=body | patch)
        assert (
            response.status_code == 409
            and response.json()["detail"]["reason"] == "confirmation_changed"
        )
    assert site.client.post(url.replace(site.path, site.session()), json=body).status_code == 404
    assert site.client.post(url, json=body, headers=site.headers(OTHER)).status_code == 404
    with site.store.control.transaction() as db:
        db.execute("UPDATE wb_auth_members SET role='viewer' WHERE user_id=?", (OTHER,))
    assert site.client.post(url, json=body, headers=site.headers(OTHER)).status_code == 403
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)


def test_resolve_unstarted_manifest_fences_delayed_start(site, pdf):
    mid, body = draft(site, pdf)
    url = route(site, mid)
    payload = body | SKILL
    resolved = site.client.post(url.replace("/confirm", "/resolve-start"), json=payload)
    assert resolved.status_code == 200, resolved.text
    assert resolved.json() == {"state": "not_started", "run": None}
    # A delayed original POST, even with still-readable evidence, must not start.
    assert site.client.post(url + "-and-start", json=payload).status_code == 409
    assert read(site, mid)["state"] == "revoked"
    again = site.client.post(url.replace("/confirm", "/resolve-start"), json=payload)
    assert again.json() == resolved.json()
    empty_ledger(site)


def test_resolve_started_run_after_material_revocation(runs, env):
    selection = nature.mm.selection(
        nature.pins.pin(runs, **nature.pins.report_source(runs, env)), "private_context"
    )
    view = nature.mm.draft(runs, items=[selection], mode="local_skill")
    payload = SKILL | dict(
        expectedDigest=view["manifest"]["digest"],
        expectedRevision=1,
        requestKey="lost-start",
        confirmExplicit=True,
    )
    url = f"{AGENT}/sessions/{runs.session}/material-manifests/{view['id']}"
    start = nature.pins.call(runs, "POST", url + "/confirm-and-start", json=payload)
    assert start.status_code == 202, start.text
    first = nature.pins.call(runs, "POST", url + "/resolve-start", json=payload)
    assert first.status_code == 200, first.text
    assert first.json()["run"]["id"] == start.json()["id"]
    from research_workbench.agent_skills.material_manifest import revoke_manifest_records

    with env.kb.transaction(nature.OWNER) as db:
        revoke_manifest_records(db, [view["id"]], reason="source_revision_changed")
    replay = nature.pins.call(runs, "POST", url + "/confirm-and-start", json=payload)
    assert replay.status_code == 409, replay.text
    assert replay.json()["detail"]["code"] == "request_key_conflict"
    clash = nature.pins.call(
        runs, "POST", url + "/resolve-start", json=payload | {"skillKey": "method_design"}
    )
    assert clash.status_code == 409, clash.text
    assert clash.json()["detail"]["code"] == "request_key_conflict"
    retry = nature.pins.call(runs, "POST", url + "/resolve-start", json=payload)
    assert retry.status_code == 200, retry.text
    result = retry.json()
    assert result["state"] == "started"
    assert result["run"]["id"] == start.json()["id"]
    assert result["run"]["state"] == "revoked"
    assert result["run"]["sourceRedacted"]
    assert result["run"]["receipts"] == []
    with env.kb.connection(nature.OWNER) as db:
        assert db.execute("SELECT COUNT(*) FROM agent_skill_runs").fetchone()[0] == 1
    assert not nature.calls(runs)


def test_resolve_start_checks_scope_and_original_confirmation(site):
    mid, body = draft(site)
    url = route(site, mid).replace("/confirm", "/resolve-start")
    payload = body | SKILL
    assert site.client.post(url.replace(site.path, site.session()), json=payload).status_code == 404
    assert site.client.post(url, json=payload, headers=site.headers(OTHER)).status_code == 404
    assert site.client.post(url, json=payload | dict(expectedRevision=2)).status_code == 409
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)


def test_resolve_start_cannot_retire_another_confirmation(site, pdf):
    mid, body = draft(site, pdf)
    url = route(site, mid)
    confirmed = site.client.post(url, json=body)
    assert confirmed.status_code == 200, confirmed.text
    resolve = url.replace("/confirm", "/resolve-start")
    wrong = site.client.post(resolve, json=body | SKILL | {"requestKey": str(uuid4())})
    assert wrong.status_code == 409, wrong.text
    assert wrong.json()["detail"]["code"] == "request_key_conflict"
    assert read(site, mid)["state"] == "confirmed"
    right = site.client.post(resolve, json=body | SKILL)
    assert right.status_code == 200, right.text
    assert right.json() == {"state": "not_started", "run": None}
    assert read(site, mid)["state"] == "revoked"
    empty_ledger(site)


def test_quota_rollback(site, pdf):
    mid, body = draft(site, pdf)
    with site.store.control.transaction() as db:
        db.execute("UPDATE wb_agent_meta SET daily_turn_limit=0 WHERE owner_user_id=?", (OWNER,))
    resp = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert resp.status_code == 409 and resp.json()["detail"]["code"] == "quota_exceeded", resp.text
    assert read(site, mid)["state"] == "draft"
    empty_ledger(site)
    payload = body | SKILL
    url = route(site, mid)
    resolved = site.client.post(url.replace("/confirm", "/resolve-start"), json=payload)
    assert resolved.status_code == 200, resolved.text
    assert resolved.json() == {"state": "not_started", "run": None}
    with site.store.control.transaction() as db:
        db.execute("UPDATE wb_agent_meta SET daily_turn_limit=200 WHERE owner_user_id=?", (OWNER,))
    assert site.client.post(url + "-and-start", json=payload).status_code == 409
    empty_ledger(site)


def test_disabled_during_stage_denies_stream_and_artifact(site, pdf):
    mid, body = draft(site, pdf)

    def disable():
        with site.store.control.transaction() as db:
            db.execute("UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (OWNER,))

    async def hook(key):
        if len(site.go.calls) == 2:
            await asyncio.to_thread(disable)

    site.go.hook = hook
    resp = site.client.post(route(site, mid) + "-and-start", json=body | SKILL)
    assert resp.status_code == 202, resp.text
    assert len(site.go.calls) == 2
    with site.store.kb.connection(OWNER) as db:
        aid = db.execute("SELECT artifact_id FROM agent_skill_artifacts").fetchone()[0]
    run = AGENT + "/skill-runs/" + resp.json()["id"]
    for path in (run + "/events", run + "/artifacts/" + aid):
        assert site.client.get(path).status_code in (401, 403)


# The deferred router lets the test remove text between enqueue and stage read.
env, evidence, manifests, runs = nature.env, nature.evidence, nature.manifests, nature.runs


def test_empty_at_execution_and_http_sqlite_off_loop(runs, env, monkeypatch):
    owner = nature.OWNER
    selection = nature.mm.selection(
        nature.pins.pin(runs, **nature.pins.report_source(runs, env)), "private_context"
    )
    counts = dict(connect=0, execute=0)
    original = sqlite3.connect

    def trace(key):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        counts[key] += 1

    def connect(*args, **kwargs):
        trace("connect")
        db = original(*args, **kwargs)
        db.set_trace_callback(lambda sql: trace("execute"))
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)
    view = nature.mm.draft(runs, items=[selection], mode="local_skill")
    body = dict(
        expectedDigest=view["manifest"]["digest"],
        expectedRevision=1,
        requestKey="defer",
        confirmExplicit=True,
    )
    url = f"{AGENT}/sessions/{runs.session}/material-manifests/{view['id']}/confirm"
    assert nature.pins.call(runs, "POST", url, json=body).status_code == 200
    result = nature.pins.call(runs, "POST", url + "-and-start", json=body | SKILL)
    assert result.status_code == 202, result.text
    with env.kb.transaction(owner) as db:
        db.execute("UPDATE kb_nodes SET body=''")
    go = nature.GoMock()
    runs.runner.executor = nature.NatureSkillExecutor(
        runs.runs, answer_llm.AnswerLLMConfig(api_key=nature.SECRET), client_factory=go.client
    )
    asyncio.run(runs.runner.execute(runs.actor, result.json()["id"]))
    final = nature.wf.get(runs, result.json()).json()
    assert final["state"] == "failed" and final["errorCode"] == "no_readable_material"
    assert not go.calls and not nature.calls(runs)
    assert nature.attempts(runs)[0]["billing_state"] == "none"
    assert counts == dict(connect=0, execute=0)
    print(
        f"event_loop sqlite3 connect/execute = {counts['connect']}/{counts['execute']}, model_calls = {go.model_calls}"
    )
