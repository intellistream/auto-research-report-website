"""Bounded, explicitly resumed stages. No provider imports or implicit retries.

Executors are trusted async adapters. A billable adapter must also use the
existing metered provider lifecycle; this ledger is its durable stage identity,
not permission to make unmetered calls. The application leaves adapters disabled
until one is explicitly configured. Tests inject deterministic offline executors.
"""

import asyncio
from dataclasses import dataclass

from fastapi import HTTPException

from ..research_contracts import SkillArtifact
from .workflow_specs import StageSpec, workflow


@dataclass(frozen=True, slots=True)
class StageInput:
    runId: str
    workflowVersion: str
    stage: StageSpec
    attempt: int
    query: str
    materials: tuple[dict, ...]
    completedArtifacts: tuple[SkillArtifact, ...]


@dataclass(frozen=True, slots=True)
class StageResult:
    kind: str
    markdown: str
    cost_units: int = 0


class BillingUnknownError(Exception):
    """The provider may have received the request: reconciliation is required."""


class WorkflowRunner:
    def __init__(
        self, store, executor=None, *, timeouts=None, lease_seconds=90, heartbeat_seconds=5
    ):
        if not 1 <= lease_seconds <= 3600 or not 0 < heartbeat_seconds < lease_seconds:
            raise ValueError("invalid lease/heartbeat interval")
        self.store, self.executor, self.timeouts = store, executor, timeouts
        self.lease_seconds, self.heartbeat_seconds = lease_seconds, heartbeat_seconds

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
        try:
            view = await asyncio.to_thread(self.store.get_run, identity, run_id)
            stages = workflow(view.skillKey, view.workflowVersion, timeouts=self.timeouts)
            for index, spec in enumerate(stages):
                if spec.stageKey in view.completedStages:
                    continue
                attempt = None
                result = None
                billable = bool(spec.billable and getattr(self.executor, "billable", False))
                started = await asyncio.to_thread(
                    self.store.start_stage, identity, lease, spec, billable=billable
                )
                if started is None:
                    return
                attempt, query = started
                materials = await asyncio.to_thread(
                    self.store.read_materials, identity, lease, spec
                )
                if materials is None:
                    return
                artifacts = tuple(
                    [
                        await asyncio.to_thread(self.store.get_artifact, identity, run_id, item.id)
                        for item in view.artifacts
                    ]
                )
                # The stage key is handed to the adapter for provider idempotency.
                stage_input = StageInput(
                    run_id, view.workflowVersion, spec, attempt, query, tuple(materials), artifacts
                )
                if billable:
                    await asyncio.to_thread(
                        self.store.mark_sent_unknown, identity, lease, spec, attempt
                    )
                pending = asyncio.create_task(self.executor(stage_input))
                done, _ = await asyncio.wait(
                    {pending, heartbeat},
                    timeout=spec.timeoutSeconds,
                    return_when=asyncio.FIRST_COMPLETED,
                )
                if heartbeat in done:
                    heartbeat.result()
                    return
                if pending not in done:
                    pending.cancel()
                    pending.add_done_callback(self._observe)
                    await asyncio.to_thread(
                        self.store.stop_stage,
                        identity,
                        lease,
                        spec,
                        attempt,
                        state="partial",
                        error_code="stage_timeout",
                        billing_unknown=billable,
                    )
                    return
                result = pending.result()
                next_stage = stages[index + 1].stageKey if index + 1 < len(stages) else None
                if not isinstance(result, StageResult):
                    raise ValueError("stage_output_invalid")
                if not await asyncio.to_thread(
                    self.store.finish_stage, identity, lease, spec, attempt, result, next_stage
                ):
                    return
                view = await asyncio.to_thread(self.store.get_run, identity, run_id)
        except asyncio.CancelledError:
            if spec is not None:
                await asyncio.to_thread(
                    self.store.stop_stage,
                    identity,
                    lease,
                    spec,
                    attempt,
                    state="partial",
                    error_code="worker_interrupted",
                    billing_unknown=billable,
                )
            raise
        except HTTPException as error:
            if error.status_code not in {401, 403, 404, 409}:
                raise
            if error.status_code == 409 and error.detail.get("code") == "stage_attempt_limit":
                await asyncio.to_thread(
                    self.store.stop_stage,
                    identity,
                    lease,
                    spec,
                    None,
                    state="failed",
                    error_code="stage_attempt_limit",
                )
        except Exception as error:
            if spec is not None:
                code = (
                    "billing_reconciliation_required"
                    if isinstance(error, BillingUnknownError)
                    else "stage_output_invalid"
                    if isinstance(error, ValueError)
                    else "stage_execution_failed"
                )
                await asyncio.to_thread(
                    self.store.stop_stage,
                    identity,
                    lease,
                    spec,
                    attempt,
                    state="failed",
                    error_code=code,
                    billing_unknown=billable or isinstance(error, BillingUnknownError),
                    known_cost_units=result.cost_units
                    if isinstance(result, StageResult)
                    and type(result.cost_units) is int
                    and 0 <= result.cost_units <= 9_223_372_036_854_775_807
                    else None,
                )
        finally:
            heartbeat.cancel()
            await asyncio.gather(heartbeat, return_exceptions=True)
            if pending is not None and not pending.done():
                pending.cancel()
                pending.add_done_callback(self._observe)
