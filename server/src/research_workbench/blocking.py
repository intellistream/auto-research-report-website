"""Off-loop I/O whose owner must not release its file or slot on cancellation."""

import asyncio
from contextlib import suppress

from anyio import CancelScope


async def drain_thread(function, *args, on_cancel=None):
    """Join the worker even if its caller receives more than one cancellation.

    Cancelling the Future returned by to_thread does not stop the underlying
    thread. Closing its file descriptor early can redirect I/O to a reused fd.
    """
    task = asyncio.create_task(asyncio.to_thread(function, *args))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        if on_cancel:
            on_cancel()
        with CancelScope(shield=True):
            while not task.done():
                with suppress(Exception, asyncio.CancelledError):
                    await asyncio.shield(task)
            with suppress(asyncio.CancelledError):
                task.exception()
        raise
