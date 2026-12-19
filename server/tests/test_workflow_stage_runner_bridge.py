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
from contextlib import contextmanager
from dataclasses import FrozenInstanceError, replace
from pathlib import Path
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


class StoreSpy:
    """Observe delegation to store authority without emulating private-store SQL."""

    def __init__(self, skill="paper_reading"):
        self.skill = skill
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

    def read_materials(self, identity, lease, spec, *, record_consumption):
        self.trace.append(("materials", spec.stageKey, record_consumption))
        return [{"text": "synthetic private excerpt"}]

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

    async def __call__(self, stage):
        self.inputs.append(stage)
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

    async def exercise():
        task = asyncio.create_task(runner.execute("owner", "run-1"))
        while not executor.inputs:
            await asyncio.sleep(0.001)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(exercise())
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
    assert store.charged == (0 if corruption in {"pending", "fabricated"} else 7)
    assert store.unknown == (corruption in {"pending", "fabricated"})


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
            yield self.db, None, self.db.execute("SELECT * FROM agent_skill_runs").fetchone(), None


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
