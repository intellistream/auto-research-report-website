"""Five business entry points with synthetic transport and a portable SQL backend.

Private source/authorization fixtures are controlled stubs. The application
send hooks, physical budgets and production ledger SQL execute for real; Linux
filesystem-watcher/auth integration remains the existing regression suite.
"""

import asyncio
import errno
import hashlib
import json
import time
from contextlib import contextmanager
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
    def portable_worker(worker, stores, states):
        # Each portable SQL transaction already opens its own thread-local connection.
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
@pytest.mark.parametrize("cap", [4096, 12288])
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
            yield (None, None, {"checkpoint_json": json.dumps({"paper": plan})}, None)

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
def test_app_assembly_preserves_legacy_signatures_until_primary(monkeypatch, mode):
    """Execute actual assembly statements without Linux-only store/watch startup."""
    import ast
    import inspect

    from research_workbench import app as host
    from research_workbench import feedback_ai
    from research_workbench.agent_runtime.model_provider_policy import Gennova9470Settings

    settings = active_settings() if mode == "primary" else Gennova9470Settings()
    config = SimpleNamespace(
        answer_llm=AnswerLLMConfig(api_key="synthetic-assembly-only"),
        memory_extraction=object(),
        gennova_9470=settings,
    )
    calls = []

    def answer(config):
        calls.append(("answer", config))
        return SimpleNamespace(config=config)

    def memory(config, extraction):
        calls.append(("memory", config, extraction))
        return object()

    def skill(service, config):
        calls.append(("skill", service, config))
        return object()

    if mode == "primary":
        legacy_answer, legacy_memory, legacy_skill = answer, memory, skill

        def answer(config, *, gennova_9470):
            assert gennova_9470 is settings
            return legacy_answer(config)

        def memory(config, extraction, *, gennova_9470):
            assert gennova_9470 is settings
            return legacy_memory(config, extraction)

        def skill(service, config, *, gennova_9470):
            assert gennova_9470 is settings
            return legacy_skill(service, config)

    def feedback(store, resolver, client, wallet):
        calls.append(("feedback", store, resolver, client, wallet))
        return object()

    monkeypatch.setattr(answer_llm, "build_configured_answer_client", answer)
    monkeypatch.setattr(memory_extraction, "create_client", memory)
    monkeypatch.setattr(nature, "NatureSkillExecutor", skill)
    monkeypatch.setattr(feedback_ai, "FeedbackAI", feedback)
    tree = ast.parse(inspect.getsource(host.create_app))
    options = next(
        node
        for node in tree.body[0].body
        if isinstance(node, ast.Assign)
        and any(
            isinstance(target, ast.Name) and target.id == "gennova_options"
            for target in node.targets
        )
    )
    constructors = {
        "build_configured_answer_client": answer_llm.build_configured_answer_client,
        "create_client": memory_extraction.create_client,
        "NatureSkillExecutor": nature.NatureSkillExecutor,
        "FeedbackAI": feedback_ai.FeedbackAI,
    }
    assembly = sorted(
        (
            node
            for node in ast.walk(tree)
            if isinstance(node, ast.Assign)
            and isinstance(node.value, ast.Call)
            and isinstance(node.value.func, ast.Name)
            and node.value.func.id in constructors
        ),
        key=lambda node: node.lineno,
    )
    assert len(assembly) == 5  # Answer, memory, feedback client/AI, skills.
    service, store, resolver, wallet = object(), object(), object(), object()
    namespace = dict(
        constructors,
        config=config,
        replace=replace,
        skill_runs_router=SimpleNamespace(service=service, runner=SimpleNamespace()),
        runtime_router=SimpleNamespace(service=SimpleNamespace(feedback_store=store)),
        notes_router=SimpleNamespace(service=SimpleNamespace(public_source_resolver=resolver)),
        application=SimpleNamespace(state=SimpleNamespace(site_budget=wallet)),
    )
    program = ast.Module(body=[options, *assembly], type_ignores=[])
    exec(compile(program, host.__file__, "exec"), namespace)
    assert namespace["gennova_options"] == ({"gennova_9470": settings} if mode == "primary" else {})
    assert [call[0] for call in calls] == ["answer", "memory", "answer", "feedback", "skill"]
    assert calls[0][1] is config.answer_llm
    assert calls[1][1:] == (config.answer_llm, config.memory_extraction)
    assert calls[2][1] == replace(config.answer_llm, max_tokens=4096)
    assert calls[3][1:] == (store, resolver, namespace["feedback_client"], wallet)
    assert calls[4][1:] == (service, config.answer_llm)
