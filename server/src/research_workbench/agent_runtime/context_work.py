"""Bounded context work with thread-owned SQLite handles and isolated turn data."""

import asyncio
import copy
import json
import threading
from collections import OrderedDict
from contextlib import ExitStack, contextmanager
from time import monotonic

from ..agent_storage.user_kb_store import UserKBStore
from ..blocking import drain_thread
from ..request_timing import record


def check_cancelled(state):
    if state.thread_cancel_event.is_set():
        raise asyncio.CancelledError


class _Cancellation:
    def __init__(self, turn):
        self.turn, self.operation = turn, threading.Event()

    def is_set(self):
        return self.turn.is_set() or self.operation.is_set()

    def set(self):
        self.operation.set()

    def wait(self, timeout):
        deadline = monotonic() + timeout
        while not self.is_set() and monotonic() < deadline:
            self.operation.wait(min(0.005, max(0, deadline - monotonic())))
        return self.is_set()


class WorkerStores:
    """Lease an entire private pool exclusively to one short operation.

    The KB pool still checks inode, owner, sidecars and revocations on every
    outer checkout. Two concurrent operations never wait for the same handle
    while holding a control-plane or private writer.
    """

    def __init__(self, *, limit=4):
        self.lock = threading.Lock()
        self.active = 0
        self.limit = limit
        self.idle = OrderedDict()

    def enter(self):
        with self.lock:
            self.active += 1

    def leave(self):
        with self.lock:
            self.active -= 1
            if self.active:
                return []
            old, self.idle = self.idle, OrderedDict()
            return old.values()

    @staticmethod
    def close(stores):
        with ExitStack() as stack:
            for store in stores:
                stack.callback(store.pool.close_all)

    def take(self, service, owner):
        # Keep owner affinity. Cycling through unrelated two-slot pools was
        # repeatedly reopening and verifying a whole private DB schema.
        with self.lock:
            store = self.idle.pop(owner, None)
        if store is not None:
            return store
        return UserKBStore(
            service.kb_store.data_dir,
            clock=service.clock,
            revocation_dir=service.kb_store.revocation_dir,
            max_connections=1,
        )

    def put(self, owner, store):
        with self.lock:
            if self.active and owner not in self.idle:
                self.idle[owner] = store
                if len(self.idle) <= self.limit:
                    return
                _, store = self.idle.popitem(last=False)
        store.pool.close_all()


@contextmanager
def worker_view(service, stores, states, owner):
    """A worker owns its KB handles and never sees another task's turn state."""
    worker = copy.copy(service)
    worker.states = states
    worker.kb_store = stores.take(service, owner)
    components = []
    success = False
    try:
        for name in ("sessions", "journal", "ledger", "skills", "references", "streams"):
            component = copy.copy(getattr(service, name))
            for attr, value in (
                ("runtime", worker),
                ("service", worker),
                ("kb_store", worker.kb_store),
            ):
                if hasattr(component, attr):
                    setattr(component, attr, value)
            setattr(worker, name, component)
            components.append(component)
        yield worker
        success = True
    finally:
        # Break cycles immediately. Never retain a turn, a document or a failed
        # connection until the next GC cycle.
        for component in components:
            for name in ("runtime", "service"):
                if getattr(component, name, None) is worker:
                    setattr(component, name, None)
        if success:
            stores.put(owner, worker.kb_store)
        else:
            worker.kb_store.pool.close_all()


async def context_work(
    service,
    state,
    function,
    *args,
    publish=(),
    content=True,
    cancellable=True,
    stream=False,
    reader=None,
):
    # Each concurrent operation has its own snapshot and SQLite handles.
    slots = service._context_slots
    if stream:
        # A blocked parser or embedding request must not starve lease checks.
        slots = service._slots.stream
    waiting = monotonic()
    if reader:
        reader.queued()
    async with slots:
        record("slot_wait_ms", (monotonic() - waiting) * 1000)
        if cancellable:
            check_cancelled(state)
        snapshot = copy.copy(state)
        serialized_files = getattr(state, "full_file_context_bytes", None) if content else None
        for name, value in vars(state).items():
            if name == "full_file_context" and serialized_files is not None:
                snapshot.full_file_context = None
            elif not content and name in {
                "full_file_context",
                "required_answer_data",
                "prepared_local_context",
                "answer_progress",
                "answer_source_catalog",
            }:
                delattr(snapshot, name)
            elif isinstance(value, (dict, list, set, tuple)):
                if stream:
                    # Transport reads the journal and lease, never in-flight answer
                    # payloads. Do not copy megabytes of references on every tick.
                    delattr(snapshot, name)
                else:
                    setattr(snapshot, name, copy.deepcopy(value))
            elif isinstance(value, asyncio.Event):
                event = threading.Event()
                if value.is_set():
                    event.set()
                setattr(snapshot, name, event)
        snapshot.thread_cancel_event = _Cancellation(
            state.thread_cancel_event if cancellable else threading.Event()
        )

        def run():
            record("dep_queue_ms", (monotonic() - queued) * 1000)
            check_cancelled(snapshot)
            states = {snapshot.turn_id: snapshot} if hasattr(snapshot, "turn_id") else {}
            # Only active streams retain a bounded number of idle stores.
            # The last stream drains them, including late work after cancellation.
            with worker_view(
                service, service.streams.readers, states, getattr(snapshot, "owner_user_id", None)
            ) as worker:
                if serialized_files is not None:
                    snapshot.full_file_context = json.loads(serialized_files)
                result = function(worker, snapshot, *args)
                check_cancelled(snapshot)
                return result

        queued = monotonic()
        if stream:
            state.stream_jobs += 1
            state.stream_idle.clear()
        if reader:
            run = reader.dispatch(run)
        try:
            if reader:
                # Preserve a late integrity error when the reader's own timer expired.
                from contextvars import copy_context

                from ..blocking import drain_future

                task = asyncio.get_running_loop().run_in_executor(None, copy_context().run, run)

                def stop_reader():
                    reader.stop()
                    snapshot.thread_cancel_event.set()

                try:
                    result = await drain_future(task, on_cancel=stop_reader)
                except asyncio.CancelledError:
                    if (
                        reader.scope.expired()
                        and asyncio.current_task().cancelling() == 1
                        and not task.cancelled()
                    ):
                        error = task.exception()
                        if error is not None and not isinstance(error, TimeoutError):
                            raise error
                    raise
            else:
                result = await drain_thread(run, on_cancel=snapshot.thread_cancel_event.set)
        finally:
            if stream:
                state.stream_jobs -= 1
                if not state.stream_jobs:
                    state.stream_idle.set()
        if cancellable:
            check_cancelled(state)
        if stream:
            return result
        # Publish on the event loop only. Monotone provenance merges preserve
        # sources that other loop tasks may have added during this operation.
        for name in ("source_ids", "excerpt_source_ids", "retained_source_ids"):
            getattr(state, name).update(getattr(snapshot, name))
        state.retained_source_ids.difference_update(state.excerpt_source_ids)
        for name in publish:
            if hasattr(snapshot, name):
                setattr(state, name, getattr(snapshot, name))
        return result


async def stream_work(service, state, function, *args):
    """Run a short storage/transport operation even while a turn is cancelling."""
    return await context_work(
        service, state, function, *args, content=False, cancellable=False, stream=True
    )
