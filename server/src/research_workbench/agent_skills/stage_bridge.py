"""Stdlib-only, host-owned stage bridge. No engine, provider or database imports.

This is the async adapter for the existing WorkflowRunner, not another workflow
or billing ledger. Envelopes contain references only. The one-shot capability
keeps StageInput, credentials and store access in the host. The engine uses
structural typing and this host's outcome/error factories, so there is one DTO.
"""

import asyncio
import os
from collections.abc import Callable
from dataclasses import dataclass, field
from typing import Protocol


class StageBridgeError(RuntimeError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def backend_name(value):
    if not isinstance(value, str) or value not in {"python", "sage"}:
        raise StageBridgeError("heavy_backend_invalid")
    return value


def configured_backend():
    return backend_name(os.getenv("WORKBENCH_HEAVY_SKILL_BACKEND", "python"))


@dataclass(frozen=True, slots=True)
class StageEnvelope:
    run_id: str
    workflow_version: str
    heavy_backend: str
    skill_key: str
    stage_id: str
    attempt: int
    fence: int
    input_ref: str
    deadline: float


@dataclass(frozen=True, slots=True)
class StageOutcome:
    run_id: str
    stage_id: str
    attempt: int
    fence: int
    heavy_backend: str
    execution_status: str
    settlement_status: str
    result: object = field(default=None, repr=False)


class Cancellation(Protocol):
    def check(self) -> None: ...


class StageRunner(Protocol):
    backend: str

    def prepare(self, envelope: StageEnvelope, capabilities: "StageCapability") -> None: ...

    async def run(
        self,
        envelope: StageEnvelope,
        capabilities: "StageCapability",
        emit: Callable,
        cancellation: Cancellation,
    ) -> StageOutcome: ...


class StageCapability:
    """Single invocation of the existing metered adapter; never an arbitrary tool lookup."""

    def __init__(self, envelope, execute, cancellation, *, billable=False):
        self._envelope, self._execute, self._cancellation = envelope, execute, cancellation
        self._billable = billable
        self.invoked = False
        self._returned = False
        self._result = None
        self.execution_error = None

    @staticmethod
    def fail(code):
        raise StageBridgeError(code)

    @property
    def returned_result(self):
        return self._result if self._returned else None

    async def execute(self, envelope):
        if envelope != self._envelope or self.invoked:
            self.fail("stage_dispatch_conflict")
        self._cancellation.check()
        self.invoked = True
        # Set before await: unknown delivery or cancellation cannot be replayed.
        try:
            self._result = await self._execute()
        except BaseException as error:
            self.execution_error = error
            raise
        self._returned = True
        return self._result

    def outcome(self, envelope, result):
        if envelope != self._envelope or not self._returned or result is not self._result:
            self.fail("stage_outcome_invalid")
        return StageOutcome(
            envelope.run_id,
            envelope.stage_id,
            envelope.attempt,
            envelope.fence,
            envelope.heavy_backend,
            "completed",
            "settled" if self._billable else "none",
            result,
        )

    def unwrap(self, outcome):
        envelope = self._envelope
        if not isinstance(outcome, StageOutcome) or (
            outcome.run_id,
            outcome.stage_id,
            outcome.attempt,
            outcome.fence,
            outcome.heavy_backend,
        ) != (
            envelope.run_id,
            envelope.stage_id,
            envelope.attempt,
            envelope.fence,
            envelope.heavy_backend,
        ):
            self.fail("stage_outcome_invalid")
        if outcome.settlement_status == "pending":
            self.fail("billing_reconciliation_required")
        if (
            outcome.execution_status != "completed"
            or outcome.settlement_status != ("settled" if self._billable else "none")
            or not self._returned
            or outcome.result is not self._result
        ):
            self.fail("stage_outcome_invalid")
        return outcome.result


class StageCancellation:
    def __init__(self, is_cancelled):
        self._is_cancelled = is_cancelled

    def check(self):
        if self._is_cancelled():
            raise asyncio.CancelledError


class PythonStageRunner:
    backend = "python"

    def prepare(self, envelope, capabilities):
        if envelope.heavy_backend != self.backend:
            capabilities.fail("stage_backend_mismatch")

    async def run(self, envelope, capabilities, emit, cancellation):
        self.prepare(envelope, capabilities)
        cancellation.check()
        return capabilities.outcome(envelope, await capabilities.execute(envelope))
