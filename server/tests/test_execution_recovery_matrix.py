"""Offline WAL/accounting/actual job-stop matrix; no provider or production I/O."""

import asyncio
import json
import sqlite3
import subprocess
import sys
import threading
import traceback
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from dataclasses import asdict, replace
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
from research_workbench.agent_runtime.sse import EventJournal
from research_workbench.agent_runtime.workers import ExecutionRecoveryWorker
from research_workbench.agent_storage.control_schema import (
    _AUTH_BASE_DDL,
    _AUTH_MEMBERS,
    CONTROL_DDL,
    ControlPlaneStore,
    TurnAdmissionLimit,
)
from research_workbench.agent_storage.read_fence import _FencedConnection
from research_workbench.agent_storage.user_kb_store import UserKBStore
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
