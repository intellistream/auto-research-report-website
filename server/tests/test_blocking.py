"""Storage workers retain ownership through repeated disconnects."""

import asyncio
import threading

import pytest

from research_workbench.blocking import drain_thread


@pytest.mark.parametrize("error", [None, OSError, asyncio.CancelledError])
def test_cancellation_drains_in_progress_io_before_returning(error):
    async def scenario():
        started = asyncio.Event()
        requested = asyncio.Event()
        allow_exit = threading.Event()
        exited = threading.Event()
        loop = asyncio.get_running_loop()
        unhandled = []
        loop.set_exception_handler(lambda loop, event: unhandled.append(event))

        def write():
            loop.call_soon_threadsafe(started.set)
            allow_exit.wait(5)
            exited.set()
            if error:
                raise error("worker failed during cancellation")

        task = asyncio.create_task(drain_thread(write, on_cancel=requested.set))
        try:
            await asyncio.wait_for(started.wait(), 2)
            task.cancel()
            await asyncio.wait_for(requested.wait(), 2)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
        finally:
            allow_exit.set()
        with pytest.raises(asyncio.CancelledError):
            await asyncio.wait_for(task, 2)
        assert exited.is_set()
        assert not unhandled

    asyncio.run(scenario())
