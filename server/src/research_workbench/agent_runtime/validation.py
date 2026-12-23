"""Short contention fallback shared by private reads on request workers."""

import sqlite3
from contextlib import contextmanager
from time import monotonic

from ..agent_storage.optional_work import bounded_work, deadline
from ..agent_storage.writer_metrics import writer_attempt
from .sse import fail


@contextmanager
def stable_validation(store, owner):
    """Last resort when unrelated WAL commits repeatedly invalidate a page.

    Reserve just this owner's writer on a request worker, only for the
    final database checks. No decompression, provider calls or mutations.
    Use the existing short SQLite handoff for both databases, including
    nested control replay, to avoid waiting on an opposite-order writer.
    """
    with store.connection(owner) as db:
        if db.in_transaction or deadline.get() is not None:
            raise fail("state_conflict")
        try:
            with bounded_work(monotonic() + 0.5), writer_attempt(db):
                try:
                    with store.read_snapshot(owner) as private:
                        yield private
                finally:
                    db.rollback()
        except TimeoutError:
            raise fail("rate_limited") from None
        except sqlite3.OperationalError as exc:
            code = (getattr(exc, "sqlite_errorcode", 0) or 0) & 255
            if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_INTERRUPT):
                raise fail("rate_limited") from None
            raise
