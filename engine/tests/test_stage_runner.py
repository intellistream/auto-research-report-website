"""Engine needs only host factories, never a website/core/SAGE installation."""

import asyncio
import gc
import runpy
import socket
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest
from research_execution.stage_runner import PythonStageRunner, SageStageRunner


class HostError(RuntimeError):
    pass


class Host:
    def __init__(self, *, error=None):
        self.calls, self.error = 0, error
        self.result, self.receipt = object(), object()

    @staticmethod
    def fail(code):
        raise HostError(code)

    async def execute(self, envelope):
        self.calls += 1
        if self.error:
            raise self.error
        return self.result

    def outcome(self, envelope, result):
        assert result is self.result
        return self.receipt


class Cancellation:
    def __init__(self, cancelled=False):
        self.cancelled = cancelled

    def check(self):
        if self.cancelled:
            raise asyncio.CancelledError


class Isolated:
    isolated = metered_host_callback = True

    def __init__(self, *, available=True):
        self.available = available
        self.probes, self.closed = 0, 0

    def check_available(self):
        self.probes += 1
        if isinstance(self.available, Exception):
            raise self.available
        return self.available

    async def run(self, envelope, capabilities, emit, cancellation):
        try:
            cancellation.check()
            return capabilities.outcome(envelope, await capabilities.execute(envelope))
        finally:
            self.closed += 1


@pytest.fixture(autouse=True)
def offline(monkeypatch):
    def denied(*args, **kwargs):
        pytest.fail("network forbidden")

    monkeypatch.setattr(socket, "create_connection", denied)
    monkeypatch.setattr(socket, "getaddrinfo", denied)


@pytest.mark.parametrize("backend", ["python", "sage"])
def test_same_host_result_outcome_identity_without_redefining_dtos(backend):
    host, isolated = Host(), Isolated()
    runner = PythonStageRunner() if backend == "python" else SageStageRunner(isolated)
    envelope = SimpleNamespace(heavy_backend=backend)
    assert asyncio.run(runner.run(envelope, host, None, Cancellation())) is host.receipt
    assert host.calls == 1
    assert isolated.closed == (1 if backend == "sage" else 0)


def test_python_path_does_not_probe_sage_or_load_control_plane():
    path = Path(__file__).parents[1] / "src/research_execution/stage_runner.py"
    # Fresh isolated stdlib interpreter: independent of installed producer/SAGE/server.
    source = (
        "import runpy,sys; "
        f"runpy.run_path({str(path)!r}); "
        "assert not any(n.split('.')[0] in {'sage','isage','research_workbench'} for n in sys.modules)"
    )
    completed = subprocess.run(
        [sys.executable, "-I", "-S", "-B", "-c", source], capture_output=True, text=True, timeout=10
    )
    assert completed.returncode == 0, completed.stderr
    namespace = runpy.run_path(str(path))
    assert {"StageRunner", "PythonStageRunner", "SageStageRunner"} <= namespace.keys()


@pytest.mark.parametrize(
    "available", [False, None, 1, ImportError("PRIVATE_PATH"), RuntimeError("PRIVATE_KEY")]
)
def test_sage_dependency_validation_is_lazy_closed_and_content_free(available):
    bridge, host = Isolated(available=available), Host()
    runner = SageStageRunner(bridge)
    assert bridge.probes == 0
    with pytest.raises(HostError, match="^sage_backend_unavailable$"):
        runner.prepare(SimpleNamespace(heavy_backend="sage"), host)
    assert host.calls == 0 and bridge.probes == 1


def test_no_sage_bridge_is_an_error_even_if_framework_happens_to_be_installed():
    host = Host()
    with pytest.raises(HostError, match="^sage_backend_unavailable$"):
        SageStageRunner().prepare(SimpleNamespace(heavy_backend="sage"), host)
    assert host.calls == 0


@pytest.mark.parametrize("field", ["isolated", "metered_host_callback", "run"])
@pytest.mark.parametrize("value", [False, None, "true", 1])
def test_sage_requires_explicit_isolation_and_metered_callback_contract(field, value):
    bridge, host = Isolated(), Host()
    setattr(bridge, field, value)
    with pytest.raises(HostError, match="^sage_bridge_isolation_required$"):
        SageStageRunner(bridge).prepare(SimpleNamespace(heavy_backend="sage"), host)
    assert host.calls == bridge.probes == 0


@pytest.mark.parametrize("backend", ["python", "sage"])
def test_backend_mismatch_never_dispatches(backend):
    host, bridge = Host(), Isolated()
    runner = PythonStageRunner() if backend == "python" else SageStageRunner(bridge)
    with pytest.raises(HostError, match="stage_backend_mismatch"):
        runner.prepare(
            SimpleNamespace(heavy_backend="sage" if backend == "python" else "python"), host
        )
    assert host.calls == bridge.probes == 0


@pytest.mark.parametrize("backend", ["python", "sage"])
def test_cancel_before_dispatch_invokes_nothing(backend):
    host, bridge = Host(), Isolated()
    runner = PythonStageRunner() if backend == "python" else SageStageRunner(bridge)
    with pytest.raises(asyncio.CancelledError):
        asyncio.run(
            runner.run(SimpleNamespace(heavy_backend=backend), host, None, Cancellation(True))
        )
    assert host.calls == 0


@pytest.mark.parametrize("backend", ["python", "sage"])
@pytest.mark.parametrize(
    "error", [HostError("usage_unknown"), TimeoutError(), asyncio.CancelledError()]
)
def test_stage_exception_timeout_unknown_or_cancel_never_retries(backend, error):
    host, bridge = Host(error=error), Isolated()
    runner = PythonStageRunner() if backend == "python" else SageStageRunner(bridge)
    with pytest.raises(type(error)) as caught:
        asyncio.run(runner.run(SimpleNamespace(heavy_backend=backend), host, None, Cancellation()))
    assert caught.value is error and host.calls == 1
    assert bridge.closed == (1 if backend == "sage" else 0)


def test_failed_stage_does_not_poison_next_independent_stage():
    bridge = Isolated()
    runner = SageStageRunner(bridge)
    envelope = SimpleNamespace(heavy_backend="sage")
    with pytest.raises(HostError):
        asyncio.run(runner.run(envelope, Host(error=HostError("failed")), None, Cancellation()))
    second = Host()
    assert asyncio.run(runner.run(envelope, second, None, Cancellation())) is second.receipt
    assert second.calls == 1 and bridge.closed == 2


def test_preparation_is_consumed_without_second_availability_probe():
    host, bridge = Host(), Isolated()
    runner = SageStageRunner(bridge)
    envelope = SimpleNamespace(heavy_backend="sage")
    runner.prepare(envelope, host)
    bridge.available = False
    assert asyncio.run(runner.run(envelope, host, None, Cancellation())) is host.receipt
    assert bridge.probes == host.calls == 1
    assert len(runner._prepared) == 0


def test_direct_run_still_fails_closed_without_preparation():
    host, bridge = Host(), Isolated(available=False)
    with pytest.raises(HostError, match="^sage_backend_unavailable$"):
        asyncio.run(
            SageStageRunner(bridge).run(
                SimpleNamespace(heavy_backend="sage"), host, None, Cancellation()
            )
        )
    assert bridge.probes == 1 and host.calls == 0


def test_preparation_cannot_be_transferred_to_other_capability_or_envelope():
    host, other, bridge = Host(), Host(), Isolated()
    runner = SageStageRunner(bridge)
    envelope = SimpleNamespace(heavy_backend="sage")
    runner.prepare(envelope, host)
    bridge.available = False
    with pytest.raises(HostError, match="^sage_backend_unavailable$"):
        asyncio.run(runner.run(envelope, other, None, Cancellation()))
    with pytest.raises(HostError, match="^stage_dispatch_conflict$"):
        asyncio.run(runner.run(SimpleNamespace(heavy_backend="sage"), host, None, Cancellation()))
    assert host.calls == other.calls == 0 and bridge.probes == 2


def test_abandoned_preparation_does_not_retain_private_capability():
    host, bridge = Host(), Isolated()
    runner = SageStageRunner(bridge)
    runner.prepare(SimpleNamespace(heavy_backend="sage"), host)
    del host
    gc.collect()
    assert len(runner._prepared) == 0
