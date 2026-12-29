"""Offline bridge contracts; real private-store integration remains in test_skill_workflow.

These tests need no Linux path watcher, credentials, engine installation or network.
The engine module is loaded only by tests, never by control-plane source.
"""

import ast
import asyncio
import importlib.util
import json
import socket
import sqlite3
import time
from contextlib import contextmanager
from dataclasses import FrozenInstanceError, replace
from pathlib import Path
from threading import RLock
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from research_workbench.agent_skills.artifact_store import ArtifactStore
from research_workbench.agent_skills.stage_bridge import (
    PythonStageRunner,
    StageBridgeError,
    StageCancellation,
    StageCapability,
    StageEnvelope,
    backend_name,
)
from research_workbench.agent_skills.workflow_runner import (
    BillingUnknownError,
    StageExecutionError,
    StageResult,
    WorkflowRunner,
)
from research_workbench.agent_skills.workflow_specs import WORKFLOWS, workflow

ROOT = Path(__file__).resolve().parents[2]


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    def denied(*args, **kwargs):
        raise AssertionError("network forbidden")

    monkeypatch.setattr(socket, "create_connection", denied)
    monkeypatch.setattr(socket, "getaddrinfo", denied)
    monkeypatch.delenv("WORKBENCH_HEAVY_SKILL_BACKEND", raising=False)


@pytest.fixture
def engine():
    path = ROOT / "engine/src/research_execution/stage_runner.py"
    spec = importlib.util.spec_from_file_location("isolated_stage_runner_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class IsolatedBridge:
    isolated = metered_host_callback = True

    def __init__(self):
        self.envelopes = []
        self.closed = 0

    def check_available(self):
        return True

    async def run(self, envelope, capabilities, emit, cancellation):
        self.envelopes.append(envelope)
        try:
            cancellation.check()
            return capabilities.outcome(envelope, await capabilities.execute(envelope))
        finally:
            self.closed += 1


def empty_manifest():
    return SimpleNamespace(
        materials=[], judgmentRefs=[], _judgments_stale=False, _judgment_expiries=[]
    )


class StoreSpy:
    """Observe delegation to store authority without emulating private-store SQL."""

    def __init__(self, skill="paper_reading"):
        self.skill = skill
        self.judgments = ()
        self.completed, self.artifacts, self.trace, self.stops = [], [], [], []
        self.state, self.backend, self.unknown = "queued", None, False
        self.attempts, self.charged = {}, 0
        self.finish_error = None

    def acquire_lease(self, identity, run_id, **kwargs):
        if self.unknown or self.state != "queued":
            raise HTTPException(409, {"code": "billing_reconciliation_required"})
        self.state = "running"
        return SimpleNamespace(run_id=run_id, epoch=1)

    def freeze_heavy_backend(self, identity, lease, configured):
        self.backend = backend_name(
            self.backend or (configured() if callable(configured) else configured)
        )
        return self.backend

    def get_run(self, identity, run_id):
        stages = workflow(self.skill, "v1")
        return SimpleNamespace(
            skillKey=self.skill,
            workflowVersion="v1",
            nextStage=next((s.stageKey for s in stages if s.stageKey not in self.completed), None),
            completedStages=self.completed[:],
            artifacts=self.artifacts[:],
        )

    def record_heartbeat(self, identity, lease, **kwargs):
        return self.state == "running"

    def start_stage(self, identity, lease, spec, *, billable):
        self.trace.append(("start", spec.stageKey, billable))
        attempt = self.attempts.get(spec.stageKey, 0) + 1
        self.attempts[spec.stageKey] = attempt
        return attempt, "synthetic private query"

    def read_materials(
        self, identity, lease, spec, *, record_consumption=True, with_judgments=False
    ):
        self.trace.append(("materials", spec.stageKey, record_consumption))
        materials = [{"text": "synthetic private excerpt"}]
        return (materials, self.judgments) if with_judgments else materials

    def get_artifact(self, identity, run_id, artifact_id):
        return next(a for a in self.artifacts if a.id == artifact_id)

    def mark_sent_unknown(self, identity, lease, spec, attempt):
        self.trace.append(("sent", spec.stageKey, attempt))

    def finish_stage(self, identity, lease, spec, attempt, result, next_stage):
        self.trace.append(("finish", spec.stageKey, attempt, result.kind, next_stage))
        if self.finish_error:
            raise self.finish_error
        self.completed.append(spec.stageKey)
        self.artifacts.append(SimpleNamespace(id=spec.stageKey, markdown=result.markdown))
        self.charged += result.cost_units
        if next_stage is None:
            self.state = "completed"
        return True

    def stop_stage(self, identity, lease, spec, attempt, **kwargs):
        self.stops.append(kwargs)
        self.state = kwargs["state"]
        cost = kwargs.get("known_cost_units")
        self.charged += cost or 0
        self.unknown = kwargs.get("billing_unknown", False) and cost is None
        return True


class Executor:
    def __init__(self, *, billable=False, managed=False, failure=None, slow=None):
        self.billable, self.manages_admission = billable, managed
        self.failure, self.slow = failure, slow
        self.inputs, self.drained = [], []
        self.started = asyncio.Event()

    async def __call__(self, stage):
        self.inputs.append(stage)
        self.started.set()
        try:
            if stage.stage.stageKey == self.slow:
                await asyncio.sleep(10)
            if self.failure:
                raise self.failure
            return StageResult(stage.stage.requiredOutputKind, "synthetic result", 7)
        finally:
            self.drained.append(stage.stage.stageKey)


@pytest.mark.parametrize("skill", list(WORKFLOWS))
@pytest.mark.parametrize("backend", ["python", "engine_python", "sage"])
def test_four_skill_stage_input_result_and_store_trace_unchanged(skill, backend, engine):
    store, executor, bridge = StoreSpy(skill), Executor(), IsolatedBridge()
    runners = (
        {"sage": engine.SageStageRunner(bridge)}
        if backend == "sage"
        else {"python": engine.PythonStageRunner()}
        if backend == "engine_python"
        else None
    )
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend="sage" if backend == "sage" else "python",
        stage_runners=runners,
    )
    asyncio.run(runner.execute("owner", "run-1"))
    specs = workflow(skill, "v1")
    assert store.state == "completed"
    assert store.completed == [s.stageKey for s in specs]
    # Frozen legacy-path trace: same admission, read, result and transaction order.
    expected = []
    for index, spec in enumerate(specs):
        expected += [
            ("start", spec.stageKey, False),
            ("materials", spec.stageKey, True),
            (
                "finish",
                spec.stageKey,
                1,
                spec.requiredOutputKind,
                specs[index + 1].stageKey if index + 1 < len(specs) else None,
            ),
        ]
    assert store.trace == expected
    assert [s.stage for s in executor.inputs] == list(specs)
    for index, stage in enumerate(executor.inputs):
        assert (stage.runId, stage.workflowVersion, stage.skillKey, stage.attempt) == (
            "run-1",
            "v1",
            skill,
            1,
        )
        assert stage.identity == "owner" and stage.lease.epoch == 1
        assert stage.query == "synthetic private query" and stage.materials == (
            {"text": "synthetic private excerpt"},
        )
        assert len(stage.completedArtifacts) == index and stage.deadline is not None
    if backend == "sage":
        assert bridge.closed == len(specs)
        assert all(isinstance(e, StageEnvelope) for e in bridge.envelopes)
        assert "synthetic private" not in repr(bridge.envelopes)


@pytest.mark.parametrize("value", ["", "SAGE", "auto", "python ", "legacy", 1, False])
def test_invalid_backend_rejected_before_store_or_executor(value, monkeypatch):
    with pytest.raises(StageBridgeError, match="heavy_backend_invalid"):
        WorkflowRunner(StoreSpy(), Executor(), heavy_backend=value)
    monkeypatch.setenv("WORKBENCH_HEAVY_SKILL_BACKEND", str(value))
    with pytest.raises(StageBridgeError, match="heavy_backend_invalid"):
        WorkflowRunner(StoreSpy(), Executor())


def test_default_python_and_env_drift_across_resume_and_new_runner(monkeypatch, engine):
    store = StoreSpy()
    executor = Executor(slow="causal_chain_reading", managed=True)
    first = WorkflowRunner(store, executor, timeouts={"causal_chain_reading": 0.01})
    assert first.heavy_backend == "python"
    asyncio.run(first.execute("owner", "run-1"))
    assert store.state == "partial" and store.backend == "python"
    monkeypatch.setenv("WORKBENCH_HEAVY_SKILL_BACKEND", "sage")
    store.state, executor.slow = "queued", None
    bridge = IsolatedBridge()
    second = WorkflowRunner(store, executor, stage_runners={"sage": engine.SageStageRunner(bridge)})
    assert second.heavy_backend == "sage"
    asyncio.run(second.execute("owner", "run-1"))
    assert store.state == "completed" and store.backend == "python"
    assert bridge.envelopes == []
    assert [s.stage.stageKey for s in executor.inputs].count("ingest_evidence") == 1


def test_new_run_reads_setting_at_start_but_running_stages_keep_frozen_backend(monkeypatch, engine):
    class DriftBridge(IsolatedBridge):
        async def run(self, *args):
            monkeypatch.setenv("WORKBENCH_HEAVY_SKILL_BACKEND", "python")
            return await super().run(*args)

    store, executor, bridge = StoreSpy(), Executor(), DriftBridge()
    runner = WorkflowRunner(store, executor, stage_runners={"sage": engine.SageStageRunner(bridge)})
    monkeypatch.setenv("WORKBENCH_HEAVY_SKILL_BACKEND", "sage")
    asyncio.run(runner.execute("owner", "run-1"))
    assert store.state == "completed" and store.backend == "sage"
    assert len(bridge.envelopes) == 3 and all(e.heavy_backend == "sage" for e in bridge.envelopes)


@pytest.mark.parametrize("injected", [False, True])
def test_sage_unavailable_fails_before_sent_intent_or_charge(engine, injected):
    store, executor = StoreSpy(), Executor(billable=True)
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend="sage",
        stage_runners={"sage": engine.SageStageRunner()} if injected else None,
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert store.state == "failed" and store.stops[-1]["error_code"] == "sage_backend_unavailable"
    assert not store.unknown and store.charged == 0
    assert not executor.inputs and not any(t[0] == "sent" for t in store.trace)


@pytest.mark.parametrize("backend", ["python", "sage"])
@pytest.mark.parametrize("managed", [False, True])
def test_usage_unknown_blocks_replay_and_keeps_cost_pending(engine, backend, managed):
    store, executor = (
        StoreSpy(),
        Executor(billable=True, managed=managed, failure=BillingUnknownError()),
    )
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend=backend,
        stage_runners={"sage": engine.SageStageRunner(IsolatedBridge())},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert store.unknown and store.state == "failed" and store.charged == 0
    store.state = "queued"
    asyncio.run(runner.execute("owner", "run-1"))
    assert len(executor.inputs) == 1 and not store.completed


async def cancel_after_signal(runner, signal):
    task = asyncio.create_task(runner.execute("owner", "run-1"))
    ready = asyncio.create_task(signal.wait())
    try:
        await asyncio.wait({task, ready}, timeout=5, return_when=asyncio.FIRST_COMPLETED)
        if task.done():
            # Surface the original error before expecting our own cancellation.
            await task
            pytest.fail("workflow exited before cancellation")
        assert ready.done(), "workflow did not reach the cancellation point"
        await ready
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task
    finally:
        pending = [t for t in (task, ready) if not t.done()]
        for t in pending:
            t.cancel()
        if pending:
            await asyncio.wait(pending)
            for t in pending:
                if not t.cancelled():
                    t.result()  # propagate cleanup errors


@pytest.mark.parametrize("backend", ["python", "sage"])
def test_managed_cancellation_drains_and_never_starts_next_stage(engine, backend):
    store, executor = StoreSpy(), Executor(billable=True, managed=True, slow="ingest_evidence")
    bridge = IsolatedBridge()
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend=backend,
        stage_runners={"sage": engine.SageStageRunner(bridge)},
    )

    asyncio.run(cancel_after_signal(runner, executor.started))
    assert store.state == "partial" and not store.completed
    assert store.stops[-1]["error_code"] == "worker_interrupted"
    assert executor.drained == ["ingest_evidence"]
    assert bridge.closed == (1 if backend == "sage" else 0)


@pytest.mark.parametrize("backend", ["python", "sage"])
def test_stage_timeout_keeps_completed_output_and_drains_isolated_bridge(engine, backend):
    store, executor, bridge = (
        StoreSpy(),
        Executor(managed=True, slow="causal_chain_reading"),
        IsolatedBridge(),
    )
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend=backend,
        timeouts={"causal_chain_reading": 0.01},
        stage_runners={"sage": engine.SageStageRunner(bridge)},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert store.state == "partial" and store.completed == ["ingest_evidence"]
    assert store.stops[-1]["error_code"] == "stage_timeout"
    assert executor.drained == ["ingest_evidence", "causal_chain_reading"]
    assert bridge.closed == (2 if backend == "sage" else 0)


def test_lease_heartbeat_continues_through_bridge_and_is_drained():
    class SlowExecutor(Executor):
        async def __call__(self, stage):
            await asyncio.sleep(0.02)
            return await super().__call__(stage)

    store, executor, beats = StoreSpy(), SlowExecutor(), []

    def heartbeat(*args, **kwargs):
        beats.append(kwargs["seconds"])
        return True

    store.record_heartbeat = heartbeat
    runner = WorkflowRunner(store, executor, lease_seconds=1, heartbeat_seconds=0.005)
    asyncio.run(runner.execute("owner", "run-1"))
    assert store.state == "completed" and beats and set(beats) == {1}


def test_store_write_retry_never_reinvokes_stage_adapter():
    class VerifiedExecutor(Executor):
        async def __call__(self, stage):
            result = await super().__call__(stage)
            return replace(result, verification={"flagged": 0, "codes": []})

    class BusyStore(StoreSpy):
        writes = 0

        def finish_stage(self, *args):
            self.writes += 1
            if self.writes == 1:
                raise sqlite3.OperationalError("synthetic busy")
            return super().finish_stage(*args)

    store, executor = BusyStore(), VerifiedExecutor(billable=True, managed=True)
    asyncio.run(WorkflowRunner(store, executor).execute("owner", "run-1"))
    assert store.state == "completed" and store.writes == 4
    assert len(executor.inputs) == 3 and store.charged == 21


@pytest.mark.parametrize("backend", ["python", "sage"])
def test_stage_failure_isolated_and_diagnostic_does_not_leak(engine, backend):
    store, executor = StoreSpy(), Executor(failure=RuntimeError("PRIVATE_CANARY"))
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend=backend,
        stage_runners={"sage": engine.SageStageRunner(IsolatedBridge())},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert len(executor.inputs) == 1 and store.state == "failed" and not store.completed
    assert "PRIVATE_CANARY" not in repr(store.stops)
    assert store.stops[-1]["error_code"] == "stage_execution_failed"


@pytest.mark.parametrize(
    "code", ["draft_not_accepted", "coverage_missing", "merge_transaction_failed"]
)
def test_store_remains_final_authority_on_parent_coverage_merge(engine, code):
    store, executor = StoreSpy(), Executor()
    store.finish_error = (
        HTTPException(409, {"code": code})
        if code == "draft_not_accepted"
        else StageExecutionError(code)
    )
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend="sage",
        stage_runners={"sage": engine.SageStageRunner(IsolatedBridge())},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert store.state == "failed" and not store.completed
    assert store.trace[-1][0] == "finish" and store.stops[-1]["error_code"] == code
    assert len(executor.inputs) == 1


@pytest.mark.parametrize(
    "corruption", ["missing", "identity", "type", "pending", "double", "fabricated"]
)
def test_invalid_outcome_or_duplicate_dispatch_cannot_commit_or_double_charge(engine, corruption):
    class InvalidBridge(IsolatedBridge):
        async def run(self, envelope, capabilities, emit, cancellation):
            if corruption == "fabricated":
                return capabilities.outcome(envelope, object())
            result = await capabilities.execute(envelope)
            if corruption == "double":
                await capabilities.execute(envelope)
            outcome = capabilities.outcome(envelope, result)
            if corruption == "missing":
                return None
            if corruption == "identity":
                return replace(outcome, run_id="another-run")
            if corruption == "type":
                return {"result": result}
            return replace(outcome, settlement_status="pending")

    store, executor = StoreSpy(), Executor(billable=True)
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend="sage",
        stage_runners={"sage": engine.SageStageRunner(InvalidBridge())},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert not store.completed and store.state == "failed" and len(executor.inputs) <= 1
    assert store.charged == (0 if corruption == "fabricated" else 7)
    assert not store.unknown


class BillingSqlStore(StoreSpy):
    """Real stop/attempt/fence/terminal SQL; private auth remains Ubuntu integration."""

    _attempt = staticmethod(ArtifactStore._attempt)
    _fence = ArtifactStore._fence
    _terminal = ArtifactStore._terminal
    _unknown = staticmethod(ArtifactStore._unknown)
    _visible_next_stage = ArtifactStore._visible_next_stage

    def __init__(self, path):
        super().__init__()
        self.lock = RLock()
        self.db = sqlite3.connect(path, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
            CREATE TABLE agent_skill_runs(
                run_id TEXT PRIMARY KEY, workflow_version TEXT, checkpoint_json TEXT,
                state TEXT, lease_epoch INTEGER, lease_token TEXT, lease_until REAL,
                updated_at REAL, revision INTEGER, event_seq INTEGER
            );
            CREATE TABLE agent_skill_stage_attempts(
                run_id TEXT, workflow_version TEXT, stage TEXT, attempt INTEGER,
                lease_epoch INTEGER, state TEXT, billing_state TEXT, cost_units INTEGER,
                finished_at REAL
            );
            CREATE TABLE agent_skill_run_events(
                run_id TEXT, seq INTEGER, event_type TEXT, revision INTEGER,
                payload_json TEXT, created_at REAL
            );
            CREATE TABLE agent_skill_artifacts(run_id TEXT, body TEXT);
            INSERT INTO agent_skill_runs VALUES(
                'run-1','v1','{"nextStage":"ingest_evidence"}',
                'queued',1,'lease',1000,1,1,0
            );
        """)

    @staticmethod
    def clock():
        return 1.0

    @contextmanager
    def fenced(self, identity, lease):
        with self.lock, self.db:
            self._fence(self.db, lease)
            row = self.db.execute(
                "SELECT * FROM agent_skill_runs WHERE run_id=?", (lease.run_id,)
            ).fetchone()
            yield self.db, None, row, empty_manifest()

    def acquire_lease(self, identity, run_id, **kwargs):
        lease = super().acquire_lease(identity, run_id, **kwargs)
        lease.token = "lease"
        with self.lock, self.db:
            self.db.execute("UPDATE agent_skill_runs SET state='running'")
        return lease

    def start_stage(self, identity, lease, spec, *, billable):
        attempt, query = super().start_stage(identity, lease, spec, billable=billable)
        with self.lock, self.db:
            self.db.execute(
                "INSERT INTO agent_skill_stage_attempts VALUES(?,?,?,?,?,?,?,?,NULL)",
                (
                    lease.run_id,
                    "v1",
                    spec.stageKey,
                    attempt,
                    lease.epoch,
                    "running",
                    "reserved" if billable else "none",
                    0,
                ),
            )
        return attempt, query

    def mark_sent_unknown(self, *args):
        super().mark_sent_unknown(*args)
        return ArtifactStore.mark_sent_unknown(self, *args)

    def receipt(self, state, cost):
        with self.lock, self.db:
            self.db.execute(
                "UPDATE agent_skill_stage_attempts SET billing_state=?,cost_units=? WHERE state='running'",
                (state, cost),
            )

    def finish_stage(self, identity, lease, spec, attempt, result, next_stage):
        with self.fenced(identity, lease) as (db, _, row, _):
            self._attempt(db, row, lease, spec, attempt)
            db.execute(
                "UPDATE agent_skill_stage_attempts SET state='completed',billing_state='settled',cost_units=?",
                (result.cost_units,),
            )
            db.execute(
                "INSERT INTO agent_skill_artifacts VALUES(?,?)", (lease.run_id, result.markdown)
            )
        return super().finish_stage(identity, lease, spec, attempt, result, next_stage)

    def stop_stage(self, *args, **kwargs):
        self.stops.append(kwargs)
        stopped = ArtifactStore.stop_stage(self, *args, **kwargs)
        with self.lock:
            self.state = self.db.execute("SELECT state FROM agent_skill_runs").fetchone()[0]
            self.unknown = self._unknown(self.db, "run-1")
            self.charged = self.db.execute(
                "SELECT SUM(cost_units) FROM agent_skill_stage_attempts"
            ).fetchone()[0]
        return stopped

    def billing(self):
        return tuple(
            self.db.execute(
                "SELECT state,billing_state,cost_units FROM agent_skill_stage_attempts"
            ).fetchone()
        )


@pytest.fixture
def billing_store(tmp_path):
    store = BillingSqlStore(tmp_path / "billing.sqlite3")
    try:
        yield store
    finally:
        store.db.close()


class MeteredExecutor(Executor):
    def __init__(self, store, managed):
        super().__init__(billable=True, managed=managed)
        self.store = store

    async def __call__(self, stage):
        result = await super().__call__(stage)
        if self.manages_admission:
            self.store.receipt("settled", result.cost_units)
        return result


def test_sqlite_managed_prepare_deadline_before_http_is_resumable(billing_store):
    store = billing_store
    store.db.execute("CREATE TABLE prepared_calls(state TEXT,reserved INTEGER)")

    class PreparingExecutor(Executor):
        http_calls = 0
        drained = False

        def _prepare(self):
            time.sleep(0.2)
            with store.lock, store.db:
                store.db.execute("INSERT INTO prepared_calls VALUES('not_started',7)")

        async def __call__(self, stage):
            self.inputs.append(stage)
            preparing = asyncio.create_task(asyncio.to_thread(self._prepare))
            try:
                try:
                    await asyncio.shield(preparing)
                except asyncio.CancelledError:
                    # Match Nature: drain reservation setup, then close/release
                    # the provably-unsent call before returning cancellation.
                    await preparing
                    raise
                self.http_calls += 1
                return StageResult(stage.stage.requiredOutputKind, "result", 7)
            except asyncio.CancelledError:
                with store.lock, store.db:
                    store.db.execute("UPDATE prepared_calls SET reserved=0")
                store.receipt("none", 0)
                self.drained = True
                raise

    executor = PreparingExecutor(billable=True, managed=True)
    runner = WorkflowRunner(store, executor, timeouts={"ingest_evidence": 0.15})
    asyncio.run(runner.execute("owner", "run-1"))
    row = store.db.execute("SELECT state,checkpoint_json FROM agent_skill_runs").fetchone()
    assert row["state"] == "partial"
    assert (
        store._visible_next_stage(store.db, "run-1", json.loads(row["checkpoint_json"]))
        == "ingest_evidence"
    )
    assert store.billing() == ("timed_out", "none", 0)
    assert executor.http_calls == 0 and executor.drained and len(executor.inputs) == 1
    assert store.db.execute("SELECT SUM(reserved) FROM prepared_calls").fetchone()[0] == 0
    assert store.db.execute("SELECT state FROM prepared_calls").fetchone()[0] == "not_started"
    assert not store.stops[-1]["billing_unknown"] and not store.unknown


def stage_timeouts(trigger):
    # Only an actual deadline test needs a short timeout. In particular, the
    # bridge raises TimeoutError *after* recording the native receipt.
    return {"ingest_evidence": 0.5} if trigger == "timeout" else None


@pytest.mark.parametrize(
    "persisted,trigger",
    [
        ("reserved", "timeout"),
        ("reserved", "cancel"),
        ("none", "runtime"),
        ("none", "stage_error"),
        ("unknown_pending", "timeout"),
        ("unknown_pending", "runtime"),
        ("settled", "cancel"),
        ("settled", "stage_error"),
    ],
)
def test_sqlite_managed_exit_preserves_executor_delivery_state(billing_store, persisted, trigger):
    store = billing_store

    class ManagedExecutor(Executor):
        async def __call__(self, stage):
            self.inputs.append(stage)
            if persisted != "reserved":
                store.receipt(persisted, 7 if persisted == "settled" else 0)
            if trigger == "timeout":
                await asyncio.sleep(10)
            if trigger == "cancel":
                raise asyncio.CancelledError
            if trigger == "stage_error":
                raise StageExecutionError("stage_timeout", partial=True)
            raise RuntimeError("synthetic managed failure")

    executor = ManagedExecutor(billable=True, managed=True)
    runner = WorkflowRunner(store, executor, timeouts=stage_timeouts(trigger))
    if trigger == "cancel":
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runner.execute("owner", "run-1"))
    else:
        asyncio.run(runner.execute("owner", "run-1"))
    row = store.db.execute("SELECT state,checkpoint_json FROM agent_skill_runs").fetchone()
    assert row["state"] == ("failed" if trigger == "runtime" else "partial")
    expected = "none" if persisted == "reserved" else persisted
    assert store.billing()[1:] == (expected, 7 if persisted == "settled" else 0)
    assert not store.stops[-1]["billing_unknown"]
    assert store._visible_next_stage(store.db, "run-1", json.loads(row["checkpoint_json"])) == (
        None if persisted == "unknown_pending" else "ingest_evidence"
    )
    assert len(executor.inputs) == 1 and not store.completed
    assert not any(t[0] == "sent" for t in store.trace)


@pytest.mark.parametrize("trigger", ["timeout", "cancel", "runtime", "stage_error"])
def test_sqlite_runner_managed_exit_without_receipt_keeps_unknown(billing_store, trigger):
    store = billing_store

    class UnmanagedExecutor(Executor):
        async def __call__(self, stage):
            self.inputs.append(stage)
            if trigger == "timeout":
                await asyncio.sleep(10)
            if trigger == "cancel":
                raise asyncio.CancelledError
            if trigger == "stage_error":
                raise StageExecutionError("stage_timeout", partial=True)
            raise RuntimeError("synthetic runner-managed failure")

    executor = UnmanagedExecutor(billable=True, managed=False)
    runner = WorkflowRunner(store, executor, timeouts=stage_timeouts(trigger))
    if trigger == "cancel":
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runner.execute("owner", "run-1"))
    else:
        asyncio.run(runner.execute("owner", "run-1"))
    assert store.billing()[1:] == ("unknown_pending", 0) and store.unknown
    assert store.stops[-1]["billing_unknown"] and store.stops[-1]["known_cost_units"] is None
    assert sum(t[0] == "sent" for t in store.trace) == 1
    store.state = "queued"
    asyncio.run(runner.execute("owner", "run-1"))
    assert len(executor.inputs) == 1 and not store.completed


def test_actual_finish_stage_settlement_rejection_overrides_returned_cost(tmp_path):
    class SettlementStore(BillingSqlStore):
        model_call_key = staticmethod(ArtifactStore.model_call_key)
        rejection = None

        def __init__(self, path):
            super().__init__(path)
            self.db.executescript("""
                ALTER TABLE agent_skill_artifacts ADD COLUMN kind TEXT;
                ALTER TABLE agent_skill_artifacts ADD COLUMN revision INTEGER;
                CREATE TABLE wb_agent_calls(call_id TEXT,turn_id TEXT);
                CREATE TABLE wb_runtime_meta(key TEXT,value TEXT);
            """)

        @contextmanager
        def fenced(self, identity, lease):
            with super().fenced(identity, lease) as (db, _, row, manifest):
                yield db, db, row, manifest

        def finish_stage(self, *args):
            try:
                return ArtifactStore.finish_stage(self, *args)
            except StageExecutionError as error:
                self.rejection = (error.code, error.billing_unknown, error.cost_units)
                raise

    store = SettlementStore(tmp_path / "settlement.sqlite3")

    class UnreconciledExecutor(Executor):
        async def __call__(self, stage):
            result = await super().__call__(stage)
            store.receipt("unknown_pending", 0)
            return replace(result, verification={"flagged": 0, "codes": []})

    try:
        executor = UnreconciledExecutor(billable=True, managed=True)
        runner = WorkflowRunner(store, executor)
        assert runner.heavy_backend == "python"
        identity = SimpleNamespace(owner="owner")
        asyncio.run(runner.execute(identity, "run-1"))
        assert store.rejection == ("billing_unknown", True, None)
        assert store.billing() == ("failed", "unknown_pending", 0)
        assert store.stops[-1]["known_cost_units"] is None and store.stops[-1]["billing_unknown"]
        assert (
            not store.completed
            and store.db.execute("SELECT count(*) FROM agent_skill_artifacts").fetchone()[0] == 0
        )
        store.state = "queued"
        asyncio.run(runner.execute(identity, "run-1"))
        assert len(executor.inputs) == 1 and store.unknown
    finally:
        store.db.close()


@pytest.mark.parametrize("managed", [False, True])
@pytest.mark.parametrize("code", ["coverage_missing", "draft_not_accepted"])
def test_sqlite_store_non_unknown_rejection_keeps_native_cost(billing_store, managed, code):
    store = billing_store

    def reject(*args):
        if code == "draft_not_accepted":
            raise HTTPException(409, {"code": code})
        raise StageExecutionError(code)

    store.finish_stage = reject
    executor = MeteredExecutor(store, managed)
    asyncio.run(WorkflowRunner(store, executor).execute("owner", "run-1"))
    assert store.billing() == ("failed", "settled", 7)
    assert store.stops[-1]["known_cost_units"] == 7 and not store.stops[-1]["billing_unknown"]
    assert len(executor.inputs) == 1 and not store.completed


@pytest.mark.parametrize("managed", [False, True])
def test_sqlite_bridge_unknown_exception_cannot_override_native_known_receipt(
    engine, billing_store, managed
):
    class UnknownBridge(IsolatedBridge):
        async def run(self, envelope, capabilities, emit, cancellation):
            await capabilities.execute(envelope)
            raise StageExecutionError("billing_unknown", billing_unknown=True)

    executor = MeteredExecutor(billing_store, managed)
    runner = WorkflowRunner(
        billing_store,
        executor,
        heavy_backend="sage",
        stage_runners={"sage": engine.SageStageRunner(UnknownBridge())},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert billing_store.billing() == ("failed", "settled", 7)
    assert billing_store.stops[-1]["known_cost_units"] == 7
    assert not billing_store.unknown and not billing_store.completed


@pytest.mark.parametrize("managed", [False, True])
@pytest.mark.parametrize(
    "trigger",
    [
        "pending",
        "runtime",
        "cancel",
        "external_cancel",
        "timeout",
        "timeout_error",
        "identity",
        "replacement",
        "missing",
    ],
)
def test_sqlite_bad_bridge_retains_native_receipt_without_artifact(
    engine, billing_store, managed, trigger
):
    returned = asyncio.Event()

    class BrokenBridge(IsolatedBridge):
        async def run(self, envelope, capabilities, emit, cancellation):
            result = await capabilities.execute(envelope)
            outcome = capabilities.outcome(envelope, result)
            returned.set()
            if trigger == "pending":
                return replace(outcome, settlement_status="pending")
            if trigger == "runtime":
                raise RuntimeError("PRIVATE_BRIDGE_FAILURE")
            if trigger == "cancel":
                raise asyncio.CancelledError
            if trigger == "timeout_error":
                raise TimeoutError
            if trigger in {"timeout", "external_cancel"}:
                await asyncio.sleep(10)
            if trigger == "identity":
                return replace(outcome, run_id="wrong-run")
            if trigger == "replacement":
                return replace(outcome, result=StageResult("reading_note", "untrusted", 999))
            return None

    store = billing_store
    executor = MeteredExecutor(store, managed)
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend="sage",
        timeouts=stage_timeouts(trigger),
        stage_runners={"sage": engine.SageStageRunner(BrokenBridge())},
    )
    if trigger == "external_cancel":
        asyncio.run(cancel_after_signal(runner, returned))
    elif trigger == "cancel":
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runner.execute("owner", "run-1"))
    else:
        asyncio.run(runner.execute("owner", "run-1"))
    assert len(executor.inputs) == 1 and not store.completed
    assert store.billing() == (
        "timed_out" if trigger in {"cancel", "external_cancel", "timeout"} else "failed",
        "settled",
        7,
    )
    assert store.stops[-1]["known_cost_units"] == 7 and not store.stops[-1]["billing_unknown"]
    assert store.charged == 7 and not store.unknown
    assert store.db.execute("SELECT count(*) FROM agent_skill_artifacts").fetchone()[0] == 0
    assert (
        store.db.execute(
            "SELECT count(*) FROM agent_skill_run_events WHERE event_type='run.terminal'"
        ).fetchone()[0]
        == 1
    )
    # Actual _attempt and the lease fence each reject writes after this stop.
    with pytest.raises(HTTPException):
        ArtifactStore._attempt(
            store.db,
            {"workflow_version": "v1"},
            SimpleNamespace(run_id="run-1", epoch=1),
            workflow("paper_reading", "v1")[0],
            1,
        )
    with pytest.raises(HTTPException):
        ArtifactStore.stop_stage(
            store,
            "owner",
            SimpleNamespace(run_id="run-1", epoch=1, token="lease"),
            workflow("paper_reading", "v1")[0],
            1,
            state="failed",
            error_code="stage_execution_failed",
            known_cost_units=7,
        )
    assert store.billing()[1:] == ("settled", 7)


@pytest.mark.parametrize("managed", [False, True])
@pytest.mark.parametrize("failure", ["unknown", "unknown_with_cost", "timeout"])
def test_sqlite_no_native_receipt_remains_unknown_even_if_bridge_swallows_error(
    engine, billing_store, managed, failure
):
    store = billing_store

    class UnknownExecutor(Executor):
        async def __call__(self, stage):
            self.inputs.append(stage)
            if managed:
                store.receipt("unknown_pending", 0)
            if failure == "timeout":
                await asyncio.sleep(10)
            if failure == "unknown_with_cost":
                raise StageExecutionError("billing_unknown", billing_unknown=True, cost_units=7)
            raise BillingUnknownError()

    class Swallow(IsolatedBridge):
        async def run(self, envelope, capabilities, emit, cancellation):
            try:
                await capabilities.execute(envelope)
            except Exception:
                # An untrusted bridge cannot substitute an unsent/zero-cost claim.
                raise StageExecutionError("stage_output_invalid", cost_units=0) from None
            return None

    executor = UnknownExecutor(billable=True, managed=managed)
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend="sage",
        timeouts=stage_timeouts(failure),
        stage_runners={"sage": engine.SageStageRunner(Swallow())},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert store.billing()[1:] == ("unknown_pending", 0)
    assert store.unknown and not store.completed and store.stops[-1]["known_cost_units"] is None
    store.state = "queued"
    asyncio.run(runner.execute("owner", "run-1"))
    assert len(executor.inputs) == 1 and store.charged == 0


@pytest.mark.parametrize("managed", [False, True])
@pytest.mark.parametrize("trigger", ["runtime", "closed", "cancel", "timeout"])
def test_sqlite_bridge_failure_before_capability_creates_no_unknown_debt(
    engine, billing_store, managed, trigger
):
    class BeforeExecute(IsolatedBridge):
        async def run(self, envelope, capabilities, emit, cancellation):
            if trigger == "runtime":
                raise RuntimeError("pre-dispatch bridge failure")
            if trigger == "closed":
                capabilities.fail("stage_outcome_invalid")
            if trigger == "cancel":
                raise asyncio.CancelledError
            await asyncio.sleep(10)

    store = billing_store
    executor = MeteredExecutor(store, managed)
    runner = WorkflowRunner(
        store,
        executor,
        heavy_backend="sage",
        timeouts=stage_timeouts(trigger),
        stage_runners={"sage": engine.SageStageRunner(BeforeExecute())},
    )
    if trigger == "cancel":
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(runner.execute("owner", "run-1"))
    else:
        asyncio.run(runner.execute("owner", "run-1"))
    assert not executor.inputs and not store.completed
    assert store.billing()[1:] == ("none", 0)
    assert not store.unknown and not any(t[0] == "sent" for t in store.trace)


@pytest.mark.parametrize("managed", [False, True])
def test_sqlite_preflight_is_single_before_send_intent(engine, billing_store, managed, monkeypatch):
    from research_workbench.agent_skills import workflow_runner as module

    class ChangingAvailability(IsolatedBridge):
        checks = 0

        def check_available(self):
            self.checks += 1
            assert not any(t[0] == "sent" for t in billing_store.trace)
            return self.checks == 1

    # One stage isolates the exact reviewed reproduction from the next stage's
    # legitimate independent preflight. No production workflow is changed.
    monkeypatch.setattr(module, "workflow", lambda *args, **kwargs: workflow(*args, **kwargs)[:1])
    bridge = ChangingAvailability()
    executor = MeteredExecutor(billing_store, managed)
    runner = WorkflowRunner(
        billing_store,
        executor,
        heavy_backend="sage",
        stage_runners={"sage": engine.SageStageRunner(bridge)},
    )
    asyncio.run(runner.execute("owner", "run-1"))
    assert bridge.checks == 1 and len(executor.inputs) == 1
    assert billing_store.state == "completed" and billing_store.billing()[1:] == ("settled", 7)


@pytest.mark.parametrize("claimed_cost", [None, 0, 99])
def test_sqlite_durable_settlement_cannot_be_downgraded_or_overwritten(billing_store, claimed_cost):
    store = billing_store
    lease = store.acquire_lease("owner", "run-1")
    spec = workflow("paper_reading", "v1")[0]
    attempt, _ = store.start_stage("owner", lease, spec, billable=True)
    store.receipt("settled", 7)
    store.stop_stage(
        "owner",
        lease,
        spec,
        attempt,
        state="failed",
        error_code="stage_execution_failed",
        billing_unknown=True,
        known_cost_units=claimed_cost,
    )
    assert store.billing() == ("failed", "settled", 7)


@pytest.mark.parametrize("bad", [None, {}, "not a StageResult"])
def test_missing_or_illegal_stage_result_still_rejected_by_workflow(bad):
    async def executor(stage):
        return bad

    store = StoreSpy()
    asyncio.run(WorkflowRunner(store, executor).execute("owner", "run-1"))
    assert store.state == "failed" and not store.completed
    assert store.stops[-1]["error_code"] == "stage_type_invalid"


class FreezeStore:
    freeze_heavy_backend = ArtifactStore.freeze_heavy_backend

    def __init__(self, checkpoint, attempted=False, *, live=True):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.execute("CREATE TABLE agent_skill_runs(run_id TEXT,checkpoint_json TEXT)")
        self.db.execute("CREATE TABLE agent_skill_stage_attempts(run_id TEXT)")
        self.db.execute("INSERT INTO agent_skill_runs VALUES('r',?)", (json.dumps(checkpoint),))
        if attempted:
            self.db.execute("INSERT INTO agent_skill_stage_attempts VALUES('r')")
        self.db.commit()
        self.live = live

    @contextmanager
    def fenced(self, identity, lease):
        if not self.live:
            raise HTTPException(409, {"code": "stale_run_lease"})
        with self.db:
            row = self.db.execute("SELECT * FROM agent_skill_runs").fetchone()
            yield self.db, None, row, empty_manifest()


@pytest.mark.parametrize("attempted", [False, True])
def test_actual_store_checkpoint_freeze_is_durable_and_preserves_legacy(attempted):
    store = FreezeStore({"completedStages": [], "paper": {"unchanged": True}}, attempted)
    try:
        lease = SimpleNamespace(run_id="r")
        expected = "python" if attempted else "sage"
        assert store.freeze_heavy_backend("owner", lease, "sage") == expected
        assert store.freeze_heavy_backend("owner", lease, "python") == expected
        assert (
            store.freeze_heavy_backend(
                "owner", lease, lambda: pytest.fail("frozen setting must not be read")
            )
            == expected
        )
        checkpoint = json.loads(
            store.db.execute("SELECT checkpoint_json FROM agent_skill_runs").fetchone()[0]
        )
        assert checkpoint == {
            "completedStages": [],
            "paper": {"unchanged": True},
            "heavy_backend": expected,
        }
    finally:
        store.db.close()


@pytest.mark.parametrize("live", [True, False])
def test_actual_store_rejects_corrupt_backend_or_stale_fence(live):
    store = FreezeStore({"heavy_backend": "invalid"}, live=live)
    try:
        with pytest.raises(StageBridgeError if live else HTTPException):
            store.freeze_heavy_backend("owner", SimpleNamespace(run_id="r"), "python")
        assert json.loads(
            store.db.execute("SELECT checkpoint_json FROM agent_skill_runs").fetchone()[0]
        ) == {"heavy_backend": "invalid"}
    finally:
        store.db.close()


@pytest.mark.parametrize(
    "bad",
    [
        StageResult("review", "wrong kind"),
        StageResult("reading_note", " "),
        StageResult("reading_note", "x" * 20_001),
        StageResult("reading_note", "body", -1),
        StageResult("reading_note", "body", True),
        StageResult("reading_note", "body", 2**63),
    ],
)
def test_actual_store_rejects_invalid_output_before_any_artifact_write(bad):
    store = FreezeStore({})
    store._attempt = lambda *args: "none"
    try:
        with pytest.raises(StageExecutionError) as caught:
            ArtifactStore.finish_stage(
                store,
                "owner",
                SimpleNamespace(run_id="r"),
                workflow("paper_reading", "v1")[0],
                1,
                bad,
                "next",
            )
        assert caught.value.code in {"stage_output_invalid", "stage_cost_invalid"}
        assert (
            store.db.execute("SELECT count(*) FROM agent_skill_stage_attempts").fetchone()[0] == 0
        )
    finally:
        store.db.close()


def test_envelope_is_frozen_and_capability_checks_cancellation():
    envelope = StageEnvelope("r", "v1", "python", "paper_reading", "stage", 1, 1, "input:r", 10)
    with pytest.raises(FrozenInstanceError):
        envelope.heavy_backend = "sage"
    cancellation = StageCancellation(lambda: True)
    cap = StageCapability(envelope, lambda: pytest.fail("must not invoke"), cancellation)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(PythonStageRunner().run(envelope, cap, None, cancellation))
    assert not cap.invoked


def test_static_control_plane_isolation_and_existing_standalone_worker_boundary():
    imports = []
    for path in (ROOT / "server/src").rglob("*.py"):
        for node in ast.walk(ast.parse(path.read_text())):
            names = (
                [a.name for a in node.names]
                if isinstance(node, ast.Import)
                else [node.module]
                if isinstance(node, ast.ImportFrom) and not node.level
                else []
            )
            if any(n and n.split(".")[0] in {"isage", "sage", "research_execution"} for n in names):
                imports.append((path.relative_to(ROOT).as_posix(), node.lineno))
    # Present in the exact baseline: executed by -I in a separate interpreter,
    # not imported by FastAPI. This task must not silently claim it never existed.
    assert imports == [
        ("server/src/research_workbench/agent_runtime/sage_interactive_worker.py", 127)
    ]
    bridge = ROOT / "server/src/research_workbench/agent_skills/stage_bridge.py"
    for node in ast.walk(ast.parse(bridge.read_text())):
        if isinstance(node, ast.Import):
            assert all(a.name.split(".")[0] in {"asyncio", "os"} for a in node.names)
        elif isinstance(node, ast.ImportFrom):
            assert node.module.split(".")[0] in {"collections", "dataclasses", "typing"}
