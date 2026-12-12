"""Real stages/SQLite/Go SSE transport, deterministic MockTransport; model_calls = 0."""

import asyncio
import hashlib
import json
import logging
import sqlite3
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest
import test_skill_workflow as wf
from fastapi import APIRouter
from fastapi.testclient import TestClient

from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
)
from research_workbench.agent_skills.nature_skill_executor import NatureSkillExecutor
from research_workbench.agent_skills.nature_skill_prompts import (
    EXCERPT_BYTES,
    MATERIAL_BYTES,
    STAGE_PROMPTS,
    build_prompt,
    clip_utf8,
)
from research_workbench.agent_skills.workflow_runner import StageInput
from research_workbench.agent_skills.workflow_specs import WORKFLOWS
from research_workbench.research_contracts import CancelSkillRun
from research_workbench.site_budget import SiteBudget, SiteBudgetConfig

env, evidence, manifests, runs = wf.env, wf.evidence, wf.manifests, wf.runs
no_network = wf.no_network
OWNER, pins, mm = wf.OWNER, wf.pins, wf.mm
PRIVATE = "未公开的私有材料片段_812654"
SECRET = "mock-secret-must-never-appear-91782"
COST = 1234


def body(stage_key):
    return "\n\n".join(
        "## " + heading + "\n材料定位 p.1：当前只有摘录证据，机制解释仍需独立基线验证；"
        "不能将待验证假设描述为实测结果。视觉未核查。"
        for heading in STAGE_PROMPTS[stage_key].headings
    )


def response(text, *, usage=True):
    chunks = [dict(choices=[dict(delta=dict(content=text), finish_reason="stop")])]
    if usage:
        chunks.append(
            dict(
                choices=[],
                usage=dict(
                    prompt_tokens=17,
                    completion_tokens=23,
                    prompt_tokens_details=dict(cached_tokens=3),
                    opencode=dict(billing_source="go", list_cost="0.000001234"),
                ),
            )
        )
    data = "".join("data: " + json.dumps(chunk, ensure_ascii=False) + "\n\n" for chunk in chunks)
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        content=(data + "data: [DONE]\n\n").encode(),
    )


class GoMock:
    model_calls = 0

    def __init__(self):
        self.calls, self.payloads = [], []
        self.failure, self.hook, self.transform = None, None, None
        self.configs = []

    async def handle(self, request):
        assert request.url == "https://opencode.ai/inference/go/openai/v1/chat/completions"
        payload = json.loads(request.content)
        key = payload["messages"][0]["content"].split("当前阶段：")[1].splitlines()[0]
        self.calls.append(key)
        self.payloads.append(payload)
        assert payload["model"] == "deepseek-v4.1-flash"
        if self.hook:
            await self.hook(key)
        if self.failure:
            result = self.failure(key)
            if result is not None:
                return result
        text = self.transform(key, body(key)) if self.transform else body(key)
        materials = json.loads(payload["messages"][1]["content"])["authorizedExcerpts"]
        if materials and text:
            excerpt = materials[0]
            page = " p." + str(excerpt["page"]) if excerpt.get("page") else ""
            text += f"\n[材料:{excerpt['evidenceId']}{page}]"
        return response(text)

    def client(self, config):
        self.configs.append(config)
        return OpenAICompatibleAnswerLLMClient(config, transport=httpx.MockTransport(self.handle))


@pytest.fixture
def go(runs, env, monkeypatch):
    async def forbidden(*args, **kwargs):
        raise AssertionError("Real model networking is forbidden; model_calls must stay 0")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", forbidden)
    env.control.site_budget = SiteBudget(env.control, SiteBudgetConfig(), clock=env.clock)
    mock = GoMock()
    runs.runner.executor = NatureSkillExecutor(
        runs.runs, AnswerLLMConfig(api_key=SECRET), client_factory=mock.client
    )
    return mock


def local_manifest(runs, env, *, text=PRIVATE, public=True):
    file_id, payload = pins.local_source(env)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO kb_nodes(node_id,source_id,level,kind,title,body,retention_class,created_at,updated_at) "
            "VALUES('node',?,3,'paragraph','paragraph',?,'source_excerpt',1,1)",
            ("local_file:" + file_id, text),
        )
    item = pins.pin(runs, **payload)
    selections = [mm.selection(item, "private_context")]
    if public:
        selections.append(mm.selection(pins.pin(runs)))
    return wf.manifest(runs, items=selections), item, payload


def attempts(runs):
    with runs.env.kb.connection(OWNER) as db:
        return [
            dict(row)
            for row in db.execute(
                "SELECT * FROM agent_skill_stage_attempts ORDER BY started_at,stage,attempt"
            )
        ]


def calls(runs):
    with runs.env.control.connection() as db:
        return [
            dict(row)
            for row in db.execute("SELECT * FROM wb_agent_calls ORDER BY created_at,call_id")
        ]


@pytest.mark.parametrize("skill", list(WORKFLOWS))
def test_four_nature_skills_real_go_protocol_prompts_artifacts_and_ledgers(runs, env, go, skill):
    view, item, payload = local_manifest(runs, env)
    initial, _ = wf.create(runs, skill=skill, view=view)
    final = wf.get(runs, initial).json()
    assert final["state"] == "completed", final
    assert go.calls == [stage.stageKey for stage in WORKFLOWS[skill]]
    for index, sent in enumerate(go.payloads):
        content = json.loads(sent["messages"][1]["content"])
        assert len(content["durablePriorArtifacts"]) == index
        excerpt = content["authorizedExcerpts"][0]
        assert excerpt["evidenceId"] == item["id"]
        assert excerpt["page"] == 1 and excerpt["locationId"] == payload["locator"]["locationId"]
        assert excerpt["text"] == PRIVATE
    all_prompts = str(go.payloads)
    for marker in {
        "paper_reading": ["机制因果链", "实验与证据对照", "PPT 大纲", "视觉未核查", ".pptx"],
        "problem_definition": [
            "现实边界线",
            "限制墙",
            "六字段",
            "近邻已解决，建议撤回",
            "撤回假设条件",
        ],
        "method_design": ["原理与候选方案", "同预算强基线对照", "最小先否证实验计划", "撤回判据"],
        "review_diagnosis": [
            "主张-证据逐条盘点",
            "正式审稿意见",
            "证据充分/不足/缺前提",
            "量表分数",
        ],
    }[skill]:
        assert marker in all_prompts
    receipts = {r["evidenceId"]: r for r in final["receipts"]}
    assert receipts[item["id"]]["consumedDigest"] == hashlib.sha256(PRIVATE.encode()).hexdigest()
    assert receipts[item["id"]]["consumerStage"] == go.calls[-1]
    assert len(final["artifacts"]) == len(go.calls)
    for artifact in final["artifacts"]:
        result = pins.call(
            runs, "GET", f"/api/agent/skill-runs/{initial['id']}/artifacts/{artifact['id']}"
        )
        assert result.status_code == 200 and result.json()["markdown"].startswith("## ")
        if skill == "paper_reading":
            assert "视觉未核查" in result.json()["readLimitations"]
    assert all(
        row["billing_state"] == "settled" and row["cost_units"] == COST for row in attempts(runs)
    )
    assert all(row["state"] == "completed" and row["cost_nusd"] == COST for row in calls(runs))
    summary = env.control.get_daily_usage_summary(OWNER)
    assert summary == dict(
        turns=len(go.calls), tokens=40 * len(go.calls), cost_nusd=COST * len(go.calls)
    )
    wallet = env.control.site_budget.summary()
    assert wallet["used"] == dict(tokens=40 * len(go.calls), cost_nusd=COST * len(go.calls))
    assert wallet["reserved"] == dict(tokens=0, cost_nusd=0)
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT count(*) FROM agent_messages").fetchone()[0] == 0
    assert go.model_calls == 0


def test_provably_unsent_timeout_partial_resume_skips_completed_stage(runs, env, go):
    def timeout(key):
        if key == "causal_chain_reading":
            raise httpx.ConnectTimeout("mock timeout, no server received the request")

    go.failure = timeout
    view, item, _ = local_manifest(runs, env)
    initial, _ = wf.create(runs, view=view)
    partial = wf.get(runs, initial).json()
    assert partial["state"] == "partial" and partial["nextStage"] == "causal_chain_reading"
    assert partial["completedStages"] == ["ingest_evidence"]
    receipt = next(r for r in partial["receipts"] if r["evidenceId"] == item["id"])
    assert receipt["status"] == "consumed" and receipt["consumerStage"] == "ingest_evidence"
    go.failure = None
    resumed = pins.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{initial['id']}/resume",
        json=dict(expectedRevision=partial["revision"], requestKey="resume-go"),
    )
    assert resumed.status_code == 202
    assert wf.get(runs, initial).json()["state"] == "completed"
    assert go.calls == [
        "ingest_evidence",
        "causal_chain_reading",
        "causal_chain_reading",
        "ppt_outline_synthesis",
    ]


@pytest.mark.parametrize(
    "failure", ["disconnect", "read_timeout", "no_usage", "no_cost", "wrong_billing"]
)
def test_uncertain_delivery_never_retries_and_resume_409(runs, env, go, failure):
    def fail(key):
        if failure == "disconnect":
            raise httpx.RemoteProtocolError(PRIVATE + SECRET)
        if failure == "read_timeout":
            raise httpx.ReadTimeout(PRIVATE + SECRET)
        if failure == "no_usage":
            return response(body(key), usage=False)
        result = response(body(key))
        raw = (
            result.content.replace(b'"list_cost": "0.000001234"', b'"list_cost": null')
            if failure == "no_cost"
            else result.content.replace(b'"billing_source": "go"', b'"billing_source": "other"')
        )
        return httpx.Response(200, headers=result.headers, content=raw)

    go.failure = fail
    initial, _ = wf.create(runs)
    final = wf.get(runs, initial).json()
    assert final["state"] in {"failed", "partial"} and final["artifacts"] == []
    assert len(go.calls) == 1
    assert attempts(runs)[0]["billing_state"] == "unknown_pending"
    assert calls(runs)[0]["state"] == "sent_unknown"
    assert env.control.site_budget.summary()["reserved"]["cost_nusd"] > 0
    result = pins.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{initial['id']}/resume",
        json=dict(expectedRevision=final["revision"], requestKey="no-duplicate-charge"),
    )
    assert result.status_code == 409 and "billing_reconciliation_required" in result.text
    assert len(go.calls) == 1


@pytest.mark.parametrize("bad", ["", "x" * 20_001, "好的，论文很好。", "headings_only"])
def test_invalid_model_output_fails_but_definitive_usage_settles(runs, go, bad):
    go.transform = (
        lambda key, text: "\n".join("## " + h for h in STAGE_PROMPTS[key].headings)
        if bad == "headings_only"
        else bad
    )
    initial, _ = wf.create(runs)
    final = wf.get(runs, initial).json()
    assert final["state"] == "failed" and final["errorCode"] == "stage_output_invalid"
    assert final["artifacts"] == [] and len(go.calls) == 1
    assert attempts(runs)[0]["cost_units"] == calls(runs)[0]["cost_nusd"] == COST
    assert attempts(runs)[0]["billing_state"] == "settled"


@pytest.mark.parametrize("action", ["cancel", "revoke", "quota"])
def test_mid_stage_cancel_revoke_or_quota_blocks_later_calls_and_private_leaks(
    runs, env, go, caplog, action
):
    caplog.set_level(logging.INFO)
    view, _, _ = local_manifest(runs, env)
    if action != "quota":
        # Even a response that copies the private prompt cannot survive a
        # cancelled/revoked output fence.
        go.transform = lambda key, text: text + PRIVATE

    async def hook(key):
        def change():
            with env.kb.connection(OWNER) as db:
                run_id = db.execute("SELECT run_id FROM agent_skill_runs").fetchone()[0]
            if action == "cancel":
                current = runs.runs.get_run(runs.actor, run_id)
                runs.runs.cancel_run(
                    runs.actor, run_id, CancelSkillRun(expectedRevision=current.revision)
                )
            elif action == "revoke":
                env.control.bump_authz_version(OWNER)
            else:
                with env.control.transaction() as db:
                    db.execute(
                        "UPDATE wb_agent_meta SET daily_token_limit=0 WHERE owner_user_id=?",
                        (OWNER,),
                    )

        await asyncio.to_thread(change)

    go.hook = hook
    initial, _ = wf.create(runs, view=view)
    assert len(go.calls) == 1
    with env.kb.connection(OWNER) as db:
        artifacts = str(
            [dict(row) for row in db.execute("SELECT body_json FROM agent_skill_artifacts")]
        )
        events = str(
            [dict(row) for row in db.execute("SELECT payload_json FROM agent_skill_run_events")]
        )
        state = db.execute(
            "SELECT state FROM agent_skill_runs WHERE run_id=?", (initial["id"],)
        ).fetchone()[0]
    assert state in {"failed", "cancelled", "revoked"}
    assert PRIVATE not in artifacts + events + caplog.text
    assert SECRET not in artifacts + events + caplog.text
    assert all(row["state"] == "completed" and row["cost_nusd"] == COST for row in calls(runs))


def test_context_truncation_digest_exact_injected_excerpt_and_no_unselected_text(runs, env, go):
    text = PRIVATE + "中文边界" * 12_000
    view, item, selected_payload = local_manifest(runs, env, text=text)
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO kb_nodes(node_id,source_id,level,kind,title,body,retention_class,created_at,updated_at) VALUES('secret-other',?,3,'paragraph','other','never-authorized-928175','source_excerpt',1,1)",
            (selected_payload["sourceKey"],),
        )
        # An unselected paragraph from the same authorized file must not become
        # context merely because its source is authorized.
    initial, _ = wf.create(runs, view=view)
    final = wf.get(runs, initial).json()
    assert final["state"] == "completed"
    for payload in go.payloads:
        assert "never-authorized-928175" not in str(payload)
        data = json.loads(payload["messages"][1]["content"])
        excerpt = data["authorizedExcerpts"][0]
        assert excerpt["truncated"] and len(excerpt["text"].encode()) <= EXCERPT_BYTES
    digest = hashlib.sha256(clip_utf8(text, EXCERPT_BYTES).encode()).hexdigest()
    assert (
        next(r for r in final["receipts"] if r["evidenceId"] == item["id"])["consumedDigest"]
        == digest
    )
    assert digest != hashlib.sha256(text.encode()).hexdigest()


def test_cold_archive_rechecked_after_read_before_http_zero_calls(runs, env, go, monkeypatch):
    view, _, _ = local_manifest(runs, env)
    original = runs.runs.model_context

    def expire(identity, lease, spec, attempt):
        with env.kb.transaction(OWNER) as db:
            db.execute("UPDATE kb_sources SET readable_until=?", (env.clock() - 1,))
        return original(identity, lease, spec, attempt)

    monkeypatch.setattr(runs.runs, "model_context", expire)
    initial, _ = wf.create(runs, view=view)
    assert go.calls == [] and calls(runs) == []
    assert wf.get(runs, initial).json()["state"] == "revoked"


def test_default_single_execution_slot_works_with_stage_reservation(runs, env, go):
    with env.control.transaction() as db:
        db.execute("UPDATE wb_agent_meta SET execution_limit=1 WHERE owner_user_id=?", (OWNER,))
    initial, _ = wf.create(runs)
    assert wf.get(runs, initial).json()["state"] == "completed"
    assert len(go.calls) == 3


def test_prompt_total_material_bytes_and_prior_run_isolation():
    spec = WORKFLOWS["method_design"][0]
    stage = StageInput(
        "run",
        "v1",
        spec,
        1,
        "query",
        tuple(dict(evidenceId=str(i), text="中" * 10_000) for i in range(20)),
        (),
        "method_design",
    )
    context = build_prompt(stage)
    assert sum(len(m["text"].encode()) for m in context.materials) <= MATERIAL_BYTES
    assert len(context.messages[1]["content"].encode()) < 60_000


def test_async_real_executor_endpoints_sqlite_connect_execute_zero(runs, env, go, monkeypatch):
    counts = dict(connect=0, execute=0)
    original = sqlite3.connect
    view = wf.manifest(runs)

    def on_loop():
        try:
            asyncio.get_running_loop()
            return True
        except RuntimeError:
            return False

    class Traced(sqlite3.Connection):
        def execute(self, *args, **kwargs):
            counts["execute"] += int(on_loop())
            return super().execute(*args, **kwargs)

    def connect(*args, **kwargs):
        counts["connect"] += int(on_loop())
        kwargs.setdefault("factory", Traced)
        return original(*args, **kwargs)

    with env.kb.connection(OWNER) as db:
        db.set_trace_callback(
            lambda _: counts.__setitem__("execute", counts["execute"] + int(on_loop()))
        )
    monkeypatch.setattr(sqlite3, "connect", connect)
    initial, _ = wf.create(runs, view=view)
    final = wf.get(runs, initial).json()
    assert final["state"] == "completed"
    assert (
        pins.call(runs, "GET", f"/api/agent/skill-runs/{initial['id']}/events").status_code == 200
    )
    assert (
        pins.call(
            runs,
            "GET",
            f"/api/agent/skill-runs/{initial['id']}/artifacts/{final['artifacts'][0]['id']}",
        ).status_code
        == 200
    )
    assert counts == dict(connect=0, execute=0)


@pytest.mark.parametrize("configured,disabled", [(False, False), (True, False), (True, True)])
def test_app_auto_assembly_uses_shared_config_and_offline_or_disabled_stays_503(
    runs, env, go, monkeypatch, configured, disabled
):
    from research_workbench import app as host
    from research_workbench.auth.models import AuthConfig
    from research_workbench.config import WorkbenchConfig

    config = WorkbenchConfig(
        str(runs.client.base_url).rstrip("/"),
        env.kb.data_dir,
        answer_llm=AnswerLLMConfig(api_key=SECRET if configured else ""),
    )
    auth_config = AuthConfig(config.origin, "mock-client", "mock-secret", bootstrap_github_id=9001)
    auth = SimpleNamespace(router=APIRouter(), config=auth_config)
    worker = SimpleNamespace(start=lambda: None, stop=lambda: None, ready=lambda: True)
    monkeypatch.setattr(host, "_prepare_directory", lambda c: None)
    monkeypatch.setattr(
        host,
        "_services",
        lambda *args: (auth, env.research, worker, SimpleNamespace(router=APIRouter())),
    )
    monkeypatch.setattr(host, "_maintenance", lambda *args: None)
    env.research.site_budget = env.control.site_budget
    # Ordinary answers and scheduler clients stay idle; only the Nature client
    # factory gets deterministic HTTP responses.
    original = NatureSkillExecutor.__init__

    def init(self, store, llm_config):
        original(self, store, llm_config, client_factory=go.client)

    monkeypatch.setattr(NatureSkillExecutor, "__init__", init)
    application = host.create_app(
        config=config,
        auth_config=auth_config,
        clock=env.clock,
        agent_skill_stage_executor=False if disabled else None,
    )
    from research_workbench.auth.service import require_agent_member

    application.dependency_overrides[require_agent_member] = lambda: env.members[OWNER]
    view = wf.manifest(runs)
    with TestClient(application, base_url=config.origin) as client:
        selected = application.state.skill_runs.runner.executor
        if configured and not disabled:
            assert (
                isinstance(selected, NatureSkillExecutor) and selected.config == config.answer_llm
            )
        else:
            assert selected is None
        result = client.post(
            f"/api/agent/sessions/{runs.session}/skill-runs",
            headers=wf.mm.pins.harness.headers(env),
            json=dict(
                skillKey="paper_reading",
                workflowVersion="v1",
                manifestId=view["id"],
                requestKey="app-assembly",
            ),
        )
        assert result.status_code == (202 if configured and not disabled else 503), result.text
    assert len(go.calls) == (3 if configured and not disabled else 0)


def test_zdr_policy_rejects_unreviewed_model_and_endpoint():
    with pytest.raises(AnswerLLMError, match="zdr_policy_violation"):
        replace(AnswerLLMConfig(api_key=SECRET), model="not-reviewed")
    with pytest.raises(AnswerLLMError, match="zdr_policy_violation"):
        replace(AnswerLLMConfig(api_key=SECRET), base_url="https://unreviewed.example/v1")


@pytest.mark.parametrize("action", ["cancel", "revoke", "quota", "expire", "lease"])
def test_last_instant_admission_rechecks_permissions_lease_and_quota_zero_http(
    runs, env, go, monkeypatch, action
):
    view, _, _ = local_manifest(runs, env)
    original = runs.runs.admit_model_request

    def gate(identity, lease, spec, attempt, call, materials):
        if action == "cancel":
            current = runs.runs.get_run(identity, lease.run_id)
            runs.runs.cancel_run(
                identity, lease.run_id, CancelSkillRun(expectedRevision=current.revision)
            )
        elif action == "revoke":
            env.control.bump_authz_version(OWNER)
        elif action == "quota":
            with env.control.transaction() as db:
                db.execute(
                    "UPDATE wb_agent_meta SET daily_token_limit=0 WHERE owner_user_id=?", (OWNER,)
                )
        elif action == "expire":
            with env.kb.transaction(OWNER) as db:
                db.execute("UPDATE kb_sources SET readable_until=?", (env.clock() - 1,))
        else:
            with env.kb.transaction(OWNER) as db:
                db.execute("UPDATE agent_skill_runs SET lease_until=?", (env.clock() - 1,))
        return original(identity, lease, spec, attempt, call, materials)

    monkeypatch.setattr(runs.runs, "admit_model_request", gate)
    wf.create(runs, view=view)
    assert go.calls == []
    assert calls(runs)[0]["state"] == "not_started"
    assert attempts(runs)[0]["billing_state"] in {"none", "settled"}
    assert env.control.site_budget.summary()["reserved"] == dict(tokens=0, cost_nusd=0)
    with env.kb.connection(OWNER) as db:
        manifest_body = json.loads(
            db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
        )
        assert all(r["status"] != "consumed" for r in manifest_body["receipts"])
        assert db.execute("SELECT count(*) FROM agent_skill_artifacts").fetchone()[0] == 0


def test_phase_deadline_before_http_is_resumable_and_reservations_are_released(
    runs, go, monkeypatch
):
    import time

    original = runs.runner.executor._prepare

    def slow(stage, encoded, config):
        time.sleep(0.2)
        return original(stage, encoded, config)

    monkeypatch.setattr(runs.runner.executor, "_prepare", slow)
    runs.runner.timeouts = {"ingest_evidence": 0.15}
    initial, _ = wf.create(runs)
    partial = wf.get(runs, initial).json()
    assert partial["state"] == "partial" and partial["nextStage"] == "ingest_evidence"
    assert go.calls == []
    assert all(row["state"] == "not_started" for row in calls(runs))
    assert attempts(runs)[0]["billing_state"] != "unknown_pending"
    monkeypatch.setattr(runs.runner.executor, "_prepare", original)
    runs.runner.timeouts = None
    result = pins.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{initial['id']}/resume",
        json=dict(expectedRevision=partial["revision"], requestKey="resume-unsent"),
    )
    assert result.status_code == 202 and wf.get(runs, initial).json()["state"] == "completed"
    assert len(go.calls) == 3


@pytest.mark.parametrize(
    "limit", ["daily_token_limit", "daily_cost_nusd_limit", "daily_turn_limit"]
)
def test_member_stage_reservation_cannot_bypass_daily_quota(runs, env, go, limit):
    view = wf.manifest(runs)
    # A positive but insufficient limit passes run creation; metered admission
    # must still reserve the complete bounded request before any HTTP.
    with env.control.transaction() as db:
        db.execute(f"UPDATE wb_agent_meta SET {limit}=1 WHERE owner_user_id=?", (OWNER,))
    initial, _ = wf.create(runs, view=view)
    final = wf.get(runs, initial).json()
    assert final["state"] == "failed"
    assert len(go.calls) == (1 if limit == "daily_turn_limit" else 0)


def test_site_wallet_blocks_stage_before_http(runs, env, go):
    env.control.site_budget = SiteBudget(
        env.control, SiteBudgetConfig(daily_token_limit=1), clock=env.clock
    )
    initial, _ = wf.create(runs)
    assert wf.get(runs, initial).json()["state"] == "failed"
    assert go.calls == []
    assert env.control.site_budget.summary()["reserved"] == dict(tokens=0, cost_nusd=0)


def test_all_existing_stage_ids_have_original_prompt_and_non_zdr_is_never_sent(runs, go):
    assert set(STAGE_PROMPTS) == {spec.stageKey for stages in WORKFLOWS.values() for spec in stages}
    runs.runner.executor.config = replace(
        runs.runner.executor.config, strict_zdr=False, model="unreviewed"
    )
    initial, _ = wf.create(runs)
    assert wf.get(runs, initial).json()["state"] == "failed" and go.calls == []


def test_protocol_interrupt_after_authoritative_receipt_settles_known_usage(runs, go):
    class Interrupted(httpx.AsyncByteStream):
        async def __aiter__(self):
            data = response(body("ingest_evidence")).content.split(b"data: [DONE]")[0]
            yield data
            raise httpx.RemoteProtocolError(PRIVATE + SECRET)

    go.failure = lambda key: httpx.Response(
        200, headers={"content-type": "text/event-stream"}, stream=Interrupted()
    )
    initial, _ = wf.create(runs)
    assert wf.get(runs, initial).json()["state"] == "failed"
    assert len(go.calls) == 1
    assert calls(runs)[0]["state"] == "completed" and calls(runs)[0]["cost_nusd"] == COST
    assert attempts(runs)[0]["billing_state"] == "settled"


def test_hallucinated_material_locator_is_failed_with_known_cost(runs, env, go):
    view, _, _ = local_manifest(runs, env)
    go.transform = lambda key, text: text + "\n[材料:unselected-id p.9]"
    initial, _ = wf.create(runs, view=view)
    assert wf.get(runs, initial).json()["state"] == "failed"
    assert calls(runs)[0]["cost_nusd"] == COST
