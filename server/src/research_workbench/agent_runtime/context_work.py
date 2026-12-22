"""Bounded context work with thread-owned SQLite handles and isolated turn data."""

import asyncio
import copy
import json
import threading
from contextlib import ExitStack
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


class StreamStores:
    """Lease an entire private pool exclusively to one short stream operation.

    The KB pool still checks inode, owner, sidecars and revocations on every
    outer checkout. Two concurrent operations never wait for the same handle
    while holding a control-plane or private writer.
    """

    def __init__(self):
        self.lock = threading.Lock()
        self.active = 0
        self.idle = []

    def enter(self):
        with self.lock:
            self.active += 1

    def leave(self):
        with self.lock:
            self.active -= 1
            if self.active:
                return []
            old, self.idle = self.idle, []
            return old

    @staticmethod
    def close(stores):
        with ExitStack() as stack:
            for store in stores:
                stack.callback(store.pool.close_all)

    def take(self, service):
        with self.lock:
            if self.idle:
                return self.idle.pop()
        return UserKBStore(
            service.kb_store.data_dir,
            clock=service.clock,
            revocation_dir=service.kb_store.revocation_dir,
            max_connections=2,
        )

    def put(self, store):
        with self.lock:
            if self.active and len(self.idle) < 4:
                self.idle.append(store)
                return
        store.pool.close_all()


async def context_work(
    service,
    state,
    function,
    *args,
    publish=(),
    content=True,
    cancellable=True,
    index=False,
    stream=False,
    reuse_store=False,
):
    # One operation per turn; no mutable turn container is shared with the worker.
    slots = service._context_slots
    if stream:
        # A blocked parser or embedding request must not starve lease checks.
        slots = service._slots.stream
    waiting = monotonic()
    async with service._slots.index if index else slots:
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
            worker = copy.copy(service)
            worker.states = {snapshot.turn_id: snapshot} if hasattr(snapshot, "turn_id") else {}
            # Never check a main-loop pooled connection out in another thread.
            readers = service.streams.readers if stream or reuse_store else None
            worker.kb_store = (
                readers.take(service)
                if readers
                else UserKBStore(
                    service.kb_store.data_dir,
                    clock=service.clock,
                    revocation_dir=service.kb_store.revocation_dir,
                )
            )
            worker.sessions = copy.copy(service.sessions)
            worker.sessions.runtime = worker
            for name in ("journal", "ledger", "skills", "references", "streams"):
                component = copy.copy(getattr(service, name))
                if hasattr(component, "service"):
                    component.service = worker
                if hasattr(component, "kb_store"):
                    component.kb_store = worker.kb_store
                setattr(worker, name, component)
            success = False
            try:
                if serialized_files is not None:
                    snapshot.full_file_context = json.loads(serialized_files)
                result = function(worker, snapshot, *args)
                check_cancelled(snapshot)
                success = True
                return result
            finally:
                try:
                    if readers and success:
                        readers.put(worker.kb_store)
                    else:
                        worker.kb_store.pool.close_all()
                finally:
                    # Copies point back to this short-lived service. Break those
                    # cycles now instead of retaining full documents until GC.
                    worker.sessions.runtime = None
                    for name in ("journal", "ledger", "skills", "references", "streams"):
                        component = getattr(worker, name)
                        if getattr(component, "service", None) is worker:
                            component.service = None

        queued = monotonic()
        if stream:
            state.stream_jobs += 1
            state.stream_idle.clear()
        try:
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
