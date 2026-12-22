"""Offline real-SQLite writer/SSE tests, independent of Linux path-watch setup.

Use the production KB schema, fenced connection, store transactions, journal and
SSE coordinator. Only filesystem pool acquisition and the context-work adapter are
controlled here; existing Linux path/authorization regressions remain unchanged.
"""

import asyncio
import copy
import json
import os
import socket
import sqlite3
import subprocess
import sys
import threading
import traceback
from contextlib import closing, contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from research_workbench.agent_runtime.event_writer import (
    EventWriterError,
    ReliableEventWriter,
    read_barrier_state,
)
from research_workbench.agent_runtime.sse import (
    AgentRuntimeError,
    EventJournal,
    StreamCoordinator,
    TurnRuntimeState,
)
from research_workbench.agent_storage import user_kb_store as kb_module
from research_workbench.agent_storage.read_fence import _FencedConnection
from research_workbench.agent_storage.user_kb_store import (
    KB_DDL,
    UserKBConnectionPool,
    UserKBStore,
    _Entry,
)

OWNER = "11111111-1111-4111-8111-111111111111"
RUN = "22222222-2222-4222-8222-222222222222"
SESSION = "33333333-3333-4333-8333-333333333333"
CANARY = "private-question-doc-body-secret-sk-89173"
NOW = 1_800_000_000.0


def open_store(path):
    path = Path(path)
    exists = (path / "events.sqlite3").exists()
    db = sqlite3.connect(
        path / "events.sqlite3",
        isolation_level=None,
        check_same_thread=False,
        factory=_FencedConnection,
    )
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA journal_mode=WAL")
    db.execute("PRAGMA foreign_keys=ON")
    if not exists:
        db.executescript(KB_DDL)
        db.execute("INSERT INTO agent_kb_meta VALUES(1,?,1,1,0)", (OWNER,))
        db.execute(
            "INSERT INTO agent_sessions(session_id,created_at,last_active_at) VALUES(?,?,?)",
            (SESSION, NOW, NOW),
        )
        db.execute("INSERT INTO agent_turns VALUES(?,?,'running',?,NULL)", (RUN, SESSION, NOW))
    lock = threading.RLock()

    @contextmanager
    def acquire(owner):
        assert owner == OWNER
        with lock:
            yield db

    pool = SimpleNamespace(data_dir=path, revocation_dir=None, acquire=acquire)
    store = UserKBStore(path, pool=pool, clock=lambda: NOW)
    return store, db


@pytest.fixture(autouse=True)
def no_network(monkeypatch):
    def deny(*args, **kwargs):
        raise AssertionError("Network forbidden")

    monkeypatch.setattr(socket, "create_connection", deny)
    monkeypatch.setattr(socket, "getaddrinfo", deny)


@pytest.fixture
def env(tmp_path):
    store, db = open_store(tmp_path)
    clock = SimpleNamespace(now=NOW)
    journal = EventJournal(store, clock=lambda: clock.now, page_size=17)
    writers = []

    def writer(**options):
        value = ReliableEventWriter(
            journal, OWNER, RUN, **(dict(fence_epoch=1, lease_until=NOW + 60) | options)
        )
        writers.append(value)
        return value

    yield SimpleNamespace(
        store=store, db=db, path=tmp_path, clock=clock, journal=journal, writer=writer
    )
    for value in writers:
        try:
            value.close()
        except EventWriterError:
            pass
    db.close()


def rows(env):
    with env.store.connection(OWNER) as db:
        return [dict(row) for row in db.execute("SELECT * FROM agent_turn_events ORDER BY seq")]


def payload(index):
    if index % 41 == 0:
        return "tool.called", dict(callId=f"tool-{index}", name="read")
    if index % 2:
        return "thinking.delta", dict(phase="searching", status="in_progress")
    return "message.delta", dict(text=f"chunk-{index} 研究😀", messageId="answer")


def stream_service(env):
    service = SimpleNamespace(
        kb_store=env.store,
        journal=env.journal,
        authorize_state=lambda *args, **kwargs: None,
    )
    service.streams = StreamCoordinator(service, heartbeat_seconds=60)
    service.streams._lease_current = lambda *args, **kwargs: True
    service.streams.disconnect = AsyncMock()
    return service


def install_work(monkeypatch, *, after_read=None):
    from research_workbench.agent_runtime import context_work

    async def work(service, state, function, **options):
        result = await asyncio.to_thread(function, service, copy.copy(state))
        if after_read:
            await after_read(service, state, function, result)
        return result

    monkeypatch.setattr(context_work, "context_work", work)


async def consume(service, *, after=0, local_producer=False):
    state = TurnRuntimeState(RUN, OWNER, SESSION, 1)
    if local_producer:
        # This producer exited locally. A competing finalizer appends the
        # terminal frame after our read, including after the last EOF poll.
        state.task = asyncio.get_running_loop().create_future()
        state.task.set_result(None)
    stream = service.streams.stream(state, "connection", 1, asyncio.Event(), after)
    try:
        records = [record async for record in stream]
    finally:
        await stream.aclose()
    return [
        json.loads(record.decode().split("\ndata: ", 1)[1])
        for record in records
        if record.startswith(b"id:")
    ]


@pytest.mark.parametrize("mode", ["off", "on"])
def test_1000_events_contiguous_storage_and_sse(env, monkeypatch, mode):
    writer = env.writer(event_batch=mode, batch_size=64, batch_seconds=60)
    commits = []
    env.db.set_trace_callback(lambda sql: commits.append(sql) if sql == "COMMIT" else None)
    for index in range(1, 1000):
        kind, value = payload(index)
        assert writer.append(kind, value, seq=index) == index
        if index in {237, 550}:
            ack = writer.flush_before_paid_send()
            assert ack.last_durable_seq == index
    ack = writer.emit_terminal("completed", settlement_state="settled", seq=1000)
    assert ack.last_durable_seq == ack.terminal_seq == 1000
    assert writer.pending_count == 0
    assert [row["seq"] for row in rows(env)] == list(range(1, 1001))
    assert len(commits) == 1002 if mode == "off" else len(commits) < 50
    install_work(monkeypatch)
    service = stream_service(env)
    frames = asyncio.run(asyncio.wait_for(consume(service), timeout=10))
    assert [frame["seq"] for frame in frames] == list(range(1, 1001))
    assert sum(frame["payload"].get("status") == "completed" for frame in frames) == 1
    service.streams.disconnect.assert_awaited_once()


@pytest.mark.parametrize("after", [0, 1, 3, 4, 5, 8, 9, 10])
def test_reconnect_matrix_and_terminal_once(env, monkeypatch, after):
    writer = env.writer(event_batch="on", batch_size=4, batch_seconds=60)
    for index in range(1, 10):
        kind, value = payload(index)
        writer.append(kind, value)
    writer.emit_terminal("failed")
    with pytest.raises(EventWriterError, match="writer_closed"):
        writer.emit_terminal("failed")
    with pytest.raises(EventWriterError):
        writer.append("message.delta", dict(text="late"))
    with pytest.raises(EventWriterError):
        writer.send_paid(lambda ack: pytest.fail("must not send after terminal"))
    with pytest.raises(EventWriterError):
        env.writer(fence_epoch=2)
    if after:
        assert env.journal.validate_replay(OWNER, RUN, f"{RUN}:{after}") == after
    assert env.journal.validate_replay(OWNER, RUN, after_seq=after) == after
    install_work(monkeypatch)
    frames = asyncio.run(consume(stream_service(env), after=after))
    assert [frame["seq"] for frame in frames] == list(range(after + 1, 11))
    assert sum("settlementState" in frame["payload"] for frame in frames) == int(after < 10)
    assert writer.barrier_state().terminal_seq == 10
    with pytest.raises(AgentRuntimeError):
        env.journal.append(
            OWNER, RUN, "turn.completed", dict(status="failed", settlementState="pending")
        )


@pytest.mark.parametrize("cursor", [True, -1, 11, 1.5, "0"])
def test_invalid_numeric_cursor_rejected(env, cursor):
    with pytest.raises(AgentRuntimeError):
        env.journal.validate_replay(OWNER, RUN, after_seq=cursor)


def test_wire_zero_cursor_stays_invalid_and_explicit_zero_checks_gaps(env):
    writer = env.writer()
    writer.append("message.delta", dict(text="one"))
    writer.emit_terminal("completed")
    with pytest.raises(AgentRuntimeError):
        env.journal.validate_replay(OWNER, RUN, f"{RUN}:0")
    with env.store.transaction(OWNER) as db:
        db.execute("DELETE FROM agent_turn_events WHERE seq=1")
    with pytest.raises(AgentRuntimeError):
        env.journal.validate_replay(OWNER, RUN, after_seq=0)


def test_post_terminal_rows_never_replay(env, monkeypatch):
    writer = env.writer()
    writer.emit_terminal("cancelled")
    with env.store.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO agent_turn_events VALUES(?,2,'message.delta',?,'[]',?)",
            (RUN, json.dumps(dict(text="corrupt late row")), NOW),
        )
    install_work(monkeypatch)
    assert asyncio.run(consume(stream_service(env), after=1)) == []
    frames = asyncio.run(consume(stream_service(env)))
    assert len(frames) == 1 and frames[0]["seq"] == 1


@pytest.mark.parametrize("race", ["page_read", "eof_read"])
def test_late_terminal_is_drained_before_eof(env, monkeypatch, race):
    # State may be committed before its terminal event. In particular, inject
    # after the final EOF read returned, before the loop can act on stale data.
    with env.store.transaction(OWNER) as db:
        db.execute("UPDATE agent_turns SET state='failed'")
    env.journal.update_metadata(OWNER, RUN, completionPending=True)
    appended = False

    async def inject(service, state, function, result):
        nonlocal appended
        if function.__name__ == race and not appended:
            appended = True
            await asyncio.to_thread(
                env.journal.append,
                OWNER,
                RUN,
                "turn.completed",
                dict(status="failed", settlementState="pending"),
            )

    install_work(monkeypatch, after_read=inject)
    frames = asyncio.run(asyncio.wait_for(consume(stream_service(env), local_producer=True), 3))
    assert appended and len(frames) == 1
    assert frames[0]["payload"]["status"] == "failed"


@pytest.mark.parametrize(
    "fault", ["disk_full", "rollback", "lease", "lease_mid_batch", "fence", "cancel"]
)
def test_failed_barrier_never_sends_and_batch_rolls_back(env, monkeypatch, fault):
    writer = env.writer(event_batch="on", batch_size=10, batch_seconds=60)
    writer.append_barrier("turn.started", dict(sessionId=SESSION))
    for index in range(2, 5):
        writer.append("message.delta", dict(text=f"{CANARY}-{index}"))
    old_ack = writer.barrier_state()
    if fault == "lease":
        env.clock.now += 61
    elif fault == "fence":
        env.writer(fence_epoch=2)
    elif fault == "cancel":
        env.journal.update_metadata(OWNER, RUN, cancelRequested=True)
    elif fault in {"disk_full", "lease_mid_batch"}:
        original = env.journal._append_event

        def broken(*args, **kwargs):
            result = original(*args, **kwargs)
            if result == 3:
                if fault == "lease_mid_batch":
                    env.clock.now += 61
                else:
                    raise sqlite3.OperationalError(f"database or disk is full {CANARY}")
            return result

        monkeypatch.setattr(env.journal, "_append_event", broken)
    else:
        original = env.store.transaction

        @contextmanager
        def broken(owner):
            with env.store.connection(owner) as db:
                nested = db.in_transaction
            with original(owner) as db:
                yield db
                if not nested:
                    raise sqlite3.OperationalError(f"commit rollback {CANARY}")

        monkeypatch.setattr(env.store, "transaction", broken)
    calls = []
    with pytest.raises(EventWriterError) as caught:
        writer.send_paid(lambda ack: calls.append(ack))
    assert calls == [] and writer.pending_count == 0
    assert [row["seq"] for row in rows(env)] == [1]
    diagnostic = "".join(traceback.format_exception(caught.value))
    assert CANARY not in diagnostic and "database or disk" not in diagnostic
    with pytest.raises(EventWriterError, match="writer_failed"):
        writer.flush_before_paid_send()
    if fault != "fence":
        assert writer.barrier_state() == old_ack


def test_real_process_exit_during_batch_leaves_no_partial_rows(env):
    # Kill the process after real journal INSERTs but before outer COMMIT.
    script = (
        "import os, sys; from test_event_writer_and_sse_barrier import *; "
        "store, db = open_store(sys.argv[1]); j = EventJournal(store, clock=lambda: NOW); "
        "w = ReliableEventWriter(j, OWNER, RUN, fence_epoch=1, lease_until=NOW+60, "
        "event_batch='on', batch_seconds=60); "
        "w.append_many([dict(event_type='message.delta', payload=dict(text='x')) for _ in range(3)]); "
        "original = j._append_event\n"
        "def crash(*args, **kwargs):\n"
        "    result = original(*args, **kwargs)\n"
        "    if result == 2: os._exit(23)\n"
        "    return result\n"
        "j._append_event = crash\n"
        "w.send_paid(lambda ack: os._exit(99))\n"
    )
    child_env = dict(os.environ, PYTHONDONTWRITEBYTECODE="1")
    child_env["PYTHONPATH"] = os.pathsep.join(
        (str(Path(__file__).parent), str(Path(__file__).parents[1] / "src"))
    )
    result = subprocess.run(
        [sys.executable, "-B", "-c", script, str(env.path)],
        env=child_env,
        capture_output=True,
        timeout=10,
    )
    assert result.returncode == 23, result.stderr.decode()
    assert rows(env) == []
    with closing(sqlite3.connect(env.path / "events.sqlite3")) as db, db:
        assert db.execute("PRAGMA integrity_check").fetchone()[0] == "ok"


def test_paid_callback_observes_durable_intent_on_independent_connection(env):
    env.db.execute("PRAGMA synchronous=NORMAL")
    writer = env.writer(event_batch="on", batch_seconds=60)
    writer.append("message.delta", dict(text="buffered"))
    assert rows(env) == [] and writer.barrier_state() is None
    calls = []

    def send(ack):
        assert not env.db.in_transaction
        with closing(sqlite3.connect(env.path / "events.sqlite3")) as db, db:
            assert db.execute("SELECT COUNT(*) FROM agent_turn_events").fetchone()[0] == 1
            record = json.loads(
                db.execute("SELECT output_json FROM agent_tool_calls").fetchone()[0]
            )["eventWriter"]
            assert record["barrier_reason"] == "paid_send"
            assert record["last_durable_seq"] == ack.last_durable_seq == 1
        calls.append(ack)
        return "sent"

    trace = []
    env.db.set_trace_callback(trace.append)
    assert writer.send_paid(send) == "sent"
    assert len(calls) == 1
    assert "PRAGMA synchronous=FULL" in trace and "COMMIT" in trace
    assert env.db.execute("PRAGMA synchronous").fetchone()[0] == 1
    first = writer.barrier_state()
    second = writer.flush_before_paid_send()
    assert second.barrier_id == first.barrier_id + 1 and second.last_durable_seq == 1


@pytest.mark.parametrize("finish", ["nested", "terminal", "closed", "callback_error"])
def test_no_ack_from_savepoint_or_stopped_writer(env, finish):
    writer = env.writer()
    calls = []
    if finish == "terminal":
        writer.emit_terminal("failed")
    elif finish == "closed":
        writer.close()
    elif finish == "callback_error":

        def send(ack):
            raise ValueError(CANARY)

        with pytest.raises(EventWriterError) as caught:
            writer.send_paid(send)
        assert CANARY not in "".join(traceback.format_exception(caught.value))
    if finish == "nested":
        with env.store.transaction(OWNER):
            with pytest.raises(EventWriterError):
                writer.send_paid(lambda ack: calls.append(ack))
    else:
        with pytest.raises(EventWriterError):
            writer.send_paid(lambda ack: calls.append(ack))
    assert calls == []


def test_batch_threshold_timer_and_read_fence_invalidation(env, monkeypatch):
    writer = env.writer(event_batch="on", batch_size=3, batch_seconds=0.02)
    fence = env.store.validation_fence(OWNER)
    revision = fence.snapshot()
    writer.append("message.delta", dict(text="buffered"))
    assert fence.unchanged(revision)
    committed = threading.Event()
    original = env.journal.writer_transaction

    @contextmanager
    def observe(*args, **kwargs):
        with original(*args, **kwargs) as db:
            yield db
        committed.set()

    monkeypatch.setattr(env.journal, "writer_transaction", observe)
    assert committed.wait(2)
    assert [row["seq"] for row in rows(env)] == [1]
    assert not fence.unchanged(revision)
    assert writer.barrier_state().last_durable_seq == 1
    for _ in range(3):
        writer.append("message.delta", dict(text="threshold"))
    assert [row["seq"] for row in rows(env)] == [1, 2, 3, 4]


@pytest.mark.parametrize("seq", [0, -1, True, "1", 1.5, 2])
def test_invalid_sequence_never_admitted(env, seq):
    writer = env.writer(event_batch="on", batch_seconds=60)
    with pytest.raises(EventWriterError, match="invalid_sequence"):
        writer.append("message.delta", dict(text=CANARY), seq=seq)
    assert writer.pending_count == 0 and rows(env) == []
    assert writer.append("message.delta", dict(text="ok"), seq=1) == 1
    with pytest.raises(EventWriterError, match="invalid_sequence"):
        writer.append("message.delta", dict(text=CANARY), seq=1)


def test_invalid_bulk_is_atomic_and_payload_is_frozen(env):
    writer = env.writer(event_batch="on", batch_seconds=60)
    with pytest.raises(EventWriterError):
        writer.append_many(
            [
                dict(event_type="message.delta", payload=dict(text="valid"), seq=1),
                dict(event_type="message.delta", payload=dict(text=CANARY), seq=3),
            ]
        )
    assert writer.pending_count == 0
    value = dict(text="frozen")
    writer.append("message.delta", value)
    value["text"] = CANARY
    writer.emit_terminal("cancelled")
    assert CANARY not in json.dumps(rows(env))


def test_store_bulk_invalid_middle_and_duplicate_terminal_roll_back(env):
    for events in (
        [
            dict(event_type="message.delta", payload=dict(text="first"), seq=1),
            dict(event_type="message.delta", payload=dict(text="wrong"), seq=3),
        ],
        [
            dict(
                event_type="turn.completed",
                payload=dict(status="failed", settlementState="pending"),
            )
        ]
        * 2,
    ):
        with pytest.raises(AgentRuntimeError):
            env.journal.append_many(OWNER, RUN, events)
        assert rows(env) == []
        assert env.db.execute("SELECT state FROM agent_turns").fetchone()[0] == "running"


def test_default_off_environment_validation_and_explicit_override(env, monkeypatch):
    monkeypatch.delenv("WORKBENCH_EVENT_BATCH_MODE", raising=False)
    writer = env.writer()
    assert writer.event_batch == "off"
    writer.append("message.delta", dict(text="immediate"))
    assert len(rows(env)) == 1
    writer.close()
    monkeypatch.setenv("WORKBENCH_EVENT_BATCH_MODE", CANARY)
    with pytest.raises(EventWriterError, match="invalid_config"):
        env.writer(fence_epoch=2)
    writer2 = env.writer(fence_epoch=2, event_batch="off")
    writer2.close()
    monkeypatch.setenv("WORKBENCH_EVENT_BATCH_MODE", "on")
    writer3 = env.writer(fence_epoch=3, batch_seconds=60)
    assert writer3.event_batch == "on"


def test_lease_renewal_stale_claim_and_fence_regression(env):
    writer = env.writer()
    writer.renew_lease(lease_until=NOW + 120)
    env.clock.now += 61
    assert writer.flush_before_paid_send().fence == 1
    with pytest.raises(EventWriterError, match="fence_expired"):
        env.writer()
    replacement = env.writer(fence_epoch=2, lease_until=NOW + 180)
    with pytest.raises(EventWriterError, match="fence_expired"):
        writer.flush_before_paid_send()
    assert replacement.append("message.delta", dict(text="new owner")) == 1


def test_sync_writer_refuses_event_loop_io(env):
    writer = env.writer()

    async def check():
        with pytest.raises(EventWriterError, match="event_loop_blocked"):
            writer.append("message.delta", dict(text="must use context_work"))
        with pytest.raises(EventWriterError, match="event_loop_blocked"):
            writer.send_paid(lambda ack: pytest.fail("loop must not send"))

    asyncio.run(check())
    assert rows(env) == []


@pytest.mark.parametrize("change", ["lease", "terminal", "legacy_write", "deleted_session"])
def test_buffered_admission_rechecks_live_execution(env, change):
    writer = env.writer(event_batch="on", batch_seconds=60)
    writer.append("message.delta", dict(text="pending"))
    if change == "lease":
        env.clock.now += 61
    elif change == "terminal":
        env.journal.append(
            OWNER, RUN, "turn.completed", dict(status="failed", settlementState="pending")
        )
    elif change == "legacy_write":
        env.journal.append(OWNER, RUN, "message.delta", dict(text="another writer"))
    else:
        with env.store.transaction(OWNER) as db:
            db.execute("UPDATE agent_sessions SET deleted_at=?", (NOW,))
    with pytest.raises(EventWriterError):
        writer.append("message.delta", dict(text="must reject"))
    assert writer.pending_count == 0


def test_revoked_buffered_source_rolls_back_entire_batch(env):
    writer = env.writer(event_batch="on", batch_seconds=60)
    with env.store.transaction(OWNER) as db:
        db.execute(
            "INSERT INTO kb_sources VALUES('report:r','r','report','1',NULL,'title','ready',?,?,?)",
            (NOW + 1000, NOW, NOW),
        )
    writer.append("message.delta", dict(text="no source"))
    writer.append("message.delta", dict(text=CANARY), source_ids=("report:r",))
    with env.store.transaction(OWNER) as db:
        db.execute("UPDATE kb_sources SET state='deleted'")
    calls = []
    with pytest.raises(EventWriterError):
        writer.send_paid(lambda ack: calls.append(ack))
    assert rows(env) == [] and calls == [] and writer.pending_count == 0


def test_timer_failure_is_remembered_without_private_diagnostics(env, monkeypatch, caplog):
    writer = env.writer(event_batch="on", batch_seconds=0.02)
    finished = threading.Event()

    def fail(*args, **kwargs):
        finished.set()
        raise sqlite3.OperationalError(CANARY)

    monkeypatch.setattr(env.journal, "append_many", fail)
    writer.append("message.delta", dict(text=CANARY))
    assert finished.wait(2)
    # Taking the writer lock waits for the failing timer to finish poisoning it.
    with pytest.raises(EventWriterError, match="writer_failed"):
        writer.flush_before_paid_send()
    assert rows(env) == [] and writer.pending_count == 0
    assert CANARY not in caplog.text


def test_async_paid_callback_is_rejected_and_never_awaited(env):
    writer = env.writer()
    calls = []

    async def send(ack):
        calls.append(ack)

    with pytest.raises(EventWriterError, match="invalid_config"):
        writer.send_paid(send)
    with pytest.raises(EventWriterError, match="paid_send_failed"):
        writer.send_paid(lambda ack: send(ack))
    assert calls == []


def test_parallel_appenders_have_one_contiguous_sequence(env):
    from concurrent.futures import ThreadPoolExecutor

    writer = env.writer(event_batch="on", batch_size=32, batch_seconds=60)

    def append(index):
        return writer.append("message.delta", dict(text=f"parallel-{index}"))

    with ThreadPoolExecutor(max_workers=4) as threads:
        sequences = list(threads.map(append, range(300)))
    writer.emit_terminal("completed")
    assert sorted(sequences) == list(range(1, 301))
    assert [row["seq"] for row in rows(env)] == list(range(1, 302))


@pytest.mark.parametrize(
    "options",
    [
        dict(event_batch=[]),
        dict(event_batch="ON"),
        dict(batch_size=True),
        dict(batch_size=0),
        dict(batch_seconds=float("nan")),
        dict(batch_seconds=0),
        dict(fence_epoch=0),
        dict(fence_epoch=True),
        dict(attempt=0),
        dict(lease_until=float("inf")),
    ],
)
def test_bad_configuration_has_fixed_error_code(env, options):
    with pytest.raises(EventWriterError, match="invalid_config"):
        env.writer(**options)


def test_oversized_private_event_never_enters_buffer(env):
    writer = env.writer(event_batch="on", batch_seconds=60)
    with pytest.raises(EventWriterError) as caught:
        writer.append("message.delta", dict(text=CANARY * 5000))
    assert CANARY not in "".join(traceback.format_exception(caught.value))
    assert rows(env) == [] and writer.pending_count == 0


@pytest.mark.parametrize("fault", ["lease", "fence"])
def test_fence_change_while_commit_returns_still_blocks_paid_callback(env, monkeypatch, fault):
    writer = env.writer(event_batch="on", batch_seconds=60)
    writer.append("message.delta", dict(text="committed before lease changed"))
    original = env.journal.writer_transaction
    changed = False

    @contextmanager
    def after_commit(*args, **kwargs):
        nonlocal changed
        with original(*args, **kwargs) as db:
            yield db
        if not changed:
            changed = True
            if fault == "lease":
                env.clock.now += 61
            else:
                env.writer(fence_epoch=2)

    monkeypatch.setattr(env.journal, "writer_transaction", after_commit)
    calls = []
    with pytest.raises(EventWriterError, match="fence_expired"):
        writer.send_paid(lambda ack: calls.append(ack))
    assert calls == [] and writer.pending_count == 0
    # This was a committed batch, not a partial transaction. Do not undo history
    # or infer that a durable intent means the provider was called.
    assert [row["seq"] for row in rows(env)] == [1]


def test_recovery_can_query_receipt_without_claiming_previous_writer(env):
    writer = env.writer()
    assert read_barrier_state(env.journal, OWNER, RUN) is None
    ack = writer.emit_terminal("failed")
    fresh_journal = EventJournal(env.store)
    assert read_barrier_state(fresh_journal, OWNER, RUN) == ack
    fence = env.store.validation_fence(OWNER)
    revision = fence.snapshot()
    assert read_barrier_state(fresh_journal, OWNER, RUN).terminal_seq == 1
    assert fence.unchanged(revision)


def test_corrupt_receipt_never_masquerades_as_ack(env):
    writer = env.writer()
    writer.flush_before_paid_send()
    with env.store.transaction(OWNER) as db:
        record = env.journal.metadata(db, RUN)["eventWriter"] | dict(last_durable_seq=-1)
        env.journal.update_metadata(OWNER, RUN, eventWriter=record)
    with pytest.raises(EventWriterError, match="storage_failed"):
        read_barrier_state(env.journal, OWNER, RUN)


def test_cancelled_dispatch_poisons_writer_without_retry(env):
    writer = env.writer()

    def cancelled(ack):
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        writer.send_paid(cancelled)
    with pytest.raises(EventWriterError, match="writer_failed"):
        writer.send_paid(lambda ack: pytest.fail("must not retry unknown dispatch"))


class PortableConnectionPool(UserKBConnectionPool):
    """Real acquire/reentry/timeout/return, with only path-watch setup replaced.

    Mac has no Linux inotify or /proc. The pool's ownership, condition, SQLite
    transactions and fenced connections are the production implementations.
    """

    def _check_pending(self):
        pass

    def _validate(self, owner, entry):
        assert (
            entry.connection.execute("SELECT owner_user_id FROM agent_kb_meta").fetchone()[0]
            == owner
        )

    def _open(self, owner):
        path = self.data_dir / "agent_kb.sqlite3"
        initialized = path.exists()
        db = sqlite3.connect(
            path, isolation_level=None, check_same_thread=False, factory=_FencedConnection
        )
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=NORMAL")
        if not initialized:
            db.executescript(KB_DDL)
            db.execute("INSERT INTO agent_kb_meta VALUES(1,?,1,1,0)", (owner,))
            db.execute(
                "INSERT INTO agent_sessions(session_id,title,created_at,last_active_at) VALUES(?,?,?,?)",
                (SESSION, "committed state", NOW, NOW),
            )
            db.execute("INSERT INTO agent_turns VALUES(?,?,'running',?,NULL)", (RUN, SESSION, NOW))
        for name in ("agent_kb.sqlite3", "agent_kb.sqlite3-wal", "agent_kb.sqlite3-shm"):
            if (self.data_dir / name).exists():
                os.chmod(self.data_dir / name, 0o600)
        info = path.stat()
        return _Entry(db, os.open(self.data_dir, os.O_RDONLY), (info.st_dev, info.st_ino), None)


@pytest.fixture
def real_pool_env(tmp_path):
    pool = PortableConnectionPool(tmp_path, acquire_timeout=1.0)
    store = UserKBStore(tmp_path, pool=pool, clock=lambda: NOW)
    journal = EventJournal(store, clock=lambda: NOW)
    writer = ReliableEventWriter(
        journal,
        OWNER,
        RUN,
        fence_epoch=1,
        lease_until=NOW + 60,
        event_batch="on",
        batch_seconds=0.001,
    )
    yield SimpleNamespace(store=store, pool=pool, journal=journal, writer=writer)
    writer.close()
    assert writer._timers == set()
    pool.close_all()


def pool_action(writer, action, calls):
    if action == "append":
        return writer.append("message.delta", dict(text="retry outside checkout"))
    if action == "append_many":
        return writer.append_many([dict(event_type="message.delta", payload=dict(text="bulk"))])
    if action == "append_barrier":
        return writer.append_barrier("message.delta", dict(text="barrier"))
    if action == "flush_before_paid_send":
        return writer.flush_before_paid_send()
    if action == "send_paid":
        return writer.send_paid(lambda ack: calls.append(ack))
    if action == "emit_terminal":
        return writer.emit_terminal("completed")
    if action == "close":
        return writer.close()
    if action == "flush":
        return writer.flush()
    if action == "renew_lease":
        return writer.renew_lease(lease_until=NOW + 120)
    if action == "barrier_state":
        return writer.barrier_state()
    if action == "pending_count":
        return writer.pending_count
    raise AssertionError(action)


@pytest.mark.parametrize(
    "transaction,action",
    [
        (False, "append"),
        (True, "append_many"),
        (False, "append_barrier"),
        (True, "flush_before_paid_send"),
        (False, "send_paid"),
        (True, "emit_terminal"),
        (False, "close"),
        (True, "flush"),
        (False, "renew_lease"),
        (True, "barrier_state"),
        (False, "pending_count"),
    ],
)
def test_real_pool_outer_checkout_rejects_before_timer_writer_lock(
    real_pool_env, monkeypatch, transaction, action
):
    env, calls = real_pool_env, []
    writer = env.writer
    writer.append_barrier("turn.started", dict(sessionId=SESSION))
    # Keep a real Timer thread at its callback entry until the caller owns the
    # connection. Then prove it reaches writer_transaction holding writer._lock.
    allowed, running, entered = threading.Event(), threading.Event(), threading.Event()
    native_timer = threading.Timer

    def timer_factory(interval, function):
        def gated():
            running.set()
            assert allowed.wait(2)
            function()

        return native_timer(interval, gated)

    original = env.journal.writer_transaction

    @contextmanager
    def observe(*args, **kwargs):
        if threading.current_thread() is not threading.main_thread():
            entered.set()
        with original(*args, **kwargs) as db:
            yield db

    monkeypatch.setattr(threading, "Timer", timer_factory)
    monkeypatch.setattr(env.journal, "writer_transaction", observe)
    writer.append("message.delta", dict(text="accepted pending"))
    timer = writer._timer
    assert running.wait(1)
    try:
        with env.store.connection(OWNER) as db:
            if transaction:
                db.execute("BEGIN IMMEDIATE")
                db.execute("UPDATE agent_sessions SET title='caller uncommitted'")
            assert db.in_transaction is transaction
            allowed.set()
            assert entered.wait(1)
            with pytest.raises(EventWriterError, match="^connection_scope_conflict$"):
                pool_action(writer, action, calls)
            assert timer.is_alive() and calls == []
            # The timer is blocked on this caller's checkout, so these fields
            # cannot be changing. Public properties are deliberately forbidden
            # here too; they must not wait on that same timer's writer lock.
            assert not writer._failed and not writer._closed and len(writer._pending) == 1
            assert db.in_transaction is transaction
            assert db.execute("PRAGMA synchronous").fetchone()[0] == 1
            assert db.execute("SELECT COUNT(*) FROM agent_turn_events").fetchone()[0] == 1
            if transaction:
                assert (
                    db.execute("SELECT title FROM agent_sessions").fetchone()[0]
                    == "caller uncommitted"
                )
                db.rollback()
            assert db.execute("SELECT title FROM agent_sessions").fetchone()[0] == "committed state"
    finally:
        allowed.set()
    timer.join(2)  # Only AFTER the outer checkout/transaction has exited.
    assert not timer.is_alive()
    assert not writer._failed and writer.pending_count == 0
    assert [row["seq"] for row in rows(env)] == [1, 2]
    assert json.loads(rows(env)[1]["payload_json"])["text"] == "accepted pending"
    # A scope refusal is not a storage failure and must not poison the writer.
    # Retry the exact operation from its documented outer scope.
    pool_action(writer, action, calls)
    writer.close()
    assert len(calls) == int(action == "send_paid")
    stored = rows(env)
    assert [row["seq"] for row in stored] == list(range(1, len(stored) + 1))
    assert len(stored) == (
        3 if action in {"append", "append_many", "append_barrier", "emit_terminal"} else 2
    )
    assert sum(row["event_type"] == "turn.completed" for row in stored) == int(
        action == "emit_terminal"
    )
    assert writer._timer is None and writer._timers == set()


def test_real_pool_constructor_scope_refusal_does_not_claim_fence(real_pool_env):
    env = real_pool_env
    with env.store.connection(OWNER):
        with pytest.raises(EventWriterError, match="^connection_scope_conflict$"):
            ReliableEventWriter(env.journal, OWNER, RUN, fence_epoch=2, lease_until=NOW + 60)
    assert env.writer.append_barrier("message.delta", dict(text="original owner")).fence == 1


def test_close_reentry_never_joins_a_timer_under_writer_lock(real_pool_env, monkeypatch):
    env, allowed, running = real_pool_env, threading.Event(), threading.Event()
    native_timer = threading.Timer

    def timer_factory(interval, function):
        def gated():
            running.set()
            assert allowed.wait(2)
            function()

        return native_timer(interval, gated)

    monkeypatch.setattr(threading, "Timer", timer_factory)
    env.writer.append("message.delta", dict(text="accepted before send"))
    timer = env.writer._timer
    assert running.wait(1)

    def send(ack):
        with pytest.raises(EventWriterError, match="^writer_reentrant_close$"):
            env.writer.close()
        return ack

    try:
        assert env.writer.send_paid(send).last_durable_seq == 1
        assert not env.writer._failed
    finally:
        allowed.set()
    env.writer.close()
    assert not timer.is_alive() and env.writer._timer is None and env.writer._timers == set()


def test_real_pool_timer_close_preserves_full_sync_and_zero_threads(real_pool_env):
    env = real_pool_env
    env.writer.batch_seconds = 60
    env.writer.append("message.delta", dict(text="close must persist"))
    timer = env.writer._timer
    env.writer.close()
    assert not timer.is_alive() and env.writer._timer is None and env.writer._timers == set()
    assert [row["seq"] for row in rows(env)] == [1]
    with env.store.connection(OWNER) as db:
        assert not db.in_transaction
        assert db.execute("PRAGMA synchronous").fetchone()[0] == 1


OTHER = "44444444-4444-4444-8444-444444444444"


class CanonicalConnectionPool(PortableConnectionPool):
    """Production file layout, 10s waits, and unchanged acquire/return logic."""

    def _open(self, owner):
        root = self.data_dir / "private-agents" / owner
        root.mkdir(parents=True, exist_ok=True)
        path = root / "agent_kb.sqlite3"
        initialized = path.exists()
        db = sqlite3.connect(
            path, isolation_level=None, check_same_thread=False, factory=_FencedConnection
        )
        db.row_factory = sqlite3.Row
        db.execute("PRAGMA foreign_keys=ON")
        db.execute("PRAGMA journal_mode=WAL")
        db.execute("PRAGMA synchronous=NORMAL")
        db.execute("PRAGMA busy_timeout=10000")
        if not initialized:
            db.executescript(KB_DDL)
            db.execute("INSERT INTO agent_kb_meta VALUES(1,?,1,1,0)", (owner,))
            db.execute(
                "INSERT INTO agent_sessions(session_id,title,created_at,last_active_at) VALUES(?,?,?,?)",
                (SESSION, "committed state", NOW, NOW),
            )
            db.execute("INSERT INTO agent_turns VALUES(?,?,'running',?,NULL)", (RUN, SESSION, NOW))
        for path in root.iterdir():
            if path.name.startswith("agent_kb.sqlite3"):
                path.chmod(0o600)
        info = (root / "agent_kb.sqlite3").stat()
        return _Entry(db, os.open(root, os.O_RDONLY), (info.st_dev, info.st_ino), None)


@pytest.fixture
def canonical_env(tmp_path, request):
    pools = []

    def store_factory(*, capacity=32, path=tmp_path):
        pool = CanonicalConnectionPool(path, max_connections=capacity)
        pools.append(pool)
        return UserKBStore(path, pool=pool, clock=lambda: NOW)

    store = store_factory(capacity=getattr(request, "param", 32))
    journal = EventJournal(store, clock=lambda: NOW)
    writer = ReliableEventWriter(
        journal,
        OWNER,
        RUN,
        fence_epoch=1,
        lease_until=NOW + 60,
        event_batch="on",
        batch_seconds=0.001,
    )
    yield SimpleNamespace(
        store=store,
        pool=store.pool,
        journal=journal,
        writer=writer,
        path=tmp_path,
        store_factory=store_factory,
    )
    writer.close()
    assert not writer._timers
    for pool in pools:
        pool.close_all()
    assert not getattr(kb_module._checkout_state, "pools", {})
    assert not getattr(kb_module._checkout_state, "paths", {})


def start_contended_timer(env, monkeypatch, *, allow_attempt=None):
    allowed, running, entered, attempted = (threading.Event() for _ in range(4))
    native_timer, original = threading.Timer, env.journal.writer_transaction

    def timer_factory(interval, function):
        def gated():
            running.set()
            assert allowed.wait(2)
            function()

        return native_timer(interval, gated)

    @contextmanager
    def observe(*args, **kwargs):
        timer_thread = threading.current_thread() is not threading.main_thread()
        if timer_thread:
            entered.set()  # This callback already owns the writer lock.
            if allow_attempt is not None:
                assert allow_attempt.wait(2)
        try:
            with original(*args, **kwargs) as db:
                yield db
        finally:
            if timer_thread:
                attempted.set()  # Resource attempt returned while caller still holds it.

    monkeypatch.setattr(threading, "Timer", timer_factory)
    monkeypatch.setattr(env.journal, "writer_transaction", observe)
    env.writer.append("message.delta", dict(text=CANARY))
    timer = env.writer._timer
    assert running.wait(1)
    return allowed, entered, attempted, timer


@pytest.mark.parametrize(
    "action",
    [
        "append",
        "flush",
        "flush_before_paid_send",
        "send_paid",
        "emit_terminal",
        "close",
    ],
)
@pytest.mark.parametrize(
    "canonical_env,scope",
    [
        (32, "same_owner_read"),
        (32, "same_owner_tx"),
        (1, "other_owner_full"),
        (32, "cross_pool_read"),
        (32, "cross_pool_tx_commit"),
        (32, "cross_pool_tx_rollback"),
    ],
    indirect=["canonical_env"],
)
def test_v3_all_checkout_dependencies_reject_and_recover(canonical_env, monkeypatch, scope, action):
    env, calls = canonical_env, []
    env.writer.append_barrier("turn.started", dict(sessionId=SESSION))
    allow_attempt = threading.Event()
    allowed, entered, attempted, timer = start_contended_timer(
        env, monkeypatch, allow_attempt=allow_attempt
    )
    caller_store = env.store_factory() if scope.startswith("cross_pool") else env.store
    caller_owner = OTHER if scope == "other_owner_full" else OWNER
    transaction = "tx" in scope
    assert env.pool.acquire_timeout == 10
    try:
        with caller_store.connection(caller_owner) as db:
            assert db.execute("PRAGMA busy_timeout").fetchone()[0] == 10000
            if transaction:
                db.execute("BEGIN IMMEDIATE")
                db.execute("UPDATE agent_sessions SET title='caller uncommitted'")
            with caller_store.pool.acquire(caller_owner):
                # Nested raw checkout must retain both pool and file registrations.
                allowed.set()
                assert entered.wait(1)
                with pytest.raises(EventWriterError, match="^connection_scope_conflict$") as caught:
                    pool_action(env.writer, action, calls)
                assert CANARY not in "".join(traceback.format_exception(caught.value))
                assert calls == [] and not env.writer._failed and not env.writer._closed
                assert len(env.writer._pending) == 1
                assert db.in_transaction is transaction
                if scope != "cross_pool_read":
                    allow_attempt.set()  # Only after the refusal: prove it preceded writer-lock acquisition.
                    assert attempted.wait(1)  # Timer cannot acquire this occupied resource.
                    assert timer.is_alive() and not env.writer._failed
                    assert len(env.writer._pending) == 1
            if transaction:
                assert (
                    db.execute("SELECT title FROM agent_sessions").fetchone()[0]
                    == "caller uncommitted"
                )
                if scope == "cross_pool_tx_commit":
                    db.commit()
                else:
                    db.rollback()
    finally:
        allowed.set()
        allow_attempt.set()
    timer.join(2)
    assert not timer.is_alive() and not env.writer._failed
    assert env.writer.pending_count == 0
    stored = rows(env)
    assert [row["seq"] for row in stored] == [1, 2]
    assert json.loads(stored[1]["payload_json"])["text"] == CANARY
    with env.store.connection(OWNER) as db:
        expected_title = (
            "caller uncommitted" if scope == "cross_pool_tx_commit" else "committed state"
        )
        assert db.execute("SELECT title FROM agent_sessions").fetchone()[0] == expected_title
        assert db.execute("PRAGMA busy_timeout").fetchone()[0] == 10000
        assert db.execute("PRAGMA synchronous").fetchone()[0] == 1
    pool_action(env.writer, action, calls)
    env.writer.close()
    stored = rows(env)
    assert [row["seq"] for row in stored] == list(range(1, len(stored) + 1))
    assert len(stored) == (3 if action in {"append", "emit_terminal"} else 2)
    assert sum(row["event_type"] == "turn.completed" for row in stored) == int(
        action == "emit_terminal"
    )
    assert len(calls) == int(action == "send_paid")
    assert env.writer._timer is None and env.writer._timers == set()


@pytest.mark.parametrize("capacity", [1, 32])
def test_v3_same_pool_any_owner_contract_is_capacity_independent(canonical_env, capacity):
    env = canonical_env
    # An independent pool uses its own public capacity parameter; no scheduler mutation.
    store = env.store_factory(capacity=capacity)
    writer = ReliableEventWriter(
        EventJournal(store, clock=lambda: NOW),
        OWNER,
        RUN,
        fence_epoch=2,
        lease_until=NOW + 60,
    )
    try:
        with store.connection(OTHER):
            with pytest.raises(EventWriterError, match="^connection_scope_conflict$"):
                writer.flush_before_paid_send()
        assert writer.flush_before_paid_send().fence == 2
    finally:
        writer.close()
        # Old fence was intentionally replaced; close the old instance fail-closed
        # without leaving a cleanup error for the fixture.
        with pytest.raises(EventWriterError):
            env.writer.flush()


def test_v3_tls_nested_cross_pool_exception_cleanup_and_path_alias(canonical_env):
    env = canonical_env
    alias_dir = env.path / "alias-parent"
    alias_dir.mkdir()
    alias_store = env.store_factory(path=alias_dir / "..")
    path = kb_module.private_db_path(env.path, OWNER)
    assert kb_module.private_db_path(alias_store.data_dir, OWNER) == path == env.writer._db_path
    with pytest.raises(RuntimeError, match="caller abort"):
        with env.store.connection(OWNER):
            assert kb_module._checkout_state.pools[id(env.pool)] == 1
            assert kb_module._checkout_state.paths[path] == 1
            with alias_store.pool.acquire(OWNER):
                assert kb_module._checkout_state.pools[id(alias_store.pool)] == 1
                assert kb_module._checkout_state.paths[path] == 2
                with alias_store.connection(OWNER):
                    assert kb_module._checkout_state.pools[id(alias_store.pool)] == 2
                    assert kb_module._checkout_state.paths[path] == 3
                    with pytest.raises(EventWriterError, match="^connection_scope_conflict$"):
                        env.writer.flush()
                assert kb_module._checkout_state.paths[path] == 2
            assert kb_module._checkout_state.paths[path] == 1
            raise RuntimeError("caller abort")
    assert not getattr(kb_module._checkout_state, "pools", {})
    assert not getattr(kb_module._checkout_state, "paths", {})
    assert not kb_module.private_checkout_conflict(env.pool, path)
    assert env.writer.flush_before_paid_send().last_durable_seq == 0


def test_v3_tls_is_thread_local_and_cleans_exception_exit(canonical_env):
    from concurrent.futures import ThreadPoolExecutor

    env, entered, leave = canonical_env, threading.Barrier(3), threading.Event()

    def checkout(owner):
        path = kb_module.private_db_path(env.path, owner)
        try:
            with env.pool.acquire(owner), env.pool.acquire(owner):
                assert kb_module._checkout_state.pools[id(env.pool)] == 2
                assert kb_module._checkout_state.paths[path] == 2
                entered.wait(2)
                assert leave.wait(2)
                raise RuntimeError("thread scope exit")
        except RuntimeError:
            pass
        return not getattr(kb_module._checkout_state, "pools", {}) and not getattr(
            kb_module._checkout_state, "paths", {}
        )

    with ThreadPoolExecutor(max_workers=2) as threads:
        tasks = [threads.submit(checkout, owner) for owner in (OWNER, OTHER)]
        try:
            entered.wait(2)
            assert not kb_module.private_checkout_conflict(env.pool, env.writer._db_path)
            assert not getattr(kb_module._checkout_state, "pools", {})
        finally:
            leave.set()
        assert all(task.result(2) for task in tasks)


def test_v3_native_sqlite_lock_defers_timer_without_poison(canonical_env, monkeypatch):
    env = canonical_env
    allowed, entered, attempted, timer = start_contended_timer(env, monkeypatch)
    with closing(sqlite3.connect(env.writer._db_path, isolation_level=None)) as native, native:
        native.execute("PRAGMA busy_timeout=10000")
        native.execute("BEGIN IMMEDIATE")
        native.execute("UPDATE agent_sessions SET title='native caller'")
        allowed.set()
        assert entered.wait(1) and attempted.wait(1)
        assert env.writer.pending_count == 1
        assert not env.writer._failed and not env.writer._closed and timer.is_alive()
        assert env.writer._timers == {timer}
        assert env.writer.barrier_state() is None
        native.commit()
    timer.join(2)
    env.writer.close()
    assert not timer.is_alive() and env.writer._timers == set()
    assert [row["seq"] for row in rows(env)] == [1]
    with env.store.connection(OWNER) as db:
        assert db.execute("PRAGMA busy_timeout").fetchone()[0] == 10000
        assert db.execute("PRAGMA synchronous").fetchone()[0] == 1
        assert db.execute("SELECT title FROM agent_sessions").fetchone()[0] == "native caller"


@pytest.mark.parametrize("code", [sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED])
def test_v3_timer_retries_only_confirmed_busy_rollback(canonical_env, monkeypatch, code):
    env, confirmed, resume = canonical_env, threading.Event(), threading.Event()
    env.writer.append_barrier("turn.started", dict(sessionId=SESSION))
    original, rollback_check = env.journal._append_event, env.writer._rolled_back
    failed = False

    def busy_once(*args, **kwargs):
        nonlocal failed
        result = original(*args, **kwargs)
        if not failed:
            failed = True
            error = sqlite3.OperationalError(CANARY)
            error.sqlite_errorcode = code
            raise error
        return result

    def confirm(record):
        result = rollback_check(record)
        assert result
        confirmed.set()
        assert resume.wait(2)
        return result

    monkeypatch.setattr(env.journal, "_append_event", busy_once)
    monkeypatch.setattr(env.writer, "_rolled_back", confirm)
    env.writer.append("message.delta", dict(text="retryable batch"))
    timer = env.writer._timer
    try:
        assert confirmed.wait(1)
        assert not env.writer._failed and len(env.writer._pending) == 1
        with closing(sqlite3.connect(env.writer._db_path)) as db, db:
            assert db.execute("SELECT seq FROM agent_turn_events").fetchall() == [(1,)]
    finally:
        resume.set()
    timer.join(2)
    env.writer.close()
    assert not timer.is_alive() and env.writer._timers == set()
    assert [row["seq"] for row in rows(env)] == [1, 2]


def test_v3_scope_probe_never_takes_pool_condition(canonical_env):
    env, held, release = canonical_env, threading.Event(), threading.Event()
    timed_out = threading.Event()

    def hold_condition():
        with env.pool._condition:
            held.set()
            if not release.wait(5):
                timed_out.set()

    with env.store.connection(OWNER):
        thread = threading.Thread(target=hold_condition)
        thread.start()
        try:
            assert held.wait(1)
            with pytest.raises(EventWriterError, match="^connection_scope_conflict$"):
                env.writer.flush()
        finally:
            release.set()
    thread.join(1)
    assert not timed_out.is_set() and not thread.is_alive() and not env.writer._failed
    assert env.writer.flush_before_paid_send().last_durable_seq == 0


@pytest.mark.parametrize("code", [sqlite3.SQLITE_FULL, sqlite3.SQLITE_IOERR])
def test_v3_timer_real_storage_errors_still_fail_closed(canonical_env, monkeypatch, caplog, code):
    env = canonical_env
    ready, release = threading.Event(), threading.Event()
    env.writer.append_barrier("turn.started", dict(sessionId=SESSION))
    original = env.journal._append_event

    def fail(*args, **kwargs):
        original(*args, **kwargs)
        ready.set()
        assert release.wait(2)
        error = sqlite3.OperationalError(CANARY)
        error.sqlite_errorcode = code
        raise error

    monkeypatch.setattr(env.journal, "_append_event", fail)
    env.writer.append("message.delta", dict(text=CANARY))
    timer = env.writer._timer
    try:
        assert ready.wait(1)
    finally:
        release.set()
    timer.join(2)
    assert not timer.is_alive() and env.writer._failed and env.writer.pending_count == 0
    with pytest.raises(EventWriterError, match="^writer_failed$"):
        env.writer.send_paid(lambda ack: pytest.fail("must never send after storage failure"))
    assert [row["seq"] for row in rows(env)] == [1]
    assert CANARY not in caplog.text
    with env.store.connection(OWNER) as db:
        assert not db.in_transaction and db.execute("PRAGMA synchronous").fetchone()[0] == 1
        assert db.execute("PRAGMA busy_timeout").fetchone()[0] == 10000


@pytest.mark.parametrize("code", [sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_FULL])
@pytest.mark.parametrize("action", ["flush_before_paid_send", "send_paid", "emit_terminal"])
def test_v3_foreground_write_failure_never_uses_timer_retry(
    canonical_env, monkeypatch, code, action
):
    env, calls = canonical_env, []
    env.writer.batch_seconds = 60
    env.writer.append_barrier("turn.started", dict(sessionId=SESSION))
    env.writer.append("message.delta", dict(text=CANARY))
    original = env.journal._append_event

    def fail(*args, **kwargs):
        original(*args, **kwargs)
        error = sqlite3.OperationalError(CANARY)
        error.sqlite_errorcode = code
        raise error

    monkeypatch.setattr(env.journal, "_append_event", fail)
    with pytest.raises(EventWriterError, match="^storage_failed$") as caught:
        pool_action(env.writer, action, calls)
    assert calls == [] and env.writer._failed and env.writer.pending_count == 0
    assert [row["seq"] for row in rows(env)] == [1]
    assert CANARY not in "".join(traceback.format_exception(caught.value))
