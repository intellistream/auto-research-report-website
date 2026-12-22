"""Own one ASGI lifespan, including startup failures before the first request."""

import asyncio
import logging
from contextlib import AsyncExitStack

from .blocking import drain_thread

LOG = logging.getLogger(__name__)


async def _stop_task(task):
    task.cancel()
    (result,) = await asyncio.gather(task, return_exceptions=True)
    if isinstance(result, Exception):
        LOG.error("background_task_failed (%s)", type(result).__name__)


async def _close(callback):
    try:
        await callback()
    except Exception as exc:
        # Client and worker exceptions can include private request bodies.
        LOG.error("worker_shutdown_failed (%s)", type(exc).__name__)


class WorkbenchLifetime(AsyncExitStack):
    """Register each dependency before building or starting its consumers."""

    def __init__(self, app):
        super().__init__()
        self.state = app.state

    def expose(self, **services):
        for name, service in services.items():
            setattr(self.state, name, service)
            self.callback(setattr, self.state, name, None)

    def own(self, resource):
        self.push_async_callback(_close, resource.aclose)
        return resource

    def worker(self, worker):
        self.push_async_callback(_close, worker.stop)
        worker.start()

    async def async_worker(self, worker):
        self.push_async_callback(_close, worker.stop)
        await worker.start()

    def task(self, coroutine):
        task = asyncio.create_task(coroutine)
        self.push_async_callback(_stop_task, task)
        return task

    def close_in_thread(self, callback):
        self.push_async_callback(drain_thread, callback)
