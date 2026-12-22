import asyncio
import os
import subprocess
import sys
from concurrent.futures import ThreadPoolExecutor

import pytest

from research_workbench import scheduling
from research_workbench.agent_runtime.request_work import AgentRequests


def test_default_and_unavailable_modes_do_not_replace_an_executor(monkeypatch):
    monkeypatch.setattr(scheduling, "_candidate", lambda: None)
    assert scheduling.configure_http_workers("default") is None
    assert scheduling.configure_http_workers("compact") is None
    with pytest.raises(ValueError):
        scheduling.configure_http_workers("2")


def test_lost_cpu_does_not_break_the_pool(monkeypatch):
    def unavailable(*args):
        raise PermissionError

    monkeypatch.setattr(os, "sched_getaffinity", lambda pid: {4, 7}, raising=False)
    monkeypatch.setattr(os, "sched_setaffinity", unavailable, raising=False)
    with ThreadPoolExecutor(1, initializer=scheduling._place, initargs=(7,)) as pool:
        assert pool.submit(sum, [1, 2]).result(timeout=5) == 3


@pytest.mark.skipif(sys.platform != "linux", reason="per-thread scheduling on Linux")
def test_offload_pools_share_one_cpu_and_native_children_keep_the_full_grant():
    original = os.sched_getaffinity(0)
    if len(original) < 2 or scheduling._candidate() is None:
        pytest.skip("no choice of CPU")

    def child_grant():
        thread = os.sched_getaffinity(0)
        with pytest.raises(LookupError), scheduling.native_capacity():
            with scheduling.native_capacity():
                child = subprocess.check_output(
                    [
                        sys.executable,
                        "-I",
                        "-S",
                        "-c",
                        "import os;print(*sorted(os.sched_getaffinity(0)))",
                    ],
                    timeout=10,
                )
            assert set(map(int, child.split())) == original
            raise LookupError
        assert os.sched_getaffinity(0) == thread
        return thread

    async def exercise():
        loop = asyncio.get_running_loop()
        initializer = scheduling.configure_http_workers("compact")
        assert initializer is not None
        requests = AgentRequests(initializer=initializer)
        try:
            io, agent = await asyncio.gather(
                asyncio.to_thread(child_grant),
                loop.run_in_executor(requests.pool, child_grant),
            )
            assert io == agent
            assert len(io) == 1 and io < original
            assert os.sched_getaffinity(0) == original
        finally:
            await requests.aclose()

    asyncio.run(exercise())
    assert os.sched_getaffinity(0) == original
