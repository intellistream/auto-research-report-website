"""Deterministic worker-to-loop races, without platform-specific store guards."""

import asyncio
import json
import sqlite3
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from research_workbench.agent_runtime.sse import StreamCoordinator, TurnRuntimeState, fail
from research_workbench.agent_storage.read_fence import _FencedConnection
from research_workbench.agent_storage.user_kb_store import UserKBStore

OWNER = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"


@pytest.fixture
def memory_store(tmp_path):
    db = sqlite3.connect(":memory:", isolation_level=None, factory=_FencedConnection)
    db.row_factory = sqlite3.Row
    db.executescript(
        "CREATE TABLE agent_turns(turn_id TEXT,state TEXT);"
        "CREATE TABLE agent_turn_events(turn_id TEXT,seq INTEGER,event_type TEXT,payload_json TEXT);"
        "CREATE TABLE evidence(live INTEGER); INSERT INTO evidence VALUES(1);"
        "INSERT INTO agent_turns VALUES('turn','running');"
    )

    @contextmanager
    def acquire(owner):
        yield db

    store = UserKBStore(
        tmp_path, pool=SimpleNamespace(data_dir=tmp_path, revocation_dir=None, acquire=acquire)
    )
    try:
        yield store, db
    finally:
        db.close()


def test_read_fence_tracks_commits_rollbacks_and_connection_writes(memory_store):
    store, _ = memory_store
    fence, other = store.validation_fence(OWNER), store.validation_fence(OTHER)
    worker_store = UserKBStore(store.data_dir, pool=store.pool)
    assert worker_store.validation_fence(OWNER) is fence
    other_revision = other.snapshot()
    revision = fence.snapshot()
    with store.transaction(OWNER) as db:
        assert fence.snapshot() is None and not fence.unchanged(revision)
        db.execute("UPDATE evidence SET live=0")
    assert not fence.unchanged(revision)
    revision = fence.snapshot()
    with pytest.raises(RuntimeError):
        with store.transaction(OWNER) as db:
            db.execute("UPDATE evidence SET live=1")
            raise RuntimeError("rollback")
    assert not fence.unchanged(revision)
    revision = fence.snapshot()
    with store.connection(OWNER) as db:
        db.execute("UPDATE evidence SET live=1")
    assert not fence.unchanged(revision)
    assert other.unchanged(other_revision)


@pytest.mark.parametrize("method", ["execute", "executemany", "executescript"])
@pytest.mark.parametrize("cursor", [False, True])
def test_direct_writes_invalidate_before_connection_exit(memory_store, method, cursor):
    store, _ = memory_store
    fence = store.validation_fence(OWNER)
    observed = []
    with store.connection(OWNER) as db:
        db.create_function(
            "fence_probe", 1, lambda value: observed.append(fence.snapshot()) or value
        )
        db.execute("SELECT live FROM evidence").fetchone()
        target = db.cursor() if cursor else db
        for value in (0, 1):  # The second execute exercises SQLite's statement cache.
            revision = fence.snapshot()
            sql = "UPDATE evidence SET live=fence_probe(?)"
            if method == "execute":
                target.execute(sql, (value,)).close()
            elif method == "executemany":
                target.executemany(sql, [(value,)]).close()
            else:
                target.executescript(f"UPDATE evidence SET live=fence_probe({value});").close()
            assert not fence.unchanged(revision)
            assert db.execute("SELECT live FROM evidence").fetchone()[0] == value
            assert not db.in_transaction
            if cursor:
                target = db.cursor()
        assert observed == [None, None]


@pytest.mark.parametrize(
    "end",
    [
        "commit",
        "rollback",
        "sql_commit",
        "sql_rollback",
        "script_commit",
        "isolation_level",
        "context",
    ],
)
def test_transaction_end_invalidates_while_connection_remains_open(memory_store, end):
    store, _ = memory_store
    fence = store.validation_fence(OWNER)
    with store.connection(OWNER) as db:
        db.execute("BEGIN")
        db.execute("UPDATE evidence SET live=0")
        revision = fence.snapshot()
        if end == "isolation_level":
            db.isolation_level = None
        elif end == "script_commit":
            db.executescript("SELECT live FROM evidence;")
        elif end.startswith("sql_"):
            db.execute(end.removeprefix("sql_").upper())
        elif end == "context":
            with db:
                pass
        else:
            getattr(db, end)()
        assert not db.in_transaction and not fence.unchanged(revision)
        assert db.execute("SELECT live FROM evidence").fetchone()[0] == int("rollback" in end)


def test_readonly_queries_keep_revision_and_prepared_cache(memory_store):
    store, _ = memory_store
    fence = store.validation_fence(OWNER)
    authorizations = []
    with store.connection(OWNER) as db:
        db.set_authorizer(lambda *args: authorizations.append(args[0]) or sqlite3.SQLITE_OK)
        revision = fence.snapshot()
        sql = "/* read only */ WITH item AS (SELECT live FROM evidence) SELECT live FROM item"
        for _ in range(30):
            assert db.execute(sql).fetchone()[0] == 1
            assert fence.unchanged(revision)
        preparations = len(authorizations)
        for _ in range(30):
            assert db.execute(sql).fetchall()[0][0] == 1
        assert len(authorizations) == preparations and fence.unchanged(revision)
        with store.connection(OWNER) as nested:
            assert nested is db
            assert nested.execute(sql).fetchone()[0] == 1
        assert len(authorizations) == preparations and fence.unchanged(revision)
        with store.read_snapshot(OWNER) as snapshot:
            assert snapshot.execute(sql).fetchone()[0] == 1
            assert fence.unchanged(revision)
        assert fence.unchanged(revision)
        db.set_authorizer(None)


def test_cache_pressure_cannot_hide_a_write_or_turn_a_read_into_a_writer(memory_store):
    store, _ = memory_store
    fence = store.validation_fence(OWNER)
    with store.connection(OWNER) as db:
        observed = []
        db.create_function("probe", 1, lambda value: observed.append(fence.snapshot()) or value)
        write = (
            "WITH new_value AS (SELECT probe(?)) UPDATE evidence SET live=(SELECT * FROM new_value)"
        )
        db.execute(write, (0,)).close()
        revision = fence.snapshot()
        for i in range(600):
            assert db.execute(f"SELECT live, {i} FROM evidence").fetchone()[0] == 0
        assert fence.unchanged(revision)
        db.execute(write, (1,)).close()
        assert observed == [None, None]
        assert not fence.unchanged(revision)


def test_parallel_readonly_connections_never_advertise_active_writers(tmp_path):
    import threading
    from concurrent.futures import ThreadPoolExecutor

    from research_workbench.agent_storage.read_fence import read_fence

    fence = read_fence(tmp_path, OWNER)
    revision = fence.snapshot()
    readers = threading.Barrier(4)

    def read(_):
        db = sqlite3.connect(":memory:", isolation_level=None, factory=_FencedConnection)

        @contextmanager
        def acquire(owner):
            yield db

        def observe():
            readers.wait(timeout=3)
            return int(fence.unchanged(revision))

        db.create_function("observe", 0, observe)
        store = UserKBStore(
            tmp_path, pool=SimpleNamespace(data_dir=tmp_path, revocation_dir=None, acquire=acquire)
        )
        try:
            for _ in range(5):
                with store.connection(OWNER) as connection:
                    assert connection.execute("SELECT observe()").fetchone()[0] == 1
        finally:
            db.close()

    with ThreadPoolExecutor(max_workers=4) as threads:
        list(threads.map(read, range(4)))
    assert fence.unchanged(revision)


def test_nested_connections_preserve_existing_transaction_authorizer(memory_store):
    store, _ = memory_store
    with store.connection(OWNER) as db:
        db.execute("BEGIN")
        db.execute("UPDATE evidence SET live=0")
        db.set_authorizer(
            lambda action, *args: sqlite3.SQLITE_DENY
            if action == sqlite3.SQLITE_TRANSACTION
            else sqlite3.SQLITE_OK
        )
        try:
            with store.connection(OWNER) as nested:
                with pytest.raises(sqlite3.DatabaseError, match="authorized"):
                    nested.commit()
            assert db.in_transaction
        finally:
            db.set_authorizer(None)
            db.rollback()


def test_authorizer_ignore_delete_still_invalidates_fence(memory_store):
    store, _ = memory_store
    fence = store.validation_fence(OWNER)
    with store.connection(OWNER) as db:
        db.set_authorizer(
            lambda action, *args: sqlite3.SQLITE_IGNORE
            if action == sqlite3.SQLITE_DELETE
            else sqlite3.SQLITE_OK
        )
        revision = fence.snapshot()
        db.execute("DELETE FROM evidence")
        assert db.execute("SELECT count(*) FROM evidence").fetchone()[0] == 0
        assert not fence.unchanged(revision)
        db.set_authorizer(None)


@pytest.mark.parametrize("finish", ["fetchall", "close", "reuse", "release"])
def test_returning_write_remains_fenced_until_finished(memory_store, finish):
    import gc

    store, _ = memory_store
    fence = store.validation_fence(OWNER)
    with store.connection(OWNER) as db:
        cursor = db.execute("UPDATE evidence SET live=0 RETURNING live")
        assert fence.snapshot() is None
        if finish == "reuse":
            cursor.execute("SELECT live FROM evidence").fetchall()
        elif finish == "release":
            del cursor
            gc.collect()
        else:
            getattr(cursor, finish)()
        assert fence.snapshot() is not None
        revision = fence.snapshot()
        assert db.execute("SELECT live FROM evidence").fetchone()[0] == 0
        assert fence.unchanged(revision)


def test_closed_connection_observers_do_not_retain_fence(memory_store):
    import gc
    import weakref

    store, _ = memory_store
    with store.connection(OWNER):
        fence = store.validation_fence(OWNER)
        reference = weakref.ref(fence)
        assert store.validation_fence(OWNER) is fence
    del fence
    gc.collect()
    assert reference() is None


def test_pooled_view_preserves_reentry_identity_and_native_db_api(memory_store):
    from research_workbench.agent_storage.read_fence import guarded_connection
    from research_workbench.agent_storage.user_kb_store import UserKBConnectionPool

    store, native = memory_store
    pool = UserKBConnectionPool(store.data_dir)
    entry = SimpleNamespace(connection=guarded_connection(native))
    pool._entries[OWNER] = entry

    @contextmanager
    def acquire(owner):
        yield entry.connection

    pool.acquire = acquire
    store.pool = pool
    with store.connection(OWNER) as db:
        assert isinstance(db, sqlite3.Connection)
        assert db is entry.connection
        with store.connection(OWNER) as nested:
            assert nested is db
            cursor = nested.cursor()
            assert cursor.connection is db
            assert cursor.execute("SELECT live FROM evidence").fetchone()[0] == 1
        db.row_factory = sqlite3.Row
        assert native.row_factory is sqlite3.Row
        copy = sqlite3.connect(":memory:")
        try:
            db.backup(copy)
            assert copy.execute("SELECT live FROM evidence").fetchone()[0] == 1
        finally:
            copy.close()


@pytest.mark.parametrize("target_kind", ["borrowed", "pool_entry"])
def test_raw_backup_restores_native_target_and_invalidates_on_return(memory_store, target_kind):
    store, native = memory_store
    store.pool._entries = {OWNER: SimpleNamespace(connection=native)}
    source = sqlite3.connect(":memory:", isolation_level=None)
    native.backup(source)
    source.execute("UPDATE evidence SET live=0")
    fence = store.validation_fence(OWNER)
    try:
        with store.connection(OWNER) as db:
            revision = fence.snapshot()
            target = db if target_kind == "borrowed" else store.pool._entries[OWNER].connection
            assert isinstance(target, sqlite3.Connection) and target is native
            source.backup(target)
            assert target.execute("SELECT live FROM evidence").fetchone()[0] == 0
        assert not fence.unchanged(revision)
    finally:
        source.close()


def test_raw_backup_into_retained_pool_target_invalidates_on_next_borrow(memory_store):
    store, native = memory_store
    store.pool._entries = {OWNER: SimpleNamespace(connection=native)}
    fence = store.validation_fence(OWNER)
    source = sqlite3.connect(":memory:", isolation_level=None)
    native.backup(source)
    source.execute("UPDATE evidence SET live=0")
    try:
        with store.connection(OWNER) as db:
            revision = fence.snapshot()
            before = db.execute("PRAGMA data_version").fetchone()[0]
        source.backup(store.pool._entries[OWNER].connection)
        with store.connection(OWNER) as db:
            assert db.execute("PRAGMA data_version").fetchone()[0] == before
            assert not fence.unchanged(revision)
            assert db.execute("SELECT live FROM evidence").fetchone()[0] == 0
    finally:
        source.close()


def test_native_restore_probe_preserves_caller_row_factory(memory_store):
    store, native = memory_store
    native.row_factory = lambda cursor, row: {
        column[0]: value for column, value in zip(cursor.description, row)
    }
    fence = store.validation_fence(OWNER)
    revision = fence.snapshot()
    with store.connection(OWNER) as db:
        assert db.execute("SELECT live FROM evidence").fetchone() == {"live": 1}
    assert fence.unchanged(revision)


def test_raw_backup_on_connection_return_revalidates_pending_frame(memory_store, monkeypatch):
    from research_workbench.agent_runtime import context_work

    store, db = memory_store
    db.execute(
        "INSERT INTO agent_turn_events VALUES('turn',1,'message.delta',?)",
        (json.dumps(dict(text="private body")),),
    )
    source = sqlite3.connect(":memory:", isolation_level=None)
    db.backup(source)
    source.execute("UPDATE evidence SET live=0")
    service = stream_service(store, db)
    attempts = 0

    async def work(worker, state, function, **options):
        nonlocal attempts
        if function.__name__ == "frame_read":
            attempts += 1
        result = function(service, state)
        if function.__name__ == "frame_read" and attempts == 1:
            validation, revision, _ = result
            with store.connection(OWNER) as target:
                source.backup(target)
            assert not validation.unchanged(revision)
        return result

    monkeypatch.setattr(context_work, "context_work", work)

    async def check():
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        stream = service.streams.stream(state, "connection", 1, asyncio.Event(), 0)
        try:
            assert await asyncio.wait_for(anext(stream, None), 1) is None
            assert attempts >= 2
        finally:
            await stream.aclose()

    try:
        asyncio.run(check())
    finally:
        source.close()


def stream_service(store, db):
    def page(owner, turn, after):
        return [
            dict(row)
            for row in db.execute(
                "SELECT * FROM agent_turn_events WHERE seq>? ORDER BY seq", (after,)
            )
        ]

    def frame(owner, turn, event):
        if not db.execute("SELECT live FROM evidence").fetchone()[0]:
            raise fail("stream_resume_unavailable")
        return f"event: {event['event_type']}\ndata: {event['payload_json']}\n\n".encode()

    service = SimpleNamespace(
        kb_store=store,
        authorize_state=lambda *args, **kwargs: None,
        journal=SimpleNamespace(page=page, frame=frame, metadata=lambda db, turn: {}),
    )
    service.streams = StreamCoordinator(service)

    def lease_current(state, connection, fence, **options):
        assert connection == "connection" and fence == 1
        return True

    service.streams._lease_current = lease_current
    service.streams.disconnect = AsyncMock()
    return service


@pytest.fixture
def reconciliation_service(memory_store):
    from contextlib import closing

    from research_workbench.agent_runtime.sse import EventJournal
    from research_workbench.agent_storage.writer_metrics import writer_transaction

    store, db = memory_store
    db.executescript(
        "CREATE TABLE agent_tool_calls(call_id TEXT PRIMARY KEY,output_json TEXT);"
        "INSERT INTO agent_tool_calls VALUES('turn:runtime','{}');"
    )
    service = stream_service(store, db)
    service.clock = lambda: 100
    service.journal.metadata = EventJournal.metadata

    def update_metadata(owner, turn, **values):
        with store.transaction(owner) as connection:
            meta = EventJournal.metadata(connection, turn) | values
            connection.execute(
                "UPDATE agent_tool_calls SET output_json=? WHERE call_id=?",
                (json.dumps(meta), turn + ":runtime"),
            )
            return meta

    service.journal.update_metadata = update_metadata
    with closing(sqlite3.connect(":memory:", isolation_level=None)) as control:
        control.row_factory = sqlite3.Row
        control.executescript(
            "CREATE TABLE wb_agent_stream_leases(turn_id TEXT,lease_until REAL,fence INTEGER);"
            "INSERT INTO wb_agent_stream_leases VALUES('turn',200,1);"
        )

        @contextmanager
        def transaction():
            with writer_transaction(control):
                yield control

        service.control_store = SimpleNamespace(transaction=transaction)
        yield store, service, control


@pytest.mark.parametrize("monitor_ticks", [1, 3])
def test_readonly_monitor_does_not_starve_started_frame(
    reconciliation_service, memory_store, monkeypatch, monitor_ticks
):
    from research_workbench.agent_runtime import context_work

    store, service, control = reconciliation_service
    _, native = memory_store
    metadata = service.journal.metadata

    def locked_metadata(db, turn):
        assert control.in_transaction and db.in_transaction
        return metadata(db, turn)

    service.journal.metadata = locked_metadata
    with store.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO agent_turn_events VALUES('turn',1,'turn.started',?)",
            (json.dumps(dict(sessionId="session")),),
        )
    validations = invalidations = 0

    async def work(worker, state, function, **options):
        nonlocal validations, invalidations
        result = function(service, state)
        if function.__name__ == "frame_read":
            validations += 1
            validation, revision, _ = result
            changes = native.total_changes
            for _ in range(monitor_ticks):
                assert service.streams._reconcile_storage(state) == (False, False)
            assert native.total_changes == changes
            invalidations += not validation.unchanged(revision)
        # A monitor tick can finish between the worker read and loop handoff.
        await asyncio.sleep(0)
        return result

    monkeypatch.setattr(context_work, "context_work", work)

    async def check():
        entered, release = asyncio.Event(), asyncio.Event()

        async def answer():
            entered.set()
            await release.wait()

        state = TurnRuntimeState("turn", OWNER, "session", 1)
        state.fence = 1
        state.task = asyncio.create_task(answer())
        stream = service.streams.stream(state, "connection", 1, asyncio.Event(), 0)
        try:
            await asyncio.wait_for(entered.wait(), 1)
            try:
                frame = await asyncio.wait_for(anext(stream), 0.5)
            except TimeoutError:
                pytest.fail(f"answer entered but no started frame: {validations=} {invalidations=}")
            assert b"event: turn.started" in frame and not state.task.done()
            assert validations == 1 and invalidations == 0
        finally:
            release.set()
            await state.task
            await stream.aclose()

    asyncio.run(check())


@pytest.mark.parametrize("lease_until,cancel", [(99, False), (84, True)])
def test_monitor_metadata_write_still_invalidates_frame(
    reconciliation_service, lease_until, cancel
):
    store, service, control = reconciliation_service
    control.execute("UPDATE wb_agent_stream_leases SET lease_until=?", (lease_until,))
    fence = store.validation_fence(OWNER)
    revision = fence.snapshot()
    state = TurnRuntimeState("turn", OWNER, "session", 1)
    state.fence = 1
    assert service.streams._reconcile_storage(state) == (cancel, cancel)
    assert state.disconnect_deadline == lease_until + 15 and not state.allow_new_side_effects
    assert not fence.unchanged(revision)
    with store.connection(OWNER) as db:
        meta = service.journal.metadata(db, "turn")
        assert meta["disconnectDeadline"] == lease_until + 15 and meta["disconnectFence"] == 1
        assert bool(meta.get("cancelRequested")) == cancel


def test_revocation_between_worker_validation_and_yield_never_delivers_body(
    memory_store, monkeypatch
):
    from research_workbench.agent_runtime import context_work

    store, db = memory_store
    body = json.dumps(dict(text="private body"))
    db.execute("INSERT INTO agent_turn_events VALUES('turn',1,'message.delta',?)", (body,))
    service = stream_service(store, db)
    validations = 0

    async def work(worker, state, function, **options):
        nonlocal validations
        result = function(service, state)
        if function.__name__ == "frame_read":
            validations += 1
            if validations == 1:
                # Commit after the worker has checked the old source and before
                # the event loop receives its result. This is the stale window.
                with store.transaction(OWNER) as connection:
                    connection.execute("UPDATE evidence SET live=0")
        return result

    monkeypatch.setattr(context_work, "context_work", work)

    async def check():
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        stream = service.streams.stream(state, "connection", 1, asyncio.Event(), 0)
        try:
            assert await asyncio.wait_for(anext(stream, None), 1) is None
        finally:
            await stream.aclose()
        assert validations == 1  # The second live validation rejects the source.
        service.streams.disconnect.assert_awaited_once()

    asyncio.run(check())


@pytest.mark.parametrize("mode", ["autocommit", "commit", "executescript", "readonly"])
def test_frame_handoff_observes_committed_write_before_connection_exit(
    memory_store, monkeypatch, mode
):
    from contextlib import ExitStack, closing

    from research_workbench.agent_runtime import context_work

    store, db = memory_store
    body = json.dumps(dict(text="private body"))
    db.execute("INSERT INTO agent_turn_events VALUES('turn',1,'message.delta',?)", (body,))
    service = stream_service(store, db)
    attempts, auth_checks, lease_checks, accepts = 0, [], [], []
    service.authorize_state = lambda *args, **kwargs: auth_checks.append(True)
    # Exercise the actual lease gate so a missing authorization cannot be
    # hidden by a stubbed-out transport check.
    del service.streams._lease_current
    with ExitStack() as opened:
        control = opened.enter_context(closing(sqlite3.connect(":memory:")))
        control.executescript(
            "CREATE TABLE wb_agent_stream_leases(turn_id TEXT,connection_id TEXT,fence INTEGER,lease_until REAL);"
            "INSERT INTO wb_agent_stream_leases VALUES ('turn','connection',1,180);"
        )
        service.clock = lambda: 100

        @contextmanager
        def lease_connection():
            lease_checks.append(True)
            yield control

        service.control_store = SimpleNamespace(connection=lease_connection)

        async def work(worker, state, function, **options):
            nonlocal attempts
            if function.__name__ == "frame_read":
                attempts += 1
            result = function(service, state)
            if function.__name__ == "frame_read" and attempts == 1:
                validation, revision, _ = result
                connection = opened.enter_context(store.connection(OWNER))
                if mode == "readonly":
                    assert connection.execute("SELECT live FROM evidence").fetchone()[0] == 1
                    accepts.append(validation.unchanged(revision))
                else:
                    if mode == "commit":
                        connection.execute("BEGIN")
                    if mode == "executescript":
                        connection.executescript("UPDATE evidence SET live=0;")
                    else:
                        connection.execute("UPDATE evidence SET live=0")
                        if mode == "commit":
                            connection.commit()
                    assert not connection.in_transaction
                    assert db.execute("SELECT live FROM evidence").fetchone()[0] == 0
                    accepts.append(validation.unchanged(revision))
            return result

        monkeypatch.setattr(context_work, "context_work", work)

        async def check():
            state = TurnRuntimeState("turn", OWNER, "session", 1)
            stream = service.streams.stream(state, "connection", 1, asyncio.Event(), 0)
            try:
                result = await asyncio.wait_for(anext(stream, None), 1)
                if mode == "readonly":
                    assert accepts == [True]
                    assert result is not None and b"private body" in result and attempts == 1
                else:
                    assert accepts == [False] and result is None and attempts >= 2, (
                        accepts,
                        result,
                        attempts,
                    )
                    assert len(auth_checks) == len(lease_checks) >= 3
            finally:
                await stream.aclose()
            service.streams.disconnect.assert_awaited_once()

        asyncio.run(check())


def test_source_deadline_preserves_late_integrity_failure_and_drains_reader():
    import threading

    from research_workbench.agent_runtime import skills

    exited = threading.Event()

    def read(*, cancelled):
        assert cancelled.wait(1)
        exited.set()
        raise skills.SourceResolutionError("version_mismatch")

    async def check():
        loop = asyncio.get_running_loop()
        unhandled = []
        loop.set_exception_handler(lambda _, context: unhandled.append(context))
        deadline = asyncio.timeout(0.01)
        token = skills._source_timeout.set(deadline)
        try:
            with pytest.raises(skills.SourceResolutionError, match="version_mismatch"):
                async with deadline:
                    await skills._joined_read(read, cancelled=threading.Event())
            assert exited.is_set()
            await asyncio.sleep(0)
            assert unhandled == []
        finally:
            skills._source_timeout.reset(token)

    asyncio.run(check())


def test_terminal_commit_after_stale_running_read_is_not_lost(memory_store, monkeypatch):
    from research_workbench.agent_runtime import context_work

    store, db = memory_store
    service = stream_service(store, db)
    committed = False

    async def work(worker, state, function, **options):
        nonlocal committed
        result = function(service, state)
        if function.__name__ == "page_read" and not committed:
            committed = True
            with store.transaction(OWNER) as connection:
                connection.execute("UPDATE agent_turns SET state='failed'")
                connection.execute(
                    "INSERT INTO agent_turn_events VALUES('turn',1,'turn.completed',?)",
                    (json.dumps(dict(status="failed")),),
                )
            state.terminal = True
        return result

    monkeypatch.setattr(context_work, "context_work", work)

    async def check():
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        records = [
            record
            async for record in service.streams.stream(state, "connection", 1, asyncio.Event(), 0)
        ]
        assert committed and len(records) == 1
        assert b"turn.completed" in records[0] and b'"failed"' in records[0]
        service.streams.disconnect.assert_awaited_once()

    asyncio.run(check())


def test_slow_sends_drain_current_page_without_extra_pings(memory_store, monkeypatch):
    from research_workbench.agent_runtime import context_work, sse

    store, db = memory_store
    db.executemany(
        "INSERT INTO agent_turn_events VALUES('turn',?,?,?)",
        [(1, "turn.started", "{}"), (2, "message.delta", "{}"), (3, "turn.completed", "{}")],
    )
    service = stream_service(store, db)
    now = 0
    monkeypatch.setattr(sse, "monotonic", lambda: now)

    async def work(worker, state, function, **options):
        return function(service, state)

    monkeypatch.setattr(context_work, "context_work", work)

    async def check():
        nonlocal now
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        frames = []
        async for frame in service.streams.stream(state, "connection", 1, asyncio.Event(), 0):
            frames.append(frame.splitlines()[0])
            now += service.streams.heartbeat_seconds + 1
        assert frames == [b"event: turn.started", b"event: message.delta", b"event: turn.completed"]

    asyncio.run(check())


def test_parallel_revocation_cannot_interrupt_the_executor_waiting_to_settle():
    async def scenario():
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        settling = asyncio.Event()

        async def producer():
            try:
                await asyncio.Future()
            except asyncio.CancelledError:
                state.settling = True
                settling.set()
                async with state.lock:
                    return state.terminal

        async with state.lock:
            state.task = asyncio.create_task(producer())
            await asyncio.sleep(0)
            state.interrupt_execution()
            await asyncio.wait_for(settling.wait(), 1)
            state.interrupt_execution()
            state.terminal = True
        assert await state.task

    asyncio.run(scenario())


def test_terminal_append_during_heartbeat_is_drained_before_eof(memory_store, monkeypatch):
    from itertools import chain, repeat

    from research_workbench.agent_runtime import context_work, sse

    store, db = memory_store
    db.execute("UPDATE agent_turns SET state='failed'")
    service = stream_service(store, db)
    times = chain([0], repeat(100))
    monkeypatch.setattr(sse, "monotonic", lambda: next(times))

    async def work(worker, state, function, **options):
        return function(service, state)

    monkeypatch.setattr(context_work, "context_work", work)

    async def check():
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        stream = service.streams.stream(state, "connection", 1, asyncio.Event(), 0)
        try:
            assert await anext(stream) == b": ping\n\n"
            with store.transaction(OWNER) as connection:
                connection.execute(
                    "INSERT INTO agent_turn_events VALUES('turn',1,'turn.completed',?)",
                    (json.dumps(dict(status="failed")),),
                )
            assert b'"failed"' in await anext(stream)
            assert await anext(stream, None) is None
        finally:
            await stream.aclose()

    asyncio.run(check())


def test_healthy_streams_do_not_require_a_writer_or_revive_expired_leases():
    from contextlib import closing, nullcontext

    with closing(sqlite3.connect(":memory:", isolation_level=None)) as db:
        db.executescript(
            "CREATE TABLE wb_agent_stream_leases("
            "turn_id TEXT,connection_id TEXT,fence INTEGER,lease_until REAL);"
            "INSERT INTO wb_agent_stream_leases VALUES('turn','client',2,110);"
        )
        now = 100
        writers = 0
        delay = 0

        @contextmanager
        def transaction():
            nonlocal now, writers
            writers += 1
            now += delay  # Time elapsed waiting for a contended writer
            yield db

        store = SimpleNamespace(connection=lambda: nullcontext(db), transaction=transaction)
        coordinator = StreamCoordinator(
            SimpleNamespace(
                control_store=store, clock=lambda: now, authorize_state=lambda *a, **k: None
            ),
            heartbeat_seconds=4,
        )
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        for _ in range(100):
            assert coordinator._lease_current(state, "client", 2, renew=True)
        assert writers == 0
        now = 108
        assert not coordinator._lease_current(state, "client", 1, renew=True)
        assert not coordinator._lease_current(state, "former", 2, renew=True)
        assert coordinator._lease_current(state, "client", 2, renew=True)
        assert writers == 1
        now = 119
        assert coordinator._lease_current(state, "client", 2)
        delay = 2
        assert not coordinator._lease_current(state, "client", 2, renew=True)
        assert not coordinator._lease_current(state, "client", 2)
        assert writers == 2


def test_cancelled_connection_cannot_hold_a_slot_or_release_its_successor(monkeypatch):
    from contextlib import closing, nullcontext

    from research_workbench.agent_runtime import context_work

    with closing(sqlite3.connect(":memory:", isolation_level=None, check_same_thread=False)) as db:
        db.execute(
            "CREATE TABLE wb_agent_stream_leases(turn_id TEXT,connection_id TEXT,lease_until REAL)"
        )
        store = SimpleNamespace(transaction=lambda: nullcontext(db))
        coordinator = StreamCoordinator(SimpleNamespace(control_store=store))
        coordinator._reconcile_locked = AsyncMock()

        def prepare(snapshot, auth, last, identity):
            db.execute("INSERT INTO wb_agent_stream_leases VALUES ('turn',?,42)", (identity,))
            db.execute("INSERT INTO wb_agent_stream_leases VALUES ('turn','next',84)")
            raise asyncio.CancelledError

        async def run(worker, state, function, **options):
            return function(SimpleNamespace(streams=coordinator), state)

        monkeypatch.setattr(context_work, "context_work", run)
        monkeypatch.setattr(coordinator, "_prepare_connection", prepare)
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        with pytest.raises(asyncio.CancelledError):
            asyncio.run(coordinator.connect(state, auth_session_hash="session"))
        assert db.execute(
            "SELECT lease_until FROM wb_agent_stream_leases ORDER BY lease_until"
        ).fetchall() == [(0,), (84,)]
        assert not state.lock.locked()


@pytest.mark.parametrize("disconnect", ["during_read", "during_handoff"])
def test_lost_lease_pauses_admission_until_reconnect(tmp_path, monkeypatch, disconnect):
    from research_workbench.agent_runtime import AgentRuntimeService, context_work

    async def scenario():
        state = TurnRuntimeState("turn", OWNER, "session", 1)
        state.connection_id, state.fence = "first", 1
        state.connected.set()
        state.allow_new_side_effects = True
        paused = asyncio.Event()

        async def reconcile(turn):
            state.connected.clear()
            state.allow_new_side_effects = False
            paused.set()

        service = SimpleNamespace(
            clock=lambda: 100,
            reconcile_disconnect_deadline=reconcile,
            control_store=SimpleNamespace(database_path=tmp_path / "control.db"),
        )
        service.streams = StreamCoordinator(service)

        async def read(worker, snapshot, function, **kwargs):
            if snapshot.fence == 1:
                snapshot.connection_id = None
                if disconnect == "during_read":
                    raise fail("stream_conflict")
                return {"lease_until": 110, "fence": 1}
            return {"lease_until": 110, "fence": 2}

        monkeypatch.setattr(context_work, "context_work", read)
        task = asyncio.create_task(AgentRuntimeService.wait_connected(service, state))
        await asyncio.wait_for(paused.wait(), 1)
        assert not task.done() and not state.allow_new_side_effects
        state.connection_id, state.fence = "second", 2
        state.connected.set()
        await asyncio.wait_for(task, 1)
        assert state.allow_new_side_effects and not state.cancelled

    asyncio.run(scenario())


def test_optional_writes_join_their_own_readers_without_delaying_other_turns(monkeypatch):
    from research_workbench.agent_runtime import context_work

    async def scenario():
        now = asyncio.get_running_loop().time
        current = TurnRuntimeState("one", OWNER, "s1", 1)
        other = TurnRuntimeState("two", OTHER, "s2", 1)
        service = SimpleNamespace(
            _context_slots=None, _slots=SimpleNamespace(stream=asyncio.Semaphore(4))
        )
        entered, unblock = asyncio.Event(), asyncio.Event()

        async def parked(*args, **kwargs):
            entered.set()
            await unblock.wait()

        monkeypatch.setattr(context_work, "drain_thread", parked)
        job = asyncio.create_task(context_work.stream_work(service, current, None))
        await entered.wait()
        current.memory_deadline = now() - 1
        with pytest.raises(TimeoutError):
            await current.before_optional_io()
        current.memory_deadline = now() + 2
        pending = asyncio.create_task(current.before_optional_io())
        await asyncio.wait_for(other.before_optional_io(), 1)
        assert not pending.done()
        job.cancel()
        with pytest.raises(asyncio.CancelledError):
            await job
        await asyncio.wait_for(pending, 1)

    asyncio.run(scenario())
