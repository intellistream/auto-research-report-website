"""Portable SQLite accounting matrix, not a replacement for Linux path-watcher tests.

The fixture only replaces database opening with a test-owned SQLite backend;
the production control SQL primitives, ledger and site wallet run unchanged.
No production filesystem guard is patched and no live credential is opened.
"""

import asyncio
import errno
import json
import sqlite3
import time
from contextlib import contextmanager
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest

from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
    build_configured_answer_client,
)
from research_workbench.agent_runtime.gennova_9470_client import Gennova9470Client
from research_workbench.agent_runtime.ledger import AgentLedgerManager
from research_workbench.agent_runtime.model_provider_policy import (
    GENNOVA_CANONICAL_ID,
    GENNOVA_MODEL,
    GENNOVA_PRICE_VERSION,
    GENNOVA_PROVIDER,
    Gennova9470Settings,
    ProviderCredential,
)
from research_workbench.agent_runtime.provider_metering import (
    AttemptSpec,
    DeliveryEvidence,
    LedgerMeteringHooks,
)
from research_workbench.agent_runtime.sse import AgentRuntimeError
from research_workbench.agent_storage.control_schema import CONTROL_DDL, ControlPlaneStore
from research_workbench.retrieval.transport_security import SecretValue
from research_workbench.site_budget import SiteBudget, SiteBudgetConfig

OWNER = "11111111-1111-4111-8111-111111111111"


class PortableSQL(ControlPlaneStore):
    def __init__(self, path):
        self.database_path, self.clock, self.revocation_dir = path, time.time, None

    @contextmanager
    def connection(self):
        db = sqlite3.connect(self.database_path, timeout=5)
        db.row_factory = sqlite3.Row
        try:
            yield db
        finally:
            db.close()

    @contextmanager
    def transaction(self):
        with self.connection() as db:
            db.execute("BEGIN IMMEDIATE")
            try:
                yield db
                db.commit()
            except BaseException:
                db.rollback()
                raise


@pytest.fixture
def sql_env(tmp_path):
    control = PortableSQL(tmp_path / "control.sqlite")
    with control.connection() as db:
        db.executescript(
            CONTROL_DDL
            + """
        CREATE TABLE wb_runtime_meta(key TEXT PRIMARY KEY,value TEXT);
        CREATE TABLE wb_auth_members(user_id TEXT PRIMARY KEY,role TEXT,status TEXT,authz_version INTEGER);
        """
        )
        db.execute("INSERT INTO wb_auth_members VALUES(?,'researcher','active',1)", (OWNER,))
        db.execute(
            "INSERT INTO wb_agent_meta(owner_user_id,daily_turn_limit,daily_token_limit,daily_cost_nusd_limit,execution_limit,stream_limit,burst_60s_limit,state,updated_at) VALUES(?,100,100000000,1000000000000,100,10,1000,'ready',?)",
            (OWNER, time.time()),
        )
        db.commit()
    private = PortableSQL(tmp_path / "private.sqlite")
    with private.connection() as db:
        db.executescript("""
        CREATE TABLE agent_turns(turn_id TEXT PRIMARY KEY,state TEXT,session_id TEXT);
        CREATE TABLE agent_sessions(session_id TEXT PRIMARY KEY,deleted_at REAL);
        CREATE TABLE kb_tombstones(source_type TEXT,source_id TEXT,permanently_blocked INTEGER);
        CREATE TABLE agent_messages(turn_id TEXT,role TEXT,source_refs_json TEXT);
        CREATE TABLE agent_memories(memory_id TEXT,state TEXT,body TEXT);
        CREATE TABLE agent_memory_meta(memory_id TEXT,slot_key TEXT,condition_key TEXT,scope TEXT,study_id TEXT,manual_lock INTEGER);
        CREATE TABLE agent_memory_runs(turn_id TEXT PRIMARY KEY,policy_version TEXT,status TEXT,started_at REAL,deadline_at REAL,call_id TEXT);
        """)

    class KB:
        data_dir = tmp_path

        @contextmanager
        def connection(self, owner):
            assert owner == OWNER
            with private.connection() as db:
                yield db

        existing_readonly_connection = connection

        @contextmanager
        def transaction(self, owner):
            assert owner == OWNER
            with private.transaction() as db:
                yield db

    kb = KB()
    control.site_budget = SiteBudget(control, SiteBudgetConfig("1000", 100_000_000))
    ledger = AgentLedgerManager(control, kb)

    def reserve():
        turn = str(uuid4())
        control.reserve_agent_turn(
            OWNER,
            "session",
            turn_id=turn,
            idempotency_digest=turn,
            request_digest=turn,
            authz_version=1,
            reserved_tokens=0,
            reserved_cost_nusd=0,
            price_version="opencode-go-list-cost-v1",
        )
        with kb.transaction(OWNER) as db:
            db.execute("INSERT INTO agent_turns VALUES(?,'completed','session')", (turn,))
            db.execute("INSERT INTO agent_messages VALUES(?,'user','[]')", (turn,))
        return turn

    return SimpleNamespace(
        control=control,
        kb=kb,
        ledger=ledger,
        wallet=control.site_budget,
        reserve=reserve,
        owner=OWNER,
        tmp_path=tmp_path,
    )


def active_settings():
    return Gennova9470Settings(
        mode="primary",
        credential=ProviderCredential(GENNOVA_PROVIDER, SecretValue("synthetic-9470-only")),
    )


def first_spec(logical="logical", deadline=None):
    return AttemptSpec(
        logical,
        1,
        GENNOVA_PROVIDER,
        GENNOVA_MODEL,
        GENNOVA_CANONICAL_ID,
        GENNOVA_PRICE_VERSION,
        deadline or time.monotonic() + 5,
    )


def next_spec(first):
    return replace(
        first,
        sequence=2,
        provider="opencode",
        model="deepseek-v4.1-flash",
        canonical_id="opencode/deepseek-v4.1-flash",
        price_version="opencode-go-list-cost-v1",
    )


def primary_response(text="ok", *, usage=True):
    events = [{"type": "response.output_text.delta", "delta": text}]
    response = dict(status="completed", model=GENNOVA_MODEL)
    if usage:
        response["usage"] = dict(input_tokens=10, output_tokens=2)
    events.append(dict(type="response.completed", response=response))
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        content="".join("data: " + json.dumps(event) + "\n\n" for event in events).encode(),
    )


def go_response(text="ok", *, usage=True):
    events = [dict(choices=[dict(delta=dict(content=text), finish_reason="stop")])]
    if usage:
        events.append(
            dict(
                choices=[],
                usage=dict(
                    prompt_tokens=12,
                    completion_tokens=3,
                    opencode=dict(billing_source="go", list_cost="0.000000007"),
                ),
            )
        )
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        content=(
            "".join("data: " + json.dumps(event) + "\n\n" for event in events) + "data: [DONE]\n\n"
        ).encode(),
    )


def cf_response(extra=""):
    return httpx.Response(
        502,
        headers={"server": "cloudflare", "content-type": "text/html"},
        content=(
            '<html><head><title>502: Bad gateway</title></head><body><div id="cf-wrapper">'
            '<div id="cf-error-details">502 Bad gateway Cloudflare</div></div>'
            + extra
            + "</body></html>"
        ).encode(),
    )


def route_client(monkeypatch, handler, *, config=None):
    requests = []

    def dispatch(request):
        requests.append(request)
        return handler(request)

    transport = httpx.MockTransport(dispatch)
    import research_workbench.agent_runtime.gennova_9470_client as module

    original = Gennova9470Client
    monkeypatch.setattr(module, "Gennova9470Client", lambda key: original(key, transport=transport))
    client = build_configured_answer_client(
        config
        or AnswerLLMConfig(api_key="synthetic-opencode-only", proxy="http://127.0.0.1:18081"),
        active_settings(),
        client_factory=lambda cfg: OpenAICompatibleAnswerLLMClient(cfg, transport=transport),
    )
    return client, requests


def physical_rows(env, turn):
    with env.control.connection() as db:
        return [
            dict(row)
            for row in db.execute(
                "SELECT * FROM wb_agent_calls WHERE turn_id=? ORDER BY call_id", (turn,)
            )
        ]


async def paid_stream(env, client, turn, *, cancel=None, logical="logical"):
    async def prepare(attempt):
        return env.ledger.prepare_provider_attempt(
            turn, attempt.sequence, attempt, site_tokens=1000, site_cost_nusd=100
        )

    async def barrier(attempt, handle):
        env.ledger.mark_call_sent_unknown(handle["call_id"])

    async def run(operation, *args, **kwargs):
        return operation(*args, **kwargs)

    hooks = LedgerMeteringHooks(env.ledger, prepare, barrier, run)
    return [
        chunk
        async for chunk in client.metered_stream(
            [{"role": "user", "content": "controlled material"}],
            hooks=hooks,
            logical_id=logical,
            deadline=time.monotonic() + 2,
            cancel_event=cancel,
        )
    ]


def test_completed_primary_real_tokens_zero_cash(sql_env, monkeypatch):
    env, turn = sql_env, sql_env.reserve()
    client, requests = route_client(monkeypatch, lambda _: primary_response())

    async def run():
        try:
            await paid_stream(env, client, turn)
        finally:
            await client.aclose()

    asyncio.run(run())
    (row,) = physical_rows(env, turn)
    assert (row["provider"], row["input_tokens"], row["output_tokens"], row["cost_nusd"]) == (
        GENNOVA_PROVIDER,
        10,
        2,
        0,
    )
    assert row["price_version"] == GENNOVA_PRICE_VERSION and row["state"] == "completed"
    assert env.wallet.summary()["reserved"] == dict(tokens=0, cost_nusd=0)
    assert env.ledger.settle_turn_if_reconciled(turn)["settlement_state"] == "settled"
    assert len(requests) == 1


def test_cf_fallback_preserves_primary_held_and_overall_pending(sql_env, monkeypatch):
    env, turn = sql_env, sql_env.reserve()
    client, requests = route_client(
        monkeypatch,
        lambda req: cf_response() if req.url.host == "coder-9470.sage.org.ai" else go_response(),
    )

    async def run():
        try:
            await paid_stream(env, client, turn)
        finally:
            await client.aclose()

    asyncio.run(run())
    first, second = physical_rows(env, turn)
    assert first["provider"] == GENNOVA_PROVIDER and first["state"] == "sent_unknown"
    assert second["provider"] == "opencode" and second["cost_nusd"] == 7
    assert env.wallet.summary()["reserved"] == dict(tokens=1000, cost_nusd=100)
    assert env.ledger.settle_turn_if_reconciled(turn)["settlement_state"] == "pending"
    assert env.ledger.turn(turn)["reserved_cost_nusd"] == 200
    assert len(requests) == 2
    assert requests[0].headers["authorization"] == "Bearer synthetic-9470-only"
    assert requests[1].headers["authorization"] == "Bearer synthetic-opencode-only"
    with pytest.raises(Exception):
        env.ledger.prepare_provider_attempt(
            turn, 3, next_spec(first_spec()), site_tokens=1000, site_cost_nusd=100
        )


@pytest.mark.parametrize(
    "element",
    [
        '<meta name="description" content="synthetic model answer paragraph">',
        '<meta name="viewport" content="synthetic model answer paragraph">',
        '<div content="synthetic model answer paragraph"></div>',
        '<div class="cf-error-details synthetic-answer"></div>',
        '<a href="https://example.test/synthetic-answer">Cloudflare</a>',
        '<link href="/synthetic-answer" rel="stylesheet">',
    ],
)
def test_cf_unknown_attributes_never_authorize_second_physical_send(sql_env, monkeypatch, element):
    env, turn = sql_env, sql_env.reserve()
    client, sent = route_client(
        monkeypatch,
        lambda req: cf_response(element)
        if req.url.host == "coder-9470.sage.org.ai"
        else go_response(),
    )

    async def run():
        try:
            with pytest.raises(AnswerLLMError):
                await paid_stream(env, client, turn)
        finally:
            await client.aclose()

    asyncio.run(run())
    assert len(sent) == 1
    assert sent[0].url.host == "coder-9470.sage.org.ai"
    (row,) = physical_rows(env, turn)
    assert row["provider"] == GENNOVA_PROVIDER and row["state"] == "sent_unknown"
    assert row["price_version"] == GENNOVA_PRICE_VERSION
    assert env.wallet.summary()["reserved"] == dict(tokens=1000, cost_nusd=100)
    assert env.ledger.turn(turn)["reserved_cost_nusd"] == 100
    assert env.ledger.settle_turn_if_reconciled(turn)["settlement_state"] == "pending"


@pytest.mark.parametrize(
    "failure",
    [
        "timeout",
        "no_usage",
        "first_sse",
        "partial",
        "generic_500",
        "cf_usage",
        "cf_body",
        "cf_sse",
        "cf_encoded",
        "cf_truncated",
        "cf_fake_header",
    ],
)
def test_uncertainty_and_cf_negative_cases_never_send_twice(sql_env, monkeypatch, failure):
    env, turn = sql_env, sql_env.reserve()

    def handler(_):
        if failure == "timeout":
            raise httpx.ReadTimeout("controlled timeout")
        if failure == "no_usage":
            return primary_response(usage=False)
        if failure in {"first_sse", "partial"}:
            data = (
                {"type": "response.created"}
                if failure == "first_sse"
                else {"type": "response.output_text.delta", "delta": "partial"}
            )
            return httpx.Response(
                200,
                headers={"content-type": "text/event-stream"},
                content=("data: " + json.dumps(data) + "\n\n").encode(),
            )
        if failure == "generic_500":
            return httpx.Response(500)
        response = cf_response(
            {
                "cf_usage": '<p>{"usage":{}}</p>',
                "cf_body": "<p>model answer</p>",
                "cf_sse": "<p>data: response</p>",
                "cf_encoded": "<p>%2575sage</p>",
            }.get(failure, "")
        )
        if failure == "cf_truncated":
            return httpx.Response(502, headers=response.headers, content=response.content[:-7])
        if failure == "cf_fake_header":
            response.headers["server"] = "fake"
        return response

    client, requests = route_client(monkeypatch, handler)

    async def run():
        try:
            with pytest.raises(AnswerLLMError):
                await paid_stream(env, client, turn)
        finally:
            await client.aclose()

    asyncio.run(run())
    (first,) = physical_rows(env, turn)
    assert first["state"] == "sent_unknown" and len(requests) == 1
    assert env.wallet.summary()["reserved"]["cost_nusd"] == 100


def test_fallback_budget_denial_rolls_back_second_intent(sql_env, monkeypatch):
    env, turn = sql_env, sql_env.reserve()
    env.wallet.config = SiteBudgetConfig("0.00000015", 10000)
    client, requests = route_client(monkeypatch, lambda _: cf_response())

    async def run():
        try:
            with pytest.raises(AgentRuntimeError) as error:
                await paid_stream(env, client, turn)
            assert error.value.code == "site_budget_exhausted"
        finally:
            await client.aclose()

    asyncio.run(run())
    assert len(requests) == 1 and len(physical_rows(env, turn)) == 1
    assert env.wallet.summary()["reserved"]["cost_nusd"] == 100
    assert env.ledger.turn(turn)["reserved_cost_nusd"] == 100


def test_confirmed_rejection_is_distinct_from_tcp_unsent(sql_env, monkeypatch):
    env, turn = sql_env, sql_env.reserve()
    client, requests = route_client(
        monkeypatch,
        lambda req: httpx.Response(429, json={"error": {"code": "concurrency_limit"}})
        if req.url.host == "coder-9470.sage.org.ai"
        else go_response(),
    )

    async def run():
        try:
            await paid_stream(env, client, turn)
        finally:
            await client.aclose()

    asyncio.run(run())
    first, second = physical_rows(env, turn)
    assert first["state"] == "not_started" and second["state"] == "completed"
    with env.control.connection() as db:
        proof = json.loads(
            db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?",
                ("gennova9470:rejection:" + first["call_id"],),
            ).fetchone()[0]
        )
    assert proof["request_sent"] is True and proof["generation_started"] is False
    assert len(requests) == 2 and env.wallet.summary()["reserved"]["cost_nusd"] == 0


def test_optional_group_two_attempts_old_marker_and_cancel_cleanup(sql_env):
    env, turn = sql_env, sql_env.reserve()
    first = first_spec()
    one = env.ledger.prepare_optional_call(
        turn,
        site_tokens=100,
        site_cost_nusd=10,
        model_id=first.model,
        canonical_id=first.canonical_id,
        attempt=first,
    )
    env.ledger.mark_call_sent_unknown(one["call_id"])
    env.ledger.record_provider_unknown(
        one["call_id"],
        first,
        DeliveryEvidence("cloudflare_gateway_html", "cloudflare_gateway_html", "response", 502),
    )
    two = env.ledger.prepare_optional_call(
        turn,
        site_tokens=100,
        site_cost_nusd=10,
        model_id="deepseek-v4.1-flash",
        canonical_id="opencode/deepseek-v4.1-flash",
        attempt=next_spec(first),
    )
    with pytest.raises(Exception):
        env.ledger.prepare_optional_call(
            turn,
            site_tokens=100,
            site_cost_nusd=10,
            model_id="deepseek-v4.1-flash",
            canonical_id="opencode/deepseek-v4.1-flash",
            attempt=next_spec(first),
        )
    env.ledger._finalize_optional_call(turn, ())
    assert env.ledger.get_call(one["call_id"])["state"] == "sent_unknown"
    assert env.ledger.get_call(two["call_id"])["state"] == "not_started"
    assert env.wallet.summary()["reserved"]["cost_nusd"] == 10
    old_turn = env.reserve()
    old = env.ledger.prepare_optional_call(
        old_turn,
        site_tokens=100,
        site_cost_nusd=10,
        model_id="deepseek-v4.1-flash",
        canonical_id="opencode/deepseek-v4.1-flash",
    )
    env.ledger._finalize_optional_call(old_turn, ())
    assert env.ledger.get_call(old["call_id"])["state"] == "not_started"


def test_generic_unknown_and_cross_logical_proof_never_bypass_gate(sql_env):
    env, turn = sql_env, sql_env.reserve()
    first = first_spec()
    row = env.ledger.prepare_provider_attempt(turn, 1, first, site_tokens=100, site_cost_nusd=10)
    env.ledger.mark_call_sent_unknown(row["call_id"])
    with pytest.raises(Exception):
        env.ledger.prepare_provider_attempt(
            turn, 2, next_spec(first), site_tokens=100, site_cost_nusd=10
        )
    with pytest.raises(Exception):
        env.ledger.record_provider_unknown(
            row["call_id"],
            first_spec("other"),
            DeliveryEvidence("cloudflare_gateway_html", "cloudflare_gateway_html", "response", 502),
        )
    with pytest.raises(Exception):
        env.ledger.record_confirmed_rejection(row["call_id"], DeliveryEvidence())
    assert env.ledger.get_call(row["call_id"])["state"] == "sent_unknown"


@pytest.mark.parametrize("outcome", ["missing_usage", "known_receipt_error", "unsent"])
def test_fallback_failure_does_not_add_third_send_or_hide_go_receipt(sql_env, monkeypatch, outcome):
    env, turn = sql_env, sql_env.reserve()

    async def supplier(request):
        if request.url.host == "coder-9470.sage.org.ai":
            return httpx.Response(429, json={"error": {"code": "concurrency_limit"}})
        if outcome == "missing_usage":
            return go_response(usage=False)
        if outcome == "known_receipt_error":
            response = go_response("partial")
            return httpx.Response(
                200,
                headers=response.headers,
                content=response.content.replace(b"data: [DONE]\n\n", b"data: {invalid-json}\n\n"),
            )
        await request.extensions["trace"]("connection.connect_tcp.started", {})
        await request.extensions["trace"]("connection.connect_tcp.failed", {})
        try:
            raise OSError(errno.ECONNREFUSED, "controlled refusal")
        except OSError as error:
            raise httpx.ConnectError("controlled refusal") from error

    client, requests = route_client(monkeypatch, supplier)

    async def run():
        try:
            with pytest.raises(AnswerLLMError) as error:
                await paid_stream(env, client, turn)
            if outcome == "known_receipt_error":
                assert error.value.usage.cost_nusd == 7
                assert not error.value.usage.done
        finally:
            await client.aclose()

    asyncio.run(run())
    first, second = physical_rows(env, turn)
    assert first["state"] == "not_started" and len(requests) == 2
    if outcome == "missing_usage":
        assert second["state"] == "sent_unknown"
        assert env.wallet.summary()["reserved"]["cost_nusd"] == 100
    elif outcome == "known_receipt_error":
        assert second["state"] == "completed" and second["cost_nusd"] == 7
        assert env.wallet.summary()["used"]["cost_nusd"] == 7
    else:
        assert second["state"] == "not_started"
        assert env.wallet.summary()["reserved"]["cost_nusd"] == 0


def test_rejection_proof_cannot_refund_a_cross_provider_tuple(sql_env):
    env, turn = sql_env, sql_env.reserve()
    row = env.ledger.prepare_call(
        turn,
        1,
        provider=GENNOVA_PROVIDER,
        model_id="wrong-model",
        canonical_id="wrong-model",
        site_tokens=100,
        site_cost_nusd=10,
    )
    env.ledger.mark_call_sent_unknown(row["call_id"])
    with pytest.raises(AgentRuntimeError):
        env.ledger.record_confirmed_rejection(
            row["call_id"],
            DeliveryEvidence("confirmed_rejection", "concurrency_limit", "response", 429),
        )
    assert env.wallet.summary()["reserved"]["cost_nusd"] == 10
