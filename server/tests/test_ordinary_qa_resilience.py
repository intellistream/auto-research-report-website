"""Portable, offline SQL/runtime regressions for ordinary answer resilience.

The SQL fixture uses test-owned SQLite connections, not production path guards.
Provider responses, authorization and private journal writes are synthetic;
ledger mutations, wallet accounting, policy, DTO and terminal logic are real.
"""

import asyncio
import json
import logging
from concurrent.futures import ThreadPoolExecutor
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from test_decision_rag_and_systemone import make_tree, wire_response
from test_gennova_9470_accounting import PortableSQL
from test_gennova_9470_accounting import sql_env as _sql_env

from research_workbench.agent_runtime import answer_policy, context_work, execution
from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
)
from research_workbench.agent_runtime.api import AgentRoute
from research_workbench.agent_runtime.engine import AgentRuntimeService
from research_workbench.agent_runtime.metered_client import MeteredSystemOneClient
from research_workbench.agent_runtime.optional_classification import (
    CLASSIFIER_MARKER_PREFIX,
    OptionalClassifierConfig,
    acquire_probe,
    mark_classifier_call,
    record_failure,
    region_circuit_open,
    release_probe,
)
from research_workbench.agent_runtime.sse import (
    AgentRuntimeError,
    EventJournal,
    TurnRuntimeState,
    fail,
    safe_error_payload,
    validate_event,
)
from research_workbench.agent_runtime.turn_loop import _unresolved
from research_workbench.agent_storage.control_schema import UNRECONCILED_AGENT_CALL
from research_workbench.config import WorkbenchConfig
from research_workbench.logging import MetadataOnlyFormatter
from research_workbench.retrieval.decision_rag import DecisionRAGEngine
from research_workbench.retrieval.systemone_client import (
    AsyncSystemOneDecisionClient,
    NoulResult,
    SystemOneError,
    SystemOneHTTPError,
    SystemOneTransportError,
    SystemOneUsage,
)
from research_workbench.runner import CONFIG_KEYS
from research_workbench.site_budget import SiteBudgetConfig

sql_env = _sql_env


def region_error():
    return SystemOneHTTPError(
        "region_restricted", http_status=403, delivery_state="completed", region_restricted=True
    )


def context(env, turn):
    service = SimpleNamespace(control_store=env.control)
    state = SimpleNamespace(turn_id=turn, owner_user_id=env.owner, session_id="session")
    return SimpleNamespace(
        runtime=SimpleNamespace(service=service),
        state=state,
        owner_user_id=env.owner,
        session_id="session",
        turn_id=turn,
    )


def unknown(env, turn, index=1, *, classifier=False, now=None):
    token = None
    if classifier:
        token = acquire_probe(env.control, now or env.ledger.clock(), OptionalClassifierConfig())
        assert token
    call = env.ledger.prepare_call(turn, index, site_tokens=100, site_cost_nusd=1000)
    if classifier:
        mark_classifier_call(
            env.control, call["call_id"], token=token, now=now or env.ledger.clock()
        )
    env.ledger.mark_call_sent_unknown(call["call_id"])
    return call["call_id"]


def write_off(env, call):
    with env.control.transaction() as db:
        if not db.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key=?", ("agent_call_writeoff:v1:" + call,)
        ).fetchone():
            db.execute(
                "UPDATE wb_agent_calls SET created_at=?,updated_at=? WHERE call_id=?",
                (env.ledger.clock() - 1000, env.ledger.clock() - 1000, call),
            )
    return env.ledger.write_off_unverifiable_cancelled_call(
        call, approval_ref="synthetic-approval", reason="offline test only"
    )


def test_formal_write_off_immediately_unlocks_session_and_all_turn_checks(sql_env):
    env = sql_env
    old, current = env.reserve(), env.reserve()
    first, second = unknown(env, old), unknown(env, old, 2)
    ctx = context(env, current)
    old_ctx = context(env, old)
    assert answer_policy.session_has_pending_send(ctx)
    with pytest.raises(AgentRuntimeError):
        answer_policy.check_accounting(old_ctx)
    assert _unresolved(old_ctx.runtime.service, old)
    assert write_off(env, first)["turn_state"] == "running"
    assert answer_policy.session_has_pending_send(ctx)
    with pytest.raises(AgentRuntimeError):
        answer_policy.check_accounting(old_ctx)
    closed = write_off(env, second)
    assert closed["turn_state"] == "settled" and closed["usage_verified"] is False
    assert not answer_policy.session_has_pending_send(ctx)
    answer_policy.check_accounting(old_ctx)
    assert not _unresolved(old_ctx.runtime.service, old)
    for call in (first, second):
        assert env.ledger.get_call(call)["state"] == "sent_unknown"
        # Administrative closure is idempotent, never a provider usage receipt.
        assert write_off(env, call)["call_state"] == "written_off"
        with pytest.raises(AgentRuntimeError, match="409"):
            env.ledger.complete_call(call, input_tokens=7, output_tokens=0, cost_nusd=294)
    assert env.wallet.summary()["reserved"] == dict(tokens=0, cost_nusd=0)
    # Sending the next physical answer is also allowed after formal closure.
    from test_gennova_9470_accounting import first_spec

    assert env.ledger.prepare_provider_attempt(
        current, 1, first_spec(), site_tokens=1, site_cost_nusd=0
    )["created"]


def test_optional_marker_never_exempts_unmarked_same_model_or_strict_settlement(sql_env):
    env = sql_env
    old, current = env.reserve(), env.reserve()
    optional = unknown(env, old, classifier=True)
    ctx, old_ctx = context(env, current), context(env, old)
    assert not answer_policy.session_has_pending_send(ctx)
    answer_policy.check_accounting(old_ctx)
    ordinary = unknown(env, old, 2)
    assert env.ledger.settle_turn_if_reconciled(old)["settlement_state"] == "pending"
    assert env.ledger.get_call(optional)["model_id"] == env.ledger.get_call(ordinary)["model_id"]
    assert answer_policy.session_has_pending_send(ctx)
    with pytest.raises(AgentRuntimeError):
        answer_policy.check_accounting(old_ctx)
    write_off(env, ordinary)
    assert not answer_policy.session_has_pending_send(ctx)
    assert env.ledger.settle_turn_if_reconciled(old)["settlement_state"] == "pending"
    with env.control.connection() as db:
        assert (
            db.execute(
                "SELECT COUNT(*) FROM wb_agent_calls c WHERE " + UNRECONCILED_AGENT_CALL
            ).fetchone()[0]
            == 1
        )


def runtime_context(env, monkeypatch, result):
    """Use real metering with test-owned SQL instead of opening guarded paths."""
    turn = env.reserve()
    ctx = context(env, turn)
    service, state = ctx.runtime.service, ctx.state
    service.clock = env.ledger.clock
    service.ledger = env.ledger
    service.classifier_config = OptionalClassifierConfig()
    service.answer_generator = SimpleNamespace(config=None)
    service.check_side_effects = service.verify_sources = service.track_sources = lambda *a: None
    service.authorize_state = lambda *a, **kw: None
    calls, events = [], []

    async def noop(*a):
        pass

    async def emit(state, kind, payload, **kwargs):
        validate_event(kind, payload)
        events.append((kind, payload))

    class Client:
        model = "jev-1.14"

        async def noul(self, *args, **kwargs):
            calls.append(kwargs)
            events.append(("provider", {}))
            if isinstance(result, BaseException):
                raise result
            return result

    service.systemone_client = Client()
    service.emit, service.wait_connected = emit, noop
    state.references, state.source_ids, state.inflight_calls = [], set(), set()
    state.call_index, state.lock, state.cancel_event = 0, asyncio.Lock(), asyncio.Event()
    state.terminal = False
    service.skills = ctx.runtime
    ctx.runtime.metered_client = lambda ctx: MeteredSystemOneClient(ctx, service.systemone_client)

    async def direct(service, state, callback, **kwargs):
        return callback(service, state)

    async def run_sync(callback, **kwargs):
        return callback(ctx)

    ctx.run_sync, ctx.checkpoint = run_sync, noop
    monkeypatch.setattr(context_work, "context_work", direct)
    monkeypatch.setattr(execution, "context_work", direct)
    return ctx, calls, events


@pytest.mark.parametrize(
    "error,expected",
    [
        (region_error(), "sent_unknown"),
        (SystemOneTransportError("timeout", delivery_state="sent_unknown"), "sent_unknown"),
        (SystemOneError("invalid_response"), "sent_unknown"),
        (SystemOneTransportError("transport_error", delivery_state="not_sent"), "not_started"),
    ],
)
def test_classifier_failures_degrade_with_real_call_marker_and_receipt_rules(
    sql_env, monkeypatch, error, expected
):
    ctx, calls, events = runtime_context(sql_env, monkeypatch, error)
    assert (
        asyncio.run(answer_policy.classify(ctx, "synthetic question")).kind == answer_policy.HYBRID
    )
    assert len(calls) == 1
    call = sql_env.ledger.get_call(ctx.turn_id + ":1")
    assert call["state"] == expected
    if expected == "not_started":
        assert not getattr(ctx.state, "retrieval_model_blocked", False)
    with sql_env.control.connection() as db:
        assert (
            db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?",
                (CLASSIFIER_MARKER_PREFIX + call["call_id"],),
            ).fetchone()[0]
            == "true"
        )
    assert sql_env.ledger.settle_turn_if_reconciled(ctx.turn_id)["settlement_state"] == (
        "settled" if expected == "not_started" else "pending"
    )
    # A newly opened ControlStore observes the same circuit after a restart.
    reopened = PortableSQL(sql_env.control.database_path)
    assert acquire_probe(reopened, ctx.runtime.service.clock(), OptionalClassifierConfig()) is None
    assert asyncio.run(answer_policy.classify(ctx, "second question")).kind == answer_policy.HYBRID
    assert len(calls) == 1


def test_region_circuit_and_global_unknown_cap_preserve_wallet_across_midnights(sql_env):
    env = sql_env
    now = [1_800_028_799.0]
    env.ledger.clock = lambda: now[0]
    env.wallet.clock = lambda: now[0]
    env.control.clock = lambda: now[0]
    env.wallet.config = SiteBudgetConfig("1000", 300)
    config = OptionalClassifierConfig()
    call_ids = []
    for _ in range(2):
        call_ids.append(unknown(env, env.reserve(), classifier=True, now=now[0]))
        record_failure(env.control, now[0], config, region_error())
        reopened = PortableSQL(env.control.database_path)
        assert region_circuit_open(reopened, now[0] + 1799)
        assert acquire_probe(reopened, now[0] + 1799, config) is None
        now[0] += 86400  # Expiry allows a probe; it never clears unknown usage.
    before = env.wallet.summary()
    for day in range(10):
        now[0] += 86400
        reopened = PortableSQL(env.control.database_path)
        assert acquire_probe(reopened, now[0], config) is None
        assert env.wallet.summary()["reserved"] == before["reserved"]
    assert before["reserved"] == dict(tokens=200, cost_nusd=2000)
    # A different user's main-answer route still has headroom after many days.
    env.wallet.reserve("other-answer", tokens=100, cost_nusd=1, track="agent")
    assert all(env.ledger.get_call(call)["state"] == "sent_unknown" for call in call_ids)
    write_off(env, call_ids[0])
    assert acquire_probe(env.control, now[0], config)


def test_probe_admission_is_atomic_between_independent_stores_and_crash_safe(sql_env):
    env, config, now = sql_env, OptionalClassifierConfig(), 1000.0

    def claim(_):
        return acquire_probe(PortableSQL(env.control.database_path), now, config)

    with ThreadPoolExecutor(max_workers=8) as pool:
        tokens = list(pool.map(claim, range(8)))
    token = next(t for t in tokens if t)
    assert sum(t is not None for t in tokens) == 1
    assert acquire_probe(env.control, now + 299, config) is None
    new = acquire_probe(env.control, now + 301, config)
    assert new and new != token
    release_probe(env.control, token)
    assert acquire_probe(env.control, now + 302, config) is None
    release_probe(env.control, new)
    assert acquire_probe(env.control, now + 302, config)


def test_runtime_cap_skips_without_new_intent_or_wallet_reservation(sql_env, monkeypatch):
    env = sql_env
    unknown(env, env.reserve(), classifier=True)
    ctx, calls, events = runtime_context(env, monkeypatch, AssertionError("must not send"))
    ctx.runtime.service.classifier_config = OptionalClassifierConfig(max_unreconciled_calls=1)
    before = env.wallet.summary()["reserved"]
    assert asyncio.run(answer_policy.classify(ctx, "synthetic")).kind == answer_policy.HYBRID
    assert not calls and ctx.state.retrieval_model_blocked
    assert env.wallet.summary()["reserved"] == before
    assert env.ledger.turn(ctx.turn_id)["reserved_tokens"] == 0
    assert env.ledger.get_call(ctx.turn_id + ":1") is None


def test_successful_probe_after_backoff_resets_circuit_but_preserves_old_unknown(
    sql_env, monkeypatch
):
    env = sql_env
    ctx, calls, events = runtime_context(env, monkeypatch, SystemOneError("invalid_response"))
    assert asyncio.run(answer_policy.classify(ctx, "first")).kind == answer_policy.HYBRID
    original = ctx.turn_id + ":1"
    now = env.ledger.clock() + 301
    env.ledger.clock = lambda: now
    result = NoulResult("jev-1.14", dict(A=0, B=1, C=0, D=0, E=0), SystemOneUsage(7, 0, 294))
    ctx, calls, events = runtime_context(env, monkeypatch, result)
    assert asyncio.run(answer_policy.classify(ctx, "second")).kind == answer_policy.GENERAL
    assert env.ledger.get_call(original)["state"] == "sent_unknown"
    assert env.ledger.get_call(ctx.turn_id + ":1")["state"] == "completed"
    token = acquire_probe(env.control, now, OptionalClassifierConfig())
    assert token
    release_probe(env.control, token)


@pytest.mark.parametrize("blocked", [False, True])
def test_execution_emits_real_planning_before_classifier_and_pending_has_no_answer(
    sql_env, monkeypatch, blocked
):
    if blocked:
        unknown(sql_env, sql_env.reserve())
    ctx, calls, events = runtime_context(sql_env, monkeypatch, region_error())
    host, state = ctx.runtime.service, ctx.state
    host.references = SimpleNamespace(resolve=lambda *a, **kw: [])
    host.skills.reference_arguments = lambda tool, arguments, refs: arguments
    host.skills.registry = SimpleNamespace(resolve=lambda *a: None)
    monkeypatch.setattr(execution, "_memory_replacements", lambda *a: set())
    from research_workbench.local_files import full_context

    monkeypatch.setattr(full_context, "check_selected_settings", lambda *a: None)

    class ReachedMaterials(Exception):
        pass

    async def stop_at_materials(*a):
        raise ReachedMaterials

    monkeypatch.setattr(full_context, "prepare_selected_context", stop_at_materials)
    body = dict(message="synthetic question", tool="auto_retrieval")
    body["arguments"] = dict(query=body["message"], automatic=True)
    if blocked:
        with pytest.raises(AgentRuntimeError) as error:
            asyncio.run(execution._retrieve(host, state, body))
        assert error.value.code == "usage_pending"
        assert not calls and not events and not hasattr(state, "local_answer")
    else:
        with pytest.raises(ReachedMaterials):
            asyncio.run(execution._retrieve(host, state, body))
        assert events == [
            ("thinking.delta", dict(phase="planning", status="started")),
            ("provider", {}),
            ("thinking.delta", dict(phase="planning", status="completed")),
        ]
        assert state.answer_policy.kind == answer_policy.HYBRID


def test_general_failure_exponential_backoff_and_config_override(sql_env, tmp_path):
    config = OptionalClassifierConfig(backoff_seconds=10, max_backoff_seconds=40)
    now = 1000.0
    for delay in (10, 20, 40, 40):
        token = acquire_probe(sql_env.control, now, config)
        assert token
        release_probe(sql_env.control, token)
        record_failure(sql_env.control, now, config, SystemOneError("http_error"))
        assert acquire_probe(sql_env.control, now + delay - 1, config) is None
        now += delay
    parsed = WorkbenchConfig.from_env(
        dict(
            WORKBENCH_ORIGIN="https://example.test",
            WORKBENCH_DATA_DIR=str(tmp_path / "data"),
            WORKBENCH_OPTIONAL_CLASSIFIER_REGION_COOLDOWN_SECONDS="2400",
            WORKBENCH_OPTIONAL_CLASSIFIER_MAX_UNRECONCILED_CALLS="1",
            WORKBENCH_OPTIONAL_CLASSIFIER_MAIN_ANSWER_TOKENS="32000",
            WORKBENCH_OPTIONAL_CLASSIFIER_MAIN_ANSWER_COST_NUSD="320000000",
        )
    )
    assert parsed.optional_classifier.region_cooldown_seconds == 2400
    assert parsed.optional_classifier.max_unreconciled_calls == 1
    assert parsed.optional_classifier.main_answer_tokens == 32000
    assert parsed.optional_classifier.main_answer_cost_nusd == 320000000
    assert {
        "WORKBENCH_OPTIONAL_CLASSIFIER_REGION_COOLDOWN_SECONDS",
        "WORKBENCH_OPTIONAL_CLASSIFIER_BACKOFF_SECONDS",
        "WORKBENCH_OPTIONAL_CLASSIFIER_MAX_BACKOFF_SECONDS",
        "WORKBENCH_OPTIONAL_CLASSIFIER_MAX_UNRECONCILED_CALLS",
    } <= CONFIG_KEYS


def test_decision_rag_region_failure_remains_unmarked_and_next_instance_uses_fts(
    sql_env, monkeypatch
):
    ctx, calls, events = runtime_context(sql_env, monkeypatch, region_error())
    client = MeteredSystemOneClient(ctx, ctx.runtime.service.systemone_client)

    async def retrieve(client):
        async with DecisionRAGEngine(make_tree(), client) as engine:
            return await engine.retrieve("needle")

    first = asyncio.run(retrieve(client))
    assert first.degraded and first.degrade_reason == "region_restricted"
    assert first.hits and len(calls) == 1
    with sql_env.control.connection() as db:
        assert not db.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key=?",
            (CLASSIFIER_MARKER_PREFIX + client.call_id,),
        ).fetchone()
    assert answer_policy.session_has_pending_send(context(sql_env, sql_env.reserve()))
    ctx.runtime.service.control_store = PortableSQL(sql_env.control.database_path)
    second = asyncio.run(retrieve(MeteredSystemOneClient(ctx, client.client)))
    assert second.mode == "fts5_fallback" and second.degrade_reason == "circuit_open"
    assert second.hits and len(calls) == 1


def terminal_service(env, monkeypatch):
    service = object.__new__(AgentRuntimeService)
    service.control_store, service.kb_store, service.ledger = env.control, env.kb, env.ledger
    service.clock, service.states, service.skills = env.ledger.clock, {}, SimpleNamespace()
    events, meta = [], {}

    class Journal:
        @staticmethod
        def metadata(db, turn):
            return dict(meta.get(turn, {}))

        def update_metadata(self, owner, turn, **kwargs):
            meta.setdefault(turn, {}).update(kwargs)

        def append(self, owner, turn, kind, payload):
            validate_event(kind, payload)
            events.append((kind, payload))
            if kind == "turn.completed":
                meta[turn]["completionPending"] = False

    service.journal = Journal()
    monkeypatch.setattr(env.ledger, "_finalize_optional_call", lambda *a: None)
    service._recovery_references = lambda *a, **kw: ([], False)
    service._report_arguments_unavailable = lambda *a: False
    return service, events, meta


def test_completed_answer_pending_dto_terminal_event_and_late_usage(sql_env, monkeypatch):
    env = sql_env
    turn = env.reserve()
    call = unknown(env, turn, classifier=True)
    answer = env.ledger.prepare_call(turn, 2, site_tokens=20, site_cost_nusd=200)
    env.ledger.mark_call_sent_unknown(answer["call_id"])
    env.ledger.complete_call(answer["call_id"], input_tokens=20, output_tokens=0, cost_nusd=200)
    service, events, meta = terminal_service(env, monkeypatch)
    meta[turn] = dict(completionPending=True, request=dict(message="synthetic"))
    assert service.finalize_completed_turn(env.owner, turn)["settlement_state"] == "pending"
    assert events == [("turn.completed", dict(status="completed", settlementState="pending"))]
    payload = service._project_turn(
        env.owner,
        turn,
        {},
        env.ledger.turn(turn),
        dict(
            turn=dict(session_id="session", state="completed", created_at=1, completed_at=2),
            meta=meta[turn],
            high=0,
            first=None,
            error=None,
            user=None,
        ),
    )
    assert json.loads(json.dumps(payload))["settlementState"] == "pending"
    assert payload["state"] == "completed" and payload["retryable"] is False
    monkeypatch.setattr(EventJournal, "metadata", staticmethod(lambda *a: {}))
    for _ in range(2):
        settled = env.ledger.reconcile_call_usage(
            call, input_tokens=7, output_tokens=0, cost_nusd=294
        )
        assert settled["settlement_state"] == "settled"
    assert env.wallet.summary()["reserved"] == dict(tokens=0, cost_nusd=0)
    assert env.ledger.turn(turn)["actual_cost_nusd"] == 494


def test_usage_pending_http_409_and_midstream_error_before_failed_terminal(
    sql_env, monkeypatch, caplog
):
    app = FastAPI()
    app.router.route_class = AgentRoute

    @app.get("/pending")
    async def pending():
        raise fail("usage_pending")

    async def request():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app), base_url="http://test"
        ) as c:
            return await c.get("/pending")

    response = asyncio.run(request())
    assert response.status_code == 409
    assert response.json()["detail"] == dict(
        code="usage_pending",
        message=safe_error_payload("usage_pending")["message"],
        retryable=False,
    )
    env, turn = sql_env, sql_env.reserve()
    service, events, meta = terminal_service(env, monkeypatch)
    state = TurnRuntimeState(turn, env.owner, "session", 1)
    with env.kb.transaction(env.owner) as db:
        db.execute("ALTER TABLE agent_turns ADD COLUMN completed_at REAL")
        db.execute("UPDATE agent_turns SET state='running' WHERE turn_id=?", (turn,))
    with caplog.at_level(logging.INFO):
        service._finish_storage(state, "failed", "usage_pending")
    assert [kind for kind, payload in events] == ["error", "turn.completed"]
    assert events[0][1]["code"] == "usage_pending" and not events[0][1]["retryable"]
    assert events[1][1] == dict(status="failed", settlementState="settled")
    assert not state.first_token_observed
    assert not any(r.getMessage() == "first_token" for r in caplog.records)
    assert env.ledger.turn(turn)["error_code"] == "usage_pending"


@pytest.mark.parametrize(
    "code", ["region_restricted", "http_error", "transport_error", "unsupported_content_encoding"]
)
def test_systemone_safe_error_log_whitelist_never_formats_payload_or_traceback(code):
    record = logging.LogRecord(
        "test", logging.ERROR, "private-url", 1, "systemone_request", (), None
    )
    record.error_code, record.http_status = code, 403
    record.body = record.url = record.authorization = "PRIVATE_SENTINEL"
    record.exc_text = "PRIVATE_SENTINEL"
    formatted = MetadataOnlyFormatter().format(record)
    assert json.loads(formatted[formatted.index("{") :])["error_code"] == code
    assert "PRIVATE_SENTINEL" not in formatted
    record.error_code = "PRIVATE_SENTINEL"
    assert "PRIVATE_SENTINEL" not in MetadataOnlyFormatter().format(record)


@pytest.mark.parametrize("status", [403, 451])
def test_actual_region_response_logs_safe_code_and_remains_delivered(status, caplog):
    def upstream(request):
        return wire_response(
            {
                "error": {
                    "type": "RegionError",
                    "message": "This model is not available in your country",
                }
            },
            status=status,
        )

    async def run():
        async with AsyncSystemOneDecisionClient(
            "synthetic-offline", transport=httpx.MockTransport(upstream)
        ) as client:
            with pytest.raises(SystemOneHTTPError) as error:
                await client.noul("synthetic state", {"A": "synthetic question"})
            assert error.value.delivery_state == "completed"

    with caplog.at_level(logging.INFO):
        asyncio.run(run())
    record = next(r for r in caplog.records if r.msg == "systemone_request")
    formatted = MetadataOnlyFormatter().format(record)
    metadata = json.loads(formatted[formatted.index("{") :])
    assert metadata["error_code"] == "region_restricted" and metadata["http_status"] == status
    assert type(metadata["elapsed_ms"]) is int
    assert "synthetic" not in formatted and "country" not in formatted


@pytest.mark.parametrize(
    "proxy,names,error,delivery",
    [
        (True, ["connection.connect_tcp.started"], httpx.ConnectTimeout, "not_sent"),
        (
            True,
            [
                "connection.connect_tcp.started",
                "connection.connect_tcp.complete",
                "http11.send_request_headers.started",
            ],
            httpx.ProxyError,
            "not_sent",
        ),
        (
            True,
            [
                "connection.connect_tcp.started",
                "connection.connect_tcp.complete",
                "connection.start_tls.started",
            ],
            httpx.ConnectError,
            "sent_unknown",
        ),
        (
            True,
            ["connection.start_tls.complete", "http11.send_request_headers.started"],
            httpx.ProxyError,
            "sent_unknown",
        ),
        (True, ["connection.start_tls.complete"], httpx.ReadTimeout, "sent_unknown"),
        (False, ["connection.connect_tcp.started"], httpx.ConnectTimeout, "not_sent"),
        (
            False,
            ["connection.connect_tcp.started", "connection.connect_tcp.complete"],
            httpx.ConnectTimeout,
            "sent_unknown",
        ),
    ],
)
def test_answer_transport_phase_proof_never_clears_post_connect_uncertainty(
    proxy, names, error, delivery
):
    async def upstream(request):
        for name in names:
            await request.extensions["trace"](name, {})
        raise error("synthetic")

    async def run():
        async with OpenAICompatibleAnswerLLMClient(
            AnswerLLMConfig(
                api_key="synthetic-offline", proxy="http://127.0.0.1:18081" if proxy else None
            ),
            transport=httpx.MockTransport(upstream),
        ) as client:
            with pytest.raises(AnswerLLMError) as caught:
                async for _ in client.stream([dict(role="user", content="synthetic")]):
                    pass
            assert caught.value.delivery_state == delivery

    asyncio.run(run())


@pytest.mark.parametrize("status", [403, 502])
def test_answer_http_failure_without_usage_is_never_provably_unsent(status):
    async def run():
        async with OpenAICompatibleAnswerLLMClient(
            AnswerLLMConfig(api_key="synthetic-offline"),
            transport=httpx.MockTransport(
                lambda req: httpx.Response(status, json={"error": "synthetic"})
            ),
        ) as client:
            with pytest.raises(AnswerLLMError) as error:
                async for _ in client.stream([dict(role="user", content="synthetic")]):
                    pass
            assert error.value.delivery_state == "sent_unknown"

    asyncio.run(run())
