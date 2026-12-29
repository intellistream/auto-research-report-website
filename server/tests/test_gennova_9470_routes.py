"""Five business entry points with synthetic transport and a portable SQL backend.

Private source/authorization fixtures are controlled stubs. The application
send hooks, physical budgets and production ledger SQL execute for real; Linux
filesystem-watcher/auth integration remains the existing regression suite.
"""

import asyncio
import errno
import hashlib
import json
import os
import time
from contextlib import closing, contextmanager
from dataclasses import replace
from types import SimpleNamespace

import httpx
import pytest
from test_gennova_9470_accounting import (
    OWNER,
    Gennova9470Client,
    PortableSQL,
    active_settings,
    cf_response,
    go_response,
    physical_rows,
    primary_response,
    route_client,
)
from test_gennova_9470_accounting import (
    sql_env as portable_sql_env,
)

from research_workbench.agent_runtime import answer_context, answer_llm, memory_extraction
from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
    build_configured_answer_client,
)
from research_workbench.agent_runtime.flash_failover import FlashRouteClient
from research_workbench.agent_runtime.sse import AgentRuntimeError, fail
from research_workbench.agent_skills import nature_skill_executor as nature
from research_workbench.agent_skills.workflow_runner import StageExecutionError, StageInput
from research_workbench.agent_skills.workflow_specs import WORKFLOWS
from research_workbench.feedback_ai import FeedbackAI
from research_workbench.feedback_ai_results import install as install_feedback_results
from research_workbench.feedback_store import FeedbackError
from research_workbench.retrieval.systemone_client import SystemOneConfig

MESSAGES = [{"role": "user", "content": "controlled material"}]
sql_env = portable_sql_env

FIX1_BAD_JSON = [
    "zdr-int-one",
    "zdr-int-zero",
    "window-float",
    "bytes-float",
    "output-float",
    "output-bool",
    "missing-key",
    "extra-key",
    "missing-output",
    "extra-output",
    "schema-bool",
    "schema-float",
    "paper-bytes-float",
]


def fix1_corrupt_json(record, kind):
    from research_workbench.agent_skills import evidence_packet as packets

    route = record["finalDraftRoute"]
    if kind == "zdr-int-one":
        route["strictZdr"] = 1
    elif kind == "zdr-int-zero":
        route["strictZdr"] = 0
    elif kind == "window-float":
        route["window"] = 128000.0
    elif kind == "bytes-float":
        route["requestBytes"] = 131072.0
    elif kind == "output-float":
        route["outputs"]["minimal_experiment_plan"] = 12288.0
    elif kind == "output-bool":
        route["outputs"]["minimal_experiment_plan"] = True
    elif kind == "missing-key":
        route.pop("canonical")
    elif kind == "extra-key":
        route["extra"] = "unapproved"
    elif kind == "missing-output":
        route["outputs"].pop("causal_chain_reading")
    elif kind == "extra-output":
        route["outputs"]["ppt_outline_synthesis"] = 12288
    elif kind == "schema-bool":
        record["finalDraftRouteSchemaVersion"] = True
    elif kind == "schema-float":
        record["finalDraftRouteSchemaVersion"] = 1.0
    elif kind == "paper-bytes-float":
        record["requestBytes"] = 131072.0
    # Deliberately repair the checksum: the type gate itself must reject it.
    record["finalDraftRouteDigest"] = packets.digest([1, route])


@pytest.fixture
def bound_final_case(final_draft_case, sql_env, monkeypatch):
    """Real admission/model_context and ledger SQL, synthetic source fences.

    Linux tests continue to own watcher, permission and full source integration.
    """
    from copy import deepcopy
    from types import MethodType

    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills import stage_record
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    def setup(**options):
        monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
        case = final_draft_case(**options)
        store = case.store
        preview = {k: deepcopy(store.plan[k]) for k in packets.ROUTE_FIELDS if k in store.plan}
        materials = [dict(sid="0123456789abcdef", text="Controlled evidence", sourceKey="source")]
        manifest = SimpleNamespace(
            judgmentRefs=[],
            _judgments=(),
            _judgments_stale=False,
            _judgment_expiries=[],
            id="manifest",
            projectId="project",
            digest="material-scope",
            receipts=[],
            materials=[],
        )
        row = dict(
            run_id="run",
            workflow_version="research-v2",
            session_id="session",
            skill_key=case.stage.skillKey,
            request_key="local-request",
            study_id=manifest.projectId,
            manifest_id=manifest.id,
        )
        from research_workbench.agent_skills import library_preview as library

        preview.update(ranges={}, expiresAt=0)
        envelope = {k: preview[k] for k in packets.ROUTE_FIELDS if k in preview}
        preview["snapshot"] = library.digest(
            ([], materials, envelope) if envelope else ([], materials)
        )
        monkeypatch.setattr(library, "_projection", lambda *args: ([], materials))
        case.stage = replace(case.stage, lease=SimpleNamespace(epoch=1, run_id="run"))
        with sql_env.kb.transaction(OWNER) as db:
            db.executescript("""
            CREATE TABLE research_stage_record(run_id,stage,attempt,part,artifact_id,record_kind,body_json,readable_until);
            CREATE TABLE agent_skill_stage_attempts(run_id,workflow_version,stage,attempt,lease_epoch,billing_state);
            """)
            key = store.model_call_key(OWNER, "run", "research-v2", case.stage.stage.stageKey, 1)
            db.execute(
                "INSERT INTO agent_turns VALUES(?,'completed','session')", ("nature-skill:" + key,)
            )
            _fix3_seed_confirmation(db, store, preview, manifest, case.stage.stage)

        @contextmanager
        def fenced(*args):
            with sql_env.control.transaction() as control, sql_env.kb.transaction(OWNER) as db:
                cp = dict(paper=store.plan)
                if case.stage.stage.turn:
                    _fix2_seed_turn(db, cp, case.stage.stage)
                    _fix4_seed_parent(db, store, manifest, case.stage.stage)
                    if hasattr(store, "turn_span_ids"):
                        cp["turn"]["spanIds"] = store.turn_span_ids
                yield db, control, row | dict(checkpoint_json=json.dumps(cp)), manifest

        store.fenced = fenced
        store.binds_route_identity = True
        store.clock = time.time
        store._row = lambda *args: dict(body_json=json.dumps(dict(_preview=preview)))
        store._attempt = lambda *args: None
        store._quota = lambda *args, **kwargs: None
        store._record_excerpts = lambda *args: None
        store.model_context = MethodType(ArtifactStore.model_context, store)

        def admit(*args):
            if store.hook:
                store.hook(store)
            result = ArtifactStore.admit_model_request(store, *args)
            case.grants.append(args[4]["call_id"])
            return result

        store.admit_model_request = admit
        monkeypatch.setattr(stage_record, "remember", lambda *args: None)
        monkeypatch.setattr(stage_record, "cutoff", lambda *args: time.time() + 100)
        monkeypatch.setattr(
            packets,
            "build",
            lambda *args: (materials, dict(digest=packets.digest(materials)), {}, {}),
        )
        monkeypatch.setattr(
            nature,
            "build_prompt",
            lambda _: SimpleNamespace(messages=MESSAGES, materials=materials),
        )
        case.preview = preview
        with store.fenced() as values:
            packets.checkpoint_route(store, values[0], values[2], values[3], spec=case.stage.stage)
        return case

    return setup


@pytest.mark.parametrize(
    "damage", ["requestBytes", "finalDraftRoute", "all_route_fields", "schema"]
)
def test_fix1_damaged_checkpoint_never_sends_flash_or_settles(bound_final_case, sql_env, damage):
    from research_workbench.agent_skills import evidence_packet as packets

    case = bound_final_case()
    if damage == "all_route_fields":
        for key in packets.ROUTE_FIELDS:
            case.store.plan.pop(key)
    else:
        case.store.plan.pop("finalDraftRouteSchemaVersion" if damage == "schema" else damage)
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(case.stage))
    assert not case.requests

    with sql_env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_calls").fetchone()
        assert not db.execute("SELECT 1 FROM wb_agent_usage_ledger").fetchone()


@pytest.mark.parametrize("damage", ["finalDraftRoute", "all_route_fields", "requestBytes"])
def test_fix1_real_admit_late_loss_releases_unsent_reservation(bound_final_case, sql_env, damage):
    from research_workbench.agent_skills import evidence_packet as packets

    def remove(store):
        for key in packets.ROUTE_FIELDS if damage == "all_route_fields" else [damage]:
            store.plan.pop(key)

    case = bound_final_case(hook=remove)
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(case.stage))
    assert not case.requests and not case.grants
    with sql_env.control.connection() as db:
        rows = db.execute("SELECT state,cost_nusd FROM wb_agent_calls").fetchall()
        ledger = db.execute(
            "SELECT state,charged_turn,actual_cost_nusd FROM wb_agent_usage_ledger"
        ).fetchone()
    assert len(rows) == 1 and tuple(rows[0]) == ("not_started", 0)
    assert tuple(ledger) == ("released", 0, 0)
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


@pytest.mark.parametrize("turn", ["revise", "ask", "append_ablation"])
def test_fix1_parent_toggle_does_not_block_local_turn_real_admission(bound_final_case, turn):
    case = bound_final_case(turn=turn)
    case.store.final_draft_model = ""
    result = asyncio.run(case.executor(case.stage))
    assert result.cost_units == 7
    assert len(case.requests) == len(case.grants) == 1
    assert json.loads(case.requests[0].content)["model"] == "deepseek-v4.1-flash"


def test_fix1_real_admission_preserves_clean_kimi_selection(bound_final_case):
    case = bound_final_case()
    result = asyncio.run(case.executor(case.stage))
    assert result.cost_units == 7
    assert len(case.requests) == len(case.grants) == 1
    assert json.loads(case.requests[0].content)["model"] == "kimi-k2.5"


@pytest.mark.parametrize("kind", FIX1_BAD_JSON)
@pytest.mark.parametrize("entry", ["execute", "resume"])
def test_fix1_wrong_json_types_rejected_before_any_request_or_reservation(
    bound_final_case, sql_env, kind, entry
):
    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = bound_final_case()
    fix1_corrupt_json(case.store.plan, kind)
    fix1_corrupt_json(case.preview, kind)
    if entry == "execute":
        with pytest.raises(StageExecutionError):
            asyncio.run(case.executor(case.stage))
    else:

        @contextmanager
        def access(*args, **kwargs):
            with case.store.fenced() as values:
                yield values[0], values[1], values[2] | dict(state="failed"), values[3]

        case.store.access = access
        with pytest.raises(HTTPException) as error:
            ArtifactStore.resume_run(case.store, case.stage.identity, "run", SimpleNamespace())
        assert error.value.detail["code"] == "model_route_conflict"
    assert not case.requests and not case.grants
    with sql_env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_calls").fetchone()
        assert not db.execute("SELECT 1 FROM wb_agent_usage_ledger").fetchone()


@pytest.mark.parametrize(
    "skill,key",
    [
        ("paper_reading", "causal_chain_reading"),
        ("problem_definition", "route_card_drafting"),
        ("method_design", "minimal_experiment_plan"),
        ("review_diagnosis", "weakness_and_rebuttal_diagnosis"),
    ],
)
def test_fix1_parent_final_resume_still_rejects_toggle(bound_final_case, skill, key):
    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = bound_final_case(skill=skill, key=key)
    case.store.final_draft_model = ""

    @contextmanager
    def access(*args, **kwargs):
        with case.store.fenced() as values:
            yield values[0], values[1], values[2] | dict(state="failed"), values[3]

    case.store.access = access
    with pytest.raises(HTTPException) as error:
        ArtifactStore.resume_run(case.store, case.stage.identity, "run", SimpleNamespace())
    assert error.value.detail["code"] == "model_route_conflict"
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(case.stage))
    assert not case.requests


@pytest.mark.parametrize("options", [{"turn": "revise"}, {"historical": True}])
def test_fix1_turn_and_true_history_resume_then_send_original_model(
    bound_final_case, sql_env, monkeypatch, options
):
    from research_workbench.agent_skills import paper_dossier
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = bound_final_case(**options)
    if "turn" in options:
        case.store.final_draft_model = ""
    store = case.store
    with sql_env.kb.transaction(OWNER) as db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS agent_skill_runs(run_id PRIMARY KEY,state,revision,checkpoint_json,updated_at)"
        )
        db.execute(
            "INSERT INTO agent_skill_runs(run_id,state,revision,checkpoint_json,updated_at) VALUES('run','partial',1,'{}',0)"
        )

    @contextmanager
    def access(*args, **kwargs):
        with store.fenced() as values:
            row = values[2]
            cp = json.loads(row["checkpoint_json"])
            cp.update(resumeKeys={}, nextStage=case.stage.stage.stageKey, completedStages=[])
            yield (
                values[0],
                values[1],
                row
                | dict(
                    state="partial", revision=1, lease_until=None, checkpoint_json=json.dumps(cp)
                ),
                values[3],
            )

    store.access = access
    store._request_key_used = lambda *args: False
    store._check_confirmation_key = lambda *args, **kwargs: None
    store._unknown = lambda *args: False
    store.run_row = lambda db, rid: db.execute(
        "SELECT * FROM agent_skill_runs WHERE run_id=?", (rid,)
    ).fetchone()
    store._run_view = lambda db, row, manifest: dict(row)
    monkeypatch.setattr(paper_dossier, "require_turn_base", lambda *args: None)
    result, queued = ArtifactStore.resume_run(
        store,
        case.stage.identity,
        "run",
        SimpleNamespace(requestKey="resume-once", expectedRevision=1),
    )
    assert queued and result["state"] == "queued" and result["revision"] == 2
    assert not case.requests
    if "turn" in options:
        planned = ArtifactStore.paper_plan(
            store, case.stage.identity, case.stage.lease, WORKFLOWS[case.stage.skillKey]
        )
        assert len(planned) == 1 and planned[0].turn == "revise"
    assert asyncio.run(case.executor(case.stage)).cost_units == 7
    assert len(case.requests) == 1
    assert json.loads(case.requests[0].content)["model"] == "deepseek-v4.1-flash"


def test_fix1_new_disabled_record_does_not_upgrade_after_toggle(bound_final_case):
    case = bound_final_case(model="")
    assert case.store.plan["finalDraftRoute"] is None
    case.store.final_draft_model = "kimi-k2.5"
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(case.stage))
    assert not case.requests


class Journal:
    def __init__(self):
        self.records = []

    def update_metadata(self, *args, **kwargs):
        self.records.append(kwargs)

    def metadata(self, *args):
        return dict(answerPersisted=True, request={})

    def source_closure(self, *args):
        return ()


def context_fixture(env, turn, monkeypatch):
    from research_workbench.agent_runtime.sse import TurnRuntimeState

    state = TurnRuntimeState(turn, OWNER, "session", authz_version=1, allow_new_side_effects=True)
    state.main_answer_reconciled = False
    service = SimpleNamespace(
        ledger=env.ledger,
        control_store=env.control,
        kb_store=env.kb,
        journal=Journal(),
        clock=time.time,
        grants=[],
        events=[],
    )

    def verify(*_):
        if state.cancel_event.is_set() or state.cancelled:
            raise fail("cancelled")

    from research_workbench.agent_runtime import context_work

    @contextmanager
    def portable_worker(worker, stores, states, owner):
        # Each portable SQL transaction already opens its own thread-local connection.
        assert owner == OWNER
        yield worker

    monkeypatch.setattr(context_work, "worker_view", portable_worker)
    service._context_slots = asyncio.Semaphore(2)
    service.streams = SimpleNamespace(readers=None)
    service.skills = SimpleNamespace(service=service)
    service.check_side_effects = service.verify_sources = verify

    async def emit(*args):
        service.events.append(args)

    service.emit = emit

    def authorize(worker, snapshot, call_id, *, answer_input=False):
        verify()
        service.grants.append(call_id)

    monkeypatch.setattr(answer_llm, "authorize_answer_send", authorize)
    monkeypatch.setattr(memory_extraction, "authorize_answer_send", authorize)

    async def checkpoint():
        verify()

    context = SimpleNamespace(
        state=state,
        runtime=SimpleNamespace(service=service),
        checkpoint=checkpoint,
        cancel_event=state.cancel_event,
        session_id="session",
    )
    monkeypatch.setattr(
        answer_context,
        "request_messages",
        lambda *args, **kwargs: (MESSAGES, {}, json.dumps(MESSAGES).encode()),
    )
    return context, service, state


@pytest.mark.parametrize("planning", [False, True])
def test_main_answer_and_query_expansion_use_primary_with_actual_identity(
    sql_env, monkeypatch, planning
):
    turn = sql_env.reserve()
    context, service, state = context_fixture(sql_env, turn, monkeypatch)
    text = (
        '{"queries":["KV cache"]}'
        if planning
        else '{"paragraphs":[{"text":"controlled answer","sources":[]}]}'
    )
    client, requests = route_client(monkeypatch, lambda _: primary_response(text))
    generator = build_answer_generator(client, allow_fallback=False)
    assert callable(generator.plan_query) and generator.config.model == "deepseek-v4.1-flash"

    async def run():
        try:
            if planning:
                assert json.loads(await generator.plan_query(context=context, query="cache"))[
                    "queries"
                ] == ["KV cache"]
            else:
                chunks = [
                    chunk
                    async for chunk in generator(
                        context=context,
                        query="cache",
                        evidence=SimpleNamespace(data={}, citations=()),
                    )
                ]
                assert any(chunk.get("text") == "controlled answer" for chunk in chunks)
        finally:
            await client.aclose()

    asyncio.run(run())
    (row,) = physical_rows(sql_env, turn)
    assert row["provider"] == "gennova-9470" and row["cost_nusd"] == 0
    assert len(requests) == len(service.grants) == 1
    assert state.main_answer_reconciled is (not planning)


def test_query_cf_exception_does_not_authorize_later_main_answer(sql_env, monkeypatch):
    turn = sql_env.reserve()
    context, service, _ = context_fixture(sql_env, turn, monkeypatch)
    client, requests = route_client(
        monkeypatch,
        lambda req: cf_response()
        if req.url.host == "coder-9470.sage.org.ai"
        else go_response('{"queries":["cache"]}'),
    )
    generator = build_answer_generator(client, allow_fallback=False)

    async def run():
        try:
            await generator.plan_query(context=context, query="cache")
            with pytest.raises(AgentRuntimeError):
                await generator.plan_query(context=context, query="new question")
        finally:
            await client.aclose()

    asyncio.run(run())
    assert len(requests) == len(service.grants) == 2
    assert sql_env.ledger.settle_turn_if_reconciled(turn)["settlement_state"] == "pending"


@pytest.mark.parametrize("model", ["kimi-k2.5", "glm-5.3", "jev-1.14"])
def test_independent_models_and_systemone_config_are_unchanged(model):
    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="synthetic", model=model)
        if model != "jev-1.14"
        else AnswerLLMConfig(api_key="synthetic"),
        transport=httpx.MockTransport(lambda _: go_response()),
    )
    config = replace(client.config, model=model) if model != "jev-1.14" else client.config
    if model == "jev-1.14":
        spec = SystemOneConfig()
        assert spec.model == "jev-1.14" and "/systemone/" in spec.endpoint
    else:
        routed = build_configured_answer_client(
            config, active_settings(), client_factory=lambda _: client
        )
        assert routed is client and not isinstance(routed, FlashRouteClient)
    asyncio.run(client.aclose())


def test_off_factory_and_memory_configuration_remain_original():
    original = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="synthetic", proxy="http://127.0.0.1:18081"),
        transport=httpx.MockTransport(lambda _: go_response()),
    )
    assert (
        build_configured_answer_client(original.config, client_factory=lambda _: original)
        is original
    )
    memory = memory_extraction.create_client(
        original.config, memory_extraction.MemoryExtractionConfig()
    )
    assert isinstance(memory, OpenAICompatibleAnswerLLMClient) and not isinstance(
        memory, FlashRouteClient
    )
    assert memory.config.max_tokens == 256 and memory.config.timeout_s == 6
    asyncio.run(original.aclose())
    asyncio.run(memory.aclose())


@pytest.mark.parametrize("outcome", ["primary", "fallback", "cf", "cancel", "expired"])
def test_memory_single_optional_group_total_deadline_and_cancel_blocks_fallback(
    sql_env, monkeypatch, outcome
):
    turn = sql_env.reserve()
    _, service, state = context_fixture(sql_env, turn, monkeypatch)
    state.main_answer_reconciled = True
    service.memory_config = memory_extraction.MemoryExtractionConfig(
        timeout_seconds=0.03 if outcome == "expired" else 6
    )
    candidate = SimpleNamespace(
        kind="preference",
        slot="answer_style",
        body="short",
        condition="",
        scope="global",
        study_id=None,
    )
    monkeypatch.setattr(
        memory_extraction, "user_assertions", lambda *args, **kwargs: {"a": candidate}
    )
    monkeypatch.setattr(memory_extraction, "build_verified_claim_units", lambda *args: {})
    monkeypatch.setattr(memory_extraction, "suppressed", lambda *args: False)
    monkeypatch.setattr(memory_extraction, "history_ref", lambda *args: "controlled-ref")
    monkeypatch.setattr(
        memory_extraction, "parse_candidates", lambda *args, **kwargs: ("candidate",)
    )

    def supplier(req):
        if req.url.host != "coder-9470.sage.org.ai":
            return go_response('{"candidates":[]}')
        if outcome == "cf":
            return cf_response()
        if outcome in {"fallback", "cancel"}:
            if outcome == "cancel":
                state.cancel_event.set()
            return httpx.Response(429, json={"error": {"code": "concurrency_limit"}})
        return primary_response('{"candidates":[]}')

    config = AnswerLLMConfig(
        api_key="synthetic-opencode-only", proxy="http://127.0.0.1:18081", max_tokens=256
    )
    client, requests = route_client(monkeypatch, supplier, config=config)
    service.memory_client = client
    if outcome == "expired":

        async def slow(_):
            await asyncio.sleep(0.05)
            return primary_response()

        import research_workbench.agent_runtime.gennova_9470_client as module

        # A delayed synthetic header, within the same frozen optional deadline.
        monkeypatch.setattr(
            module,
            "Gennova9470Client",
            lambda key: Gennova9470Client(key, transport=httpx.MockTransport(slow)),
        )

    async def run():
        try:
            result = await memory_extraction.extract(
                service,
                state,
                query="short answers",
                answer="ok",
                evidence=SimpleNamespace(data={}, citations=()),
                cited=(),
            )
            if outcome in {"primary", "fallback", "cf"}:
                assert result == ("candidate",)
                assert (
                    await memory_extraction.extract(
                        service,
                        state,
                        query="short answers",
                        answer="ok",
                        evidence=SimpleNamespace(data={}, citations=()),
                        cited=(),
                    )
                    == ()
                )
            else:
                assert result == ()
        finally:
            await client.aclose()

    asyncio.run(run())
    rows = physical_rows(sql_env, turn)
    assert len(rows) == (2 if outcome in {"fallback", "cf"} else 1)
    with sql_env.control.connection() as db:
        group = json.loads(
            db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?", ("memory_call:v2:" + turn,)
            ).fetchone()[0]
        )
    assert len(group["attempts"]) == len(rows)
    if outcome == "cancel":
        # Cancellation can win before the refusal envelope is fully read.
        assert len(requests) == 1 and rows[0]["state"] == "sent_unknown"
        assert sql_env.wallet.summary()["reserved"]["cost_nusd"] > 0


@pytest.mark.parametrize("skill", list(WORKFLOWS))
@pytest.mark.parametrize("cap", [4096, 8192, 8193, 12288])
@pytest.mark.parametrize("fault", ["none", "refusal", "cf", "tcp"])
def test_four_skills_route_after_restoring_frozen_output_budget(
    sql_env, monkeypatch, skill, cap, fault
):
    spec = WORKFLOWS[skill][0]
    plan = dict(output={spec.stageKey: cap})
    records, grants = [], []

    class Store:
        control, ledger = sql_env.control, sql_env.ledger

        @contextmanager
        def fenced(self, *args):
            yield (
                None,
                None,
                {"skill_key": skill, "checkpoint_json": json.dumps({"paper": plan})},
                None,
            )

        def model_call_key(self, *args):
            return hashlib.sha256(json.dumps(args).encode()).hexdigest()

        def model_context(self, identity, lease, stage, attempt):
            key = self.model_call_key(identity.owner, "run", "research-v2", stage.stageKey, attempt)
            with sql_env.kb.transaction(OWNER) as db:
                db.execute(
                    "INSERT OR IGNORE INTO agent_turns VALUES(?,'completed','session')",
                    ("nature-skill:" + key,),
                )
            return "session"

        def admit_model_request(self, *args):
            grants.append(args[4]["call_id"])
            return ()

        def record_model_billing(self, *args, **kwargs):
            records.append(kwargs)

    monkeypatch.setattr(
        nature, "build_prompt", lambda _: SimpleNamespace(messages=MESSAGES, materials=())
    )
    monkeypatch.setattr(nature, "extract", lambda raw, *args, **kwargs: (raw, []))
    monkeypatch.setattr(
        nature,
        "verify",
        lambda stage, raw, materials, **kw: (
            raw,
            dict(finish=kw["finish"], located=0, codes=[], flagged=0),
        ),
    )

    async def supplier(req):
        if fault == "tcp":
            await req.extensions["trace"]("connection.connect_tcp.started", {})
            await req.extensions["trace"]("connection.connect_tcp.failed", {})
            try:
                raise OSError(errno.ECONNREFUSED, "controlled refusal")
            except OSError as error:
                raise httpx.ConnectError("controlled refusal") from error
        if req.url.host == "coder-9470.sage.org.ai":
            if fault == "cf":
                return cf_response()
            if fault == "refusal":
                return httpx.Response(429, json={"error": {"code": "concurrency_limit"}})
            return primary_response("controlled draft")
        return go_response("controlled draft")

    template, requests = route_client(monkeypatch, supplier)

    def factory(cfg):
        return OpenAICompatibleAnswerLLMClient(cfg, transport=template.original._http._transport)

    executor = nature.NatureSkillExecutor(
        Store(), template.config, client_factory=factory, gennova_9470=active_settings()
    )
    stage = StageInput(
        "run",
        "research-v2",
        replace(spec, max_output_tokens=2048),
        1,
        "query",
        (),
        (),
        skillKey=skill,
        identity=SimpleNamespace(owner=OWNER, epoch=1),
        lease=SimpleNamespace(),
        deadline=time.monotonic() + 3,
    )

    async def run():
        try:
            if fault == "tcp" or (fault == "cf" and cap <= 8192):
                with pytest.raises(StageExecutionError) as error:
                    await executor(stage)
                assert error.value.billing_unknown == (cap <= 8192)
            else:
                result = await executor(stage)
                assert result.cost_units == (0 if cap <= 8192 and fault == "none" else 7)
        finally:
            await template.aclose()

    asyncio.run(run())
    assert len(requests) == len(grants) == (2 if cap <= 8192 and fault in {"cf", "refusal"} else 1)
    payload = json.loads(requests[0].content)
    assert requests[0].url.host == ("coder-9470.sage.org.ai" if cap <= 8192 else "opencode.ai")
    assert payload["max_output_tokens" if cap <= 8192 else "max_tokens"] == cap
    assert records[-1]["cost"] == (
        None
        if cap <= 8192 and fault in {"cf", "tcp"}
        else 0
        if fault == "tcp" or (cap <= 8192 and fault == "none")
        else 7
    )


@pytest.fixture
def final_draft_case(sql_env, monkeypatch):
    """Exercise the real executor, Go SSE parser and production accounting SQL.

    Only source fences and output quality are stubbed; this proves routing and
    payment semantics, never the quality of a model's final manuscript.
    """
    from research_workbench.agent_skills import evidence_packet as packets

    requests, records, grants = [], [], []

    class Store:
        control, ledger = sql_env.control, sql_env.ledger
        hook = None

        @contextmanager
        def fenced(self, *args):
            if getattr(self, "spec", None) and self.spec.turn:
                with sql_env.kb.transaction(OWNER) as db:
                    cp = dict(paper=self.plan)
                    _fix2_seed_turn(db, cp, self.spec)
                    yield (
                        db,
                        None,
                        dict(
                            run_id="run",
                            skill_key=self.skill,
                            session_id="session",
                            request_key="local-request",
                            checkpoint_json=json.dumps(cp),
                        ),
                        None,
                    )
            else:
                yield (
                    None,
                    None,
                    {"skill_key": self.skill, "checkpoint_json": json.dumps({"paper": self.plan})},
                    None,
                )

        def run_row(self, db, run_id):
            _, edge, _ = _fix2_turn_metadata(self.spec)
            assert self.spec.turn and run_id == edge[0]
            # This fixture continues an artifact from the same skill, not a problem card.
            return {"skill_key": self.skill}

        def model_call_key(self, *args):
            return hashlib.sha256(json.dumps(args).encode()).hexdigest()

        def model_context(self, identity, lease, stage, attempt):
            packets.recheck_final_draft_route(self, self.plan)
            key = self.model_call_key(identity.owner, "run", "research-v2", stage.stageKey, attempt)
            with sql_env.kb.transaction(OWNER) as db:
                db.execute(
                    "INSERT OR IGNORE INTO agent_turns VALUES(?,'completed','session')",
                    ("nature-skill:" + key,),
                )
            return "session"

        def admit_model_request(self, *args):
            if self.hook:
                self.hook(self)
            packets.recheck_final_draft_route(self, self.plan)
            grants.append(args[4]["call_id"])
            return ()

        def record_model_billing(self, *args, **kwargs):
            records.append(kwargs)

    monkeypatch.setattr(nature, "extract", lambda raw, *args, **kwargs: (raw, []))
    monkeypatch.setattr(nature, "complete_reading", lambda *args, **kwargs: True)
    monkeypatch.setattr(nature, "normalize_output", lambda stage, raw, **kwargs: raw)
    monkeypatch.setattr(
        nature,
        "verify",
        lambda stage, raw, materials, **kw: (
            raw,
            dict(finish=kw["finish"], located=1, codes=[], flagged=0),
        ),
    )

    async def forbidden(*args, **kwargs):
        raise AssertionError("live transport forbidden")

    monkeypatch.setattr(httpx.AsyncHTTPTransport, "handle_async_request", forbidden)

    def setup(
        skill="method_design",
        key="minimal_experiment_plan",
        *,
        model="kimi-k2.5",
        version="research-v2",
        historical=False,
        turn="",
        fault="none",
        hook=None,
        messages=MESSAGES,
    ):
        base = key.split("_read_")[0]
        spec = next(s for s in WORKFLOWS[skill] if s.stageKey == base)
        spec = replace(
            spec,
            stageKey=key,
            turn=turn,
            max_output_tokens=int(
                os.getenv(f"NATURE_SKILL_{base.upper()}_MAX_OUTPUT_TOKENS", "12288")
            ),
        )
        store = Store()
        store.hook = hook
        sent_event = asyncio.Event()

        async def dispatch(req):
            requests.append(req)
            await req.extensions["trace"]("connection.connect_tcp.started", {})
            assert req.url.host == "opencode.ai"
            if fault == "gateway":
                return cf_response()
            if fault == "quota":
                return httpx.Response(429, json={"error": {"code": "limit"}})
            if fault == "cancel":
                sent_event.set()
                await asyncio.Event().wait()
            return go_response("controlled manuscript", usage=fault != "unknown")

        executor = nature.NatureSkillExecutor(
            store,
            AnswerLLMConfig(api_key="test-only"),
            final_draft_model=model,
            gennova_9470=active_settings(),
            client_factory=lambda cfg: OpenAICompatibleAnswerLLMClient(
                cfg, transport=httpx.MockTransport(dispatch)
            ),
        )
        store.plan = dict(
            window=128000,
            extra=1,
            output={base: spec.max_output_tokens},
            requestBytes=packets.REQUEST_BYTES,
            finalDraftRoute=packets.current_final_draft_route(store),
        )
        store.plan.update(packets.route_record(packets.current_final_draft_route(store)))
        if historical:
            store.plan.pop("finalDraftRoute")
            store.plan.pop("finalDraftRouteSchemaVersion")
            store.plan.pop("finalDraftRouteDigest")
        stage = StageInput(
            "run",
            version,
            spec,
            1,
            "query",
            (),
            (),
            skillKey=skill,
            identity=SimpleNamespace(owner=OWNER, epoch=1),
            lease=SimpleNamespace(),
            deadline=time.monotonic() + 5,
        )
        store.spec, store.skill = spec, skill
        monkeypatch.setattr(
            nature, "build_prompt", lambda _: SimpleNamespace(messages=messages, materials=())
        )
        return SimpleNamespace(
            executor=executor,
            stage=stage,
            store=store,
            requests=requests,
            records=records,
            grants=grants,
            sent_event=sent_event,
        )

    return setup


@pytest.mark.parametrize(
    "skill,key",
    [(skill, spec.stageKey) for skill, specs in WORKFLOWS.items() for spec in specs],
)
def test_final_draft_exact_stage_matrix_and_physical_prices(final_draft_case, sql_env, skill, key):
    from research_workbench.agent_skills.nature_skill_prompts import FINAL_DRAFT_STAGES

    case = final_draft_case(skill, key)
    result = asyncio.run(case.executor(case.stage))
    assert result.cost_units == 7
    assert len(case.requests) == len(case.grants) == 1
    expected = "kimi-k2.5" if key in FINAL_DRAFT_STAGES else "deepseek-v4.1-flash"
    assert json.loads(case.requests[0].content)["model"] == expected
    with sql_env.control.connection() as db:
        rows = db.execute("SELECT * FROM wb_agent_calls").fetchall()
        turn = db.execute("SELECT * FROM wb_agent_usage_ledger").fetchone()
    assert len(rows) == 1 and rows[0]["model_id"] == expected
    assert rows[0]["canonical_id"] == (
        "moonshotai/kimi-k2.5" if expected == "kimi-k2.5" else "opencode/" + expected
    )
    assert rows[0]["price_version"] == turn["price_version"] == "opencode-go-list-cost-v1"
    assert rows[0]["state"] == "completed" and rows[0]["cost_nusd"] == 7
    assert case.records[-1]["cost"] == 7


@pytest.mark.parametrize(
    "options",
    [
        {"turn": "revise"},
        {"version": "v1"},
        {"historical": True},
        {"model": ""},
        {"key": "falsification_hypothesis_read_1"},
    ],
)
def test_final_route_never_upgrades_other_calls(final_draft_case, options):
    case = final_draft_case(**options)
    assert asyncio.run(case.executor(case.stage)).cost_units == 7
    assert len(case.requests) == 1
    assert json.loads(case.requests[0].content)["model"] == "deepseek-v4.1-flash"


@pytest.mark.parametrize("cap", [8192, 8193])
def test_kimi_ignores_flash_output_boundary(final_draft_case, monkeypatch, cap):
    monkeypatch.setenv("NATURE_SKILL_MINIMAL_EXPERIMENT_PLAN_MAX_OUTPUT_TOKENS", str(cap))
    case = final_draft_case()
    asyncio.run(case.executor(case.stage))
    assert len(case.requests) == 1 and case.requests[0].url.host == "opencode.ai"
    sent = json.loads(case.requests[0].content)
    assert sent["model"] == "kimi-k2.5" and sent["max_tokens"] == cap


@pytest.mark.parametrize("fault", ["gateway", "quota", "unknown", "cancel"])
def test_kimi_failure_never_falls_back_and_preserves_debt(final_draft_case, sql_env, fault):
    case = final_draft_case(fault=fault)

    async def run():
        task = asyncio.create_task(case.executor(case.stage))
        if fault == "cancel":
            await asyncio.wait_for(case.sent_event.wait(), 3)
            task.cancel()
        return await task

    with pytest.raises((StageExecutionError, asyncio.CancelledError)):
        asyncio.run(run())
    assert len(case.requests) == len(case.grants) == 1
    assert json.loads(case.requests[0].content)["model"] == "kimi-k2.5"
    with sql_env.control.connection() as db:
        row = db.execute("SELECT * FROM wb_agent_calls").fetchone()
    assert row["model_id"] == "kimi-k2.5"
    if fault in {"unknown", "cancel"}:
        assert row["state"] == "sent_unknown"
        assert case.records[-1]["cost"] is None
        assert sql_env.wallet.summary()["reserved"]["cost_nusd"] > 0


def test_kimi_route_drift_after_reservation_releases_without_sending(final_draft_case, sql_env):
    case = final_draft_case(hook=lambda store: setattr(store, "final_draft_model", ""))
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(case.stage))
    assert not case.requests and not case.grants
    with sql_env.control.connection() as db:
        row = db.execute("SELECT * FROM wb_agent_calls").fetchone()
    assert row["state"] == "not_started"
    assert case.records[-1]["cost"] == 0 and case.records[-1]["not_sent"]
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


def test_kimi_route_drift_before_execution_has_no_reservation(final_draft_case, sql_env):
    case = final_draft_case()
    case.store.final_draft_model = ""
    with pytest.raises(StageExecutionError) as error:
        asyncio.run(case.executor(case.stage))
    assert error.value.cost_units == 0
    assert not case.requests and not case.records
    with sql_env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_calls").fetchone()
        assert not db.execute("SELECT 1 FROM wb_agent_usage_ledger").fetchone()


@pytest.mark.parametrize("excess", [0, 1])
def test_kimi_input_window_boundary_is_checked_before_reserving(
    final_draft_case, sql_env, monkeypatch, excess
):
    monkeypatch.setenv("NATURE_SKILL_MINIMAL_EXPERIMENT_PLAN_MAX_OUTPUT_TOKENS", "8192")
    case = final_draft_case(
        messages=[dict(role="user", content="x" * (128000 - 8192 - 1024 + excess))]
    )
    if excess:
        with pytest.raises(StageExecutionError):
            asyncio.run(case.executor(case.stage))
        assert not case.requests
        with sql_env.control.connection() as db:
            assert not db.execute("SELECT 1 FROM wb_agent_usage_ledger").fetchone()
    else:
        assert asyncio.run(case.executor(case.stage)).cost_units == 7
        assert len(case.requests) == 1
        assert json.loads(case.requests[0].content)["model"] == "kimi-k2.5"


@pytest.mark.parametrize("excess", [0, 1])
def test_flash_exact_input_boundary_cannot_select_a_kimi_stage(excess):
    from research_workbench.agent_runtime.model_provider_policy import choose_route

    args = dict(
        base_url="https://opencode.ai/inference/go/openai/v1",
        max_output_tokens=8192,
        input_tokens=131072 - 8192 + excess,
    )
    flash = choose_route(active_settings(), model="deepseek-v4.1-flash", **args)
    final = choose_route(active_settings(), model="kimi-k2.5", **args)
    assert flash.use_primary == (excess == 0)
    assert not final.use_primary and final.skip_reason == "original_route"


def feedback_fixture(env, client):
    class Quality(PortableSQL):
        def transaction(self, *, write=False):
            return super().transaction()

    store = Quality(env.tmp_path / "quality.sqlite")
    with store.transaction() as db:
        db.executescript(
            "CREATE TABLE feedback(id TEXT PRIMARY KEY,revision INTEGER,state TEXT); CREATE TABLE decisions(id TEXT,revision INTEGER); CREATE TABLE versions(id TEXT,revision INTEGER,PRIMARY KEY(id,revision)); CREATE TABLE feedback_routes(id TEXT);"
        )
        install_feedback_results(db)
        db.execute("INSERT INTO feedback VALUES('f',1,'active')")
        db.execute("INSERT INTO versions VALUES('f',1)")
    ai = FeedbackAI(store, None, client, env.wallet)
    materials = [
        dict(
            feedbackId="f",
            revision=1,
            decisionVersion=0,
            source=dict(highlightText="controlled quote"),
        )
    ]
    ai.materials = lambda refs: materials
    return ai, materials


def advice():
    return json.dumps(
        dict(
            items=[
                dict(
                    feedbackId="f",
                    verdict="needs_evidence",
                    rationale="controlled",
                    evidenceQuote="",
                    impact="unknown",
                    cost="unknown",
                    component="none",
                    proposedChange="",
                    validationPlan="controlled",
                )
            ]
        )
    )


@pytest.mark.parametrize("fallback", [False, True])
def test_feedback_real_schema_json_validation_wallet_and_replay(sql_env, monkeypatch, fallback):
    client, requests = route_client(
        monkeypatch,
        lambda req: cf_response()
        if fallback and req.url.host == "coder-9470.sage.org.ai"
        else primary_response(advice())
        if req.url.host == "coder-9470.sage.org.ai"
        else go_response(advice()),
    )
    ai, _ = feedback_fixture(sql_env, client)

    async def run():
        try:
            first = await ai.evaluate(
                [("f", 1, 0)], actor="reviewer", request_key="one", authorize=lambda: None
            )
            assert (
                await ai.evaluate(
                    [("f", 1, 0)], actor="reviewer", request_key="one", authorize=lambda: None
                )
                == first
            )
            assert first["usage"]["state"] == ("pending" if fallback else "settled")
            assert first["usage"]["costNusd"] == (7 if fallback else 0)
        finally:
            await client.aclose()

    asyncio.run(run())
    assert len(requests) == (2 if fallback else 1)
    primary_payload = json.loads(requests[0].content)
    assert primary_payload["store"] is False and "response_format" not in primary_payload
    assert (
        sql_env.wallet.summary()["reserved"]["cost_nusd"] > 0
        if fallback
        else sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0
    )


def test_feedback_revocation_before_fallback_prevents_second_consumption(sql_env, monkeypatch):
    revoked = [False]

    def supplier(_):
        revoked[0] = True
        return httpx.Response(429, json={"error": {"code": "concurrency_limit"}})

    client, requests = route_client(monkeypatch, supplier)
    ai, _ = feedback_fixture(sql_env, client)

    def authorize():
        if revoked[0]:
            raise FeedbackError(403, "forbidden")

    async def run():
        try:
            with pytest.raises(Exception):
                await ai.evaluate(
                    [("f", 1, 0)], actor="reviewer", request_key="one", authorize=authorize
                )
            with pytest.raises(FeedbackError):
                await ai.evaluate(
                    [("f", 1, 0)], actor="reviewer", request_key="one", authorize=lambda: None
                )
        finally:
            await client.aclose()

    asyncio.run(run())
    assert len(requests) == 1


@pytest.mark.parametrize("mode", ["off", "primary"])
def test_all_clients_use_the_selected_provider_and_close_once(monkeypatch, mode):
    from research_workbench.agent_backend import AgentOptions, open_clients, skill_executor
    from research_workbench.agent_runtime.model_provider_policy import Gennova9470Settings
    from research_workbench.lifespan import WorkbenchLifetime

    settings = active_settings() if mode == "primary" else Gennova9470Settings()
    config = SimpleNamespace(
        answer_llm=AnswerLLMConfig(api_key="synthetic-assembly-only"),
        memory_extraction=object(),
        gennova_9470=settings,
    )
    expected = settings if mode == "primary" else None
    options = AgentOptions(
        heartbeat_seconds=1,
        disconnect_grace_seconds=1,
        outbox_interval=30,
        systemone_client=object(),
    )
    created = []

    class Client:
        def __init__(self, config, *, gennova_9470=None):
            assert gennova_9470 is expected
            self.config, self.closed = config, 0
            created.append(self)

        async def aclose(self):
            self.closed += 1

    def memory(answer, extraction, **kwargs):
        assert extraction is config.memory_extraction
        return Client(answer, **kwargs)

    def skill(service, answer, *, gennova_9470=None):
        assert answer == config.answer_llm and gennova_9470 is expected
        return service

    monkeypatch.setattr(answer_llm, "build_configured_answer_client", Client)
    monkeypatch.setattr(memory_extraction, "create_client", memory)
    monkeypatch.setattr(nature, "NatureSkillExecutor", skill)

    async def exercise():
        async with WorkbenchLifetime(SimpleNamespace(state=SimpleNamespace())) as life:
            clients = open_clients(life, config, options)
            assert clients.answer is not None and clients.decision is options.systemone_client
            assert clients.feedback.config == replace(config.answer_llm, max_tokens=4096)
            assert clients.memory.config == config.answer_llm
            assert not any(client.closed for client in created)
            service = object()
            assert skill_executor(service, config) is service

    asyncio.run(exercise())
    assert created and all(client.closed == 1 for client in created)


def _fix2_turn_metadata(spec):
    from research_workbench.agent_skills import evidence_packet as packets

    ref = dict(
        runId="11111111-2222-4333-8444-555555555555",
        artifactId="11111111-2222-4333-8444-666666666666",
        revision=1,
        blockId="b1",
    )
    question = json.dumps(
        dict(query="Revise the authorized paragraph", target="Known evidence", counterSpanIds=[])
    )
    info = dict(
        intent=spec.turn,
        kind=spec.requiredOutputKind,
        ref=ref,
        spanIds=["0123456789abcdef"],
        digest=packets.digest(question),
    )
    return info, [ref["runId"], ref["artifactId"], ref["revision"]], question


def _fix2_seed_turn(db, cp, spec):
    info, edge, question = _fix2_turn_metadata(spec)
    cp.update(turn=info, parents=[edge], nextStage=spec.stageKey)
    cp["requestDigest"] = _fix2_turn_request_digest(info, question)
    db.execute(
        "CREATE TABLE IF NOT EXISTS research_parent(child_run,parent_run,parent_artifact,parent_revision)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS research_stage_record(run_id,stage,attempt,part,artifact_id,record_kind,body_json,readable_until)"
    )
    db.execute("DELETE FROM research_parent WHERE child_run='run'")
    db.execute("INSERT INTO research_parent VALUES('run',?,?,?)", edge)
    db.execute("DELETE FROM research_stage_record WHERE run_id='run' AND part=-4")
    db.execute(
        "INSERT INTO research_stage_record VALUES('run',?,1,-4,NULL,'call_cursor',?,?)",
        (spec.stageKey, question, time.time() + 3600),
    )


def _fix2_turn_request_digest(info, question):
    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.research_contracts import ResearchTurnInput

    request = ResearchTurnInput.model_validate(
        dict(
            ref=info["ref"],
            intent=info["intent"],
            query=json.loads(question)["query"],
            expectedRevision=info["ref"]["revision"],
            requestKey="local-request",
        )
    )
    return packets.digest(["session", request.fingerprint_payload()])


@pytest.fixture
def fix2_case(bound_final_case, sql_env, monkeypatch):
    from test_report_packet_budgets import paper_spans

    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills import library_preview as library
    from research_workbench.agent_skills.nature_skill_prompts import build_prompt

    real_build = packets.build

    def setup(**options):
        is_legacy = options.pop("legacy", False)
        case = bound_final_case(**options)
        store = case.store
        with sql_env.kb.transaction(OWNER) as db:
            db.execute(
                "CREATE TABLE IF NOT EXISTS agent_skill_artifacts(run_id,artifact_id,revision,kind,state,body_json)"
            )
            db.execute("CREATE TABLE IF NOT EXISTS research_dossier(run_id,id,revision,body_json)")
            db.execute(
                "CREATE TABLE IF NOT EXISTS research_parent(child_run,parent_run,parent_artifact,parent_revision)"
            )
        with store.fenced() as values:
            manifest = values[3]
        spans, issues = paper_spans(1, 2)
        store.turn_span_ids = list(spans)
        manifest.query, manifest.digest = "query", "unchanged-material-scope"
        store.clock = lambda: 100
        monkeypatch.setattr(packets, "index", lambda *args: (spans, issues))
        monkeypatch.setattr(
            packets,
            "named_spans",
            lambda *args: {k: v | dict(displayName="Public sample") for k, v in spans.items()},
        )
        monkeypatch.setattr(library, "_projection", lambda *args: ([], list(spans.values())))
        case.preview.update(expiresAt=200, estimatedMaxCalls=100)
        envelope = {k: case.preview[k] for k in packets.ROUTE_FIELDS if k in case.preview}
        case.preview["snapshot"] = library.digest(
            ([], list(spans.values()), envelope) if envelope else ([], list(spans.values()))
        )
        original_freeze = packets.freeze

        def legacy(*args):
            plan, material_spans = original_freeze(*args)
            del plan["requestBytes"]
            return plan, material_spans

        freeze = legacy if is_legacy else original_freeze
        store.plan, _ = freeze(store, None, manifest, WORKFLOWS[case.stage.skillKey], case.preview)
        if not (is_legacy and store.final_draft_model):
            with sql_env.kb.transaction(OWNER) as db:
                _fix3_seed_confirmation(db, store, case.preview, manifest, case.stage.stage)
        monkeypatch.setattr(packets, "build", real_build)
        case.manifest, case.spans, case.real_build = manifest, spans, real_build
        if is_legacy and store.final_draft_model:
            return case
        with store.fenced() as values:
            materials = real_build(store, values[0], manifest, values[2], case.stage.stage)[0]
            _, case.selection = packets.checkpoint_route(
                store, values[0], values[2], manifest, spec=case.stage.stage
            )
        case.stage = replace(case.stage, materials=tuple(materials))
        monkeypatch.setattr(nature, "build_prompt", build_prompt)
        case.manifest, case.spans, case.real_build = manifest, spans, real_build
        return case

    return setup


def _fix2_resume(case, sql_env, monkeypatch):
    from research_workbench.agent_skills import paper_dossier
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    store = case.store
    with sql_env.kb.transaction(OWNER) as db:
        db.execute(
            "CREATE TABLE IF NOT EXISTS agent_skill_runs(run_id PRIMARY KEY,state,revision,checkpoint_json,updated_at)"
        )
        db.execute(
            "INSERT OR REPLACE INTO agent_skill_runs(run_id,state,revision,checkpoint_json,updated_at) VALUES('run','partial',1,'{}',0)"
        )

    @contextmanager
    def access(*args, **kwargs):
        with store.fenced() as values:
            cp = json.loads(values[2]["checkpoint_json"])
            cp.update(resumeKeys={}, nextStage=case.stage.stage.stageKey, completedStages=[])
            yield (
                values[0],
                values[1],
                values[2]
                | dict(
                    state="partial", revision=1, lease_until=None, checkpoint_json=json.dumps(cp)
                ),
                values[3],
            )

    store.access = access
    store._request_key_used = lambda *args: False
    store._check_confirmation_key = lambda *args, **kwargs: None
    store._unknown = lambda *args: False
    store.run_row = lambda db, rid: db.execute(
        "SELECT * FROM agent_skill_runs WHERE run_id=?", (rid,)
    ).fetchone()
    store._run_view = lambda db, row, manifest: dict(row)
    monkeypatch.setattr(paper_dossier, "require_turn_base", lambda *args: None)
    return ArtifactStore.resume_run(
        store, case.stage.identity, "run", SimpleNamespace(requestKey="resume", expectedRevision=1)
    )


def _fix2_change_both(case, kind):
    from research_workbench.agent_skills import evidence_packet as packets

    if kind == "both_removed":
        for item in (case.store.plan, case.preview):
            for key in packets.ROUTE_FIELDS:
                item.pop(key)
    else:
        case.store.final_draft_model = "kimi-k2.5" if kind == "upgrade" else ""
        route = packets.current_final_draft_route(case.store)
        for item in (case.store.plan, case.preview):
            item.update(packets.route_record(route))


@pytest.mark.parametrize("damage", ["both_removed", "both_null", "upgrade"])
@pytest.mark.parametrize("entry", ["resume", "build", "context", "late_admit"])
def test_fix2_confirmed_snapshot_blocks_synchronized_route_changes(
    fix2_case, sql_env, monkeypatch, damage, entry
):
    from fastapi import HTTPException

    from research_workbench.agent_skills import evidence_packet as packets

    case = fix2_case(model="" if damage == "upgrade" else "kimi-k2.5")
    original_snapshot = case.preview["snapshot"]
    if entry == "late_admit":
        case.store.hook = lambda store: _fix2_change_both(case, damage)
        with pytest.raises(StageExecutionError):
            asyncio.run(case.executor(case.stage))
    else:
        _fix2_change_both(case, damage)
        with pytest.raises(HTTPException):
            if entry == "resume":
                _fix2_resume(case, sql_env, monkeypatch)
            elif entry == "build":
                with case.store.fenced() as values:
                    case.real_build(case.store, values[0], values[3], values[2], case.stage.stage)
            else:
                with packets.selected_route_context(case.stage, case.selection):
                    case.store.model_context(
                        case.stage.identity, case.stage.lease, case.stage.stage, 1
                    )
    assert case.preview["snapshot"] == original_snapshot
    assert not case.requests and not case.grants
    with sql_env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_calls WHERE state='completed'").fetchone()
        rows = db.execute(
            "SELECT state,charged_turn,actual_cost_nusd FROM wb_agent_usage_ledger"
        ).fetchall()
    assert not rows or [tuple(row) for row in rows] == [("released", 0, 0)]
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


@pytest.mark.parametrize("erase", ["missing", "empty", "envelope_and_snapshot"])
def test_fix2_confirmed_snapshot_cannot_be_dropped(fix2_case, erase):
    from fastapi import HTTPException

    from research_workbench.agent_skills import evidence_packet as packets

    case = fix2_case()
    if erase == "empty":
        case.preview["snapshot"] = ""
    else:
        case.preview.pop("snapshot")
    if erase == "envelope_and_snapshot":
        _fix2_change_both(case, "both_removed")
    with pytest.raises(HTTPException):
        with case.store.fenced() as values:
            packets.checkpoint_route(
                case.store, values[0], values[2], values[3], spec=case.stage.stage
            )
    assert not case.requests


@pytest.mark.parametrize("historical", [False, True])
def test_fix2_confirmed_resume_ignores_draft_ttl_and_preserves_history(
    fix2_case, sql_env, monkeypatch, historical
):
    case = fix2_case(historical=historical)
    case.preview["expiresAt"] = 0
    view, queued = _fix2_resume(case, sql_env, monkeypatch)
    assert queued and view["state"] == "queued"
    assert asyncio.run(case.executor(case.stage)).cost_units == 7
    expected = "deepseek-v4.1-flash" if historical else "kimi-k2.5"
    assert json.loads(case.requests[0].content)["model"] == expected


@pytest.mark.parametrize("turn", ["ask", "revise", "append_ablation"])
def test_fix2_legitimate_child_turn_survives_toggle_and_partial_resume(
    fix2_case, sql_env, monkeypatch, turn
):
    case = fix2_case(turn=turn)
    case.store.final_draft_model = ""
    assert _fix2_resume(case, sql_env, monkeypatch)[1]
    assert asyncio.run(case.executor(case.stage)).cost_units == 7
    assert json.loads(case.requests[0].content)["model"] == "deepseek-v4.1-flash"


@pytest.mark.parametrize("model", ["", "kimi-k2.5"])
def test_fix2_positional_freeze_wrapper_keeps_disabled_legacy_but_refuses_kimi(
    fix2_case, sql_env, monkeypatch, model
):
    case = fix2_case(model=model, legacy=True, skill="paper_reading", key="causal_chain_reading")
    monkeypatch.setattr(nature, "complete_reading", lambda *args, **kwargs: False)
    assert "requestBytes" not in case.store.plan
    if model:
        with pytest.raises(StageExecutionError):
            asyncio.run(case.executor(case.stage))
        assert not case.requests
        with sql_env.control.connection() as db:
            assert not db.execute("SELECT 1 FROM wb_agent_calls").fetchone()
    else:
        assert asyncio.run(case.executor(case.stage)).cost_units == 7
        assert json.loads(case.requests[0].content)["model"] == "deepseek-v4.1-flash"
        from fastapi import HTTPException

        from research_workbench.agent_skills.paper_dossier import require_final

        with sql_env.kb.transaction(OWNER) as db:
            db.execute(
                "CREATE TABLE agent_skill_runs(run_id,skill_key,checkpoint_json,state,workflow_version)"
            )
            db.execute(
                "INSERT INTO agent_skill_runs VALUES('run','paper_reading',?,'completed','research-v2')",
                (json.dumps(dict(paper=case.store.plan)),),
            )
            for aid, kind, stage_key in [
                ("note", "reading_note", "causal_chain_reading"),
                ("slides", "ppt_outline", "ppt_outline_synthesis"),
            ]:
                artifact = dict(id=aid, kind=kind, runId="run", revision=1, state="ready")
                db.execute(
                    "INSERT INTO agent_skill_artifacts VALUES('run',?,1,?,'ready',?)",
                    (aid, kind, json.dumps(artifact)),
                )
                db.execute(
                    "INSERT INTO research_stage_record VALUES('run',?,1,-2,?,'call_cursor','{}',9999)",
                    (stage_key, aid),
                )
            with pytest.raises(HTTPException):
                require_final(db, "run", "note", 1)
            assert require_final(db, "run", "slides", 1) is None


@pytest.mark.parametrize("late_loss", [False, True])
def test_fix2_four_argument_model_context_wrapper_preserves_revocation_and_binding(
    fix2_case, sql_env, late_loss
):
    from fastapi import HTTPException

    case = fix2_case()
    original = case.store.model_context
    fenced = case.store.fenced
    state = dict(expired=False, wrapper_calls=0, source_error=None)

    @contextmanager
    def checked_fence(*args):
        if state["expired"]:
            yield None
        else:
            with fenced(*args) as values:
                yield values

    def expire(identity, lease, spec, attempt):
        state["wrapper_calls"] += 1
        if not late_loss:
            state["expired"] = True
        try:
            return original(identity, lease, spec, attempt)
        except HTTPException as error:
            state["source_error"] = error.detail["code"]
            raise

    case.store.fenced = checked_fence
    case.store.model_context = expire
    if late_loss:
        case.store.hook = lambda store: store.plan.pop("finalDraftRoute")
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(case.stage))
    assert state["wrapper_calls"] == 1
    assert state["source_error"] == ("source_revoked" if not late_loss else None)
    assert not case.requests
    with sql_env.control.connection() as db:
        rows = db.execute("SELECT state,cost_nusd FROM wb_agent_calls").fetchall()
    assert not rows if not late_loss else [tuple(row) for row in rows] == [("not_started", 0)]
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


def test_fix2_true_history_without_preview_snapshot_keeps_original_route(fix2_case):
    case = fix2_case(historical=True)
    case.preview.clear()
    case.store.plan.pop("previewSnapshot")
    case.store.plan.pop("previewSnapshotVersion")
    assert asyncio.run(case.executor(case.stage)).cost_units == 7
    assert json.loads(case.requests[0].content)["model"] == "deepseek-v4.1-flash"


@pytest.mark.parametrize("empty", [False, True])
def test_fix2_late_snapshot_loss_releases_unsent_reservation(fix2_case, sql_env, empty):
    case = fix2_case()

    def lose(store):
        if empty:
            case.preview["snapshot"] = ""
        else:
            case.preview.pop("snapshot")

    case.store.hook = lose
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(case.stage))
    assert not case.requests
    with sql_env.control.connection() as db:
        assert [
            tuple(row)
            for row in db.execute(
                "SELECT state,charged_turn,actual_cost_nusd FROM wb_agent_usage_ledger"
            )
        ] == [("released", 0, 0)]
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


@pytest.mark.parametrize(
    "skill,key",
    [
        ("paper_reading", "causal_chain_reading"),
        ("problem_definition", "route_card_drafting"),
        ("method_design", "minimal_experiment_plan"),
        ("review_diagnosis", "weakness_and_rebuttal_diagnosis"),
    ],
)
@pytest.mark.parametrize("full", [False, True])
@pytest.mark.parametrize("entry", ["direct", "build", "resume"])
def test_fix2_parent_stage_rejects_injected_turn_metadata(
    fix2_case, sql_env, monkeypatch, skill, key, full, entry
):
    from fastapi import HTTPException

    from research_workbench.agent_skills import evidence_packet as packets

    case = fix2_case(skill=skill, key=key)
    original = case.store.fenced

    @contextmanager
    def injected(*args):
        with original(*args) as values:
            cp = json.loads(values[2]["checkpoint_json"])
            info, edge, _ = _fix2_turn_metadata(replace(case.stage.stage, turn="revise"))
            cp["turn"] = (
                info if full else dict(intent="revise", kind=case.stage.stage.requiredOutputKind)
            )
            if full:
                parent_digest = cp.get("requestDigest", "parent-task-digest")
                _fix2_seed_turn(values[0], cp, replace(case.stage.stage, turn="revise"))
                cp["requestDigest"] = parent_digest
            yield values[0], values[1], values[2] | dict(checkpoint_json=json.dumps(cp)), values[3]

    case.store.fenced = injected
    case.store.final_draft_model = ""
    with pytest.raises(HTTPException):
        if entry == "resume":
            _fix2_resume(case, sql_env, monkeypatch)
        else:
            with case.store.fenced() as values:
                if entry == "build":
                    case.real_build(case.store, values[0], values[3], values[2], case.stage.stage)
                else:
                    packets.checkpoint_route(
                        case.store, values[0], values[2], values[3], spec=case.stage.stage
                    )
    assert not case.requests


def _fix3_seed_confirmation(db, store, preview, manifest, spec):
    """Upgrade synthetic source fixtures with a private confirmation map."""
    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    store._unknown = ArtifactStore._unknown

    if not packets.ROUTE_FIELDS.intersection(store.plan):
        return
    store.plan.update(
        previewSnapshot=preview["snapshot"], previewSnapshotVersion=1, scope=manifest.digest
    )
    run_id = _fix2_turn_metadata(spec)[1][0] if spec.turn else "run"
    preview.setdefault("confirmedRuns", {})[run_id] = dict(
        version=1,
        snapshot=preview["snapshot"],
        route=packets.route_identity(store.plan, paper=True),
        scope=manifest.digest,
    )


@pytest.fixture
def fix3_production_case(sql_env, monkeypatch):
    """Production create_run/create/resume/eligibility with synthetic authority.

    All tables below use existing production shapes; no production DDL changes.
    File authorization/leases/indexing are controlled, payment SQL is real.
    """
    from types import MethodType

    from fastapi import HTTPException
    from test_report_packet_budgets import material, paper_spans

    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills import library_preview as library
    from research_workbench.agent_skills import paper_dossier, research_turns, stage_record
    from research_workbench.agent_skills.artifact_store import ArtifactStore
    from research_workbench.agent_storage.research_schema import DDL, V2_DDL
    from research_workbench.research_contracts import CreateSkillRun, ResearchTurnInput

    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", "1")
    with sql_env.kb.transaction(OWNER) as db:
        for name in ("agent_skill_runs", "agent_skill_artifacts", "agent_material_manifests"):
            db.execute(next(s for s in DDL if s.startswith("CREATE TABLE " + name + " (")))
        for s in V2_DDL:
            if s.startswith("ALTER TABLE agent_skill_runs") or s.startswith(
                "CREATE TABLE agent_skill_stage_attempts"
            ):
                db.execute(s)
        db.execute(
            "CREATE TABLE research_stage_record(run_id,stage,attempt,part,artifact_id,record_kind,body_json,readable_until,PRIMARY KEY(run_id,stage,attempt,part))"
        )
        db.execute(
            "CREATE TABLE research_dossier(id,revision,project_id,run_id,key_digest,body_json,readable_until)"
        )
        db.execute(
            "CREATE TABLE research_parent(child_run,parent_run,parent_artifact,parent_revision)"
        )
    spans, issues = paper_spans(1, 2)
    named = {k: v | dict(displayName="Public paper") for k, v in spans.items()}
    monkeypatch.setattr(packets, "index", lambda *args: (spans, issues))
    monkeypatch.setattr(research_turns, "index", lambda *args: (spans, issues))
    monkeypatch.setattr(packets, "named_spans", lambda *args: named)
    projection = ([], list(spans.values()))
    monkeypatch.setattr(library, "_projection", lambda *args: projection)
    monkeypatch.setattr(paper_dossier, "parents", lambda *args: [])
    state = SimpleNamespace(now=1000, requests=[], billing=[], hook=None)
    monkeypatch.setattr(stage_record, "cutoff", lambda *args: 1000 + 90 * 86400)
    monkeypatch.setattr(nature, "extract", lambda raw, *args, **kwargs: (raw, []))
    monkeypatch.setattr(nature, "complete_reading", lambda *args, **kwargs: True)
    monkeypatch.setattr(
        nature,
        "verify",
        lambda stage, raw, materials, **kwargs: (
            raw,
            dict(finish=kwargs["finish"], located=1, codes=[], flagged=0),
        ),
    )

    def setup(model="kimi-k2.5", historical=False):
        store = SimpleNamespace(
            control=sql_env.control, ledger=sql_env.ledger, clock=lambda: state.now
        )
        manifest = SimpleNamespace(
            judgmentRefs=[],
            _judgments=(),
            _judgments_stale=False,
            _judgment_expiries=[],
            id="10000000-1111-4222-8333-444444444444",
            projectId="20000000-1111-4222-8333-444444444444",
            query="Compare latency",
            digest="unchanged-material-scope",
            mode="local_skill",
            materials=[material()],
            receipts=[],
        )
        identity = SimpleNamespace(owner=OWNER, epoch=1, session_hash="controlled-session")
        view = SimpleNamespace(manifest=manifest, projectId=manifest.projectId)

        def row(db, rid):
            value = db.execute("SELECT * FROM agent_skill_runs WHERE run_id=?", (rid,)).fetchone()
            if value is None:
                raise HTTPException(404)
            return value

        @contextmanager
        def access(actor, rid, **kwargs):
            with sql_env.control.transaction() as control, sql_env.kb.transaction(OWNER) as db:
                yield db, control, row(db, rid), manifest

        @contextmanager
        def fenced(actor, lease):
            with access(actor, lease.run_id) as values:
                yield values

        @contextmanager
        def writer_transaction(**kwargs):
            with sql_env.control.transaction() as control, sql_env.kb.transaction(OWNER) as db:
                yield SimpleNamespace(db=db, control=control)

        store.access, store.fenced, store.writer_transaction = access, fenced, writer_transaction
        store._session_project = lambda *args: None
        store._request_key_used = lambda *args: False
        store._check_confirmation_key = lambda *args, **kwargs: None
        store._quota = lambda *args, **kwargs: None
        store._dependencies = lambda *args: None
        store._attempt = lambda *args: None
        store._record_excerpts = lambda *args: None
        store._unknown = lambda *args: False
        store.run_row = row
        store._run_view = lambda db, r, m: SimpleNamespace(**dict(r))
        store.verify_manifest_before_consume = lambda *args, **kwargs: view
        store.model_call_key = ArtifactStore.model_call_key
        store.model_context = MethodType(ArtifactStore.model_context, store)
        store.record_model_billing = lambda *args, **kwargs: state.billing.append(kwargs)

        def admit(*args):
            if state.hook:
                state.hook()
            return ArtifactStore.admit_model_request(store, *args)

        store.admit_model_request = admit

        async def dispatch(request):
            state.requests.append(request)
            await request.extensions["trace"]("connection.connect_tcp.started", {})
            return go_response("Controlled authorized local response")

        executor = nature.NatureSkillExecutor(
            store,
            AnswerLLMConfig(api_key="synthetic-only"),
            final_draft_model=model,
            client_factory=lambda c: OpenAICompatibleAnswerLLMClient(
                c, transport=httpx.MockTransport(dispatch)
            ),
        )
        preview = (
            {}
            if historical
            else packets.route_record(packets.current_final_draft_route(store))
            | dict(ranges={}, estimatedMaxCalls=100, expiresAt=1100)
        )
        if not historical:
            preview["snapshot"] = library.digest(
                (*projection, {k: preview[k] for k in packets.ROUTE_FIELDS})
            )
        manifest_row = dict(
            study_id=manifest.projectId,
            session_id="session",
            digest=manifest.digest,
            revision=1,
            state="confirmed",
            body_json=json.dumps(dict(_preview=preview)),
        )
        with sql_env.kb.transaction(OWNER) as db:
            db.execute(
                "INSERT INTO agent_material_manifests VALUES(?,?,?,1,?,1,?,'confirmed',1000)",
                (
                    manifest.id,
                    manifest.projectId,
                    "session",
                    manifest.digest,
                    manifest_row["body_json"],
                ),
            )

        def read_manifest(db, *args):
            persisted = json.loads(
                db.execute(
                    "SELECT body_json FROM agent_material_manifests WHERE manifest_id=?",
                    (manifest.id,),
                ).fetchone()[0]
            ).get("_preview", {})
            metadata = preview | (
                {"confirmedRuns": persisted["confirmedRuns"]}
                if "confirmedRuns" in persisted
                else {}
            )
            return manifest_row | dict(body_json=json.dumps(dict(_preview=metadata)))

        store._row = read_manifest
        parent, _ = ArtifactStore.create_run(
            store,
            identity,
            "session",
            CreateSkillRun(
                skillKey="paper_reading",
                workflowVersion="research-v2",
                manifestId=manifest.id,
                requestKey="parent-request",
            ),
        )
        rid = parent.run_id
        with sql_env.kb.transaction(OWNER) as db:
            db.execute("UPDATE agent_skill_runs SET state='completed' WHERE run_id=?", (rid,))
            ready = []
            draft = "30000000-1111-4222-8333-444444444444"
            for n in range(3):
                aid = (
                    draft
                    if n == 0
                    else (
                        "40000000-1111-4222-8333-444444444444"
                        if n == 1
                        else "50000000-1111-4222-8333-444444444444"
                    )
                )
                status = "partial" if n == 0 else "ready"
                art = dict(
                    id=aid,
                    runId=rid,
                    revision=n + 1,
                    schemaVersion=1,
                    kind="reading_note",
                    markdown="Controlled paragraph with authorized evidence.",
                    evidenceIds=[],
                    judgmentIds=[],
                    state=status,
                    readLimitations=[],
                    retentionClass="source_excerpt",
                    readableUntil=None,
                )
                db.execute(
                    "INSERT INTO agent_skill_artifacts VALUES(?,?,?,?,?,'source_excerpt',?,?)",
                    (aid, rid, n + 1, "reading_note", json.dumps(art), 1000 + 90 * 86400, status),
                )
                data = dict(sent=list(spans), claims=[])
                db.execute(
                    "INSERT INTO research_dossier VALUES(?,?,?,?,?,?,?)",
                    (
                        aid,
                        n + 1,
                        manifest.projectId,
                        rid,
                        "controlled",
                        json.dumps(data),
                        1000 + 90 * 86400,
                    ),
                )
                cursor = packets.packet(
                    rid, "causal_chain_reading", n, "controlled-plan", list(spans.values())
                )
                db.execute(
                    "INSERT INTO research_stage_record VALUES(?, 'causal_chain_reading',?,-2,?,'call_cursor',?,?)",
                    (rid, n + 1, aid, json.dumps(cursor), 1000 + 90 * 86400),
                )
                if n:
                    ready.append((aid, n + 1))

        def create_turn(intent="revise"):
            aid, rev = ready[0]
            body = ResearchTurnInput(
                ref=dict(runId=rid, artifactId=aid, revision=rev, blockId="b1"),
                query="Clarify this paragraph",
                requestKey="child-" + intent,
                expectedRevision=rev,
                intent=intent,
            )
            child, _ = research_turns.create(store, identity, "session", body)
            return child

        def stage_for(target, turn=False):
            with sql_env.kb.transaction(OWNER) as db:
                r = row(db, target)
                cp = json.loads(r["checkpoint_json"])
                spec = WORKFLOWS["paper_reading"][-1 if turn else 1]
                if turn:
                    spec = replace(
                        spec, turn=cp["turn"]["intent"], requiredOutputKind=cp["turn"]["kind"]
                    )
                lease = SimpleNamespace(run_id=target, epoch=1)
                materials = packets.build(store, db, manifest, r, spec)[0]
                key = store.model_call_key(OWNER, target, "research-v2", spec.stageKey, 1)
                db.execute(
                    "INSERT OR IGNORE INTO agent_turns VALUES(?,'completed','session')",
                    ("nature-skill:" + key,),
                )
            return StageInput(
                target,
                "research-v2",
                spec,
                1,
                "query",
                tuple(materials),
                (),
                skillKey="paper_reading",
                identity=identity,
                lease=lease,
                deadline=time.monotonic() + 10,
            )

        return SimpleNamespace(
            store=store,
            identity=identity,
            manifest=manifest,
            preview=preview,
            projection=projection,
            parent=rid,
            draft=(draft, 1),
            ready=ready,
            create_turn=create_turn,
            stage_for=stage_for,
            state=state,
            executor=executor,
        )

    return setup


@pytest.mark.parametrize("target", ["partial", "other-ready", "fake-turn"])
def test_fix3_production_turn_resume_preserves_draft_priority(
    fix3_production_case, sql_env, target
):
    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case()
    child = case.create_turn()
    with sql_env.kb.transaction(OWNER) as db:
        before = dict(case.store.run_row(db, child))
        cp = json.loads(before["checkpoint_json"])
        aid, rev = case.draft if target == "partial" else case.ready[1]
        cp["turn"]["ref"].update(artifactId=aid, revision=rev)
        cp["parents"] = [[case.parent, aid, rev]]
        db.execute(
            "UPDATE research_parent SET parent_artifact=?,parent_revision=? WHERE child_run=?",
            (aid, rev, child),
        )
        if target == "fake-turn":
            cp["turn"] = {"intent": "revise", "kind": "reading_note", "ref": cp["turn"]["ref"]}
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?", (json.dumps(cp), child)
        )
    budget = sql_env.wallet.summary()
    with pytest.raises(HTTPException) as error:
        ArtifactStore.resume_run(
            case.store,
            case.identity,
            child,
            SimpleNamespace(requestKey="resume-tampered", expectedRevision=before["revision"]),
        )
    assert error.value.status_code == 409
    assert error.value.detail["code"] == (
        "draft_not_accepted" if target == "partial" else "model_route_conflict"
    )
    with sql_env.kb.connection(OWNER) as db:
        after = dict(case.store.run_row(db, child))
    assert (after["state"], after["revision"], after["lease_token"], after["lease_until"]) == (
        before["state"],
        before["revision"],
        None,
        None,
    )
    assert not case.state.requests and sql_env.wallet.summary() == budget
    if target == "partial":
        with pytest.raises(HTTPException) as planning:
            ArtifactStore.paper_plan(
                case.store, case.identity, SimpleNamespace(run_id=child), WORKFLOWS["paper_reading"]
            )
        assert planning.value.detail["code"] == "draft_not_accepted"


@pytest.mark.parametrize("historical", [False, True])
@pytest.mark.parametrize("intent", ["ask", "challenge", "revise", "append_ablation"])
def test_fix3_eight_production_created_turns_keep_ordinary_route(
    fix3_production_case, sql_env, historical, intent
):
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case(historical=historical)
    child = case.create_turn(intent)
    case.store.final_draft_model = ""
    case.state.now += 10 * 86400
    with sql_env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_skill_runs SET state='partial' WHERE run_id=?", (child,))
    view, queued = ArtifactStore.resume_run(
        case.store,
        case.identity,
        child,
        SimpleNamespace(requestKey="resume-child", expectedRevision=1),
    )
    assert queued and view.state == "queued"
    planned = ArtifactStore.paper_plan(
        case.store, case.identity, SimpleNamespace(run_id=child), WORKFLOWS["paper_reading"]
    )
    assert len(planned) == 1 and planned[0].turn == intent
    stage = case.stage_for(child, turn=True)
    assert asyncio.run(case.executor(stage)).cost_units == 7
    assert len(case.state.requests) == 1
    assert json.loads(case.state.requests[0].content)["model"] == "deepseek-v4.1-flash"


def _fix3_corrupt_confirmation(case, db, mode):
    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills import library_preview as library

    row = case.store.run_row(db, case.parent)
    cp = json.loads(row["checkpoint_json"])
    cp["paper"].pop("previewSnapshot")
    cp["paper"].pop("previewSnapshotVersion")
    if mode == "before-newnull":
        case.store.final_draft_model = "kimi-k2.5"
        record = packets.route_record(packets.current_final_draft_route(case.store))
        cp["paper"].update(record)
        case.preview.update(record)
        case.preview["snapshot"] = library.digest(
            (*case.projection, {k: case.preview[k] for k in packets.ROUTE_FIELDS})
        )
    elif mode == "before-downgrade":
        for item in (cp["paper"], case.preview):
            for key in packets.ROUTE_FIELDS:
                item.pop(key)
        case.preview["snapshot"] = library.digest(case.projection)
    db.execute(
        "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?",
        (json.dumps(cp), case.parent),
    )


@pytest.mark.parametrize("mode", ["before-pairdeleted", "before-newnull", "before-downgrade"])
@pytest.mark.parametrize("entry", ["resume", "build", "context", "execute"])
def test_fix3_independent_confirmation_rejects_pair_loss_and_downgrade(
    fix3_production_case, sql_env, mode, entry
):
    from fastapi import HTTPException

    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case(model="" if mode == "before-newnull" else "kimi-k2.5")
    stage = case.stage_for(case.parent)
    with sql_env.kb.transaction(OWNER) as db:
        record = packets.metadata(case.store, db, case.manifest)["confirmedRuns"][case.parent]
        _, selection = packets.checkpoint_route(
            case.store, db, case.store.run_row(db, case.parent), case.manifest, spec=stage.stage
        )
        _fix3_corrupt_confirmation(case, db, mode)
        db.execute("UPDATE agent_skill_runs SET state='partial' WHERE run_id=?", (case.parent,))
    if entry == "execute":
        with pytest.raises(StageExecutionError):
            asyncio.run(case.executor(stage))
    else:
        with pytest.raises(HTTPException) as error:
            if entry == "resume":
                ArtifactStore.resume_run(
                    case.store,
                    case.identity,
                    case.parent,
                    SimpleNamespace(requestKey="resume-bad", expectedRevision=1),
                )
            elif entry == "build":
                with sql_env.kb.connection(OWNER) as db:
                    packets.build(
                        case.store,
                        db,
                        case.manifest,
                        case.store.run_row(db, case.parent),
                        stage.stage,
                    )
            else:
                with packets.selected_route_context(stage, selection):
                    case.store.model_context(case.identity, stage.lease, stage.stage, 1)
        assert error.value.status_code == 409
    with sql_env.kb.connection(OWNER) as db:
        assert (
            packets.metadata(case.store, db, case.manifest)["confirmedRuns"][case.parent] == record
        )
        assert case.store.run_row(db, case.parent)["state"] == "partial"
    with sql_env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_calls").fetchone()
        assert not db.execute("SELECT 1 FROM wb_agent_usage_ledger").fetchone()
    assert not case.state.requests and sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


def test_fix3_late_pair_loss_before_real_admit_releases_all_reservations(
    fix3_production_case, sql_env
):
    case = fix3_production_case()
    stage = case.stage_for(case.parent)

    def corrupt():
        with sql_env.kb.transaction(OWNER) as db:
            _fix3_corrupt_confirmation(case, db, "late-pairdeleted")

    case.state.hook = corrupt
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(stage))
    with sql_env.control.connection() as db:
        assert [tuple(r) for r in db.execute("SELECT state,cost_nusd FROM wb_agent_calls")] == [
            ("not_started", 0)
        ]
        assert [
            tuple(r)
            for r in db.execute(
                "SELECT state,charged_turn,actual_cost_nusd FROM wb_agent_usage_ledger"
            )
        ] == [("released", 0, 0)]
    assert not case.state.requests and sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


@pytest.mark.parametrize("historical", [False, True])
def test_fix3_root_resume_after_ten_days_and_genuine_history(
    fix3_production_case, sql_env, historical
):
    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case(historical=historical)
    case.state.now += 10 * 86400
    with sql_env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_skill_runs SET state='partial' WHERE run_id=?", (case.parent,))
        count = int(
            case.parent in packets.metadata(case.store, db, case.manifest).get("confirmedRuns", {})
        )
    assert count == (0 if historical else 1)
    view, queued = ArtifactStore.resume_run(
        case.store,
        case.identity,
        case.parent,
        SimpleNamespace(requestKey="resume-valid", expectedRevision=1),
    )
    assert queued and view.state == "queued"
    assert asyncio.run(case.executor(case.stage_for(case.parent))).cost_units == 7
    assert json.loads(case.state.requests[0].content)["model"] == (
        "deepseek-v4.1-flash" if historical else "kimi-k2.5"
    )


def _fix4_seed_parent(db, store, manifest, spec):
    """Supply the actual parent rows now checked by the confirmation traversal."""
    from research_workbench.agent_skills import evidence_packet as packets

    info, edge, _ = _fix2_turn_metadata(spec)
    db.execute(
        "CREATE TABLE IF NOT EXISTS agent_skill_runs(run_id PRIMARY KEY,state,revision,checkpoint_json,updated_at,session_id,study_id,manifest_id,skill_key,workflow_version)"
    )
    for column in ("session_id", "study_id", "manifest_id", "skill_key", "workflow_version"):
        if column not in {r[1] for r in db.execute("PRAGMA table_info(agent_skill_runs)")}:
            db.execute(f"ALTER TABLE agent_skill_runs ADD COLUMN {column}")
    skill = next(k for k, stages in WORKFLOWS.items() if stages[-1].stageKey == spec.stageKey)
    store.plan.setdefault("scope", manifest.digest)
    cp = dict(
        paper=store.plan,
        completedStages=[],
        nextStage=None,
        requestDigest=packets.digest(
            dict(
                skillKey=skill,
                workflowVersion="research-v2",
                manifestId=manifest.id,
                sessionId="session",
            )
        ),
    )
    db.execute(
        "INSERT OR REPLACE INTO agent_skill_runs VALUES(?,'completed',1,?,0,'session',?,?,?,'research-v2')",
        (edge[0], json.dumps(cp), manifest.projectId, manifest.id, skill),
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS agent_skill_artifacts(run_id,artifact_id,revision,kind,state,body_json,readable_until)"
    )
    db.execute(
        "CREATE TABLE IF NOT EXISTS research_dossier(run_id,id,revision,body_json,project_id,readable_until)"
    )
    for table, column in (
        ("agent_skill_artifacts", "readable_until"),
        ("research_dossier", "project_id"),
        ("research_dossier", "readable_until"),
    ):
        if column not in {r[1] for r in db.execute(f"PRAGMA table_info({table})")}:
            db.execute(f"ALTER TABLE {table} ADD COLUMN {column}")
    db.execute("DELETE FROM agent_skill_artifacts WHERE run_id=?", (edge[0],))
    artifact = dict(runId=edge[0], id=edge[1], revision=edge[2], kind=info["kind"], state="ready")
    db.execute(
        "INSERT INTO agent_skill_artifacts VALUES(?,?,?,?,'ready',?,?)",
        (*edge, info["kind"], json.dumps(artifact), 10**12),
    )
    db.execute("DELETE FROM research_dossier WHERE run_id=?", (edge[0],))
    db.execute(
        "INSERT INTO research_dossier VALUES(?,?,?,'{}',?,?)", (*edge, manifest.projectId, 10**12)
    )
    role = WORKFLOWS[skill][
        1
        if skill == "paper_reading"
        and info["kind"] == "reading_note"
        and "requestBytes" in store.plan
        else -1
    ]
    db.execute("DELETE FROM research_stage_record WHERE run_id=? AND part=-2", (edge[0],))
    db.execute(
        "INSERT INTO research_stage_record VALUES(?,?,1,-2,?,'call_cursor','{}',?)",
        (edge[0], role.stageKey, edge[1], 10**12),
    )


def _fix4_runtime(case, sql_env):
    from types import MethodType

    from research_workbench.agent_skills.artifact_store import ArtifactStore
    from research_workbench.agent_storage.research_schema import DDL, V2_DDL

    case.manifest.ownerId = OWNER
    case.store.kb = sql_env.kb
    case.store._verify_dependencies = lambda *args: None
    case.store._unknown = ArtifactStore._unknown
    case.store._terminal = MethodType(ArtifactStore._terminal, case.store)
    case.store._visible_next_stage = MethodType(ArtifactStore._visible_next_stage, case.store)
    with sql_env.kb.transaction(OWNER) as db:
        db.execute(next(s for s in V2_DDL if s.startswith("CREATE TABLE agent_skill_run_events")))
        db.execute(next(s for s in DDL if s.startswith("CREATE TABLE agent_research_dependencies")))
        db.execute("CREATE TABLE kb_sources(source_key,readable_until)")
        for row in db.execute("SELECT rowid,body_json FROM research_dossier").fetchall():
            body = json.loads(row[1]) | dict(cited=[], locations={})
            db.execute(
                "UPDATE research_dossier SET body_json=? WHERE rowid=?", (json.dumps(body), row[0])
            )


def _fix4_turn(case, ref, intent, key):
    from research_workbench.agent_skills import research_turns
    from research_workbench.research_contracts import ResearchTurnInput

    body = ResearchTurnInput(
        ref=ref | dict(blockId="b1"),
        intent=intent,
        query="Clarify this paragraph",
        expectedRevision=ref["revision"],
        requestKey=key,
    )
    return research_turns.create(case.store, case.identity, "session", body)[0]


def _fix4_complete(case, sql_env, rid):
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    with sql_env.kb.transaction(OWNER) as db:
        row = case.store.run_row(db, rid)
        revision = row["revision"]
    view, queued = ArtifactStore.resume_run(
        case.store,
        case.identity,
        rid,
        SimpleNamespace(requestKey="resume-" + rid, expectedRevision=revision),
    )
    assert queued and view.state == "queued"
    lease = SimpleNamespace(run_id=rid, token="controlled-lease", epoch=1)
    specs = ArtifactStore.paper_plan(case.store, case.identity, lease, WORKFLOWS["paper_reading"])
    assert len(specs) == 1 and specs[0].turn
    stage = replace(case.stage_for(rid, turn=True), lease=lease)
    with sql_env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE agent_skill_runs SET state='running',lease_token=?,lease_epoch=1 WHERE run_id=?",
            (lease.token, rid),
        )
        db.execute(
            "INSERT INTO agent_skill_stage_attempts VALUES(?,'research-v2',?,1,1,'running','reserved',0,1000,NULL)",
            (rid, stage.stage.stageKey),
        )
    result = asyncio.run(case.executor(stage))
    assert result.cost_units == 7
    diagnostic = result.verification | dict(stage=stage.stage.stageKey, attempt=1)
    assert ArtifactStore.finish_stage(
        case.store,
        case.identity,
        lease,
        stage.stage,
        1,
        replace(result, verification=diagnostic),
        None,
    )
    with sql_env.kb.connection(OWNER) as db:
        assert case.store.run_row(db, rid)["state"] == "completed"
        artifact = db.execute(
            "SELECT * FROM agent_skill_artifacts WHERE run_id=? ORDER BY revision DESC LIMIT 1",
            (rid,),
        ).fetchone()
        assert artifact["state"] == "ready" and json.loads(artifact["body_json"])["markdown"]
    turn = "nature-skill:" + case.store.model_call_key(
        OWNER, rid, "research-v2", stage.stage.stageKey, 1
    )
    with sql_env.control.connection() as db:
        assert [
            tuple(r)
            for r in db.execute(
                "SELECT model_id,canonical_id,price_version,state FROM wb_agent_calls WHERE turn_id=?",
                (turn,),
            )
        ] == [
            (
                "deepseek-v4.1-flash",
                "opencode/deepseek-v4.1-flash",
                "opencode-go-list-cost-v1",
                "completed",
            )
        ]
        assert [
            tuple(r)
            for r in db.execute(
                "SELECT charged_turn,actual_cost_nusd,state FROM wb_agent_usage_ledger WHERE turn_id=?",
                (turn,),
            )
        ] == [(1, 7, "settled")]
    return dict(runId=rid, artifactId=artifact["artifact_id"], revision=artifact["revision"])


def _fix4_accept(case, sql_env, ref, key):
    from research_workbench.agent_skills import research_turns
    from research_workbench.research_contracts import ResumeSkillRun

    rid = _fix4_turn(case, ref, "revise", "revise-" + key)
    _fix4_complete(case, sql_env, rid)
    return research_turns.accept(
        case.store,
        case.identity,
        rid,
        ResumeSkillRun(requestKey="accept-" + key, expectedRevision=ref["revision"]),
    )


def _fix4_root_ref(case):
    aid, revision = case.ready[0]
    return dict(runId=case.parent, artifactId=aid, revision=revision)


@pytest.mark.parametrize("model", ["", "kimi-k2.5"])
@pytest.mark.parametrize("intent", ["ask", "challenge", "revise", "append_ablation"])
def test_fix4_accepted_revision_follow_uses_own_flash_run(
    fix3_production_case, sql_env, model, intent
):
    case = fix3_production_case(model=model)
    _fix4_runtime(case, sql_env)
    accepted = _fix4_accept(case, sql_env, _fix4_root_ref(case), "first")
    case.store.final_draft_model = ""
    rid = _fix4_turn(case, accepted, intent, "follow-" + intent)
    result = _fix4_complete(case, sql_env, rid)
    assert result["runId"] == rid and result["artifactId"] != accepted["artifactId"]
    assert len(case.state.requests) == 2


@pytest.mark.parametrize("historical", [False, True])
def test_fix4_two_acceptances_then_challenge_resume_and_revoke(
    fix3_production_case, sql_env, historical
):
    from research_workbench.agent_skills.run_revocation import revoke_runs

    case = fix3_production_case(historical=historical)
    _fix4_runtime(case, sql_env)
    first = _fix4_accept(case, sql_env, _fix4_root_ref(case), "one")
    second = _fix4_accept(case, sql_env, first, "two")
    case.store.final_draft_model = ""
    case.state.now += 10 * 86400
    rid = _fix4_turn(case, second, "challenge", "third")
    with sql_env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_skill_runs SET state='partial' WHERE run_id=?", (rid,))
    assert _fix4_complete(case, sql_env, rid)["runId"] == rid
    assert len(case.state.requests) == 3
    with sql_env.kb.transaction(OWNER) as db:
        revoke_runs(db, [case.parent], reason="source_deleted", now=case.state.now)
        for table in (
            "research_dossier",
            "research_parent",
            "research_stage_record",
            "agent_skill_artifacts",
        ):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()
        body = json.loads(
            db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
        )
        assert "confirmedRuns" not in body["_preview"]
        assert all(r[0] == "revoked" for r in db.execute("SELECT state FROM agent_skill_runs"))
    with sql_env.control.connection() as db:
        assert db.execute(
            "SELECT SUM(actual_cost_nusd),SUM(charged_turn) FROM wb_agent_usage_ledger"
        ).fetchone()[:] == (21, 3)


def test_fix4_unknown_debt_precedes_unaccepted_parent(fix3_production_case, sql_env):
    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case()
    rid = case.create_turn()
    case.store._unknown = ArtifactStore._unknown
    with sql_env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_skill_runs SET state='failed' WHERE run_id=?", (rid,))
        db.execute(
            "UPDATE agent_skill_artifacts SET state='partial',body_json=json_set(body_json,'$.state','partial') WHERE artifact_id=?",
            (case.ready[0][0],),
        )
        db.execute(
            "INSERT INTO agent_skill_stage_attempts VALUES(?,'research-v2','ppt_outline_synthesis',1,1,'failed','unknown_pending',0,1000,1000)",
            (rid,),
        )
        before = tuple(case.store.run_row(db, rid))
    with pytest.raises(HTTPException) as error:
        ArtifactStore.resume_run(
            case.store,
            case.identity,
            rid,
            SimpleNamespace(requestKey="retry-debt", expectedRevision=1),
        )
    assert (
        error.value.status_code == 409
        and error.value.detail["code"] == "billing_reconciliation_required"
    )
    with sql_env.kb.connection(OWNER) as db:
        assert tuple(case.store.run_row(db, rid)) == before
        assert (
            db.execute(
                "SELECT billing_state FROM agent_skill_stage_attempts WHERE run_id=?", (rid,)
            ).fetchone()[0]
            == "unknown_pending"
        )
    assert not case.state.requests and not case.state.billing
    with sql_env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_calls").fetchone()
        assert not db.execute("SELECT 1 FROM wb_agent_usage_ledger").fetchone()


def _fix4_change_binding(case, db, value, *, remove=False):
    row = db.execute(
        "SELECT body_json FROM agent_material_manifests WHERE manifest_id=?", (case.manifest.id,)
    ).fetchone()
    body = json.loads(row[0])
    if remove:
        body["_preview"]["confirmedRuns"].pop(case.parent)
    else:
        body["_preview"]["confirmedRuns"][case.parent] = value
    db.execute(
        "UPDATE agent_material_manifests SET body_json=? WHERE manifest_id=?",
        (json.dumps(body), case.manifest.id),
    )


@pytest.mark.parametrize("late", [False, True])
@pytest.mark.parametrize(
    "damage",
    [
        "invalid-json",
        "truncated",
        "array",
        "bool-version",
        "bad-snapshot",
        "empty",
        "null",
        "string",
        "scope-number",
    ],
)
def test_fix4_all_eighteen_binding_corruptions_refuse_and_release(
    fix3_production_case, sql_env, damage, late
):
    from research_workbench.agent_skills import evidence_packet as packets

    case = fix3_production_case()
    stage = case.stage_for(case.parent)
    with sql_env.kb.connection(OWNER) as db:
        original = packets.metadata(case.store, db, case.manifest)["confirmedRuns"][case.parent]
    value = {
        "invalid-json": "not-json",
        "truncated": "{",
        "array": [],
        "bool-version": original | dict(version=True),
        "bad-snapshot": original | dict(snapshot="bad"),
        "empty": {},
        "null": None,
        "string": "binding",
        "scope-number": original | dict(scope=1),
    }[damage]

    def corrupt():
        with sql_env.kb.transaction(OWNER) as db:
            _fix4_change_binding(case, db, value)

    if late:
        case.state.hook = corrupt
    else:
        corrupt()
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(stage))
    assert not case.state.requests
    with sql_env.control.connection() as db:
        assert not db.execute(
            "SELECT 1 FROM wb_agent_calls WHERE state!='not_started' OR cost_nusd!=0"
        ).fetchone()
        assert not db.execute(
            "SELECT 1 FROM wb_agent_usage_ledger WHERE state!='released' OR charged_turn!=0 OR actual_cost_nusd!=0"
        ).fetchone()
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


@pytest.mark.parametrize("model", ["", "kimi-k2.5"])
def test_fix4_offline_leaves_no_negative_or_confirmation_stage_rows(
    fix3_production_case, sql_env, model
):
    from types import MethodType

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case(model=model)
    case.store.kb = sql_env.kb
    with sql_env.kb.transaction(OWNER) as db:
        db.execute("DELETE FROM research_stage_record")
    stage = case.stage_for(case.parent)
    calls = []

    async def offline(request):
        calls.append(request)
        await request.extensions["trace"]("connection.connect_tcp.started", {})
        raise httpx.ConnectError("offline") from ConnectionRefusedError(
            errno.ECONNREFUSED, "refused"
        )

    case.executor.client_factory = lambda config: OpenAICompatibleAnswerLLMClient(
        config, transport=httpx.MockTransport(offline)
    )
    case.store.record_model_billing = MethodType(ArtifactStore.record_model_billing, case.store)
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(stage))
    assert calls
    with sql_env.kb.connection(OWNER) as db:
        assert not db.execute("SELECT 1 FROM research_stage_record WHERE part<0").fetchone()
        assert not db.execute(
            "SELECT 1 FROM research_stage_record WHERE stage='__nature_confirmation_v1__'"
        ).fetchone()
    with sql_env.control.connection() as db:
        assert [
            tuple(r)
            for r in db.execute(
                "SELECT state,charged_turn,actual_cost_nusd FROM wb_agent_usage_ledger"
            )
        ] == [("released", 0, 0)]
        assert not db.execute("SELECT 1 FROM wb_agent_calls WHERE cost_nusd!=0").fetchone()
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


def test_fix4_four_skills_add_no_stage_rows_and_cleanup_only_own_binding(
    fix3_production_case, sql_env
):
    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills.artifact_store import ArtifactStore
    from research_workbench.agent_skills.run_revocation import revoke_runs
    from research_workbench.research_contracts import CreateSkillRun

    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    ids = [case.parent]
    with sql_env.kb.connection(OWNER) as db:
        before = db.execute("SELECT COUNT(*) FROM research_stage_record").fetchone()[0]
        original_binding = packets.metadata(case.store, db, case.manifest)["confirmedRuns"][
            case.parent
        ]
    for skill in list(WORKFLOWS)[1:]:
        body = CreateSkillRun(
            skillKey=skill,
            workflowVersion="research-v2",
            manifestId=case.manifest.id,
            requestKey="four-" + skill,
        )
        run, created = ArtifactStore.create_run(case.store, case.identity, "session", body)
        assert created
        ids.append(run.run_id)
        replay, again = ArtifactStore.create_run(case.store, case.identity, "session", body)
        assert not again and replay.run_id == run.run_id
    assert len(ids) == 4
    with sql_env.kb.transaction(OWNER) as db:
        assert db.execute("SELECT COUNT(*) FROM research_stage_record").fetchone()[0] == before
        assert not db.execute(
            "SELECT 1 FROM research_stage_record WHERE stage='__nature_confirmation_v1__'"
        ).fetchone()
        saved = packets.metadata(case.store, db, case.manifest)["confirmedRuns"]
        assert set(saved) == set(ids) and saved[case.parent] == original_binding
        public = ArtifactStore._run_view(
            case.store, db, case.store.run_row(db, case.parent), case.manifest
        ).model_dump_json()
        assert "confirmedRuns" not in public and "previewSnapshot" not in public
        packets.save_confirmation_binding(
            db,
            case.parent,
            json.loads(case.store.run_row(db, case.parent)["checkpoint_json"])["paper"],
            10**12,
        )
        assert packets.metadata(case.store, db, case.manifest)["confirmedRuns"] == saved
        body = json.loads(
            db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
        )
        body["_confirmation"] = dict(requestKey="original-confirmation-key")
        db.execute("UPDATE agent_material_manifests SET body_json=?", (json.dumps(body),))
        revoke_runs(db, [ids[0]], reason="source_deleted", now=1000)
        remaining = packets.metadata(case.store, db, case.manifest)["confirmedRuns"]
        assert set(remaining) == set(ids[1:])
        revoke_runs(db, ids, reason="source_deleted", now=1000)
        clean = json.loads(
            db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
        )
        assert "confirmedRuns" not in clean["_preview"]
        assert clean["_confirmation"] == body["_confirmation"]
        for table in (
            "research_dossier",
            "research_parent",
            "research_stage_record",
            "agent_skill_artifacts",
        ):
            assert not db.execute(f"SELECT 1 FROM {table}").fetchone()


@pytest.mark.parametrize("preview", [None, [], "invalid", {"revoked": True}, {}])
def test_fix4_binding_erasure_is_idempotent_for_empty_or_revoked_preview(
    fix3_production_case, sql_env, preview
):
    from research_workbench.agent_skills.evidence_packet import erase_confirmation_binding

    case = fix3_production_case()
    with sql_env.kb.transaction(OWNER) as db:
        body = dict(_confirmation=dict(requestKey="preserve"))
        if preview is not None:
            body["_preview"] = preview
        db.execute("UPDATE agent_material_manifests SET body_json=?", (json.dumps(body),))
        row = case.store.run_row(db, case.parent)
        erase_confirmation_binding(db, row)
        erase_confirmation_binding(db, row)
        assert (
            json.loads(db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0])
            == body
        )


@pytest.mark.parametrize(
    "damage",
    [
        "cycle",
        "depth",
        "missing-parent",
        "partial-intermediate",
        "cross-session",
        "cross-scope",
        "missing-edge",
        "binding-missing",
        "binding-corrupt",
    ],
)
def test_fix4_corrupt_accepted_parent_chain_refuses_all_entries(
    fix3_production_case, sql_env, monkeypatch, damage
):
    from fastapi import HTTPException

    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    first = _fix4_accept(case, sql_env, _fix4_root_ref(case), "one")
    second = _fix4_accept(case, sql_env, first, "two")
    rid = _fix4_turn(case, second, "challenge", "target")
    stage = case.stage_for(rid, turn=True)
    with sql_env.kb.transaction(OWNER) as db:
        row = case.store.run_row(db, rid)
        _, selection = packets.checkpoint_route(
            case.store, db, row, case.manifest, spec=stage.stage
        )
        if damage == "depth":
            monkeypatch.setattr(packets, "MAX_CONFIRMATION_PARENTS", 1)
        elif damage == "cycle":
            db.execute(
                "UPDATE research_parent SET parent_run=? WHERE child_run=?", (rid, first["runId"])
            )
        elif damage == "missing-parent":
            db.execute("DELETE FROM agent_skill_runs WHERE run_id=?", (first["runId"],))
        elif damage == "partial-intermediate":
            db.execute(
                "UPDATE agent_skill_artifacts SET state='partial',body_json=json_set(body_json,'$.state','partial') WHERE artifact_id=?",
                (first["artifactId"],),
            )
        elif damage == "cross-session":
            db.execute(
                "UPDATE agent_skill_runs SET session_id='foreign' WHERE run_id=?", (first["runId"],)
            )
        elif damage == "cross-scope":
            db.execute(
                "UPDATE agent_skill_runs SET manifest_id='foreign' WHERE run_id=?",
                (first["runId"],),
            )
        elif damage == "missing-edge":
            db.execute("DELETE FROM research_parent WHERE child_run=?", (second["runId"],))
        else:
            _fix4_change_binding(case, db, {}, remove=damage == "binding-missing")
        before = tuple(case.store.run_row(db, rid))
    with pytest.raises(HTTPException) as error:
        ArtifactStore.resume_run(
            case.store,
            case.identity,
            rid,
            SimpleNamespace(requestKey="bad-chain", expectedRevision=1),
        )
    assert error.value.status_code == 409 and error.value.detail["code"] == "model_route_conflict"
    with pytest.raises(HTTPException):
        ArtifactStore.paper_plan(case.store, case.identity, stage.lease, WORKFLOWS["paper_reading"])
    with pytest.raises(HTTPException):
        with sql_env.kb.connection(OWNER) as db:
            packets.build(case.store, db, case.manifest, case.store.run_row(db, rid), stage.stage)
    with pytest.raises(HTTPException):
        with packets.selected_route_context(stage, selection):
            case.store.model_context(case.identity, stage.lease, stage.stage, 1)
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(stage))
    assert len(case.state.requests) == 2
    with sql_env.kb.connection(OWNER) as db:
        assert tuple(case.store.run_row(db, rid)) == before
    turn = "nature-skill:" + case.store.model_call_key(
        OWNER, rid, "research-v2", stage.stage.stageKey, 1
    )
    with sql_env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_calls WHERE turn_id=?", (turn,)).fetchone()
        assert not db.execute(
            "SELECT 1 FROM wb_agent_usage_ledger WHERE turn_id=?", (turn,)
        ).fetchone()


@pytest.mark.parametrize("damage", ["partial-parent", "root-binding"])
def test_fix4_late_parent_chain_loss_at_real_admit_releases_target(
    fix3_production_case, sql_env, damage
):
    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    accepted = _fix4_accept(case, sql_env, _fix4_root_ref(case), "parent")
    rid = _fix4_turn(case, accepted, "challenge", "late-target")
    stage = case.stage_for(rid, turn=True)

    def corrupt():
        with sql_env.kb.transaction(OWNER) as db:
            if damage == "partial-parent":
                db.execute(
                    "UPDATE agent_skill_artifacts SET state='partial',body_json=json_set(body_json,'$.state','partial') WHERE artifact_id=?",
                    (accepted["artifactId"],),
                )
            else:
                _fix4_change_binding(case, db, {}, remove=True)

    case.state.hook = corrupt
    with pytest.raises(StageExecutionError):
        asyncio.run(case.executor(stage))
    assert len(case.state.requests) == 1
    turn = "nature-skill:" + case.store.model_call_key(
        OWNER, rid, "research-v2", stage.stage.stageKey, 1
    )
    with sql_env.control.connection() as db:
        assert [
            tuple(r)
            for r in db.execute(
                "SELECT state,cost_nusd FROM wb_agent_calls WHERE turn_id=?", (turn,)
            )
        ] == [("not_started", 0)]
        assert [
            tuple(r)
            for r in db.execute(
                "SELECT state,charged_turn,actual_cost_nusd FROM wb_agent_usage_ledger WHERE turn_id=?",
                (turn,),
            )
        ] == [("released", 0, 0)]
    assert sql_env.wallet.summary()["reserved"]["cost_nusd"] == 0


def test_fix4_old_format_snapshot_keeps_history_after_ten_days(fix3_production_case, sql_env):
    from research_workbench.agent_skills import library_preview as library

    case = fix3_production_case(historical=True)
    _fix4_runtime(case, sql_env)
    case.preview.update(snapshot=library.digest(case.projection), expiresAt=1100)
    case.state.now += 10 * 86400
    accepted = _fix4_accept(case, sql_env, _fix4_root_ref(case), "history")
    rid = _fix4_turn(case, accepted, "challenge", "legacy-follow")
    assert _fix4_complete(case, sql_env, rid)["runId"] == rid
    assert all(
        json.loads(request.content)["model"] == "deepseek-v4.1-flash"
        for request in case.state.requests
    )
    with sql_env.kb.connection(OWNER) as db:
        body = json.loads(
            db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
        )
        assert "confirmedRuns" not in body["_preview"]


def _fix5_finance(sql_env, turn):
    with sql_env.control.connection() as db:
        calls = [
            tuple(r)
            for r in db.execute(
                "SELECT state,cost_nusd,model_id,canonical_id,price_version FROM wb_agent_calls WHERE turn_id=?",
                (turn,),
            )
        ]
        ledger = [
            tuple(r)
            for r in db.execute(
                "SELECT state,charged_turn,actual_cost_nusd,reserved_cost_nusd FROM wb_agent_usage_ledger WHERE turn_id=?",
                (turn,),
            )
        ]
    return calls, ledger, sql_env.wallet.summary()["reserved"]


def _fix5_runner(case, sql_env, rid, damage, usage, *, recover_unknown=False):
    from types import MethodType

    from research_workbench.agent_skills.artifact_store import ArtifactStore
    from research_workbench.agent_skills.workflow_runner import StageResult, WorkflowRunner

    store = case.store
    for name in (
        "acquire_lease",
        "record_heartbeat",
        "freeze_heavy_backend",
        "paper_plan",
        "start_stage",
        "read_materials",
        "get_run",
        "_expire_artifacts",
        "_run_view",
        "record_model_billing",
        "finish_stage",
        "stop_stage",
        "defer_stage",
    ):
        setattr(store, name, MethodType(getattr(ArtifactStore, name), store))
    store._attempt = ArtifactStore._attempt
    original_fenced = store.fenced

    @contextmanager
    def fenced(identity, lease):
        with original_fenced(identity, lease) as values:
            ArtifactStore._fence(store, values[0], lease)
            yield values

    store.fenced = fenced

    async def dispatch(request):
        case.state.requests.append(request)
        await request.extensions["trace"]("connection.connect_tcp.started", {})
        return go_response("Controlled authorized response", usage=usage)

    case.executor.client_factory = lambda config: OpenAICompatibleAnswerLLMClient(
        config, transport=httpx.MockTransport(dispatch)
    )
    observed = SimpleNamespace(finance=None, billing=None, finish_calls=0, stopped=[])
    finish = store.finish_stage
    stop = store.stop_stage

    def save(*args):
        observed.finish_calls += 1
        return finish(*args)

    def stopping(*args, **kwargs):
        observed.stopped.append(kwargs["error_code"])
        return stop(*args, **kwargs)

    store.finish_stage, store.stop_stage = save, stopping

    def mutate(stage):
        turn = "nature-skill:" + store.model_call_key(
            OWNER, rid, "research-v2", stage.stage.stageKey, stage.attempt
        )
        observed.finance = _fix5_finance(sql_env, turn)
        with sql_env.kb.transaction(OWNER) as db:
            observed.billing = tuple(
                db.execute(
                    "SELECT billing_state,cost_units FROM agent_skill_stage_attempts WHERE run_id=?",
                    (rid,),
                ).fetchone()
            )
            row = store.run_row(db, rid)
            cp = json.loads(row["checkpoint_json"])
            if damage == "direct":
                aid = cp["turn"]["ref"]["artifactId"]
                db.execute(
                    "UPDATE agent_skill_artifacts SET state='partial',body_json=json_set(body_json,'$.state','partial') WHERE artifact_id=?",
                    (aid,),
                )
            elif damage == "ancestor-partial":
                db.execute(
                    "UPDATE agent_skill_artifacts SET state='partial',body_json=json_set(body_json,'$.state','partial') WHERE artifact_id=?",
                    (case.ready[0][0],),
                )
            elif damage == "ancestor-state":
                db.execute(
                    "UPDATE agent_skill_runs SET state='partial' WHERE run_id=?", (case.parent,)
                )
            elif damage in {"binding-missing", "binding-bad"}:
                _fix4_change_binding(
                    case, db, dict(version=True), remove=damage == "binding-missing"
                )
            elif damage == "edge":
                db.execute("DELETE FROM research_parent WHERE child_run=?", (rid,))
            elif damage in {"fingerprint", "fake-turn"}:
                if damage == "fingerprint":
                    cp["requestDigest"] = "f" * 64
                else:
                    cp["turn"] = dict(intent="challenge", kind="reading_note")
                db.execute(
                    "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?",
                    (json.dumps(cp), rid),
                )
            elif damage == "cross-session":
                db.execute(
                    "UPDATE agent_skill_runs SET session_id='foreign' WHERE run_id=?",
                    (case.parent,),
                )
            elif damage == "cross-scope":
                db.execute(
                    "UPDATE agent_skill_runs SET manifest_id='foreign' WHERE run_id=?",
                    (case.parent,),
                )
            else:
                raise AssertionError(damage)

    class Executor:
        billable = True
        manages_admission = True

        async def __call__(self, stage):
            try:
                result = await case.executor(stage)
            except StageExecutionError as error:
                assert error.billing_unknown
                mutate(stage)
                if not recover_unknown:
                    if error.verification is not None:
                        error.verification.update(stage=stage.stage.stageKey, attempt=stage.attempt)
                    raise
                # Exercise save/recovery while the real missing-usage debt is
                # still pending. This synthetic draft establishes no receipt.
                return StageResult(stage.stage.requiredOutputKind, "Unpublished recovery draft")
            mutate(stage)
            return replace(
                result,
                verification=result.verification
                | dict(stage=stage.stage.stageKey, attempt=stage.attempt),
            )

    return WorkflowRunner(store, Executor(), heavy_backend="python"), observed


@pytest.mark.parametrize("usage", [True, False])
@pytest.mark.parametrize(
    "damage",
    [
        "direct",
        "ancestor-partial",
        "ancestor-state",
        "binding-missing",
        "binding-bad",
        "edge",
        "fingerprint",
        "fake-turn",
        "cross-session",
        "cross-scope",
    ],
)
def test_fix5_save_time_invalid_parent_or_route_finishes_without_losing_billing(
    fix3_production_case, sql_env, usage, damage
):
    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    if damage == "direct":
        ref = _fix4_root_ref(case)
    else:
        ref = _fix4_accept(case, sql_env, _fix4_root_ref(case), "save-parent")
    rid = _fix4_turn(case, ref, "challenge", "save-target")
    before_requests = len(case.state.requests)
    runner, observed = _fix5_runner(
        case, sql_env, rid, damage, usage, recover_unknown=not usage and damage != "direct"
    )
    asyncio.run(runner.execute(case.identity, rid))
    expected = (
        "draft_not_accepted"
        if damage == "direct" and usage
        else "billing_unknown"
        if damage == "direct"
        else "model_route_conflict"
    )
    with sql_env.kb.connection(OWNER) as db:
        row = case.store.run_row(db, rid)
        cp = json.loads(row["checkpoint_json"])
        assert (
            row["state"] == "failed" and row["lease_token"] is None and row["lease_until"] is None
        )
        assert cp["errorCode"] == expected
        if damage != "direct" or usage:
            assert cp["nextStage"] is None
        assert not db.execute(
            "SELECT 1 FROM agent_skill_artifacts WHERE run_id=?", (rid,)
        ).fetchone()
        assert not db.execute("SELECT 1 FROM research_dossier WHERE run_id=?", (rid,)).fetchone()
        attempt = db.execute(
            "SELECT * FROM agent_skill_stage_attempts WHERE run_id=?", (rid,)
        ).fetchall()
        assert (
            len(attempt) == 1
            and attempt[0]["state"] == "failed"
            and attempt[0]["finished_at"] is not None
        )
        assert tuple(attempt[0][k] for k in ("billing_state", "cost_units")) == observed.billing
        assert attempt[0]["billing_state"] == ("settled" if usage else "unknown_pending")
        assert attempt[0]["cost_units"] == (7 if usage else 0)
        assert not db.execute(
            "SELECT 1 FROM agent_skill_run_events WHERE run_id=? AND event_type='artifact.updated'",
            (rid,),
        ).fetchone()
        terminal = [
            json.loads(r[0])
            for r in db.execute(
                "SELECT payload_json FROM agent_skill_run_events WHERE run_id=? AND event_type='run.terminal'",
                (rid,),
            )
        ]
        assert (
            len(terminal) == 1
            and terminal[0]["state"] == "failed"
            and terminal[0]["errorCode"] == expected
        )
        revision = row["revision"]
    assert observed.finish_calls == (0 if damage == "direct" and not usage else 1)
    assert observed.stopped == ([expected] if damage == "direct" else [])
    assert len(case.state.requests) == before_requests + 1
    turn = "nature-skill:" + case.store.model_call_key(
        OWNER, rid, "research-v2", "ppt_outline_synthesis", 1
    )
    assert _fix5_finance(sql_env, turn) == observed.finance
    if usage:
        assert observed.finance[0][0][:2] == ("completed", 7)
        assert observed.finance[1][0][:3] == ("settled", 1, 7)
    else:
        assert sql_env.wallet.summary()["reserved"]["cost_nusd"] > 0
        with pytest.raises(HTTPException) as error:
            ArtifactStore.resume_run(
                case.store,
                case.identity,
                rid,
                SimpleNamespace(requestKey="resume-save-debt", expectedRevision=revision),
            )
        assert (
            error.value.status_code == 409
            and error.value.detail["code"] == "billing_reconciliation_required"
        )


def _fix6_production_access(case):
    from types import MethodType

    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    store = case.store
    store._authorize = lambda *args, **kwargs: None
    store._checked_run = MethodType(ArtifactStore._checked_run, store)
    store._fence = MethodType(ArtifactStore._fence, store)
    store.access = MethodType(ArtifactStore.access, store)
    store.fenced = MethodType(ArtifactStore.fenced, store)
    store.get_verification = MethodType(ArtifactStore.get_verification, store)

    def row(db, mid):
        found = db.execute(
            "SELECT * FROM agent_material_manifests WHERE manifest_id=?", (mid,)
        ).fetchone()
        if found is None:
            raise HTTPException(404)
        return found

    def valid(raw, *args):
        if raw["manifest_id"] != case.manifest.id or raw["state"] != "confirmed":
            raise HTTPException(409, dict(code="source_unavailable"))
        return case.manifest

    store._row, store._valid = row, valid


def _fix6_mutate(case, sql_env, rid, damage):
    with sql_env.kb.transaction(OWNER) as db:
        row = case.store.run_row(db, rid)
        cp = json.loads(row["checkpoint_json"])
        if damage == "valid":
            return
        if damage in {"binding-missing", "binding-bad", "binding-array", "binding-text"}:
            original = case.parent
            case.parent = case.bound_root
            values = {"binding-bad": dict(version=True), "binding-array": [], "binding-text": "{"}
            _fix4_change_binding(case, db, values.get(damage), remove=damage == "binding-missing")
            case.parent = original
        elif damage in {"fingerprint", "fake-turn"}:
            if damage == "fingerprint":
                cp["requestDigest"] = "f" * 64
            else:
                cp["turn"] = dict(intent="challenge", kind="reading_note")
            db.execute(
                "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?",
                (json.dumps(cp), rid),
            )
        elif damage == "cross-session":
            db.execute("INSERT OR IGNORE INTO agent_sessions VALUES('foreign',NULL)")
            db.execute(
                "UPDATE agent_skill_runs SET session_id='foreign' WHERE run_id=?", (case.parent,)
            )
        elif damage in {"ancestor-partial", "direct"}:
            aid = (
                case.ready[0][0]
                if damage == "ancestor-partial"
                else cp["turn"]["ref"]["artifactId"]
            )
            db.execute(
                "UPDATE agent_skill_artifacts SET state='partial',body_json=json_set(body_json,'$.state','partial') WHERE artifact_id=?",
                (aid,),
            )
        elif damage == "edge":
            db.execute("DELETE FROM research_parent WHERE child_run=?", (rid,))
        elif damage == "cross-scope":
            foreign = "60000000-1111-4222-8333-444444444444"
            db.execute(
                "INSERT INTO agent_material_manifests SELECT ?,study_id,session_id,revision,digest,authz_version,body_json,state,created_at FROM agent_material_manifests WHERE manifest_id=?",
                (foreign, case.manifest.id),
            )
            db.execute("UPDATE agent_skill_runs SET manifest_id=? WHERE run_id=?", (foreign, rid))
        else:
            raise AssertionError(damage)


def _fix6_runner(case, sql_env, rid, damage, usage):
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    runner, _ = _fix5_runner(case, sql_env, rid, "direct", usage)
    _fix6_production_access(case)
    case.store.stop_stage = lambda *args, **kwargs: ArtifactStore.stop_stage(
        case.store, *args, **kwargs
    )
    observed = SimpleNamespace(finance=None, stops=0, draft=None)
    original_stop = case.store.stop_stage

    def stop(*args, **kwargs):
        observed.stops += 1
        return original_stop(*args, **kwargs)

    case.store.stop_stage = stop

    class FailureExecutor:
        billable = True
        manages_admission = True

        async def __call__(self, stage):
            try:
                result = await case.executor(stage)
            except StageExecutionError as caught:
                assert not usage and caught.billing_unknown and caught.draft
                error = caught
            else:
                assert usage and result.cost_units == 7
                error = StageExecutionError(
                    "verification_failed",
                    cost_units=result.cost_units,
                    verification=result.verification,
                    draft=result.markdown,
                )
                error.verification["finish"] = "verification_failed"
            error.verification.update(
                stage=stage.stage.stageKey,
                attempt=stage.attempt,
                issues=[],
                elapsedMs=0,
                charsInBody=len(error.draft),
                charsStored=len(error.draft),
                groups=0,
                atoms=0,
                supported=0,
                nextAction="reconcile" if not usage else "retry",
            )
            observed.draft = error.draft
            turn = "nature-skill:" + case.store.model_call_key(
                OWNER, rid, "research-v2", stage.stage.stageKey, stage.attempt
            )
            observed.finance = _fix5_finance(sql_env, turn)
            _fix6_mutate(case, sql_env, rid, damage)
            raise error

    runner.executor = FailureExecutor()
    return runner, observed


def _fix6_queries(case, rid, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from research_workbench.agent_skills import skill_run_api

    monkeypatch.setattr(skill_run_api, "ArtifactStore", lambda *args: case.store)
    case.store.identity = lambda *args, **kwargs: case.identity
    router = skill_run_api.build_skill_run_router(
        access=None, resolver=None, member_dependency=lambda: None
    )
    app = FastAPI()
    app.include_router(router)
    with TestClient(app) as client:
        responses = [
            client.get(f"/api/agent/skill-runs/{rid}/{name}")
            for name in ("verification", "stage-content")
        ]
    return responses


def _fix6_assert_failure(case, sql_env, rid, damage, usage, observed, monkeypatch):
    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    revoked = damage in {"edge", "cross-scope"}
    allowed = damage == "valid"
    responses = _fix6_queries(case, rid, monkeypatch)
    with sql_env.kb.connection(OWNER) as db:
        row = case.store.run_row(db, rid)
        cp = json.loads(row["checkpoint_json"])
        assert row["state"] == ("revoked" if revoked else "failed")
        if not revoked:
            assert cp["errorCode"] == ("verification_failed" if usage else "billing_unknown")
        assert row["lease_token"] is None and row["lease_until"] is None
        attempt = db.execute(
            "SELECT * FROM agent_skill_stage_attempts WHERE run_id=?", (rid,)
        ).fetchall()
        assert len(attempt) == 1 and attempt[0]["state"] == ("revoked" if revoked else "failed")
        assert attempt[0]["billing_state"] == ("settled" if usage else "unknown_pending")
        assert attempt[0]["cost_units"] == (7 if usage else 0)
        phase = row["phase"]
        turn = "nature-skill:" + case.store.model_call_key(OWNER, rid, "research-v2", phase, 1)
        assert not db.execute(
            "SELECT 1 FROM agent_skill_artifacts WHERE run_id=?", (rid,)
        ).fetchone()
        assert not db.execute("SELECT 1 FROM research_dossier WHERE run_id=?", (rid,)).fetchone()
        assert not db.execute(
            "SELECT 1 FROM agent_skill_run_events WHERE run_id=? AND event_type='artifact.updated'",
            (rid,),
        ).fetchone()
        records = db.execute(
            "SELECT record_kind,body_json FROM research_stage_record WHERE run_id=? AND record_kind IN ('verification','partial_draft','content_part')",
            (rid,),
        ).fetchall()
        if allowed:
            assert {r[0] for r in records} == {"verification", "partial_draft"}
            assert responses[0].status_code == responses[1].status_code == 200
            assert responses[0].json()["finish"] == (
                "verification_failed" if usage else "billing_unknown"
            )
            assert responses[1].json()["markdown"] == observed.draft
        else:
            assert not records
            assert all(
                r.status_code in {200, 409} and (r.status_code == 409 or r.json() is None)
                for r in responses
            )
            assert observed.draft not in row["checkpoint_json"]
        events = db.execute(
            "SELECT event_type,payload_json FROM agent_skill_run_events WHERE run_id=? AND event_type IN ('run.terminal','source.revoked')",
            (rid,),
        ).fetchall()
        assert len(events) == 1
        assert observed.draft not in events[0][1]
        revision = row["revision"]
    assert observed.stops == 1
    assert _fix5_finance(sql_env, turn) == observed.finance
    if not usage:
        assert sql_env.wallet.summary()["reserved"]["cost_nusd"] > 0
        with pytest.raises(HTTPException) as error:
            ArtifactStore.resume_run(
                case.store,
                case.identity,
                rid,
                SimpleNamespace(requestKey="resume-failed-stop", expectedRevision=revision),
            )
        assert error.value.detail["code"] == (
            "source_revoked" if revoked else "billing_reconciliation_required"
        )


@pytest.mark.parametrize("usage", [False, True])
@pytest.mark.parametrize(
    "damage",
    [
        "valid",
        "binding-missing",
        "binding-bad",
        "binding-array",
        "binding-text",
        "fingerprint",
        "fake-turn",
        "cross-session",
        "ancestor-partial",
        "direct",
        "edge",
        "cross-scope",
    ],
)
def test_fix6_natural_failure_never_persists_unvalidated_draft(
    fix3_production_case, sql_env, monkeypatch, usage, damage
):
    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    accepted = _fix4_accept(case, sql_env, _fix4_root_ref(case), "stop-parent")
    rid = _fix4_turn(case, accepted, "challenge", "stop-target")
    case.bound_root = case.parent
    before = len(case.state.requests)
    runner, observed = _fix6_runner(case, sql_env, rid, damage, usage)
    asyncio.run(runner.execute(case.identity, rid))
    assert len(case.state.requests) == before + 1
    _fix6_assert_failure(case, sql_env, rid, damage, usage, observed, monkeypatch)


@pytest.mark.parametrize("skill", list(WORKFLOWS))
@pytest.mark.parametrize("damage", ["valid", "binding-missing", "binding-bad"])
def test_fix6_four_root_skills_guard_natural_unknown_draft(
    fix3_production_case, sql_env, monkeypatch, skill, damage
):
    from research_workbench.agent_skills.artifact_store import ArtifactStore
    from research_workbench.research_contracts import CreateSkillRun

    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    view, created = ArtifactStore.create_run(
        case.store,
        case.identity,
        "session",
        CreateSkillRun(
            skillKey=skill,
            workflowVersion="research-v2",
            manifestId=case.manifest.id,
            requestKey="root-failure-" + skill,
        ),
    )
    assert created
    rid = view.run_id
    case.bound_root = rid
    key = "causal_chain_reading" if skill == "paper_reading" else WORKFLOWS[skill][-1].stageKey
    with sql_env.kb.transaction(OWNER) as db:
        cp = json.loads(case.store.run_row(db, rid)["checkpoint_json"])
        cp.update(
            nextStage=key,
            completedStages=[
                s.stageKey
                for s in WORKFLOWS[skill]
                if s.order < next(x.order for x in WORKFLOWS[skill] if x.stageKey == key)
            ],
        )
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=? WHERE run_id=?", (json.dumps(cp), rid)
        )
    runner, observed = _fix6_runner(case, sql_env, rid, damage, False)
    asyncio.run(runner.execute(case.identity, rid))
    assert len(case.state.requests) == 1
    _fix6_assert_failure(case, sql_env, rid, damage, False, observed, monkeypatch)


@pytest.mark.parametrize("stale", ["expired", "replaced", "revoked", "attempt-completed"])
def test_fix6_stale_worker_cannot_write_failure_or_terminal(fix3_production_case, sql_env, stale):
    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore
    from research_workbench.agent_skills.run_revocation import revoke_runs

    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    rid = case.create_turn()
    _fix5_runner(case, sql_env, rid, "direct", False)
    _fix6_production_access(case)
    lease = case.store.acquire_lease(case.identity, rid)
    spec = case.store.paper_plan(case.identity, lease, WORKFLOWS["paper_reading"])[0]
    attempt, _ = case.store.start_stage(case.identity, lease, spec)
    with sql_env.kb.transaction(OWNER) as db:
        if stale == "expired":
            db.execute("UPDATE agent_skill_runs SET lease_until=1 WHERE run_id=?", (rid,))
        elif stale == "replaced":
            db.execute(
                "UPDATE agent_skill_runs SET lease_epoch=lease_epoch+1,lease_token='other' WHERE run_id=?",
                (rid,),
            )
        elif stale == "revoked":
            revoke_runs(db, [rid], reason="source_deleted", now=case.state.now)
        else:
            db.execute(
                "UPDATE agent_skill_stage_attempts SET state='completed' WHERE run_id=?", (rid,)
            )
        before = _fix7_database_snapshot(db)
    kwargs = dict(
        state="failed",
        error_code="billing_unknown",
        verification=dict(stage=spec.stageKey, attempt=attempt),
        draft="Never store stale draft",
    )
    if stale == "revoked":
        assert not ArtifactStore.stop_stage(
            case.store, case.identity, lease, spec, attempt, **kwargs
        )
    else:
        with pytest.raises(HTTPException):
            ArtifactStore.stop_stage(case.store, case.identity, lease, spec, attempt, **kwargs)
    with sql_env.kb.connection(OWNER) as db:
        assert _fix7_database_snapshot(db) == before


@pytest.mark.parametrize("database_error", ["OperationalError", "DatabaseError"])
def test_fix6_validation_database_error_propagates_and_rolls_back(
    fix3_production_case, sql_env, monkeypatch, database_error
):
    import sqlite3

    from research_workbench.agent_skills import evidence_packet as packets
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    rid = case.create_turn()
    _fix5_runner(case, sql_env, rid, "direct", False)
    _fix6_production_access(case)
    lease = case.store.acquire_lease(case.identity, rid)
    spec = case.store.paper_plan(case.identity, lease, WORKFLOWS["paper_reading"])[0]
    attempt, _ = case.store.start_stage(case.identity, lease, spec)
    with sql_env.kb.connection(OWNER) as db:
        before = _fix7_database_snapshot(db)

    def broken(*args, **kwargs):
        raise getattr(sqlite3, database_error)("synthetic database fault")

    monkeypatch.setattr(packets, "checkpoint_route", broken)
    with pytest.raises(getattr(sqlite3, database_error)):
        ArtifactStore.stop_stage(
            case.store,
            case.identity,
            lease,
            spec,
            attempt,
            state="failed",
            error_code="billing_unknown",
            billing_unknown=True,
            verification=dict(stage=spec.stageKey, attempt=attempt),
            draft="No database fallback",
        )
    with sql_env.kb.connection(OWNER) as db:
        assert _fix7_database_snapshot(db) == before


def _fix7_database_snapshot(db):
    """Compare schema and all cells/types/duplicates without dump side effects."""
    schema = tuple(
        tuple(r)
        for r in db.execute(
            "SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name,tbl_name,sql"
        )
    )
    tables = []
    for (name,) in db.execute(
        "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name"
    ).fetchall():
        quoted = '"' + name.replace('"', '""') + '"'
        cursor = db.execute("SELECT * FROM " + quoted)
        columns = tuple(c[0] for c in cursor.description)
        rows = tuple(sorted(tuple((type(v).__name__, repr(v)) for v in row) for row in cursor))
        tables.append((name, columns, rows))
    return schema, tuple(tables)


def test_fix7_snapshot_preserves_schema_all_values_types_and_duplicate_rows():
    import sqlite3

    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE parent(id)")
        db.execute("CREATE TABLE child(id REFERENCES parent(id),value)")
        db.execute('CREATE TABLE "typed values"(a,b,c,d,e)')
        db.executemany(
            'INSERT INTO "typed values" VALUES(?,?,?,?,?)',
            [(None, 1, 1.5, "literal", b"bytes")] * 2,
        )
        db.commit()
        commands = []
        db.set_trace_callback(commands.append)
        db.set_authorizer(
            lambda action, *args: sqlite3.SQLITE_DENY
            if action == sqlite3.SQLITE_PRAGMA
            else sqlite3.SQLITE_OK
        )
        original = _fix7_database_snapshot(db)
        assert original == _fix7_database_snapshot(db)
        assert len(next(t[2] for t in original[1] if t[0] == "typed values")) == 2
        db.execute('UPDATE "typed values" SET d=? WHERE rowid=1', ("changed",))
        assert _fix7_database_snapshot(db) != original
        db.rollback()
        assert _fix7_database_snapshot(db) == original
        db.execute("INSERT INTO \"typed values\" VALUES(NULL,1,1.5,'literal',?)", (b"bytes",))
        assert _fix7_database_snapshot(db) != original
        db.rollback()
        db.execute('CREATE TABLE "extra table"(new_column)')
        assert _fix7_database_snapshot(db) != original
        db.execute('DROP TABLE "extra table"')
        assert _fix7_database_snapshot(db) == original
        assert not any("PRAGMA" in c.upper() for c in commands)


@pytest.mark.parametrize(
    "damage", ["binding-missing", "direct", "binding-bad", "ancestor-partial", "valid"]
)
@pytest.mark.parametrize("endpoint", ["verification", "stage-content"])
def test_fix7_expiry_crossing_cannot_bypass_route_gate(
    fix3_production_case, sql_env, monkeypatch, damage, endpoint
):
    import inspect

    from fastapi import FastAPI, HTTPException
    from fastapi.testclient import TestClient

    from research_workbench.agent_skills import skill_run_api
    from research_workbench.agent_skills.artifact_store import ArtifactStore

    case = fix3_production_case()
    _fix4_runtime(case, sql_env)
    accepted = _fix4_accept(case, sql_env, _fix4_root_ref(case), "expiry-parent")
    rid = _fix4_turn(case, accepted, "challenge", "expiry-target")
    case.bound_root = case.parent
    runner, observed = _fix6_runner(case, sql_env, rid, damage, False)
    interrupted = []

    def interrupted_stop(*args, **kwargs):
        # The real missing-usage response already committed unknown debt and -1.
        # Model a worker lost before it could persist its failure receipt.
        interrupted.append(kwargs)
        return False

    case.store.stop_stage = interrupted_stop
    asyncio.run(runner.execute(case.identity, rid))
    assert len(interrupted) == 1 and interrupted[0]["billing_unknown"]
    with sql_env.kb.connection(OWNER) as db:
        row = case.store.run_row(db, rid)
        assert row["state"] == "running" and row["lease_token"]
        until = row["lease_until"]
        revision = row["revision"]
        phase = row["phase"]
        assert (
            db.execute(
                "SELECT count(*) FROM research_stage_record WHERE run_id=? AND part=-1", (rid,)
            ).fetchone()[0]
            == 1
        )
        assert not db.execute(
            "SELECT 1 FROM research_stage_record WHERE run_id=? AND record_kind IN ('verification','partial_draft','content_part')",
            (rid,),
        ).fetchone()
        before = _fix7_database_snapshot(db)
    turn = "nature-skill:" + case.store.model_call_key(OWNER, rid, "research-v2", phase, 1)
    finance = _fix5_finance(sql_env, turn)
    assert finance == observed.finance

    class CrossingClock:
        def __init__(self):
            self.now, self.crossed, self.trace = until - 1, False, []

        def __call__(self):
            caller = inspect.currentframe().f_back.f_code.co_name
            value = self.now
            self.trace.append((caller, value))
            if caller == "_checked_run" and not self.crossed:
                self.crossed = True
                self.now = until + 1
            return value

    clock = CrossingClock()
    case.store.clock = clock
    monkeypatch.setattr(skill_run_api, "ArtifactStore", lambda *args: case.store)
    case.store.identity = lambda *args, **kwargs: case.identity
    app = FastAPI()
    app.include_router(
        skill_run_api.build_skill_run_router(
            access=None, resolver=None, member_dependency=lambda: None
        )
    )
    with TestClient(app) as client:
        first = client.get(f"/api/agent/skill-runs/{rid}/{endpoint}")
        assert first.status_code == 200 and first.json() is None
        assert clock.crossed and clock.now == until + 1
        assert ("_checked_run", until - 1) in clock.trace
        assert not any(name == "reconcile" for name, _ in clock.trace)
        assert any(value == until + 1 for _, value in clock.trace)
        assert [t for _, t in clock.trace] == sorted(t for _, t in clock.trace)
        with sql_env.kb.connection(OWNER) as db:
            assert _fix7_database_snapshot(db) == before

        later = [
            client.get(f"/api/agent/skill-runs/{rid}/{name}")
            for name in ("verification", "stage-content")
        ]
        assert all(r.status_code == 200 for r in later)
        with sql_env.kb.connection(OWNER) as db:
            row = case.store.run_row(db, rid)
            records = db.execute(
                "SELECT record_kind FROM research_stage_record WHERE run_id=? AND record_kind IN ('verification','partial_draft','content_part')",
                (rid,),
            ).fetchall()
            if damage == "valid":
                assert later[0].json()["finish"] == "billing_unknown"
                assert later[1].json()["markdown"] == ""
                assert [r[0] for r in records] == ["verification"]
                assert row["state"] == "failed" and row["lease_token"] is None
                assert any(name == "reconcile" for name, _ in clock.trace)
            else:
                assert all(r.json() is None for r in later)
                assert not records and row["state"] == "running" and row["lease_token"]
                assert row["revision"] == revision
                assert _fix7_database_snapshot(db) == before
                assert not any(name == "reconcile" for name, _ in clock.trace)
            attempt = db.execute(
                "SELECT state,billing_state,cost_units FROM agent_skill_stage_attempts WHERE run_id=?",
                (rid,),
            ).fetchall()
            assert [tuple(r) for r in attempt] == [("running", "unknown_pending", 0)]
            assert not db.execute(
                "SELECT 1 FROM agent_skill_artifacts WHERE run_id=?", (rid,)
            ).fetchone()
            assert not db.execute(
                "SELECT 1 FROM research_dossier WHERE run_id=?", (rid,)
            ).fetchone()
            assert not db.execute(
                "SELECT 1 FROM agent_skill_run_events WHERE run_id=? AND event_type IN ('artifact.updated','run.terminal')",
                (rid,),
            ).fetchone()
        assert [t for _, t in clock.trace] == sorted(t for _, t in clock.trace)
    assert _fix5_finance(sql_env, turn) == finance
    assert len(case.state.requests) == 2  # accepted revision and this one target
    with pytest.raises(HTTPException) as error:
        ArtifactStore.resume_run(
            case.store,
            case.identity,
            rid,
            SimpleNamespace(
                requestKey="resume-expiry",
                expectedRevision=case.store.get_run(case.identity, rid).revision,
            ),
        )
    assert error.value.detail["code"] == "billing_reconciliation_required"
