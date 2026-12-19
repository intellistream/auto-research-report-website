"""Offline WAL/accounting/actual job-stop matrix; no provider or production I/O."""

import asyncio
import copy
import json
import sqlite3
import subprocess
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, replace
from pathlib import Path
from types import SimpleNamespace
from uuid import uuid4

import pytest
from test_event_writer_and_sse_barrier import (
    NOW,
    OWNER,
    SESSION,
    CanonicalConnectionPool,
    no_network,  # noqa: F401 -- autouse offline guard
)

from research_workbench.agent_runtime import execution_recovery as recovery_module
from research_workbench.agent_runtime.event_writer import EventWriterError, ReliableEventWriter
from research_workbench.agent_runtime.execution_recovery import (
    ExecutionIdentity,
    ExecutionProof,
    ExecutionRecovery,
    ExecutionRecoveryError,
    InstanceEpochGuard,
)
from research_workbench.agent_runtime.ledger import AgentLedgerManager
from research_workbench.agent_runtime.sse import AgentRuntimeError, EventJournal
from research_workbench.agent_runtime.workers import ExecutionRecoveryWorker
from research_workbench.agent_storage.control_schema import (
    _AUTH_BASE_DDL,
    _AUTH_MEMBERS,
    CONTROL_DDL,
    ControlPlaneStore,
    ControlStoreError,
    TurnAdmissionLimit,
)
from research_workbench.agent_storage.read_fence import _FencedConnection
from research_workbench.agent_storage.user_kb_store import (
    UserKBStore,
    private_checkout_conflict,
    private_db_path,
)
from research_workbench.site_budget import SiteBudget

CANARY = "private-question-private-document-secret-DO-NOT-LOG-158"


class PortableControl(ControlPlaneStore):
    """Only path-watch/bootstrap adaptation; all accounting/transactions inherited."""

    def __init__(self, path, clock):
        self.database_path, self.clock, self.revocation_dir = path, clock, None
        with self.connection() as db:
            db.executescript(
                _AUTH_MEMBERS.replace("wb_auth_members_v4_upgrade", "wb_auth_members")
                + ";"
                + _AUTH_BASE_DDL
                + CONTROL_DDL
            )
            db.execute(
                "ALTER TABLE wb_auth_members ADD COLUMN role TEXT NOT NULL DEFAULT 'researcher'"
            )
            db.execute(
                "ALTER TABLE wb_auth_members ADD COLUMN authz_version INTEGER NOT NULL DEFAULT 1"
            )
            db.execute(
                "INSERT INTO wb_auth_members(user_id,github_id,is_admin,status,daily_generation_limit,active_job_limit,created_at) VALUES(?,1,0,'active',100,10,?)",
                (OWNER, clock()),
            )
            db.execute(
                "INSERT INTO wb_agent_meta(owner_user_id,daily_turn_limit,daily_token_limit,daily_cost_nusd_limit,execution_limit,stream_limit,burst_60s_limit,state,updated_at) VALUES(?,1000,100000000,100000000000,1,2,1000,'ready',?)",
                (OWNER, clock()),
            )
        self.site_budget = SiteBudget(self, clock=clock)

    @contextmanager
    def connection(self):
        db = sqlite3.connect(
            self.database_path,
            isolation_level=None,
            check_same_thread=False,
            factory=_FencedConnection,
        )
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA busy_timeout=10000")
        try:
            yield db
        finally:
            db.close()

    @contextmanager
    def readonly(self):
        db = sqlite3.connect(
            self.database_path.as_uri() + "?mode=ro", uri=True, isolation_level=None
        )
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only=ON")
        try:
            yield db
        finally:
            db.close()


class PortableKB(UserKBStore):
    @contextmanager
    def existing_readonly_connection(self, owner):
        path = self.data_dir / "private-agents" / owner / "agent_kb.sqlite3"
        db = sqlite3.connect(path.as_uri() + "?mode=ro", uri=True, isolation_level=None)
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA query_only=ON")
        try:
            yield db
        finally:
            db.close()


@pytest.fixture
def env(tmp_path):
    clock = SimpleNamespace(now=NOW)

    def now():
        return clock.now

    control = PortableControl(tmp_path / "control.sqlite3", now)
    pool = CanonicalConnectionPool(tmp_path)
    kb = PortableKB(tmp_path, pool=pool, clock=now)
    ledger = AgentLedgerManager(control, kb, clock=now)
    journal = EventJournal(kb, clock=now)
    recovery = ExecutionRecovery(
        ledger, journal=journal, mode="enforce", read_control=control.readonly
    )
    worker = ExecutionRecoveryWorker(recovery, interval_seconds=0.01)
    writers, jobs = [], []

    def new(kind="unknown", *, instance_epoch=1, live=False):
        identity = uuid4().hex
        row = control.reserve_agent_turn(
            OWNER,
            SESSION,
            idempotency_digest=identity,
            request_digest=identity,
            authz_version=1,
            reserved_tokens=100 if kind in {"unknown", "settled", "reserved"} else 0,
            reserved_cost_nusd=1000 if kind in {"unknown", "settled", "reserved"} else 0,
            price_version="test-1",
        )
        kb.create_turn(OWNER, SESSION, row["turn_id"], now=now())
        with kb.transaction(OWNER) as db:
            db.execute(
                "INSERT INTO agent_messages VALUES(?,?,?,'user',?,'[]',?)",
                (str(uuid4()), SESSION, row["turn_id"], CANARY, now()),
            )
        writer = ReliableEventWriter(
            journal, OWNER, row["turn_id"], fence_epoch=1, lease_until=now() + 10
        )
        writers.append(writer)
        lease = recovery.register_execution(
            writer, executor_id=str(uuid4()), instance_epoch=instance_epoch
        )
        token = ExecutionIdentity(lease["executor_id"], instance_epoch, 1)
        release = threading.Event()
        job = threading.Thread(target=lambda: release.wait(5) if live else None)
        job.start()
        if not live:
            job.join(1)
        jobs.append((job, release))
        worker.watch(OWNER, row["turn_id"], token, job)
        if not live:
            worker.revoke(OWNER, row["turn_id"], token)
        call = None
        if kind in {"unknown", "settled"}:
            call = ledger.prepare_call(row["turn_id"], 1, site_tokens=100, site_cost_nusd=1000)
            ledger.mark_call_sent_unknown(call["call_id"])
            writer.flush_before_paid_send()
            with kb.transaction(OWNER) as db:
                db.execute(
                    "UPDATE agent_turns SET state='running' WHERE turn_id=?", (row["turn_id"],)
                )
            if kind == "settled":
                ledger.complete_call(
                    call["call_id"], input_tokens=7, output_tokens=3, cost_nusd=420
                )
        elif kind == "barrier":
            writer.flush_before_paid_send()
        return SimpleNamespace(
            row=row,
            run_id=row["turn_id"],
            writer=writer,
            identity=token,
            lease=lease,
            job=job,
            release=release,
            call=call,
            proof=worker.proof(OWNER, row["turn_id"], token),
        )

    yield SimpleNamespace(
        clock=clock,
        control=control,
        kb=kb,
        ledger=ledger,
        journal=journal,
        recovery=recovery,
        worker=worker,
        new=new,
        path=tmp_path,
    )
    for job, release in jobs:
        release.set()
        job.join(1)
    for writer in writers:
        try:
            writer.close()
        except EventWriterError:
            pass
    pool.close_all()


def converge(env, run, **options):
    env.clock.now += 11
    return env.recovery.recover(OWNER, run.run_id, proof=run.proof, **options)


def events(env, run):
    with env.kb.connection(OWNER) as db:
        return [
            dict(row)
            for row in db.execute(
                "SELECT * FROM agent_turn_events WHERE turn_id=? ORDER BY seq", (run.run_id,)
            )
        ]


def finances(env, run):
    with env.control.connection() as db:
        return dict(
            turn=dict(
                db.execute(
                    "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (run.run_id,)
                ).fetchone()
            ),
            calls=[
                dict(row)
                for row in db.execute(
                    "SELECT * FROM wb_agent_calls WHERE turn_id=? ORDER BY call_id", (run.run_id,)
                )
            ],
            wallet=[
                tuple(row)
                for row in db.execute(
                    "SELECT * FROM wb_runtime_meta WHERE key LIKE 'site_budget:%' ORDER BY key"
                )
            ],
        )


def dump(env):
    with env.control.connection() as control, env.kb.connection(OWNER) as private:
        return list(control.iterdump()), list(private.iterdump())


def test_dead_unknown_releases_only_slot_preserves_all_money_and_next_admission(env):
    run = env.new()
    before = finances(env, run)
    with pytest.raises(TurnAdmissionLimit):
        env.new("prepared")
    plan = converge(env, run)
    assert plan.action == "terminal_pending" and plan.fence_epoch == 2
    assert finances(env, run) == before
    assert env.ledger.get_call(run.call["call_id"])["state"] == "sent_unknown"
    frames = events(env, run)
    assert len(frames) == 1 and frames[0]["event_type"] == "turn.completed"
    assert json.loads(frames[0]["payload_json"]) == dict(status="failed", settlementState="pending")
    before_retry = dump(env)
    repeated = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
    assert repeated.action == "none" and repeated.fence_epoch == 2
    assert dump(env) == before_retry
    assert env.new("prepared").row["state"] == "reserved"


@pytest.mark.parametrize(
    "action", ["renew", "append", "flush_before_paid_send", "send_paid", "emit_terminal"]
)
def test_old_fence_cannot_revive_or_send_after_recovery(env, action):
    run, paid = env.new(), []
    converge(env, run)
    with pytest.raises(EventWriterError):
        if action == "renew":
            run.writer.renew_lease(lease_until=env.clock.now + 100)
        elif action == "append":
            run.writer.append("message.delta", dict(text=CANARY))
        elif action == "send_paid":
            run.writer.send_paid(lambda ack: paid.append(ack))
        elif action == "emit_terminal":
            run.writer.emit_terminal("failed")
        else:
            run.writer.flush_before_paid_send()
    assert paid == [] and len(events(env, run)) == 1


@pytest.mark.parametrize("kind", ["prepared", "barrier", "reserved", "unknown", "settled"])
def test_billing_matrix_observe_and_enforce_are_idempotent(env, kind, monkeypatch):
    run = env.new(kind)
    env.clock.now += 11
    monkeypatch.delenv("WORKBENCH_EXECUTION_RECOVERY_MODE", raising=False)
    observer = ExecutionRecovery(env.ledger, journal=env.journal, read_control=env.control.readonly)
    assert observer.mode == "observe"
    before = dump(env)
    plan = observer.recover(OWNER, run.run_id, proof=run.proof)
    assert dump(env) == before
    expected = (
        "release_unstarted"
        if kind == "prepared"
        else "terminal_settled"
        if kind == "settled"
        else "terminal_pending"
    )
    assert plan.action == expected
    applied = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
    assert applied.state in {"failed", "cancelled"}
    frames = events(env, run)
    assert len(frames) == 1
    after = dump(env)
    assert env.recovery.recover(OWNER, run.run_id, proof=run.proof).action == "none"
    assert dump(env) == after
    if kind == "prepared":
        assert env.ledger.turn(run.run_id)["state"] == "released"
    elif kind == "settled":
        assert env.ledger.turn(run.run_id)["actual_cost_nusd"] == 420
        assert env.ledger.get_call(run.call["call_id"])["cost_nusd"] == 420
    else:
        assert json.loads(frames[0]["payload_json"])["settlementState"] == "pending"


@pytest.mark.parametrize("mode", ["on", "off", "OBSERVE", "enforce ", "", True, []])
def test_invalid_mode_fails_without_io(env, mode):
    before = dump(env)
    with pytest.raises(ExecutionRecoveryError, match="^invalid_config$"):
        ExecutionRecovery(env.ledger, mode=mode)
    assert dump(env) == before


@pytest.mark.parametrize(
    "guard",
    ["live_lease", "ownership_live", "job_live", "missing_proof", "wrong_fence", "guessed_handle"],
)
def test_health_and_stop_evidence_gates_never_kill_by_age_or_sse(env, guard):
    run = env.new("unknown", live=guard in {"job_live", "live_lease"})
    if guard == "live_lease":
        env.clock.now += 5
        env.recovery.heartbeat(
            OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 100000
        )
        env.clock.now += 3600
    else:
        env.clock.now += 3600
    proof = run.proof
    if guard == "ownership_live":
        env.worker.watch(OWNER, run.run_id, run.identity, run.job)
    if guard == "job_live":
        env.worker.revoke(OWNER, run.run_id, run.identity)
    if guard == "missing_proof":
        proof = None
    if guard == "wrong_fence":
        proof = replace(proof, identity=replace(run.identity, fence_epoch=2))
    if guard == "guessed_handle":
        proof = ExecutionProof(run.identity, SimpleNamespace(is_alive=lambda: False), lambda: False)
    with env.control.transaction() as db:
        db.execute("DELETE FROM wb_agent_stream_leases WHERE turn_id=?", (run.run_id,))
    before = dump(env)
    for _ in range(5):
        assert env.recovery.recover(OWNER, run.run_id, proof=proof).action == "hold"
    assert dump(env) == before and events(env, run) == []


def test_heartbeat_cas_monotone_and_expired_cannot_revive(env):
    run = env.new("prepared")
    revision = env.recovery.heartbeat(
        OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 20
    )
    assert revision["revision"] == 2
    before = dump(env)
    with pytest.raises(ExecutionRecoveryError, match="^lease_conflict$"):
        env.recovery.heartbeat(
            OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 30
        )
    env.clock.now += 21
    with pytest.raises(ExecutionRecoveryError, match="^lease_conflict$"):
        env.recovery.heartbeat(
            OWNER, run.run_id, identity=run.identity, expected_revision=2, lease_until=NOW + 30
        )
    assert dump(env) == before


def test_startup_requires_real_exclusive_epoch_and_stopped_job(env):
    with InstanceEpochGuard(env.recovery.epoch_path) as old:
        run = env.new(instance_epoch=old.epoch)
        env.clock.now += 11
        with pytest.raises(ExecutionRecoveryError, match="^instance_busy$"):
            with InstanceEpochGuard(env.recovery.epoch_path):
                pass
        assert (
            env.recovery.recover(
                OWNER, run.run_id, proof=run.proof, startup=True, epoch_guard=old
            ).action
            == "hold"
        )
    with InstanceEpochGuard(env.recovery.epoch_path) as new:
        assert new.epoch == 2 and new.previous_epoch == 1
        assert (
            env.recovery.recover(
                OWNER, run.run_id, proof=run.proof, startup=True, epoch_guard=old
            ).action
            == "hold"
        )
        plan = env.recovery.recover(
            OWNER, run.run_id, proof=run.proof, startup=True, epoch_guard=new
        )
        assert plan.action == "terminal_pending" and plan.fence_epoch == 2


def test_real_child_process_exit_is_stop_proof_not_pid_guess(env):
    run = env.new()
    before = finances(env, run)
    child = subprocess.Popen([sys.executable, "-B", "-c", "pass"])
    child.wait(timeout=5)
    env.worker = ExecutionRecoveryWorker(env.recovery)
    env.worker.watch(OWNER, run.run_id, run.identity, child)
    env.worker.revoke(OWNER, run.run_id, run.identity)
    proof = env.worker.proof(OWNER, run.run_id, run.identity)
    env.clock.now += 11
    assert env.recovery.recover(OWNER, run.run_id, proof=proof).state == "failed"
    assert finances(env, run) == before
    assert json.loads(events(env, run)[0]["payload_json"])["settlementState"] == "pending"
    assert env.new("prepared").row["state"] == "reserved"


def test_receipt_gap_retries_only_slot_release_without_duplicate_terminal(env, monkeypatch):
    run = env.new()
    before = finances(env, run)
    original = env.ledger.mark_execution_finished
    monkeypatch.setattr(
        env.ledger,
        "mark_execution_finished",
        lambda *a, **kw: (_ for _ in ()).throw(RuntimeError(CANARY)),
    )
    with pytest.raises(ExecutionRecoveryError) as caught:
        converge(env, run)
    assert CANARY not in "".join(traceback.format_exception(caught.value))
    assert len(events(env, run)) == 1
    monkeypatch.setattr(env.ledger, "mark_execution_finished", original)
    assert env.recovery.recover(OWNER, run.run_id).action == "release_slot"
    assert len(events(env, run)) == 1 and finances(env, run) == before


def test_crash_after_fence_claim_never_forgets_paid_intent(env, monkeypatch):
    run = env.new("barrier")
    before = finances(env, run)
    native = recovery_module.ReliableEventWriter

    def crash(*args, **kwargs):
        native(*args, **kwargs)
        raise RuntimeError(CANARY)

    monkeypatch.setattr(recovery_module, "ReliableEventWriter", crash)
    with pytest.raises(ExecutionRecoveryError):
        converge(env, run)
    assert (
        env.recovery.recover(OWNER, run.run_id, proof=run.proof).reason_code
        == "recovery_in_progress"
    )
    env.clock.now += 31
    monkeypatch.setattr(recovery_module, "ReliableEventWriter", native)
    plan = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
    assert plan.action == "terminal_pending" and plan.fence_epoch == 3
    assert finances(env, run) == before
    assert json.loads(events(env, run)[0]["payload_json"])["settlementState"] == "pending"


def test_barrier_read_precedes_claim_and_diagnostics_are_closed_schema(env, monkeypatch):
    run, order = env.new(), []
    read, constructor = recovery_module.read_barrier_state, recovery_module.ReliableEventWriter

    def observe_read(*args, **kwargs):
        order.append("read")
        return read(*args, **kwargs)

    def claim(*args, **kwargs):
        assert "read" in order
        order.append("claim")
        return constructor(*args, **kwargs)

    monkeypatch.setattr(recovery_module, "read_barrier_state", observe_read)
    monkeypatch.setattr(recovery_module, "ReliableEventWriter", claim)
    plan = converge(env, run)
    assert order.index("read") < order.index("claim")
    data = asdict(plan)
    assert set(data) == {
        "run_id",
        "owner_hash",
        "state",
        "action",
        "fence_epoch",
        "settlement_state",
        "reason_code",
    }
    assert CANARY not in json.dumps(data) and len(data["owner_hash"]) == 16


def test_parallel_recovery_converges_once(env):
    run = env.new()
    env.clock.now += 11
    with ThreadPoolExecutor(max_workers=4) as threads:
        plans = list(
            threads.map(
                lambda _: env.recovery.recover(OWNER, run.run_id, proof=run.proof), range(4)
            )
        )
    assert sum(plan.action == "terminal_pending" for plan in plans) == 1
    assert len(events(env, run)) == 1


def test_sync_io_is_executor_only_and_worker_hook_is_opt_in(env):
    run = env.new()
    env.clock.now += 11

    async def check():
        with pytest.raises(ExecutionRecoveryError, match="^event_loop_blocked$"):
            env.recovery.recover(OWNER, run.run_id, proof=run.proof)
        with pytest.raises(ExecutionRecoveryError, match="^event_loop_blocked$"):
            env.worker.run_once()
        plans = await asyncio.to_thread(env.worker.run_once)
        assert plans[0].state == "failed"
        env.worker.start()
        await asyncio.sleep(0.02)
        await env.worker.stop()
        assert env.worker._task is None

    asyncio.run(check())
    assert len(events(env, run)) == 1


def test_observe_has_only_readonly_paths_and_mutators_refuse(env, monkeypatch):
    run = env.new()
    env.clock.now += 11
    monkeypatch.delenv("WORKBENCH_EXECUTION_RECOVERY_MODE", raising=False)
    observer = ExecutionRecovery(env.ledger, journal=env.journal, read_control=env.control.readonly)
    worker = ExecutionRecoveryWorker(observer)
    worker.watch(OWNER, run.run_id, run.identity, run.job)
    worker.revoke(OWNER, run.run_id, run.identity)
    before = dump(env)

    def write_forbidden(*args, **kwargs):
        pytest.fail("observe must not open a write transaction")

    with monkeypatch.context() as guarded:
        guarded.setattr(env.control, "transaction", write_forbidden)
        guarded.setattr(env.journal, "writer_transaction", write_forbidden)
        assert worker.run_once()[0].action == "terminal_pending"
        assert worker.health()["enabled"] is False
        with pytest.raises(ExecutionRecoveryError, match="^observe_only$"):
            observer.register_execution(run.writer, executor_id=str(uuid4()), instance_epoch=1)
        with pytest.raises(ExecutionRecoveryError, match="^observe_only$"):
            observer.heartbeat(
                OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 100
            )
        assert dump(env) == before


@pytest.mark.parametrize("value", ["unsafe", "enforce ", "true"])
def test_environment_invalid_mode_is_fail_closed(env, monkeypatch, value):
    monkeypatch.setenv("WORKBENCH_EXECUTION_RECOVERY_MODE", value)
    with pytest.raises(ExecutionRecoveryError, match="^invalid_config$"):
        ExecutionRecovery(env.ledger)


def test_stop_capability_is_bound_to_account_and_run_even_with_shared_executor_id(env):
    run = env.new()
    env.clock.now += 11
    for wrong in (
        replace(run.proof, owner_id=str(uuid4())),
        replace(run.proof, run_id=str(uuid4())),
    ):
        assert env.recovery.recover(OWNER, run.run_id, proof=wrong).action == "hold"
    assert events(env, run) == []


def test_never_started_thread_and_cancelled_async_wrapper_are_not_stop_proof(env):
    run = env.new()
    env.clock.now += 11
    proof = replace(run.proof, job=threading.Thread(target=lambda: None))
    assert env.recovery.recover(OWNER, run.run_id, proof=proof).action == "hold"

    async def check():
        task = asyncio.create_task(asyncio.sleep(1))
        task.cancel()
        try:
            await task
        except asyncio.CancelledError:
            pass
        return task

    wrapper = asyncio.run(check())
    proof = replace(run.proof, job=wrapper)
    assert env.recovery.recover(OWNER, run.run_id, proof=proof).action == "hold"


def test_actual_executor_future_completion_is_accepted(env):
    run = env.new()
    with ThreadPoolExecutor(max_workers=1) as executor:
        job = executor.submit(lambda: None)
        job.result(1)
    proof = replace(run.proof, job=job)
    env.clock.now += 11
    assert env.recovery.recover(OWNER, run.run_id, proof=proof).action == "terminal_pending"


def test_concurrent_heartbeat_revision_has_one_winner(env):
    run = env.new("prepared", live=True)

    def renew(_):
        try:
            return env.recovery.heartbeat(
                OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 100
            )["revision"]
        except ExecutionRecoveryError as error:
            assert error.code == "lease_conflict"
            return None

    with ThreadPoolExecutor(max_workers=4) as threads:
        revisions = list(threads.map(renew, range(4)))
    assert revisions.count(2) == 1 and revisions.count(None) == 3
    with env.kb.connection(OWNER) as db:
        meta = env.journal.metadata(db, run.run_id)
        assert meta["executionLease"]["revision"] == 2
        assert (
            meta["executionLease"]["lease_until"] == meta["eventWriter"]["lease_until"] == NOW + 100
        )


def test_worker_heartbeat_requires_current_ownership(env):
    run = env.new("prepared", live=True)
    renewed = asyncio.run(
        env.worker.heartbeat(
            OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 20
        )
    )
    assert renewed["revision"] == 2
    env.worker.revoke(OWNER, run.run_id, run.identity)
    before = dump(env)
    with pytest.raises(ExecutionRecoveryError, match="^lease_conflict$"):
        asyncio.run(
            env.worker.heartbeat(
                OWNER, run.run_id, identity=run.identity, expected_revision=2, lease_until=NOW + 30
            )
        )
    assert dump(env) == before


@pytest.mark.parametrize("kind", ["late_call", "late_barrier"])
def test_financial_snapshot_race_never_releases_unknown_intent(env, monkeypatch, kind):
    run = env.new("settled" if kind == "late_call" else "prepared")
    env.clock.now += 11
    original, raced, after_race = env.recovery._snapshot, False, []

    def race(owner, run_id):
        nonlocal raced
        snapshot = original(owner, run_id)
        if not raced:
            raced = True
            if kind == "late_call":
                call = env.ledger.prepare_call(run_id, 2, site_tokens=100, site_cost_nusd=1000)
                env.ledger.mark_call_sent_unknown(call["call_id"])
            else:
                # A new durable intent raced the first read. Extend the writer
                # only for this controlled adapter race, without reviving the
                # execution lease (the dead job cannot actually run a provider).
                with env.kb.transaction(OWNER) as db:
                    meta = env.journal.metadata(db, run_id)
                    env.journal.update_metadata(
                        OWNER,
                        run_id,
                        eventWriter=meta["eventWriter"] | dict(lease_until=env.clock.now + 30),
                    )
                run.writer.flush_before_paid_send()
            after_race.append(finances(env, run))
        return snapshot

    monkeypatch.setattr(env.recovery, "_snapshot", race)
    plan = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
    assert plan.action == "terminal_pending"
    if not events(env, run):
        plan = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
    assert json.loads(events(env, run)[0]["payload_json"])["settlementState"] == "pending"
    assert finances(env, run) == after_race[0]


def test_generation_pause_blocks_recovery_and_heartbeat_without_writes(env):
    run = env.new()
    env.clock.now += 11
    before = dump(env)
    env.recovery.pause_path.write_text("offline maintenance")
    try:
        assert (
            env.recovery.recover(OWNER, run.run_id, proof=run.proof).reason_code
            == "maintenance_blocked"
        )
        with pytest.raises(ExecutionRecoveryError, match="^storage_unavailable$"):
            env.recovery.heartbeat(
                OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 100
            )
    finally:
        env.recovery.pause_path.unlink()
    assert dump(env) == before


def test_epoch_proof_wrong_path_and_unentered_guard_are_rejected(env):
    run = env.new()
    env.clock.now += 11
    guard = InstanceEpochGuard(env.recovery.epoch_path)
    assert (
        env.recovery.recover(
            OWNER, run.run_id, proof=run.proof, startup=True, epoch_guard=guard
        ).reason_code
        == "startup_epoch_unproved"
    )
    other_path = env.path / "unrelated-epoch"
    with InstanceEpochGuard(other_path):
        pass
    with InstanceEpochGuard(other_path) as wrong:
        assert wrong.epoch == 2
        assert (
            env.recovery.recover(
                OWNER, run.run_id, proof=run.proof, startup=True, epoch_guard=wrong
            ).action
            == "hold"
        )


def test_observe_missing_lease_is_not_age_based_legacy_cleanup(env):
    run = env.new()
    env.clock.now += 100000
    with env.kb.transaction(OWNER):
        env.journal.update_metadata(OWNER, run.run_id, executionLease={})
    before = dump(env)
    assert env.recovery.recover(OWNER, run.run_id, proof=run.proof).reason_code == "lease_missing"
    assert dump(env) == before


def test_worker_batch_is_bounded_and_terminal_bindings_are_pruned(env):
    with env.control.transaction() as db:
        db.execute("UPDATE wb_agent_meta SET execution_limit=10")
    runs = [env.new("prepared") for _ in range(3)]
    env.worker.batch_size = 1
    env.clock.now += 11
    for _ in runs:
        assert len(env.worker.run_once()) == 1
    assert env.worker.run_once() == [] and env.worker._jobs == {} and env.worker._owners == {}
    assert all(len(events(env, run)) == 1 for run in runs)


def test_old_execution_heartbeat_rejected_after_fence_even_on_clock_rollback(env):
    run = env.new()
    converge(env, run)
    env.clock.now = NOW + 1
    before = dump(env)
    with pytest.raises(ExecutionRecoveryError, match="^lease_conflict$"):
        env.recovery.heartbeat(
            OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 100
        )
    assert dump(env) == before


@pytest.mark.parametrize(
    "field,value", [("fence_epoch", True), ("revision", True), ("lease_until", "invalid_lease")]
)
def test_corrupt_lease_never_passes_heartbeat_cas(env, field, value):
    run = env.new("prepared")
    with env.kb.transaction(OWNER) as db:
        meta = env.journal.metadata(db, run.run_id)
        env.journal.update_metadata(
            OWNER, run.run_id, executionLease=meta["executionLease"] | {field: value}
        )
    before = dump(env)
    with pytest.raises(ExecutionRecoveryError):
        env.recovery.heartbeat(
            OWNER, run.run_id, identity=run.identity, expected_revision=1, lease_until=NOW + 100
        )
    assert dump(env) == before


def test_shutdown_drains_recovery_thread_before_returning(env, monkeypatch):
    run = env.new()
    env.clock.now += 11
    entered, release, exited = threading.Event(), threading.Event(), threading.Event()
    original = env.recovery._snapshot

    def blocked(*args, **kwargs):
        entered.set()
        try:
            assert release.wait(2)
            return original(*args, **kwargs)
        finally:
            exited.set()

    monkeypatch.setattr(env.recovery, "_snapshot", blocked)

    async def check():
        env.worker.start()
        assert await asyncio.to_thread(entered.wait, 1)
        stopping = asyncio.create_task(env.worker.stop())
        await asyncio.sleep(0.01)
        assert not stopping.done() and not exited.is_set()
        release.set()
        await asyncio.wait_for(stopping, 2)
        assert exited.is_set() and env.worker._task is None

    try:
        asyncio.run(check())
    finally:
        release.set()
    assert len(events(env, run)) == 1


_RESERVATION_CHILD = """
import json
import sys
from contextlib import contextmanager
from pathlib import Path
sys.path[:0] = sys.argv[1:3]
from test_execution_recovery_matrix import PortableControl
from research_workbench.agent_storage.control_schema import ControlStoreError
store = object.__new__(PortableControl)
store.database_path = Path(sys.argv[3])
store.clock = lambda: float(sys.argv[5])
store.revocation_dir = None
native = store.connection
@contextmanager
def connection():
    with native() as db:
        if sys.argv[6] == 'announce':
            db.set_trace_callback(lambda sql: print('attempt', flush=True)
                if sql == 'BEGIN IMMEDIATE' else None)
        yield db
store.connection = connection
try:
    row = store.extend_turn_reservation(sys.argv[4],
        additional_tokens=77, additional_cost_nusd=777)
    print(json.dumps(dict(tokens=row['reserved_tokens'], cost=row['reserved_cost_nusd'])),
        flush=True)
except ControlStoreError as error:
    print(json.dumps(dict(rejected=error.code)), flush=True)
"""


def reservation_child(env, run, *, announce=False):
    tests = Path(__file__).resolve().parent
    return subprocess.Popen(
        [
            sys.executable,
            "-B",
            "-c",
            _RESERVATION_CHILD,
            str(tests),
            str(tests.parent / "src"),
            str(env.control.database_path),
            run.run_id,
            str(env.clock.now),
            "announce" if announce else "quiet",
        ],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )


@pytest.mark.parametrize("actor", ["ledger_thread", "process"])
def test_old_post_classification_window_cannot_accept_then_erase_late_reservation(
    env, monkeypatch, actor
):
    run, attempts = env.new("prepared"), []
    native = recovery_module.lock_scope

    @contextmanager
    def at_old_gap(lock):
        with native(lock):
            yield
        if lock is not recovery_module._LEDGER_LOCK or attempts:
            return
        # EXACT old window: both the final control writer and ledger lock
        # have exited, but recover has not returned to its old release call.
        if actor == "process":
            child = reservation_child(env, run)
            try:
                out, err = child.communicate(timeout=5)
                assert child.returncode == 0 and CANARY not in out + err
                attempts.append(json.loads(out))
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(2)
        else:

            def extend():
                try:
                    row = env.ledger.extend_turn_reservation(
                        run.run_id, additional_tokens=77, additional_cost_nusd=777
                    )
                    return dict(tokens=row["reserved_tokens"], cost=row["reserved_cost_nusd"])
                except AgentRuntimeError as error:
                    return dict(rejected=error.code)

            with ThreadPoolExecutor(max_workers=1) as thread:
                attempts.append(thread.submit(extend).result(timeout=3))

    monkeypatch.setattr(recovery_module, "lock_scope", at_old_gap)
    plan = converge(env, run)
    expected = "idempotency_conflict" if actor == "ledger_thread" else "turn_state_conflict"
    assert attempts == [dict(rejected=expected)]
    assert plan.action == "release_unstarted" and plan.state == "cancelled"
    row = env.ledger.turn(run.run_id)
    assert row["state"] == "released" and row["charged_turn"] == 0
    assert row["reserved_tokens"] == row["reserved_cost_nusd"] == 0
    assert len(events(env, run)) == 1


@pytest.mark.parametrize("actor", ["ledger_thread", "independent_connection", "process"])
def test_committed_late_reservation_is_reclassified_pending_without_losing_one_unit(
    env, monkeypatch, actor
):
    run = env.new("prepared")
    snapshot, committed = env.recovery._snapshot, []

    def race(owner, run_id):
        stale = snapshot(owner, run_id)
        assert stale["turn"]["reserved_tokens"] == stale["turn"]["reserved_cost_nusd"] == 0
        if actor == "process":
            child = reservation_child(env, run)
            try:
                out, err = child.communicate(timeout=5)
                assert child.returncode == 0 and CANARY not in out + err
                assert json.loads(out) == dict(tokens=77, cost=777)
            finally:
                if child.poll() is None:
                    child.kill()
                    child.wait(2)
        else:
            # A distinct public control-store connection bypasses the in-process
            # ledger lock, just as another process does; both use the real writer.
            target = env.ledger if actor == "ledger_thread" else copy.copy(env.control)
            with ThreadPoolExecutor(max_workers=1) as thread:
                row = thread.submit(
                    target.extend_turn_reservation,
                    run_id,
                    additional_tokens=77,
                    additional_cost_nusd=777,
                ).result(timeout=3)
            assert (row["reserved_tokens"], row["reserved_cost_nusd"]) == (77, 777)
        committed.append(finances(env, run))
        return stale

    monkeypatch.setattr(env.recovery, "_snapshot", race)
    plan = converge(env, run)
    monkeypatch.setattr(env.recovery, "_snapshot", snapshot)
    assert plan.action == "terminal_pending" and plan.settlement_state == "pending"
    assert finances(env, run) == committed[0]
    frame = events(env, run)
    assert len(frame) == 1
    assert json.loads(frame[0]["payload_json"]) == dict(status="failed", settlementState="pending")
    before_retry = dump(env)
    assert env.recovery.recover(OWNER, run.run_id, proof=run.proof).action == "none"
    assert dump(env) == before_retry and finances(env, run) == committed[0]
    assert env.new("prepared").row["state"] == "reserved"


def test_unstarted_release_reuses_final_control_writer_and_has_no_private_outer_checkout(
    env, monkeypatch
):
    run, order, writers, classified = env.new("prepared"), [], [], []
    native_transaction = env.control.transaction
    finance, release = env.recovery._finance, env.recovery._release_unstarted
    native_writer = recovery_module.ReliableEventWriter

    @contextmanager
    def transaction():
        with native_transaction() as control:
            writers.append(control)
            yield control

    def read(db, owner, run_id):
        if db.in_transaction and not db.execute("PRAGMA query_only").fetchone()[0]:
            classified.append(db)
        return finance(db, owner, run_id)

    def compare_and_release(control, owner, run_id):
        assert control.in_transaction and control is writers[0] is classified[-1]
        order.append("release")
        return release(control, owner, run_id)

    def no_checkout():
        assert not private_checkout_conflict(
            env.kb.pool, private_db_path(env.kb.pool.data_dir, OWNER)
        )
        assert len(writers) == 1 and writers[0].in_transaction

    class CheckedWriter(native_writer):
        def __init__(self, *args, **kwargs):
            no_checkout()
            order.append("claim")
            super().__init__(*args, **kwargs)

        def emit_terminal(self, *args, **kwargs):
            no_checkout()
            order.append("terminal")
            return super().emit_terminal(*args, **kwargs)

        def close(self):
            no_checkout()
            order.append("close")
            return super().close()

    monkeypatch.setattr(env.control, "transaction", transaction)
    monkeypatch.setattr(env.recovery, "_finance", read)
    monkeypatch.setattr(env.recovery, "_release_unstarted", compare_and_release)
    monkeypatch.setattr(recovery_module, "ReliableEventWriter", CheckedWriter)
    monkeypatch.setattr(
        env.ledger,
        "release_if_unstarted",
        lambda *a, **kw: pytest.fail("legacy release would open a second control writer"),
    )
    plan = converge(env, run)
    assert order == ["claim", "release", "terminal", "close"] and len(writers) == 1
    assert plan.reason_code == "unstarted_released" and plan.state == "cancelled"
    row = env.ledger.turn(run.run_id)
    assert row["state"] == "released" and row["charged_turn"] == 0
    assert row["reserved_tokens"] == row["reserved_cost_nusd"] == 0
    assert json.loads(events(env, run)[0]["payload_json"]) == dict(
        status="cancelled", settlementState="settled"
    )


@pytest.mark.parametrize("actor", ["independent_connection", "process"])
def test_final_release_serializes_late_public_reservation_across_connections_and_processes(
    env, monkeypatch, actor
):
    run = env.new("prepared")
    release = env.recovery._release_unstarted
    started, finished = threading.Event(), threading.Event()
    result, children = [], []
    thread = ThreadPoolExecutor(max_workers=1)

    def extend():
        store = copy.copy(env.control)
        native = store.connection

        @contextmanager
        def connection():
            with native() as db:
                db.set_trace_callback(
                    lambda sql: started.set() if sql == "BEGIN IMMEDIATE" else None
                )
                yield db

        store.connection = connection
        try:
            return store.extend_turn_reservation(
                run.run_id, additional_tokens=77, additional_cost_nusd=777
            )
        except ControlStoreError as error:
            return dict(rejected=error.code)
        finally:
            finished.set()

    def race(control, owner, run_id):
        assert control.in_transaction
        if actor == "process":
            child = reservation_child(env, run, announce=True)
            children.append(child)
            assert thread.submit(child.stdout.readline).result(timeout=5) == "attempt\n"
            assert child.poll() is None
        else:
            result.append(thread.submit(extend))
            assert started.wait(2) and not finished.wait(0.02)
        # This statement runs before releasing the original BEGIN IMMEDIATE.
        # A competing writer has reached BEGIN, but cannot commit any addition.
        return release(control, owner, run_id)

    monkeypatch.setattr(env.recovery, "_release_unstarted", race)
    try:
        plan = converge(env, run)
        if actor == "process":
            out, err = children[0].communicate(timeout=5)
            assert children[0].returncode == 0 and CANARY not in out + err
            outcome = json.loads(out)
        else:
            outcome = result[0].result(timeout=3)
        assert outcome == dict(rejected="turn_state_conflict")
        assert plan.reason_code == "unstarted_released" and plan.state == "cancelled"
        row = env.ledger.turn(run.run_id)
        assert row["state"] == "released" and row["charged_turn"] == 0
        assert row["reserved_tokens"] == row["reserved_cost_nusd"] == 0
        assert len(events(env, run)) == 1
    finally:
        for child in children:
            if child.poll() is None:
                child.kill()
                child.wait(2)
        thread.shutdown(wait=True)


@pytest.mark.parametrize(
    "change",
    ["tokens", "cost", "both", "actual_tokens", "actual_cost_nusd", "started", "call", "stream"],
)
def test_final_control_cas_refuses_every_nonzero_or_active_condition(env, monkeypatch, change):
    run = env.new("prepared")
    release, changed = env.recovery._release_unstarted, []

    def race(control, owner, run_id):
        if change in {"tokens", "cost", "both"}:
            env.control.extend_turn_reservation(
                run_id,
                additional_tokens=77 if change != "cost" else 0,
                additional_cost_nusd=777 if change != "tokens" else 0,
                db=control,
            )
        elif change == "call":
            env.control.record_agent_call(
                run_id,
                call_id=str(uuid4()),
                provider="offline",
                model_id="offline",
                canonical_id="offline",
                usage_identity=str(uuid4()),
                state="prepared",
                db=control,
            )
        elif change == "stream":
            control.execute(
                "INSERT INTO wb_agent_stream_leases VALUES(?,?,?,?,?,1,?)",
                (run_id, owner, "offline", str(uuid4()), 1, env.clock.now + 100),
            )
        else:
            # These whitelisted valid ledger fields isolate each SQL CAS guard.
            control.execute(
                f"UPDATE wb_agent_usage_ledger SET {change}=? WHERE turn_id=?",
                (1 if change == "started" else 7, run_id),
            )
        changed.append(env.recovery._finance(control, owner, run_id))
        return release(control, owner, run_id)

    monkeypatch.setattr(env.recovery, "_release_unstarted", race)
    plan = converge(env, run)
    assert plan.action == "hold" and plan.settlement_state == "pending"
    assert plan.reason_code == "release_raced" and events(env, run) == []
    current = finances(env, run)
    assert current["turn"] == changed[0]["turn"] and current["calls"] == changed[0]["calls"]
    assert current["turn"]["state"] in {"reserved", "running"}
    assert current["turn"]["charged_turn"] == 1
    monkeypatch.setattr(env.recovery, "_release_unstarted", release)
    env.clock.now += 31
    retry = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
    assert retry.action == "terminal_pending" and finances(env, run) == current
    assert json.loads(events(env, run)[0]["payload_json"]) == dict(
        status="failed", settlementState="pending"
    )


@pytest.mark.parametrize("change", ["barrier", "fence"])
def test_private_change_after_intent_is_not_overwritten_by_unstarted_claim(
    env, monkeypatch, change
):
    run = env.new("prepared")
    native, changed = recovery_module.ReliableEventWriter, []

    def race(*args, **kwargs):
        if change == "barrier":
            with env.kb.transaction(OWNER) as db:
                meta = env.journal.metadata(db, run.run_id)
                env.journal.update_metadata(
                    OWNER,
                    run.run_id,
                    eventWriter=meta["eventWriter"] | dict(lease_until=env.clock.now + 100),
                )
            run.writer.flush_before_paid_send()
        else:
            changed.append(
                native(
                    env.journal,
                    OWNER,
                    run.run_id,
                    fence_epoch=2,
                    lease_until=env.clock.now + 100,
                )
            )
        return native(*args, **kwargs)

    before = finances(env, run)
    monkeypatch.setattr(recovery_module, "ReliableEventWriter", race)
    try:
        plan = converge(env, run)
        assert plan.action == "hold" and plan.settlement_state == "pending"
        assert events(env, run) == [] and finances(env, run) == before
        monkeypatch.setattr(recovery_module, "ReliableEventWriter", native)
        with env.kb.connection(OWNER) as db:
            record = env.journal.metadata(db, run.run_id)["eventWriter"]
        assert record["barrier_id"] == (1 if change == "barrier" else 0)
        assert record["fence"] == (1 if change == "barrier" else 2)
        retry = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
        if change == "barrier":
            assert retry.action == "terminal_pending" and finances(env, run) == before
            assert json.loads(events(env, run)[0]["payload_json"])["settlementState"] == "pending"
        else:
            assert retry.action == "hold" and retry.reason_code == "fence_replaced"
    finally:
        for writer in changed:
            writer.close()


def test_unstarted_private_terminal_survives_control_rollback_and_releases_once(env, monkeypatch):
    run = env.new("prepared")
    native = env.control.transaction
    before = finances(env, run)

    @contextmanager
    def rollback():
        with native() as control:
            yield control
            raise RuntimeError(CANARY)

    monkeypatch.setattr(env.control, "transaction", rollback)
    with pytest.raises(ExecutionRecoveryError) as caught:
        converge(env, run)
    assert CANARY not in "".join(traceback.format_exception(caught.value))
    assert finances(env, run) == before
    frames = events(env, run)
    assert len(frames) == 1
    assert json.loads(frames[0]["payload_json"]) == dict(
        status="cancelled", settlementState="settled"
    )
    monkeypatch.setattr(env.control, "transaction", native)
    plan = env.recovery.recover(OWNER, run.run_id, proof=run.proof)
    assert plan.action == "release_unstarted" and plan.reason_code == "unstarted_released"
    assert env.ledger.turn(run.run_id)["state"] == "released" and events(env, run) == frames
    after = dump(env)
    assert env.recovery.recover(OWNER, run.run_id, proof=run.proof).action == "none"
    assert dump(env) == after
