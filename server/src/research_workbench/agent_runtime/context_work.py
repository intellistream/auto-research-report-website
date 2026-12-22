"""Bounded context work with thread-owned SQLite handles and isolated turn data."""

import asyncio
import copy
import json
import threading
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
            worker.kb_store = UserKBStore(
                service.kb_store.data_dir,
                clock=service.clock,
                revocation_dir=service.kb_store.revocation_dir,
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
            try:
                if serialized_files is not None:
                    snapshot.full_file_context = json.loads(serialized_files)
                result = function(worker, snapshot, *args)
                check_cancelled(snapshot)
                return result
            finally:
                try:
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
        result = await drain_thread(run, on_cancel=snapshot.thread_cancel_event.set)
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
