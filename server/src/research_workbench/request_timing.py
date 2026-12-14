"""Request-local numeric observations. Never retain a request, identity or SQL."""

import asyncio
import logging
from contextlib import contextmanager, suppress
from contextvars import ContextVar
from time import monotonic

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
