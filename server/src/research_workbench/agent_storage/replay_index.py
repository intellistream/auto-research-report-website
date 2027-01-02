"""A process-local read index of verified, content-free revocation logs.

Keep the durable replay gates authoritative. No DB connection, permission decision,
private note, or proof of applied effects is cached. A change anywhere in the
authority invalidates all views. A cache miss, busy refresh or unavailable watch
uses the existing locked streaming reader. Offline tools never use this index.
"""

import json
import os
import sqlite3
import struct
import threading
from collections import defaultdict
from contextlib import contextmanager
from pathlib import Path

from . import revocation_log as log
from .control_schema import _inotify_functions
from .queries import read_snapshot

_MAX_DIRECTORIES = 4096
_MAX_BYTES = 4 * 1024 * 1024
_EVENT = struct.Struct("iIII")
# MODIFY, ATTRIB, MOVED_FROM/TO, CREATE, DELETE, DELETE_SELF, MOVE_SELF.
# Don't watch OPEN/CLOSE: readers also open lockfiles read/write.
_CHANGES = 0x00000FC6
_ONLY_DIRECTORY = 0x01000000 | 0x02000000  # IN_ONLYDIR | IN_DONT_FOLLOW
_active = {}


class _Miss(Exception):
    pass


class _Watch:
    def __init__(self):
        init, self.add, _ = _inotify_functions()
        self.fd = init(os.O_CLOEXEC | os.O_NONBLOCK)
        if self.fd < 0:
            raise _Miss
        self.filters = {}

    def close(self):
        fd, self.fd = self.fd, -1
        if fd >= 0:
            os.close(fd)

    def directory(self, path, accept=None):
        if len(self.filters) >= _MAX_DIRECTORIES:
            raise _Miss
        wd = self.add(self.fd, os.fsencode(path), _ONLY_DIRECTORY | _CHANGES)
        if wd < 0 or wd in self.filters:
            raise _Miss
        self.filters[wd] = accept

    def clean(self):
        # Do not let a noisy directory keep a reader in an unbounded drain.
        for _ in range(4):
            try:
                events = os.read(self.fd, 64 * 1024)
            except BlockingIOError:
                return True
            except OSError:
                return False
            if not events:
                return False
            offset = 0
            while offset < len(events):
                wd, mask, _, length = _EVENT.unpack_from(events, offset)
                offset += _EVENT.size
                name = events[offset : offset + length].rstrip(b"\0")
                offset += length
                # Includes overflow (wd=-1), removed watch and unmount.
                accept = self.filters.get(wd)
                if not name or accept is None or accept(name):
                    return False
        return False


def _data_change(name):
    return (
        name
        in {b"private-agents", b"revocations", b"restore-pending.json", b"recovery-layout.json"}
        or name.endswith(b".deletions.jsonl")
        or name == b"research-deletions.jsonl"
    )


def _private_change(name):
    return name == b"private-deletions.jsonl"


def _watch_children(watch, parent, *, private=False):
    watch.directory(parent)
    with log._directory(parent) as fd:
        children = os.listdir(fd)
        for name in children:
            if not log._uuid(name):
                raise _Miss
            watch.directory(parent / name, _private_change if private else None)
        return children


class _Frames:
    def __init__(self):
        self.size = 0
        self.rows = defaultdict(list)

    def write(self, raw):
        self.size += len(raw)
        if self.size > _MAX_BYTES:
            raise _Miss
        frame = log._decode(raw)
        self.rows[frame["stream_id"]].append(frame)


class _Checkpoint:
    """Compare every marker in one indexed, bounded read. A mismatch means replay."""

    def __init__(self, heads, legacy):
        self.heads = heads
        expected = {log.PREFIX + "cursor:" + k: v for k, v in heads.items()}
        optional = {k for k, v in expected.items() if not v["seq"]}
        for key, (cursor, empty_private) in legacy.items():
            expected[key] = cursor
            if empty_private:
                optional.add(key)
        self.expected = {k: log._json(v).decode() for k, v in expected.items()}
        self.required = self.expected.keys() - optional

    def matches(self, db, private):
        table, key, value = (
            ("note_sync_cursors", "source_app", "cursor")
            if private
            else ("wb_runtime_meta", "key", "value")
        )
        # Avoid pulling oversized values into Python from a restored database.
        # Both keys are unique. Missing fresh, empty streams are equivalent to
        # their initial checkpoint. Unknown streams take the full recovery path.
        required = len(self.required)
        # Both prefixes are schema constants. Binding GLOB patterns forces
        # SQLite to recompile this statement on every execution.
        for name, saved in db.execute(
            f"""SELECT CASE WHEN length(CAST({key} AS BLOB))<=256 THEN {key} END,
                       CASE WHEN length(CAST({value} AS BLOB))<=1024 THEN {value} END
                FROM {table} WHERE {key} GLOB '{log.PREFIX}cursor:*'
                   OR {key} GLOB '{log.PREFIX}legacy:*' LIMIT ?""",
            (len(self.expected) + 1,),
        ):
            if saved is None or self.expected.get(name) != saved:
                return False
            required -= name in self.required
        return required == 0


def _stamp(path):
    info = os.stat(path, follow_symlinks=False)
    return info.st_dev, info.st_ino, info.st_mode, info.st_size, info.st_ctime_ns, info.st_mtime_ns


class _PrivateStream:
    """Group exact UUID targets. Recheck DB effects and raw files on every read."""

    def __init__(self, frames):
        others, ids = [], defaultdict(set)
        for frame in frames:
            event = frame["event"]
            kind, identity = event["kind"], event["target_id"]
            # A UUID maps to one row for these kinds. Reports and notes can
            # carry aliases and suppression has separate expiry semantics.
            if kind in {"local_file", "memory", "session", "kb_node", "judgment"} and log._uuid(
                identity
            ):
                ids[kind].add(identity)
            else:
                others.append(frame)
        self.rows = tuple(others)
        self.names = frozenset(identity + ".raw" for identity in ids.get("local_file", ()))
        self.groups = []
        for kind, targets in ids.items():
            denial = (
                log._FILE_DENIALS.format(file="f.value")
                if kind == "local_file"
                else """EXISTS(SELECT 1 FROM kb_tombstones WHERE source_type=:kind
                            AND source_id IN (f.value,:kind||':'||f.value) AND permanently_blocked=1)"""
            )
            present = log._SURVIVING_PRIVATE[kind].format(target="f.value")
            self.groups.append(
                (
                    f"""SELECT 1 FROM json_each(:targets) f WHERE NOT ({denial}) OR EXISTS({present}) LIMIT 1""",
                    {"kind": kind, "targets": json.dumps(sorted(targets))},
                )
            )

    def erased(self, db):
        if any(db.execute(query, args).fetchone() for query, args in self.groups):
            return False
        if not self.names:
            return True
        database = next(row[2] for row in db.execute("PRAGMA database_list") if row[1] == "main")
        directory = Path(database).parent / "local-files"
        try:
            # A deleted file left on disk is a pending denial even when all
            # its SQL rows look correct. Bound scanning in a very large library.
            with os.scandir(directory) as entries:
                for i, entry in enumerate(entries):
                    if entry.name in self.names:
                        return False
                    if i >= 32 + len(self.names):
                        break
                else:
                    return True
        except FileNotFoundError:
            return True
        for name in self.names:
            try:
                os.lstat(directory / name)
            except FileNotFoundError:
                continue
            return False
        return True


class _View:
    """Only constructed under a new, already armed set of directory watches."""

    def __init__(self, data, root, watch):
        self.watch = watch
        watch.directory(data, _data_change)
        watch.directory(root)
        watch.directory(root / "control")
        owners = _watch_children(watch, root / "owners")
        private = data / "private-agents"
        if log._exists(private):
            _watch_children(watch, private, private=True)
        if root != data / "revocations" and log._exists(data / "revocations"):
            watch.directory(data / "revocations")
        layout = log.resolve_recovery_layout(data, revocation_dir=root)
        if not layout["deployment_id"] or (not layout["enrolled"] and root != data / "revocations"):
            raise _Miss
        self.layout = layout
        # Directory watches catch replacements, including rename and restore.
        # Also check timestamps for in-place changes (e.g. shared mmap), which
        # do not reliably generate inotify events.
        self.data = data
        self.identity = _stamp(data)[:3]
        files = [
            root / name
            for name in (
                "deployment.json",
                "streams.jsonl",
                "streams.json",
                "streams.head.json",
                "control/head.json",
                "control/revocations.jsonl",
            )
        ]
        if layout["enrolled"]:
            files.append(data / "recovery-layout.json")
        self.common_files = {path: _stamp(path) for path in files}
        self.private_files = {}
        for name in owners:
            self.private_files[name] = {
                path: _stamp(path)
                for path in (
                    root / "owners" / name / "head.json",
                    root / "owners" / name / "revocations.jsonl",
                )
            }
        self.cursors = {}
        frames = _Frames()
        with log._authority_lock(root, shared=True):
            self.registry = log._registry_streams(
                root, layout["deployment_id"], adopt=False, output=frames, cursors=self.cursors
            )
        # A legacy cursor alone is insufficient on private databases. Check
        # that every permanent legacy deletion is in the verified authority
        # before permitting a fast path, even after a partial restore.
        imported = {}
        for rows in frames.rows.values():
            for frame in rows:
                event = frame["event"]
                old = imported.setdefault(event["event_id"], event)
                if old is not event and log._semantic(old) != log._semantic(event):
                    raise _Miss
        legacy = defaultdict(dict)
        paths = set(log._legacy_paths(data) + log._private_legacy_paths(data))
        paths.update(log._legacy_paths(data, research_journal=root / "research-deletions.jsonl"))
        for path, owner in paths:
            stamp = _stamp(path)
            if stamp[3]:
                self.common_files[path] = stamp
            with log._legacy_snapshot(path, owner=owner) as (spool, cursor):
                for raw in spool:
                    event = log._legacy_event(log._decode(raw), owner)
                    if event is not None and log._semantic(
                        imported.get(event["event_id"], {})
                    ) != log._semantic(event):
                        raise _Miss
                key = log._legacy_key(path, owner)
                if key in legacy[owner]:
                    raise _Miss
                legacy[owner][key] = cursor, owner is not None and cursor["bytes"] == 0
        streams = self.registry["streams"]
        enrollment = self.registry["cursor"]["stream_id"]
        control = streams["control"]
        common = {name: self.cursors[name] for name in (enrollment, control)}
        self.rows = {k: tuple(v) for k, v in frames.rows.items()}
        # Only reports from the common log can erase private sources. For
        # already-applied control cursors the highest epoch per user implies
        # all older epochs. Replay itself always sees the original frames.
        roles, reports = {}, defaultdict(list)
        other = []
        for frame in self.rows.get(control, ()):
            event = frame["event"]
            owner = event["owner_user_id"]
            if event["kind"] == "role_epoch":
                if owner not in roles or roles[owner]["event"]["min_epoch"] < event["min_epoch"]:
                    roles[owner] = frame
            else:
                other.append(frame)
                if event["kind"] == "report":
                    reports[owner].append(frame)
        self.control_rows = (*roles.values(), *other)
        self.private_reports = {owner: tuple(v) for owner, v in reports.items()}
        self.private_streams = {}
        self.control = _Checkpoint(
            common, {k: v for group in legacy.values() for k, v in group.items()}
        )
        self.initial = _Checkpoint(common, {})
        self.owners = {}
        for owner in (set(legacy) - {None}) | {
            s.removeprefix("owners/") for s in streams if s.startswith("owners/")
        }:
            heads = common
            stream = streams.get("owners/" + owner)
            if stream:
                heads = {**common, stream: self.cursors[stream]}
                self.private_streams[owner] = _PrivateStream(self.rows.get(stream, ()))
            self.owners[owner] = _Checkpoint(heads, legacy[owner])

    def current(self, owner, *, all_streams=False):
        private = (
            self.private_files.values() if all_streams else (self.private_files.get(owner, {}),)
        )
        return _stamp(self.data)[:3] == self.identity and all(
            _stamp(path) == expected
            for files in (self.common_files, *private)
            for path, expected in files.items()
        )

    def matches(self, db, owner):
        private = owner is not None
        checkpoint = self.owners.get(owner, self.initial) if private else self.control
        with log._row_connection(db), read_snapshot(db):
            if not private and db.execute(log.PENDING_EXPIRY).fetchone():
                return False
            if not checkpoint.matches(db, private):
                return False
            rows = self.control_rows
            if private:
                rows = self.private_reports.get(owner, ())
                if not db.execute(
                    "SELECT 1 FROM agent_kb_meta WHERE singleton=1 AND owner_user_id=?", (owner,)
                ).fetchone():
                    return False
                stream = self.private_streams.get(owner)
                if stream is not None:
                    if not stream.erased(db):
                        return False
                    rows += stream.rows
            if not rows:
                return True
            heads = checkpoint.heads
            return log._applied_effects(db, heads.copy(), rows, private=private) == heads


class _Index:
    def __init__(self, data, root):
        self.data, self.root = data, root
        self.pid = os.getpid()
        self.lock = threading.Condition()
        self.view = None
        self.building = self.closed = False

    def close(self):
        with self.lock:
            self.closed = True
            self.lock.notify_all()
            if self.view:
                self.view.watch.close()
                self.view = None

    def current(self):
        from .optional_work import deadline

        with self.lock:
            if self.building and deadline.get() is None:
                # Don't launch a full scan in every foreground request when a
                # new owner is enrolled. A failed refresh still fails closed.
                self.lock.wait_for(lambda: not self.building or self.closed, timeout=0.25)
                if self.view is None:
                    return None
            if self.closed or self.building:
                return None
            if self.view is not None:
                if self.view.watch.clean():
                    return self.view
                self.view.watch.close()
                self.view = None
            if not log._exists(self.root / "deployment.json"):
                return None
            self.building = True
        # Never hold the cache mutex when waiting for a filesystem lock.
        watch = None
        try:
            watch = _Watch()
            view = _View(self.data, self.root, watch)
            with self.lock:
                if not self.closed and watch.clean():
                    self.view = view
                    watch = None
                    return view
        finally:
            with self.lock:
                self.building = False
                self.lock.notify_all()
            if watch is not None:
                watch.close()
        return None

    def confirm(self, view, owner, *, all_streams=False):
        # Never hold a read transaction across the authority lock.
        with log._authority_lock(self.root, shared=True):
            unchanged = view.current(owner, all_streams=all_streams)
            with self.lock:
                if self.view is not view:
                    return False
                if unchanged and view.watch.clean():
                    return True
                view.watch.close()
                self.view = None
                return False


@contextmanager
def installed(config):
    """One index for the duration of the app's exclusive instance lease."""
    index = _Index(config.data_dir, config.revocation_dir)
    if index.data in _active:
        raise RuntimeError("workbench data directory already active")
    _active[index.data] = index
    try:
        yield
    finally:
        _active.pop(index.data)
        index.close()


def _online(data, root):
    if not _active:
        return None
    index = _active.get(Path(data))
    if index is None or index.pid != os.getpid():
        return None
    if root is not None and Path(root) != index.root:
        return None
    return index


def known_deployment(data, root):
    index = _online(data, root)
    view = index.view if index else None
    return view.layout["deployment_id"] if view is not None else None


def verified_snapshot(data, layout, owner):
    """Reuse verified *inputs* to replay, including enrollment frames.

    This may run under a SQLite writer. Do not build an index or wait on
    another builder here. Validate every registered stream, as the streaming
    reader does, then release the authority lock before replaying the rows.
    """
    index = _online(data, layout["revocation_dir"])
    view = index.view if index else None
    if view is None or view.layout != layout:
        return None
    try:
        if not index.confirm(view, owner, all_streams=True):
            return None
        checkpoint = view.control if owner is None else view.owners.get(owner, view.initial)
        return (
            tuple(row for key in checkpoint.heads for row in view.rows.get(key, ())),
            checkpoint.heads.copy(),
        )
    except (OSError, ValueError, log.RevocationError):
        return None


def replayed(data, db, *, owner=None, root=None, artifacts=None, journal=None, expected=None):
    index = _online(data, root)
    if index is None or db.in_transaction:
        return False
    if journal is not None and Path(journal) != index.root / "research-deletions.jsonl":
        return False
    if owner is not None and log._exists(
        index.data / "private-agents" / owner / "cold" / ".rewrite-intents"
    ):
        return False
    try:
        view = index.current()
        if (
            view is None
            or expected is not None
            and expected != view.layout["deployment_id"]
            or artifacts is not None
            and Path(artifacts) != view.layout["artifact_root"]
        ):
            return False
        if not view.matches(db, owner):
            return False
        # Join any durable append already in progress. Recheck after all SQL
        # probes, without retaining a read transaction across the lock.
        return index.confirm(view, owner)
    except (_Miss, AttributeError, OSError, ValueError, log.RevocationError, sqlite3.Error):
        # The unoptimized gate owns all errors and pending replay.
        pass
    return False
