"""Bound private HTTP work independently of active executions and stream leases."""

import asyncio
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from threading import local
from time import monotonic

from ..blocking import drain_thread
from ..request_timing import record
from .context_work import WorkerStores, worker_view
from .sse import fail


class Admission:
    """Bound both queued and running work, without waiting on another user's slot."""

    def __init__(self, parallel, per_owner, *, limit=64, owner_limit=16, wait=2.0):
        self.slots = asyncio.Semaphore(parallel)
        self.per_owner = per_owner
        self.limit, self.owner_limit, self.wait = limit, owner_limit, wait
        self.count = 0
        self.owners = {}

    @asynccontextmanager
    async def acquire(self, owner):
        if self.count >= self.limit:
            raise fail("rate_limited")
        gate, pending = self.owners.get(owner, (None, 0))
        if pending >= self.owner_limit:
            raise fail("rate_limited")
        if gate is None:
            gate = asyncio.Semaphore(self.per_owner)
        self.owners[owner] = (gate, pending + 1)
        self.count += 1
        begin = monotonic()
        try:
            # Acquire the smaller gate first so a busy account cannot fill
            # all execution slots with requests waiting on its own limit.
            async with asyncio.timeout(self.wait) as timeout:
                async with gate, self.slots:
                    timeout.reschedule(None)
                    record("slot_wait_ms", (monotonic() - begin) * 1000)
                    yield
        except TimeoutError:
            if timeout.expired():
                raise fail("rate_limited") from None
            raise
        finally:
            self.count -= 1
            _, remaining = self.owners[owner]
            if remaining == 1:
                del self.owners[owner]
            else:
                self.owners[owner] = (gate, remaining - 1)


class AgentRequests:
    """A single service owns the workers. No synthetic execution or turn snapshot."""

    def __init__(self, *, initializer=None):
        self.local = local()
        self.pool = ThreadPoolExecutor(
            max_workers=10, thread_name_prefix="agent-http", initializer=initializer
        )
        self.stores = WorkerStores(limit=32)
        self.stores.enter()
        self.closed = False

    def admission(self, lane):
        loop = asyncio.get_running_loop()
        if getattr(self.local, "loop", None) is not loop:
            self.local.loop = loop
            # Never queue cold history reconstruction ahead of the initial
            # workspace, permission checks or a write.
            self.local.lanes = {
                "control": Admission(2, 2),
                "query": Admission(4, 2),
                "history": Admission(2, 2, wait=5),
                "write": Admission(2, 1),
            }
        return self.local.lanes[lane]

    async def run(self, service, owner, operation, *args, lane="query"):
        async with self.admitted(service, owner, lane) as dispatch:
            return await dispatch(operation, *args)

    @asynccontextmanager
    async def admitted(self, service, owner, lane):
        """Share one admission across the stages of a single logical request."""

        async def dispatch(operation, *args):
            queued = monotonic()

            def run():
                record("dep_queue_ms", (monotonic() - queued) * 1000)
                with worker_view(service, self.stores, {}, owner) as worker:
                    return operation(worker, *args)

            return await drain_thread(run, executor=self.pool)

        if not isinstance(owner, str):
            raise fail("unauthenticated")
        async with self.admission(lane).acquire(owner):
            if self.closed:
                raise fail("rate_limited")
            yield dispatch

    async def aclose(self):
        if self.closed:
            return
        self.closed = True
        try:
            await drain_thread(self.pool.shutdown)
        finally:
            await drain_thread(self.stores.close, self.stores.leave())
