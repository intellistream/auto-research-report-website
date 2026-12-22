"""Off-loop I/O whose owner must not release its file or slot on cancellation."""

import asyncio
from contextlib import suppress
from contextvars import copy_context

from anyio import CancelScope


async def drain_thread(function, *args, on_cancel=None, executor=None):
    """Join the worker even if its caller receives more than one cancellation.

    Cancelling the Future returned by to_thread does not stop the underlying
    thread. Closing its file descriptor early can redirect I/O to a reused fd.
    """
    task = asyncio.get_running_loop().run_in_executor(executor, copy_context().run, function, *args)
    return await drain_future(task, on_cancel=on_cancel)


async def drain_future(task, *, on_cancel=None):
    """Do not pass cancellation into a resource owner's unfinished cleanup."""
    try:
        # Waiting on the set only cancels this wait. In Python 3.14 a
        # cancelled shield wrapper can report the worker's late exception
        # to the loop even when we explicitly join and consume the result.
        await asyncio.wait((task,))
    except asyncio.CancelledError:
        if on_cancel:
            on_cancel()
        with CancelScope(shield=True):
            while not task.done():
                with suppress(asyncio.CancelledError):
                    await asyncio.wait((task,))
            with suppress(asyncio.CancelledError):
                task.exception()
        raise
    return task.result()
