"""Bounded, explicitly resumed stages. No provider imports or implicit retries.

Executors are trusted async adapters. A billable adapter must also use the
existing metered provider lifecycle; this ledger is its durable stage identity,
not permission to make unmetered calls. The application leaves adapters disabled
until one is explicitly configured. Tests inject deterministic offline executors.
"""

import asyncio
import sqlite3
from dataclasses import dataclass, field
from time import monotonic
from types import SimpleNamespace

from fastapi import HTTPException

from ..research_contracts import SkillArtifact
from .stage_bridge import (
    PythonStageRunner,
    StageBridgeError,
    StageCancellation,
    StageCapability,
    StageEnvelope,
    StageRunner,
    backend_name,
    configured_backend,
)
from .workflow_specs import StageSpec, request_budget_seconds, workflow


@dataclass(frozen=True, slots=True)
class StageInput:
    runId: str
    workflowVersion: str
    stage: StageSpec
    attempt: int
    query: str = field(repr=False)
    materials: tuple[dict, ...] = field(repr=False)
    completedArtifacts: tuple[SkillArtifact, ...] = field(repr=False)
    skillKey: str = ""
    identity: object = field(default=None, repr=False)
    lease: object = field(default=None, repr=False)
    deadline: float | None = None
    reportContractVersion: int | None = None
    judgments: tuple[dict, ...] = field(default=(), repr=False)


@dataclass(frozen=True, slots=True)
class StageResult:
    kind: str
    markdown: str = field(repr=False)
    cost_units: int = 0
    verification: dict | None = field(default=None, repr=False)
    claims: tuple = field(default=(), repr=False)
    cited: tuple[str, ...] = ()


class BillingUnknownError(Exception):
    """The provider may have received the request: reconciliation is required."""


class StageExecutionError(Exception):
    """Closed, content-free failure from a metered adapter."""

    def __init__(
        self,
        code,
        *,
        partial=False,
        cost_units=None,
        billing_unknown=False,
        verification=None,
        draft="",
    ):
        self.verification, self.draft = verification, draft
        self.code = code
        self.partial = partial
        self.cost_units = cost_units
        self.billing_unknown = billing_unknown
        super().__init__(code)


class WorkflowRunner:
    def __init__(
        self,
        store,
        executor=None,
        *,
        timeouts=None,
        lease_seconds=90,
        heartbeat_seconds=5,
        heavy_backend=None,
        stage_runners=None,
    ):
        if not 1 <= lease_seconds <= 3600 or not 0 < heartbeat_seconds < lease_seconds:
            raise ValueError("invalid lease/heartbeat interval")
        self.continuations = set()
        self.store, self.executor, self.timeouts = store, executor, timeouts
        self.lease_seconds, self.heartbeat_seconds = lease_seconds, heartbeat_seconds
        self.heavy_backend = (
            configured_backend() if heavy_backend is None else backend_name(heavy_backend)
        )
        self._backend_setting = configured_backend if heavy_backend is None else self.heavy_backend
        self.stage_runners: dict[str, StageRunner] = {"python": PythonStageRunner()}
        self.stage_runners.update(stage_runners or {})

    async def _heartbeat(self, identity, lease):
        while True:
            await asyncio.sleep(self.heartbeat_seconds)
            live = await asyncio.to_thread(
                self.store.record_heartbeat, identity, lease, seconds=self.lease_seconds
            )
            if not live:
                return

    @staticmethod
    def _observe(task):
        if not task.cancelled():
            task.exception()

    async def _stop(self, *args, **kwargs):
        try:
            return await asyncio.to_thread(self.store.stop_stage, *args, **kwargs)
        except HTTPException as error:
            if error.status_code not in {401, 403, 404, 409}:
                raise
            # Cancellation/revocation may have invalidated this lease while
            # the provider was closing. Its financial receipt is independent.
            return False

    @staticmethod
    def _billing(capability, billable, managed, *, store_unknown=False):
        """Only the native executor's receipt/error can establish known cost.

        An outcome or bridge exception cannot erase a receipt, invent a charge,
        or turn a never-invoked capability into an unknown provider request.
        Managed executors own delivery status; invocation alone is not a send.
        The store preserves their durable unknown/settled state on generic exits.
        """
        saved = capability.returned_result if capability is not None else None
        error = capability.execution_error if capability is not None else None
        # Native/store authority can disprove a claimed receipt. A bridge's
        # pending label cannot: it is not an authoritative ledger decision.
        if (
            store_unknown
            or isinstance(error, BillingUnknownError)
            or isinstance(error, StageExecutionError)
            and error.billing_unknown
        ):
            return dict(known_cost_units=None, billing_unknown=True)
        cost = (
            saved.cost_units
            if isinstance(saved, StageResult)
            else error.cost_units
            if isinstance(error, StageExecutionError) and not error.billing_unknown
            else None
        )
        if type(cost) is not int or not 0 <= cost <= 2**63 - 1:
            cost = None
        unknown = (
            cost is None
            and capability is not None
            and capability.invoked
            and billable
            and not managed
        )
        return dict(known_cost_units=cost, billing_unknown=bool(unknown))

    async def execute(self, identity, run_id):
        if self.executor is None:
            raise ValueError("stage_executor_unavailable")
        # A duplicate dispatch is rejected before any adapter invocation.
        try:
            lease = await asyncio.to_thread(
                self.store.acquire_lease, identity, run_id, seconds=self.lease_seconds
            )
        except HTTPException as error:
            if error.status_code in {401, 403, 404, 409}:
                return
            raise
        heartbeat = asyncio.create_task(self._heartbeat(identity, lease))
        pending = None
        spec = None
        attempt = None
        billable = False
        result = None
        capability = None
        checking_store = False
        executor = self.executor
        managed = bool(getattr(executor, "manages_admission", False))
        try:
            backend = await asyncio.to_thread(
                self.store.freeze_heavy_backend, identity, lease, self._backend_setting
            )
            if backend is None:
                return
            runner = self.stage_runners.get(backend)
            if runner is None:
                raise StageBridgeError("sage_backend_unavailable")
            if getattr(runner, "backend", None) != backend:
                raise StageBridgeError("stage_backend_mismatch")
            view = await asyncio.to_thread(self.store.get_run, identity, run_id)
            budget = request_budget_seconds()
            request_deadline = monotonic() + budget - 5
            stages = workflow(
                view.skillKey, view.workflowVersion, timeouts=self.timeouts, request_budget=budget
            )
            research = view.workflowVersion == "research-v2"
            if research:
                stages = await asyncio.to_thread(self.store.paper_plan, identity, lease, stages)
            for index, spec in enumerate(stages):
                # Completion of an input pass can move the durable cursor
                # past unused supplementary calls, including across a restart.
                if research and "_read_" in spec.stageKey and spec.stageKey != view.nextStage:
                    continue
                if spec.stageKey in view.completedStages:
                    continue
                capability = None
                attempt = None
                checking_store = False
                if (
                    research
                    and result is not None
                    and request_deadline - monotonic() < spec.timeoutSeconds
                ):
                    if await asyncio.to_thread(self.store.defer_stage, identity, lease):
                        continuation = asyncio.create_task(self.execute(identity, run_id))
                        self.continuations.add(continuation)
                        continuation.add_done_callback(self.continuations.discard)
                        continuation.add_done_callback(self._observe)
                    return
                attempt = None
                result = None
                billable = bool(spec.billable and getattr(executor, "billable", False))
                deadline = min(request_deadline, monotonic() + spec.timeoutSeconds)
                started = await asyncio.to_thread(
                    self.store.start_stage, identity, lease, spec, billable=billable
                )
                if started is None:
                    return
                attempt, query = started
                inputs = await asyncio.to_thread(
                    self.store.read_materials,
                    identity,
                    lease,
                    spec,
                    record_consumption=not managed,
                    with_judgments=True,
                )
                if inputs is None:
                    return
                materials, judgments = inputs
                if not materials:
                    await self._stop(
                        identity,
                        lease,
                        spec,
                        attempt,
                        state="partial" if research else "failed",
                        error_code="packet_budget_exhausted"
                        if research
                        else "no_readable_material",
                    )
                    return
                artifacts = tuple(
                    [
                        await asyncio.to_thread(self.store.get_artifact, identity, run_id, item.id)
                        for item in view.artifacts
                        if not research
                    ]
                )
                # The stage key is handed to the adapter for provider idempotency.
                stage_input = StageInput(
                    run_id,
                    view.workflowVersion,
                    spec,
                    attempt,
                    query,
                    tuple(materials),
                    artifacts,
                    view.skillKey,
                    identity,
                    lease,
                    deadline,
                    judgments=judgments,
                )
                envelope = StageEnvelope(
                    run_id,
                    view.workflowVersion,
                    backend,
                    view.skillKey,
                    spec.stageKey,
                    attempt,
                    lease.epoch,
                    f"{run_id}:{spec.stageKey}:{attempt}",
                    deadline,
                )
                cancellation = StageCancellation(lambda: heartbeat.done())

                async def execute_stage(
                    stage_input=stage_input, spec=spec, attempt=attempt, billable=billable
                ):
                    if billable and not managed:
                        await asyncio.to_thread(
                            self.store.mark_sent_unknown, identity, lease, spec, attempt
                        )
                    return await executor(stage_input)

                capability = StageCapability(
                    envelope, execute_stage, cancellation, billable=billable
                )
                # Availability/isolation checks happen before any sent-unknown intent.
                try:
                    runner.prepare(envelope, capability)
                except StageBridgeError:
                    billable = False  # No send intent or provider invocation yet.
                    raise

                async def dispatch(
                    envelope=envelope, capability=capability, cancellation=cancellation
                ):
                    outcome = await runner.run(
                        envelope, capability, lambda event: None, cancellation
                    )
                    return capability.unwrap(outcome)

                pending = asyncio.create_task(dispatch())
                done, _ = await asyncio.wait(
                    {pending, heartbeat},
                    timeout=max(0, deadline - monotonic()),
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if heartbeat in done:
                    heartbeat.result()
                    return
                if pending not in done:
                    pending.cancel()
                    if managed:
                        await asyncio.gather(pending, return_exceptions=True)
                    pending.add_done_callback(self._observe)
                    await self._stop(
                        identity,
                        lease,
                        spec,
                        attempt,
                        state="partial",
                        error_code="stage_timeout",
                        **self._billing(capability, billable, managed),
                    )
                    return
                result = pending.result()
                next_stage = stages[index + 1].stageKey if index + 1 < len(stages) else None
                if not isinstance(result, StageResult):
                    raise StageExecutionError("stage_type_invalid")
                checking_store = True
                try:
                    committed = await asyncio.to_thread(
                        self.store.finish_stage, identity, lease, spec, attempt, result, next_stage
                    )
                except sqlite3.Error:
                    if not result.verification:
                        raise
                    # Never invoke the provider again to repair a failed write.
                    try:
                        committed = await asyncio.to_thread(
                            self.store.finish_stage,
                            identity,
                            lease,
                            spec,
                            attempt,
                            result,
                            next_stage,
                        )
                    except sqlite3.Error:
                        detail = result.verification
                        diagnostic = detail | dict(
                            finish="store_failed",
                            nextAction="persist",
                            flagged=detail["flagged"] + 1,
                            codes=[*detail["codes"], dict(code="store_failed", count=1)],
                        )
                        raise StageExecutionError(
                            "store_failed",
                            cost_units=result.cost_units,
                            verification=diagnostic,
                            draft=result.markdown,
                        ) from None
                checking_store = False
                if not committed:
                    return
                view = await asyncio.to_thread(self.store.get_run, identity, run_id)
        except asyncio.CancelledError:
            if managed and pending is not None and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
            if spec is not None:
                await self._stop(
                    identity,
                    lease,
                    spec,
                    attempt,
                    state="partial",
                    error_code="worker_interrupted",
                    **self._billing(capability, billable, managed),
                )
            raise
        except HTTPException as error:
            if error.status_code == 422 and error.detail.get("code") == "packet_budget_exhausted":
                from .output_verification import verify

                _, diagnostic = verify(
                    SimpleNamespace(stage=spec, skillKey="", attempt=attempt or 1),
                    "",
                    (),
                    finish="packet_budget_exhausted",
                )
                reason = error.detail.get("reason", "packet_material_too_large")
                diagnostic["codes"].append(dict(code=reason, count=1))
                diagnostic["flagged"] += 1
                diagnostic["issues"].append(
                    dict(blockId="b0", ordinal=0, code=reason, validSpanIds=[])
                )
                await self._stop(
                    identity,
                    lease,
                    spec,
                    attempt,
                    state="partial",
                    error_code="packet_budget_exhausted",
                    verification=diagnostic,
                )
                return
            if error.status_code not in {401, 403, 404, 409}:
                raise
            code = error.detail.get("code") if error.status_code == 409 else None
            if code in ("stage_attempt_limit", "draft_not_accepted", "judgment_changed"):
                # Parent eligibility can fail before admission or at the save fence.
                # Preserve any already settled provider cost in the latter case.
                await self._stop(
                    identity,
                    lease,
                    spec,
                    attempt,
                    state="failed",
                    error_code=code,
                    **self._billing(capability, billable, managed),
                )
        except Exception as error:
            bridge_error = isinstance(error, StageBridgeError)
            if bridge_error:
                error = StageExecutionError(
                    error.code,
                    billing_unknown=error.code == "billing_reconciliation_required",
                )
            if spec is not None or bridge_error:
                code = (
                    "billing_reconciliation_required"
                    if isinstance(error, BillingUnknownError)
                    else "store_failed"
                    if isinstance(error, sqlite3.Error)
                    else "stage_execution_failed"
                )
                if isinstance(error, StageExecutionError):
                    code = error.code
                await self._stop(
                    identity,
                    lease,
                    spec,
                    attempt,
                    state="partial"
                    if isinstance(error, StageExecutionError) and error.partial
                    else "failed",
                    error_code=code,
                    verification=error.verification
                    if isinstance(error, StageExecutionError)
                    else None,
                    draft=error.draft if isinstance(error, StageExecutionError) else "",
                    **self._billing(
                        capability,
                        billable,
                        managed,
                        store_unknown=checking_store
                        and (
                            isinstance(error, BillingUnknownError)
                            or isinstance(error, StageExecutionError)
                            and error.billing_unknown
                        ),
                    ),
                )
        finally:
            heartbeat.cancel()
            await asyncio.gather(heartbeat, return_exceptions=True)
            if pending is not None and not pending.done():
                pending.cancel()
                if managed:
                    await asyncio.gather(pending, return_exceptions=True)
                pending.add_done_callback(self._observe)
