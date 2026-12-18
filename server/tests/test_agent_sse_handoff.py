"""Deterministic worker-to-loop races, without platform-specific store guards."""

import asyncio
import json
import sqlite3
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from research_workbench.agent_runtime.sse import StreamCoordinator, TurnRuntimeState, fail
from research_workbench.agent_storage.user_kb_store import UserKBStore

OWNER = "11111111-1111-4111-8111-111111111111"
OTHER = "22222222-2222-4222-8222-222222222222"


@pytest.fixture
def memory_store(tmp_path):
    db = sqlite3.connect(":memory:", isolation_level=None)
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
        journal=SimpleNamespace(page=page, frame=frame),
    )
    service.streams = StreamCoordinator(service)

    def lease_current(state, connection, fence, **options):
        assert connection == "connection" and fence == 1
        return True

    service.streams._lease_current = lease_current
    service.streams.disconnect = AsyncMock()
    return service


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


def test_source_deadline_preserves_late_integrity_failure_and_drains_reader():
    import threading

    from research_workbench.agent_runtime import engine

    exited = threading.Event()

    def read(*, cancelled):
        assert cancelled.wait(1)
        exited.set()
        raise engine.SourceResolutionError("version_mismatch")

    async def check():
        loop = asyncio.get_running_loop()
        unhandled = []
        loop.set_exception_handler(lambda _, context: unhandled.append(context))
        deadline = asyncio.timeout(0.01)
        token = engine._source_timeout.set(deadline)
        try:
            with pytest.raises(engine.SourceResolutionError, match="version_mismatch"):
                async with deadline:
                    await engine._joined_read(read, cancelled=threading.Event())
            assert exited.is_set()
            await asyncio.sleep(0)
            assert unhandled == []
        finally:
            engine._source_timeout.reset(token)

    asyncio.run(check())


def test_terminal_commit_after_stale_running_read_is_not_lost(memory_store, monkeypatch):
    from research_workbench.agent_runtime import context_work

    store, db = memory_store
    service = stream_service(store, db)
    committed = False

    async def work(worker, state, function, **options):
        nonlocal committed
        result = function(service, state)
        if function.__name__ == "private_read" and not committed:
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
