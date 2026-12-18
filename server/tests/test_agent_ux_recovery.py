"""Lease fencing releases execution only; unknown money is never a zero-cost receipt."""

# ruff: noqa: F811 -- shared real storage fixture

import asyncio
import json
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from uuid import uuid4

import pytest
from test_agent_runtime_and_sse import (
    OWNER,
    env,  # noqa: F401
    limits,
    no_network,  # noqa: F401
    reserve,
    service,
)

from research_workbench.agent_runtime import AgentRuntimeError
from research_workbench.agent_runtime.sse import EventJournal
from research_workbench.agent_runtime.workers import UnstartedTurnReconciler
from research_workbench.auth.security import fingerprint


def abandoned(env, *, lease_seconds=2):
    row = reserve(env, reserved_tokens=100, reserved_cost_nusd=1000)
    lease = env.control.acquire_stream_lease(
        OWNER,
        row["turn_id"],
        auth_session_hash=fingerprint(env.tokens[OWNER]),
        connection_id=str(uuid4()),
        authz_version=1,
        lease_seconds=lease_seconds,
    )
    call = env.ledger.prepare_call(row["turn_id"], 1)
    env.ledger.mark_call_sent_unknown(call["call_id"])
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_turns SET state='running' WHERE turn_id=?", (row["turn_id"],))
    return row, call, lease


def test_expired_execution_releases_slot_preserves_unknown_and_late_receipt(env):
    limits(env, execution_limit=1)
    row, call, _ = abandoned(env)
    turn_id = row["turn_id"]
    before = env.ledger.turn(turn_id)
    env.clock.now += 18
    worker = UnstartedTurnReconciler(env.ledger)
    worker.run_once()
    after = env.ledger.turn(turn_id)
    assert after == before  # No budget, actual amount or ledger state was rewritten.
    assert env.ledger.get_call(call["call_id"])["state"] == "sent_unknown"
    runtime = service(env)
    payload = runtime.turn_payload(OWNER, turn_id)
    assert payload["state"] == "failed" and payload["settlementState"] == "pending"
    events = runtime.journal.page(OWNER, turn_id, 0)
    assert json.loads(events[-1]["payload_json"]) == dict(
        status="failed", settlementState="pending"
    )
    assert "待核对" in json.loads(events[-2]["payload_json"])["message"]
    assert reserve(env)["created"]  # execution_limit=1 no longer deadlocks.
    worker.run_once()
    assert runtime.journal.page(OWNER, turn_id, 0) == events
    # A late authoritative receipt still charges once, rather than being discarded.
    for _ in range(2):
        result = env.ledger.reconcile_call_usage(
            call["call_id"], input_tokens=10, output_tokens=2, cost_nusd=420
        )
        assert result["settlement_state"] == "settled"
    assert env.ledger.turn(turn_id)["actual_cost_nusd"] == 420
    asyncio.run(runtime.aclose())


@pytest.mark.parametrize("kind", ["healthy_long", "grace", "missing_lease", "explicit_disconnect"])
def test_age_or_missing_process_state_never_releases_healthy_execution(env, kind):
    limits(env, execution_limit=1)
    row, _, lease = abandoned(env, lease_seconds=86400 if kind == "healthy_long" else 2)
    env.clock.now += 3600 if kind == "healthy_long" else 3
    if kind == "missing_lease":
        with env.control.transaction() as db:
            db.execute("DELETE FROM wb_agent_stream_leases WHERE turn_id=?", (row["turn_id"],))
    if kind == "explicit_disconnect":
        with env.control.transaction() as db:
            db.execute(
                "UPDATE wb_agent_stream_leases SET lease_until=0 WHERE turn_id=?", (row["turn_id"],)
            )
        EventJournal(env.kb, clock=env.clock).update_metadata(
            OWNER,
            row["turn_id"],
            disconnectDeadline=env.clock() + 100,
            disconnectFence=lease["fence"],
        )
    assert not env.ledger.reconcile_expired_executions(OWNER)
    with pytest.raises(AgentRuntimeError) as error:
        reserve(env)
    assert error.value.code == "quota_exceeded"


def test_recovery_is_atomic_across_independent_reconcilers(env):
    row, _, _ = abandoned(env)
    env.clock.now += 18
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: env.ledger.reconcile_expired_executions(OWNER), range(4)))
    assert sum(len(result) for result in results) == 1
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute(
                "SELECT count(*) FROM agent_turn_events WHERE turn_id=? AND event_type='turn.completed'",
                (row["turn_id"],),
            ).fetchone()[0]
            == 1
        )


def test_renewed_fence_wins_over_stale_recovery_candidate(env, monkeypatch):
    row, _, _ = abandoned(env)
    env.clock.now += 18
    original = env.control.transaction
    renewed = False

    @contextmanager
    def renew_before_lock():
        nonlocal renewed
        if not renewed:
            renewed = True
            env.control.acquire_stream_lease(
                OWNER,
                row["turn_id"],
                auth_session_hash=fingerprint(env.tokens[OWNER]),
                connection_id=str(uuid4()),
                authz_version=1,
                lease_seconds=60,
            )
        with original() as db:
            yield db

    monkeypatch.setattr(env.control, "transaction", renew_before_lock)
    assert env.ledger.reconcile_expired_executions(OWNER) == []
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute(
                "SELECT state FROM agent_turns WHERE turn_id=?", (row["turn_id"],)
            ).fetchone()[0]
            == "running"
        )


def test_recovery_commit_gap_retries_without_duplicate_terminal_or_losing_money(env, monkeypatch):
    row, call, _ = abandoned(env)
    known = env.ledger.prepare_call(row["turn_id"], 2)
    env.ledger.mark_call_sent_unknown(known["call_id"])
    env.ledger.complete_call(known["call_id"], input_tokens=1, output_tokens=1, cost_nusd=84)
    unknown_before = env.ledger.get_call(call["call_id"])
    known_before = env.ledger.get_call(known["call_id"])
    budget_before = env.control.get_daily_usage_summary(OWNER)
    env.clock.now += 18
    original = env.control.transaction

    @contextmanager
    def crash_control_commit():
        with original() as db:
            yield db
            raise RuntimeError("injected control commit gap")

    with monkeypatch.context() as patcher:
        patcher.setattr(env.control, "transaction", crash_control_commit)
        with pytest.raises(RuntimeError, match="commit gap"):
            env.ledger.reconcile_expired_executions(OWNER)
    assert env.ledger.reconcile_expired_executions(OWNER) == [row["turn_id"]]
    assert env.ledger.get_call(call["call_id"]) == unknown_before
    assert env.ledger.get_call(known["call_id"]) == known_before
    assert env.control.get_daily_usage_summary(OWNER) == budget_before
    with env.kb.connection(OWNER) as db:
        assert (
            db.execute(
                "SELECT count(*) FROM agent_turn_events WHERE event_type='turn.completed'"
            ).fetchone()[0]
            == 1
        )


@pytest.mark.parametrize("stale_fence", [False, True])
def test_disconnect_commit_gap_gets_full_grace_before_releasing_slot(env, stale_fence):
    row, call, lease = abandoned(env)
    with env.control.transaction() as db:
        db.execute(
            "UPDATE wb_agent_stream_leases SET lease_until=0 WHERE turn_id=?", (row["turn_id"],)
        )
    if stale_fence:
        EventJournal(env.kb, clock=env.clock).update_metadata(
            OWNER,
            row["turn_id"],
            disconnectDeadline=env.clock() - 30,
            disconnectFence=lease["fence"] - 1,
        )
    assert env.ledger.reconcile_expired_executions(OWNER) == []
    env.clock.now += 14
    assert env.ledger.reconcile_expired_executions(OWNER) == []
    env.clock.now += 1
    assert env.ledger.reconcile_expired_executions(OWNER) == [row["turn_id"]]
    assert env.ledger.get_call(call["call_id"])["state"] == "sent_unknown"


def test_recovery_pause_blocks_new_work_and_stops_between_candidates(env, monkeypatch):
    from research_workbench.archive_backup import RECOVERY_GENERATION_BLOCK

    first, _, _ = abandoned(env)
    second, _, _ = abandoned(env)
    env.clock.now += 18
    pause = env.control.database_path.parent / RECOVERY_GENERATION_BLOCK
    pause.touch()
    assert env.ledger.reconcile_expired_executions(OWNER) == []
    pause.unlink()
    original = env.ledger.mark_execution_finished

    def pause_after_first(*args, **kwargs):
        result = original(*args, **kwargs)
        pause.touch()
        return result

    monkeypatch.setattr(env.ledger, "mark_execution_finished", pause_after_first)
    assert len(env.ledger.reconcile_expired_executions(OWNER)) == 1
    with env.kb.existing_readonly_connection(OWNER) as db:
        states = [
            r[0]
            for r in db.execute(
                "SELECT state FROM agent_turns WHERE turn_id IN (?,?) ORDER BY state",
                (first["turn_id"], second["turn_id"]),
            )
        ]
    assert states == ["failed", "running"]
