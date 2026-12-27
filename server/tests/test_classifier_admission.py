"""Real Jev upper-bound reservations and interleaved durable probe results."""

import asyncio
import threading
from concurrent.futures import ThreadPoolExecutor

import pytest
from test_gennova_9470_accounting import PortableSQL
from test_gennova_9470_accounting import sql_env as _sql_env
from test_ordinary_qa_resilience import region_error, runtime_context

from research_workbench.agent_runtime import answer_policy
from research_workbench.agent_runtime.optional_classification import (
    ClassificationSkipped,
    OptionalClassifierConfig,
    acquire_probe,
    finish_probe,
    record_failure,
)
from research_workbench.agent_runtime.sse import AgentRuntimeError
from research_workbench.retrieval.systemone_client import SystemOneError, SystemOneTransportError
from research_workbench.site_budget import SiteBudgetConfig

sql_env = _sql_env
TOKENS, COST = 64000, 2688000


@pytest.mark.parametrize(
    "limit,held,usd,expected",
    [
        (128000, 0, "30", 1),
        (63999, 0, "30", 0),
        (128000, 1, "30", 0),
        (1000000, 0, "0.642687999", 0),
    ],
)
def test_real_jev_reservation_preserves_both_main_answer_margins(
    sql_env, monkeypatch, limit, held, usd, expected
):
    env = sql_env
    now = [env.ledger.clock()]
    env.ledger.clock = env.control.clock = env.wallet.clock = lambda: now[0]
    env.wallet.config = SiteBudgetConfig(usd, limit)
    if held:
        env.wallet.reserve("other", tokens=held, cost_nusd=0, track="agent")
    total = 0
    for day in range(3):
        ctx, calls, _ = runtime_context(env, monkeypatch, region_error())
        before = env.wallet.summary()["reserved"]
        assert asyncio.run(answer_policy.classify(ctx, "synthetic")).kind == answer_policy.HYBRID
        total += len(calls)
        if calls:
            assert env.ledger.get_call(ctx.turn_id + ":1")["state"] == "sent_unknown"
        else:
            assert env.ledger.get_call(ctx.turn_id + ":1") is None
            assert env.ledger.turn(ctx.turn_id)["reserved_tokens"] == 0
            assert env.wallet.summary()["reserved"] == before
        now[0] += 86400
        # Initial request admission stays possible; no hidden prepared intent.
        with env.control.connection() as db:
            env.wallet.ensure_available(db)
    assert total == expected
    assert env.wallet.summary()["reserved"]["tokens"] == held + expected * TOKENS
    assert env.wallet.summary()["reserved"]["cost_nusd"] == expected * COST
    env.wallet.reserve("main-answer", tokens=1, cost_nusd=1, track="agent")
    if limit == 128000 and not held and usd == "30":
        env.wallet.reserve("ordinary-answer", tokens=63999, cost_nusd=639999999, track="agent")


def test_optional_reservation_and_main_answer_concurrency_share_one_writer(sql_env):
    env = sql_env
    env.wallet.config = SiteBudgetConfig("30", 128000)
    config = OptionalClassifierConfig()
    turn = env.reserve()
    probe = acquire_probe(env.control, env.ledger.clock(), config)

    def optional():
        try:
            call = env.ledger.prepare_classifier_call(
                turn,
                1,
                probe=probe,
                config=config,
                site_tokens=TOKENS,
                site_cost_nusd=COST,
                model_id="jev-1.14",
                canonical_id="typesafe/jev-1.14.0",
                price_version=env.ledger.turn(turn)["price_version"],
            )
            return call["call_id"]
        except ClassificationSkipped:
            return None

    def answer():
        return env.wallet.reserve("main", tokens=TOKENS, cost_nusd=COST, track="agent")

    with ThreadPoolExecutor(max_workers=2) as pool:
        a, b = pool.submit(optional), pool.submit(answer)
        call, main = a.result(), b.result()
    assert main["tokens"] == TOKENS
    assert env.wallet.summary()["reserved"]["tokens"] in (TOKENS, 2 * TOKENS)
    # If main wins, optional rolls back; if optional wins it reserved main's margin.
    assert (env.ledger.get_call(turn + ":1") is not None) == (call is not None)
    finish_probe(env.control, probe, env.ledger.clock(), config)


def test_half_open_lease_survives_prepared_marker_until_result(sql_env, monkeypatch):
    env = sql_env
    ctx, calls, _ = runtime_context(env, monkeypatch, region_error())
    service = ctx.runtime.service
    record_failure(
        env.control, service.clock() - 301, service.classifier_config, SystemOneError("http_error")
    )

    async def run():
        entered, release = asyncio.Event(), asyncio.Event()
        original = service.systemone_client.noul

        async def paused(*args, **kwargs):
            entered.set()
            await release.wait()
            return await original(*args, **kwargs)

        service.systemone_client.noul = paused
        task = asyncio.create_task(answer_policy.classify(ctx, "synthetic"))
        await asyncio.wait_for(entered.wait(), 2)
        try:
            assert (
                acquire_probe(
                    PortableSQL(env.control.database_path),
                    service.clock(),
                    service.classifier_config,
                )
                is None
            )
        finally:
            release.set()
            await task

    asyncio.run(run())


def test_late_success_cannot_clear_newer_ordinary_failure_or_replacement_lease(sql_env):
    env, config, now = sql_env, OptionalClassifierConfig(), 1000.0
    a = acquire_probe(env.control, now, config)
    record_failure(
        PortableSQL(env.control.database_path), now, config, SystemOneError("http_error")
    )
    assert finish_probe(env.control, a, now, config, success=True)
    assert acquire_probe(env.control, now + 299, config) is None
    b = acquire_probe(env.control, now + 301, config)
    assert b and b.generation > a.generation
    assert not finish_probe(env.control, a, now + 301, config, success=True)
    assert acquire_probe(env.control, now + 302, config) is None
    finish_probe(env.control, b, now + 302, config, error=SystemOneError("http_error"))
    assert acquire_probe(env.control, now + 601, config) is None


def test_classifier_sql_and_circuit_cleanup_use_worker_handoffs(sql_env, monkeypatch):
    from contextlib import contextmanager

    from research_workbench.agent_runtime import context_work

    ctx, _, _ = runtime_context(sql_env, monkeypatch, region_error())
    loop_thread = threading.get_ident()
    connection = sql_env.control.connection
    observed = []

    @contextmanager
    def checked_connection():
        observed.append(threading.get_ident())
        assert threading.get_ident() != loop_thread
        with connection() as db:
            yield db

    async def run_sync(callback, **kwargs):
        return await asyncio.to_thread(callback, ctx)

    async def work(service, state, callback, **kwargs):
        return await asyncio.to_thread(callback, service, state)

    monkeypatch.setattr(sql_env.control, "connection", checked_connection)
    monkeypatch.setattr(context_work, "context_work", work)
    ctx.run_sync = run_sync
    assert asyncio.run(answer_policy.classify(ctx, "synthetic")).kind == answer_policy.HYBRID
    assert observed and all(identity != loop_thread for identity in observed)


def test_unsent_claim_requires_durable_not_started_receipt(sql_env, monkeypatch):
    ctx, _, _ = runtime_context(
        sql_env, monkeypatch, SystemOneTransportError("transport_error", delivery_state="not_sent")
    )
    monkeypatch.setattr(sql_env.ledger, "mark_call_provably_unsent", lambda *a, **kw: None)
    with pytest.raises(AgentRuntimeError):
        asyncio.run(answer_policy.classify(ctx, "synthetic"))
    assert sql_env.ledger.get_call(ctx.turn_id + ":1")["state"] == "sent_unknown"
    assert sql_env.ledger.settle_turn_if_reconciled(ctx.turn_id)["settlement_state"] == "pending"
