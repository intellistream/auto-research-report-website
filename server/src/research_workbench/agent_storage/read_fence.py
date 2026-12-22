"""Reject an async read handoff if a local writer overlapped its validation.

This is a negative guard, never an authorization cache. Callers still validate
live permissions and provenance; the loop only checks this in-memory stamp.
Weak entries retain no database content and disappear after the last observer.
"""

import sqlite3
import threading
import weakref
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path

_LOCK = threading.RLock()
_FENCES = {}


class ReadFence:
    def __init__(self):
        self._lock = threading.Lock()
        self._revision = self._writers = 0

    def snapshot(self):
        with self._lock:
            return self._revision if not self._writers else None

    def unchanged(self, revision):
        with self._lock:
            return revision is not None and not self._writers and revision == self._revision

    def changed(self):
        with self._lock:
            self._revision += 1

    @contextmanager
    def writing(self):
        with self._lock:
            self._writers += 1
            self._revision += 1
        try:
            yield
        finally:
            with self._lock:
                self._writers -= 1
                self._revision += 1


def read_fence(data_dir, owner):
    key = (str(Path(data_dir).absolute()), owner)
    with _LOCK:
        previous = _FENCES.get(key)
        fence = previous() if previous is not None else None
        if fence is None:
            fence = ReadFence()

            def remove(reference):
                with _LOCK:
                    if _FENCES.get(key) is reference:
                        del _FENCES[key]

            _FENCES[key] = weakref.ref(fence, remove)
        return fence


# Let SQLite classify statements, including cached statements, CTEs and triggers.
# Never classify a SELECT as a writer just because a connection is checked out.
_DATA_WRITES = {
    getattr(sqlite3, "SQLITE_" + name)
    for name in (
        "INSERT",
        "UPDATE",
        "DELETE",
        "CREATE_INDEX",
        "CREATE_TABLE",
        "CREATE_TEMP_INDEX",
        "CREATE_TEMP_TABLE",
        "CREATE_TEMP_TRIGGER",
        "CREATE_TEMP_VIEW",
        "CREATE_TRIGGER",
        "CREATE_VIEW",
        "CREATE_VTABLE",
        "DROP_INDEX",
        "DROP_TABLE",
        "DROP_TEMP_INDEX",
        "DROP_TEMP_TABLE",
        "DROP_TEMP_TRIGGER",
        "DROP_TEMP_VIEW",
        "DROP_TRIGGER",
        "DROP_VIEW",
        "DROP_VTABLE",
        "ALTER_TABLE",
        "REINDEX",
        "ANALYZE",
        "ATTACH",
        "DETACH",
    )
}
_READ_PRAGMAS = {
    "table_info",
    "table_xinfo",
    "index_info",
    "index_xinfo",
    "index_list",
    "foreign_key_list",
    "foreign_key_check",
    "integrity_check",
    "quick_check",
    "query_only",
}
_DATA, _END = 1, 2


class _FencedConnection(sqlite3.Connection):
    """A native SQLite handle, including the C backup target contract."""

    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self._bindings, self._operations = [], []
        self._statements, self._authorizer, self._dirty = {}, None, False
        self._internal_probe, self._last_version = False, None
        super().set_authorizer(self._authorize)

    def __setattr__(self, name, value):
        if name.startswith("_"):
            object.__setattr__(self, name, value)
        elif name in {"isolation_level", "autocommit"} and hasattr(self, "_operations"):
            self._run(super().__setattr__, name, value, flags=_END)
        else:
            super().__setattr__(name, value)

    def _check_native_changes(self, fence):
        # C-level backup writes bypass Python execute/commit and may leave
        # data_version unchanged; SQLite advances the destination schema cookie.
        self._internal_probe = True
        try:
            version = []
            for sql in ("PRAGMA data_version", "PRAGMA schema_version"):
                cursor = self.execute(sql)
                try:
                    cursor.row_factory = None
                    version.append(cursor.fetchone()[0])
                finally:
                    cursor.close()
            version = tuple(version)
            if self._last_version is not None and version != self._last_version:
                fence.changed()
            self._last_version = version
        except sqlite3.Error:
            fence.changed()
        finally:
            self._internal_probe = False

    @contextmanager
    def observing(self, fence):
        self._bindings.append(fence)
        try:
            self._check_native_changes(fence)
            yield self
        finally:
            try:
                self._check_native_changes(fence)
            finally:
                self._bindings.pop()

    def _mark(self, flags, *, record=True):
        if not self._operations:
            return
        operation = self._operations[-1]
        if record:
            operation["flags"] |= flags
        if flags & _DATA:
            self._dirty = True
        if operation["stack"] is None and (flags & _DATA or flags & _END and self._dirty):
            operation["stack"] = ExitStack()
            for fence in set(self._bindings):
                operation["stack"].enter_context(fence.writing())

    def _authorize(self, action, first, second, database, trigger):
        if self._internal_probe:
            # These two fixed internal probes read no user content. Caller SQL,
            # including caller-supplied PRAGMAs, still uses the policy below.
            return sqlite3.SQLITE_OK
        if action in _DATA_WRITES or (
            action == sqlite3.SQLITE_PRAGMA
            and first.lower() not in _READ_PRAGMAS
            and (
                second is not None
                or first.lower() in {"wal_checkpoint", "optimize", "incremental_vacuum"}
            )
        ):
            self._mark(_DATA)
        elif action in {sqlite3.SQLITE_TRANSACTION, sqlite3.SQLITE_SAVEPOINT} and first in {
            "COMMIT",
            "ROLLBACK",
            "RELEASE",
        }:
            self._mark(_END)
        # IGNORE on DELETE disables SQLite's truncate optimization; it does
        # not prevent the write. Track conservatively, preserving the result.
        if self._authorizer is not None:
            return self._authorizer(action, first, second, database, trigger)
        return sqlite3.SQLITE_OK

    def set_authorizer(self, callback):
        self._authorizer = callback
        self._statements.clear()
        super().set_authorizer(self._authorize)

    def _run(self, function, *args, sql=None, flags=0, prior=0, **kwargs):
        if sql is not None and sql not in self._statements:
            # Native pool validation may have prepared this SQL outside the view.
            # Reinstall only for an unknown statement, so SQLite classifies it;
            # repeated reads retain their prepared-statement cache and no fence.
            if len(self._statements) >= 128:
                self._statements.clear()
            super().set_authorizer(self._authorize)
        operation = dict(flags=0, stack=None)
        self._operations.append(operation)
        try:
            self._mark(prior, record=False)
            self._mark(flags | self._statements.get(sql, 0))
            return function(*args, **kwargs), operation
        finally:
            if sql is not None:
                self._statements[sql] = operation["flags"]
            try:
                if not self.in_transaction:
                    self._dirty = False
            except sqlite3.Error:
                self._dirty = False
            self._operations.pop()
            if operation["stack"] is not None:
                operation["stack"].close()

    def _execute(self, function, sql, *args, **kwargs):
        result, operation = self._run(function, sql, *args, sql=sql, **kwargs)
        return _Cursor(self, result, operation["flags"])

    def execute(self, sql, *args, **kwargs):
        if self._internal_probe:
            return super().execute(sql, *args, **kwargs)
        return self._execute(super().execute, sql, *args, **kwargs)

    def executemany(self, sql, *args, **kwargs):
        return self._execute(super().executemany, sql, *args, **kwargs)

    def executescript(self, sql):
        result, operation = self._run(super().executescript, sql, sql=sql, flags=_END)
        return _Cursor(self, result, operation["flags"])

    def cursor(self, *args, **kwargs):
        return _Cursor(self, super().cursor(*args, **kwargs), 0)

    def commit(self):
        return self._run(super().commit, flags=_END)[0]

    def rollback(self):
        return self._run(super().rollback, flags=_END)[0]

    def close(self):
        return self._run(super().close, flags=_END)[0]

    def __enter__(self):
        super().__enter__()
        return self

    def __exit__(self, *args):
        return self._run(super().__exit__, *args, flags=_END)[0]


class _Cursor:
    def __init__(self, connection, cursor, flags):
        self._connection, self._cursor = connection, cursor
        self._pending = None
        self._set_flags(flags)

    def _release(self):
        if self._pending is not None:
            self._pending.close()
            self._pending = None

    def _set_flags(self, flags):
        self._release()
        self._flags = flags & _DATA if self._cursor.description is not None else 0
        if self._flags:
            self._pending = ExitStack()
            for fence in set(self.connection._bindings):
                self._pending.enter_context(fence.writing())

    def __getattr__(self, name):
        return getattr(self._cursor, name)

    def __setattr__(self, name, value):
        if name.startswith("_"):
            object.__setattr__(self, name, value)
        else:
            setattr(self._cursor, name, value)

    @property
    def connection(self):
        return self._connection

    def _execute(self, method, sql, *args):
        _, operation = self.connection._run(method, sql, *args, sql=sql, prior=self._flags)
        self._set_flags(operation["flags"])
        return self

    def execute(self, sql, *args):
        return self._execute(self._cursor.execute, sql, *args)

    def executemany(self, sql, *args):
        return self._execute(self._cursor.executemany, sql, *args)

    def executescript(self, sql):
        _, operation = self.connection._run(
            self._cursor.executescript, sql, sql=sql, flags=_END, prior=self._flags
        )
        self._set_flags(operation["flags"])
        return self

    def _fetch(self, function, *args):
        # RETURNING statements may finish their write/implicit commit on fetch
        # or close, after execute() has already returned its cursor.
        if not self._flags:
            return function(*args)
        return self.connection._run(function, *args, flags=self._flags)[0]

    def fetchone(self):
        result = self._fetch(self._cursor.fetchone)
        if result is None:
            self._flags = 0
            self._release()
        return result

    def fetchmany(self, *args):
        result = self._fetch(self._cursor.fetchmany, *args)
        if not result:
            self._flags = 0
            self._release()
        return result

    def fetchall(self):
        result = self._fetch(self._cursor.fetchall)
        self._flags = 0
        self._release()
        return result

    def close(self):
        try:
            return self._fetch(self._cursor.close)
        finally:
            self._flags = 0
            self._release()

    def __del__(self):
        # Native cursors finalize pending RETURNING writes on release as well.
        with suppress(Exception):
            self.close()

    def __iter__(self):
        return self

    def __next__(self):
        try:
            return self._fetch(self._cursor.__next__)
        except StopIteration:
            self._flags = 0
            self._release()
            raise


def guarded_connection(db):
    if not isinstance(db, _FencedConnection):
        raise TypeError("private pool requires factory=_FencedConnection")
    return db
