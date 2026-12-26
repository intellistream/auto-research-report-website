"""Exclusive, short-lived leases on the current workbench control database.

This pool belongs to one running website with a pinned, migrated v4 file.
Startup, migrations and offline recovery continue to use one-shot connections.
"""

import os
import sqlite3
import stat
import threading
from contextlib import ExitStack, contextmanager

from .control_schema import (
    ControlPathError,
    _check_sidecars,
    _ControlPathGuard,
    _open_control,
    _safe_file,
)


class ControlConnections:
    """Keep a bounded set of idle connections. Never wait for a nested borrower."""

    def __init__(self, database, *, keep=12):
        self.path = database
        self.pid = os.getpid()
        self.lock = threading.Lock()
        self.idle = []
        self.keep = keep
        self.closed = False
        self.active = 0
        self.guard = _ControlPathGuard(database.parent, entries=True)
        try:
            self.identity = self._identity()
            self.guard.check(database.name)
        except BaseException:
            self.guard.close()
            raise

    def _identity(self):
        info = os.stat(self.path.name, dir_fd=self.guard.directory, follow_symlinks=False)
        _safe_file(info)
        return info.st_dev, info.st_ino

    def _verify(self):
        self.guard.verify()
        # Permissions can change without a rename. Apply the same rules as
        # the initial open including the sticky, root-owned /tmp exception.
        for fd, _ in self.guard.chain:
            info = os.fstat(fd)
            if info.st_mode & 0o022 and not (
                fd != self.guard.directory and info.st_uid == 0 and info.st_mode & stat.S_ISVTX
            ):
                raise ControlPathError("unsafe writable control directory")
        if self._identity() != self.identity:
            raise ControlPathError("control database replaced")
        _check_sidecars(self.guard.directory, self.path.name)
        with self.lock:
            if self.closed:
                raise ControlPathError("control pool closed")
            self.guard.check(self.path.name)

    def close(self):
        with self.lock:
            if self.closed:
                return
            self.closed = True
            pending, self.idle = self.idle, []
            last = self.active == 0
        with ExitStack() as stack:
            if last:
                stack.callback(self.guard.close)
            for lease, _ in pending:
                stack.callback(lease.close)

    @contextmanager
    def borrow(self, *, timeout=30, row_factory=sqlite3.Row):
        if self.pid != os.getpid():
            raise ControlPathError("control pool inherited across fork")
        with self.lock:
            if self.closed:
                raise ControlPathError("control pool closed")
            slot = self.idle.pop() if self.idle else None
            self.active += 1
        try:
            with self._lease(slot, timeout, row_factory) as db:
                yield db
        finally:
            with self.lock:
                self.active -= 1
                if self.closed and self.active == 0:
                    self.guard.close()

    @contextmanager
    def _lease(self, slot, timeout, row_factory):
        if slot is None:
            lease = ExitStack()
            db = lease.enter_context(_open_control(self.path, shareable=True))
        else:
            lease, db = slot
        try:
            try:
                self._verify()
            except (ControlPathError, OSError):
                self.close()
                raise
            db.row_factory = row_factory
            db.execute(f"PRAGMA busy_timeout={int(1000 * timeout)}")
            db.execute("PRAGMA foreign_keys=ON")
            yield db
            if db.in_transaction:
                db.rollback()
            db.execute("PRAGMA query_only=OFF")
            if (
                db.isolation_level is None
                and len(db.execute("PRAGMA database_list").fetchall()) == 1
            ):
                with self.lock:
                    if not self.closed and len(self.idle) < self.keep:
                        self.idle.append((lease, db))
                        lease = None
        finally:
            # Failed work may have changed authorizers, connection settings
            # or temporary tables. Never hand such a connection to a new request.
            if lease is not None:
                lease.close()
