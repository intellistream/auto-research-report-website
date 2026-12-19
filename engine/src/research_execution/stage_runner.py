"""Structural, host-injected heavy stage adapters; no control-plane imports.

DTOs and their factories belong to the host. A SAGE bridge must verify its own
isolated runtime before dispatch and drain it on cancellation. No SAGE import,
dependency probing or fallback happens on the default Python path. In particular,
the read-only Phase 1g supervisor is not a paid-stage bridge by itself.
"""

from typing import Protocol
from weakref import WeakKeyDictionary


class StageRunner(Protocol):
    backend: str

    def prepare(self, envelope, capabilities) -> None: ...

    async def run(self, envelope, capabilities, emit, cancellation): ...


class PythonStageRunner:
    backend = "python"

    def prepare(self, envelope, capabilities):
        if envelope.heavy_backend != self.backend:
            capabilities.fail("stage_backend_mismatch")

    async def run(self, envelope, capabilities, emit, cancellation):
        self.prepare(envelope, capabilities)
        cancellation.check()
        return capabilities.outcome(envelope, await capabilities.execute(envelope))


class SageStageRunner:
    """Opt-in adapter, not an in-process SAGE runtime or an unmetered executor.

    A trusted injected bridge supplies check_available() -> True only after
    validating its isolated dependency/runtime and metered host-callback support.
    It schedules one envelope, calls the capability once and uses its outcome
    factory; it must not serialize the host capability into an execution child.
    No configured bridge is a closed error, even if SAGE is installed locally.
    """

    backend = "sage"

    def __init__(self, bridge=None):
        self._bridge = bridge
        # One preparation per host capability, consumed by run(). Weak keys do
        # not retain abandoned private capabilities if a host never dispatches.
        self._prepared = WeakKeyDictionary()

    def prepare(self, envelope, capabilities):
        self._prepared.pop(capabilities, None)
        if envelope.heavy_backend != self.backend:
            capabilities.fail("stage_backend_mismatch")
        bridge = self._bridge
        if bridge is None:
            capabilities.fail("sage_backend_unavailable")
        if (
            getattr(bridge, "isolated", None) is not True
            or getattr(bridge, "metered_host_callback", None) is not True
            or not callable(getattr(bridge, "run", None))
        ):
            capabilities.fail("sage_bridge_isolation_required")
        try:
            available = bridge.check_available()
        except Exception:
            # Dependency/runtime errors cannot leak private paths or exception text.
            available = False
        if available is not True:
            capabilities.fail("sage_backend_unavailable")
        self._prepared[capabilities] = (envelope, bridge)

    async def run(self, envelope, capabilities, emit, cancellation):
        prepared = self._prepared.pop(capabilities, None)
        if prepared is None:
            # Direct callers still need a closed preflight. The workflow host
            # already prepared before admission, so it must not probe twice.
            self.prepare(envelope, capabilities)
            prepared = self._prepared.pop(capabilities)
        if prepared[0] is not envelope or prepared[1] is not self._bridge:
            capabilities.fail("stage_dispatch_conflict")
        cancellation.check()
        # The bridge owns cleanup in finally. Never retry on any exception or
        # swap backends after an unknown send. The host validates every outcome.
        return await prepared[1].run(envelope, capabilities, emit, cancellation)
