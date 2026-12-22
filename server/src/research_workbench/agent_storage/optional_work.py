"""Task-local deadline for optional work and non-blocking background reads."""

import math
from contextlib import contextmanager
from contextvars import ContextVar
from time import monotonic

deadline = ContextVar("optional_memory_deadline", default=None)
_active_sql = ContextVar("optional_sql_connections", default=())


def handoff_seconds(limit, now):
    """Bound waits for same-owner replay without spending the whole turn.

    Finite work can overlap a reader replaying both stores on a busy CPU.
    Infinite deadlines designate opportunistic background writes, which must
    always yield immediately to foreground activity.
    """
    return min(0.125, max(0.0, limit - now)) if math.isfinite(limit) else 0.0


def checkpoint():
    limit = deadline.get()
    if limit is not None and monotonic() >= limit:
        raise TimeoutError("optional_deadline")


@contextmanager
def bounded_work(limit):
    token = deadline.set(limit)
    try:
        checkpoint()
        yield
        checkpoint()
    finally:
        deadline.reset(token)


@contextmanager
def bounded_sql(db):
    limit = deadline.get()
    active = _active_sql.get()
    if limit is None or id(db) in active:
        yield
        return
    checkpoint()
    timeout = db.execute("PRAGMA busy_timeout").fetchone()[0]
    # A lease renewal and an optional worker can both observe the same
    # pending revocation cursor. Allow one short writer handoff, bounded by
    # the existing timeout and deadline. Background work still yields at once.
    handoff = min(timeout, int(handoff_seconds(limit, monotonic()) * 1000))
    db.execute(f"PRAGMA busy_timeout={handoff}")
    db.set_progress_handler(lambda: int(monotonic() >= limit), 1000)
    token = _active_sql.set((*active, id(db)))
    try:
        yield
    finally:
        db.set_progress_handler(None, 0)
        db.execute(f"PRAGMA busy_timeout={timeout}")
        _active_sql.reset(token)


@contextmanager
def lock_scope(lock):
    """Give a foreground turn one bounded handoff. Background work yields."""
    checkpoint()
    limit = deadline.get()
    acquired = (
        lock.acquire()
        if limit is None
        else lock.acquire(timeout=handoff_seconds(limit, monotonic()))
    )
    if not acquired:
        raise TimeoutError("optional_lock_busy")
    try:
        checkpoint()
        yield
    finally:
        lock.release()
