"""Offline history/reconnect projections over real control ledger SQL."""

import asyncio
from types import SimpleNamespace

import httpx
import pytest
from fastapi import FastAPI
from pydantic import TypeAdapter, ValidationError
from test_gennova_9470_accounting import first_spec
from test_gennova_9470_accounting import sql_env as _sql_env
from test_ordinary_qa_resilience import unknown, write_off

from research_workbench.agent_runtime import api
from research_workbench.agent_runtime.answer_llm import _usage
from research_workbench.agent_runtime.charge_receipt import charge_receipt
from research_workbench.agent_runtime.http_contracts import ChargeReceipt
from research_workbench.agent_runtime.model_provider_policy import FLASH_MODEL
from research_workbench.agent_runtime.sse import AgentRuntimeError, fail, validate_event

sql_env = _sql_env


def read(env, turn, **changes):
    state = env.ledger.turn(turn)["state"]
    payload = dict(
        turnId=turn,
        state="failed",
        sessionId="session",
        requestedSkill=None,
        referencesUnavailable=False,
        settlementState="settled" if state in {"settled", "released"} else "pending",
    )
    receipt = charge_receipt(env.control, env.owner, payload | changes)
    return TypeAdapter(ChargeReceipt).validate_python(receipt)


def answer(env, turn, index, cost, tokens=10, *, version=None):
    call = env.ledger.prepare_call(
        turn,
        index,
        price_version=version,
        model_id=FLASH_MODEL,
        canonical_id="opencode/" + FLASH_MODEL,
        site_tokens=100,
        site_cost_nusd=1000,
    )["call_id"]
    env.ledger.mark_call_sent_unknown(call)
    if cost is not None:
        env.ledger.complete_call(call, input_tokens=tokens, output_tokens=0, cost_nusd=cost)
    return call


@pytest.mark.parametrize("version", ["list-2026-12", "opencode-go-list-cost-v1", "unknown"])
def test_answer_list_cost_provenance(sql_env, version):
    env = sql_env
    turn = env.reserve()
    usage = dict(prompt_tokens=10, completion_tokens=0, opencode={"list_cost": "0.000000017"})
    amount = _usage(usage)["cost_nusd"]
    assert amount == 17
    assert _usage(usage | {"opencode": {}})["cost_nusd"] is None
    answer(env, turn, 1, amount, version=version)
    env.ledger.settle_turn_if_reconciled(turn)
    receipt = read(env, turn, state="completed")
    assert receipt["amountNusd"] == (None if version == "unknown" else "17")


def test_failed_history_all_calls_and_reconnect(sql_env):
    env = sql_env
    turn, other = env.reserve(), env.reserve()
    answer(env, other, 1, 999)
    answer(env, turn, 1, 73)
    last = answer(env, turn, 2, None)
    assert env.ledger.settle_turn_if_reconciled(turn)["settlement_state"] == "pending"
    assert read(env, turn) == dict(version=1, turnId=turn, status="pending", amountNusd=None)
    env.ledger.complete_call(last, input_tokens=12, output_tokens=7, cost_nusd=29)
    env.ledger.settle_turn_if_reconciled(turn, error_code="provider_unavailable")
    before = env.wallet.summary()
    for _ in range(2):
        assert read(env, turn) == dict(version=1, turnId=turn, status="charged", amountNusd="102")
    assert env.wallet.summary() == before
    assert read(env, other)["status"] == "pending"
    assert read(env, turn, state="running")["amountNusd"] is None
    assert read(env, turn, settlementState="pending")["amountNusd"] is None


@pytest.mark.parametrize("version", ["list-2026-12", "opencode-go-list-cost-v1"])
@pytest.mark.parametrize("prefix", [0, 31])
def test_legacy_completed_call_without_cost_hides_entire_total(sql_env, version, prefix):
    env = sql_env
    turn = env.reserve()
    if prefix:
        answer(env, turn, 1, prefix)
    call = answer(env, turn, 2, None, version=version)
    row = env.ledger.get_call(call)
    # The legacy writer defaults omitted cost_nusd to zero even with real usage.
    env.control.record_agent_call(
        turn,
        call_id=call,
        provider=row["provider"],
        model_id=row["model_id"],
        canonical_id=row["canonical_id"],
        usage_identity=row["usage_identity"],
        price_version=row["price_version"],
        state="completed",
        input_tokens=11,
        output_tokens=2,
    )
    env.ledger.settle_turn_if_reconciled(turn)
    assert read(env, turn) == dict(version=1, turnId=turn, status="unavailable", amountNusd=None)


@pytest.mark.parametrize("status", ["pending", "unavailable", "charged", "not_charged"])
@pytest.mark.parametrize("amount", [None, "0", "31", "01", 0])
def test_receipt_status_requires_matching_amount(status, amount):
    payload = dict(version=1, turnId="turn", status=status, amountNusd=amount)
    adapter = TypeAdapter(ChargeReceipt)
    expected = {"pending": None, "unavailable": None, "charged": "31", "not_charged": "0"}
    if amount == expected[status]:
        assert adapter.validate_python(payload) == payload
    else:
        with pytest.raises(ValidationError):
            adapter.validate_python(payload)


@pytest.mark.parametrize("kind", ["release", "not_started", "self_hosted"])
def test_verified_no_charge(sql_env, kind):
    env = sql_env
    turn = env.reserve()
    if kind == "release":
        env.control.release_unstarted_turn(turn)
    else:
        if kind == "not_started":
            call = env.ledger.prepare_call(turn, 1, site_tokens=10, site_cost_nusd=20)
            env.ledger.mark_call_not_started(call["call_id"])
        else:
            call = env.ledger.prepare_provider_attempt(
                turn, 1, first_spec(), site_tokens=20, site_cost_nusd=0
            )["call_id"]
            env.ledger.mark_call_sent_unknown(call)
            env.ledger.complete_call(call, input_tokens=10, output_tokens=2, cost_nusd=0)
        env.ledger.settle_turn_if_reconciled(turn)
    assert read(env, turn, state="cancelled") == dict(
        version=1, turnId=turn, status="not_charged", amountNusd="0"
    )


@pytest.mark.parametrize(
    "kind", ["estimate", "writeoff", "missing", "legacy", "mismatch", "zero_list_cost"]
)
def test_settlement_without_total_proof(sql_env, kind):
    env = sql_env
    turn = env.reserve()
    if kind == "writeoff":
        write_off(env, unknown(env, turn))
    elif kind == "mismatch":
        answer(env, turn, 1, 23)
        env.control.settle_agent_turn(turn, actual_tokens=10, actual_cost_nusd=24)
    else:
        if kind == "estimate":
            call = unknown(env, turn)
            env.ledger.complete_call(call, input_tokens=1, output_tokens=0, cost_nusd=42)
            answer(env, turn, 2, 50)
        elif kind == "zero_list_cost":
            answer(env, turn, 1, 0)
        elif kind == "missing":
            answer(env, turn, 1, 0, tokens=0)
        env.ledger.settle_turn_if_reconciled(turn)
    assert read(env, turn) == dict(version=1, turnId=turn, status="unavailable", amountNusd=None)


def test_owner_session_skill_isolation(sql_env):
    env = sql_env
    turn = env.reserve()
    answer(env, turn, 1, 34)
    env.ledger.settle_turn_if_reconciled(turn)
    for kwargs in [
        dict(referencesUnavailable=True),
        dict(sessionId="another"),
        dict(requestedSkill="public_daily_search"),
    ]:
        with pytest.raises(AgentRuntimeError, match="404"):
            read(env, turn, **kwargs)
    env.owner = "another"
    with pytest.raises(AgentRuntimeError, match="404"):
        read(env, turn)


def test_http_reconnect_uses_fresh_ledger_not_terminal_frame(sql_env, monkeypatch):
    env = sql_env
    turn = env.reserve()
    call = answer(env, turn, 1, None)
    frame = dict(status="failed", settlementState="pending")
    validate_event("turn.completed", frame)
    with pytest.raises(AgentRuntimeError):
        validate_event("turn.completed", frame | dict(amountNusd="0"))

    async def run(worker, owner, project, *, lane):
        assert lane == "history" and owner == env.owner
        return project(worker)

    def revalidate(owner, payload):
        if owner != env.owner or payload["turnId"] != turn:
            raise fail("not_found")
        if env.ledger.turn(turn)["state"] == "settled":
            payload["settlementState"] = "settled"

    service = SimpleNamespace(
        control_store=env.control,
        clock=env.ledger.clock,
        access=SimpleNamespace(authenticate=lambda request, member: (env.owner, 1, "hash")),
        requests=SimpleNamespace(run=run),
        turn_payload=lambda owner, key: dict(
            turnId=key,
            sessionId="session",
            requestedSkill=None,
            referencesUnavailable=False,
            state="failed",
            settlementState="pending",
            retryInput={"message": "private"},
        ),
        revalidate_turn_payload=revalidate,
    )
    monkeypatch.setattr(api, "AgentRuntimeService", lambda: service)
    app = FastAPI()
    app.include_router(
        api.build_agent_runtime_router(member_dependency=lambda: dict(user_id=env.owner))
    )

    async def scenario():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="https://offline.test"
        ) as client:
            url = f"/api/agent/turns/{turn}"
            path = url + "/charge-receipt"
            assert (await client.get(path)).json()["status"] == "pending"
            env.ledger.complete_call(call, input_tokens=5, output_tokens=1, cost_nusd=71)
            env.ledger.settle_turn_if_reconciled(turn)
            for _ in range(2):
                response = await client.get(path)
                assert response.json() == dict(
                    version=1, turnId=turn, status="charged", amountNusd="71"
                )
                assert "no-store" in response.headers["cache-control"]
            assert "amountNusd" not in (await client.get(url)).json()
            assert (await client.get(path + "?owner=other")).status_code == 400
            assert (await client.get(path.replace(turn, "unknown"))).status_code == 404
            assert frame == dict(status="failed", settlementState="pending")

    asyncio.run(scenario())
