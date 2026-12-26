"""Request-local numeric observations. Never retain a request, identity or SQL."""

import asyncio
import logging
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from time import monotonic

STAGES = (
    "prepare_ms",
    "queue_ms",
    "drain_ms",
    "read_ms",
    "persist_ms",
    "match_count",
    "tree_snapshot_ms",
    "fts_ms",
    "public_scan_ms",
    "notes_auth_ms",
    "tool_tx_ms",
    "event_write_ms",
    "backpressure_wait_ms",
    "ipc_ms",
)


def retrieval_sample(
    source, phase, reason, started, count, prepare, read, write, *, queue=0, drain=0
):
    with suppress(Exception):
        logging.getLogger(__name__).info(
            "agent_stage",
            extra=dict(
                retrieval_source=source,
                retrieval_phase=phase,
                retrieval_reason=reason,
                retrieval_started=started,
                match_count=count,
                prepare_ms=round(prepare, 3),
                read_ms=round(read, 3),
                queue_ms=round(queue, 3),
                drain_ms=round(drain, 3),
                persist_ms=round(write, 3),
            ),
        )


def stage_sample(key, started, *, fallback_reason=None):
    with suppress(Exception):
        if key in STAGES:
            payload = {key: round((monotonic() - started) * 1000, 3)}
            if fallback_reason in ("snapshot_changed", "capacity_or_stale"):
                payload["fallback_reason"] = fallback_reason
            logging.getLogger(__name__).info("agent_stage", extra=payload)


@contextmanager
def stage(key, *, fallback_reason=None):
    start = monotonic()
    try:
        yield
    finally:
        stage_sample(key, start, fallback_reason=fallback_reason)


FIELDS = (
    "loop_lag_ms",
    "dep_queue_ms",
    "slot_wait_ms",
    "auth_db_ms",
    "touch_last_seen_ms",
    "list_ms",
    "session_count",
    "control_entries",
    "first_header_ms",
)
_current = ContextVar("agent_timing", default=None)
_queued = ContextVar("agent_dependency", default=None)


def dependency_started():
    start = _queued.get()
    if start is not None:
        record("dep_queue_ms", (monotonic() - start) * 1000)


def record(key, value):
    with suppress(Exception):
        sample = _current.get()
        if sample is not None and key in sample:
            sample[key] += value


@contextmanager
def measure(key):
    start = monotonic()
    try:
        yield
    finally:
        record(key, (monotonic() - start) * 1000)


def _emit(payload):
    with suppress(Exception):
        logging.getLogger(__name__).info("agent_timing", extra=payload)


async def observe(kind, handler, scope, receive, send):
    start = monotonic()
    sample = dict.fromkeys(FIELDS, 0)
    token = _current.set(sample)
    queued = _queued.set(start)
    loop = asyncio.get_running_loop()
    timer = None
    captured = None

    def probe(due):
        nonlocal timer
        with suppress(Exception):
            now = loop.time()
            sample["loop_lag_ms"] = max(sample["loop_lag_ms"], (now - due) * 1000)
            timer = loop.call_at(now + 0.01, probe, now + 0.01)

    with suppress(Exception):
        probe(loop.time())

    async def observed_send(message):
        nonlocal captured
        if message["type"] == "http.response.start":
            with suppress(Exception):
                if timer:
                    timer.cancel()
                # Execution tasks inherit ContextVars. Freeze handshake costs
                # before any provider work or a long-lived stream can add time.
                captured = dict(sample, first_header_ms=(monotonic() - start) * 1000)
                sample.clear()
        await send(message)

    try:
        await handler(scope, receive, observed_send)
    finally:
        _current.reset(token)
        _queued.reset(queued)
        with suppress(Exception):
            if timer:
                timer.cancel()
            payload = {k: round(v, 3) for k, v in (captured or sample).items()}
            if captured is None:
                payload["first_header_ms"] = None
            payload["kind"] = kind
            loop.run_in_executor(None, _emit, payload)
