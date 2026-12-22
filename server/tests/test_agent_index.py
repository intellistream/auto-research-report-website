"""Offline page equivalence and replay-gate regression tests."""

import asyncio
import json
import logging
import sqlite3
import threading
from contextlib import contextmanager
from uuid import uuid4

import httpx
import pytest
import test_agent_public_selection as selection
import test_agent_runtime_and_sse as harness
import test_phase2b_fault_matrix_e2e as matrix
from starlette.datastructures import QueryParams
from test_agent_runtime_and_sse import OTHER, OWNER, service
from test_interactive_sage_wiring import isolated as isolated

from research_workbench.agent_runtime import AgentRuntimeError
from research_workbench.agent_runtime.context_work import context_work
from research_workbench.agent_runtime.session_service import SessionService
from research_workbench.agent_runtime.sse import TurnRuntimeState
from research_workbench.agent_storage.cold_retention import archive_inactive_sessions
from research_workbench.agent_storage.read_fence import _FencedConnection
from research_workbench.logging import MetadataOnlyFormatter

env = harness.env


def test_session_index_count_and_ids_share_wal_snapshot(env, monkeypatch):
    from research_workbench.agent_storage import UserKBStore

    runtime = service(env)
    ids = [env.kb.create_session(OWNER, now=env.clock.now + i) for i in range(100)]
    writer = UserKBStore(env.kb.data_dir, clock=env.clock)
    inserted = []

    original = env.kb.read_snapshot

    @contextmanager
    def concurrent_snapshot(owner):
        with original(owner) as snapshot:
            if not inserted:
                # Establish the reader's WAL snapshot before the other handle
                # commits. Both the total and the returned rows must honor it.
                assert snapshot.execute("SELECT count(*) FROM agent_sessions").fetchone()[0] == 100
                inserted.append(writer.create_session(OWNER, now=env.clock.now + 100))
            yield snapshot

    try:
        with env.kb.connection(OWNER) as db:
            assert db.execute("PRAGMA journal_mode").fetchone()[0] == "wal"
            with monkeypatch.context() as patch:
                patch.setattr(env.kb, "read_snapshot", concurrent_snapshot)
                page = runtime.sessions.list(OWNER, QueryParams("limit=100"))
            assert not db.in_transaction
            assert db.execute("PRAGMA query_only").fetchone()[0] == 0
        assert len(inserted) == 1
        assert page["total"] == 100 and not page["hasMore"]
        assert [item["sessionId"] for item in page["sessions"]] == ids[::-1]
        latest = runtime.sessions.list(OWNER, QueryParams("limit=100"))
        assert latest["total"] == 101 and latest["hasMore"]
        assert latest["sessions"][0]["sessionId"] == inserted[0]
        tail = runtime.sessions.list(OWNER, QueryParams("offset=100"))
        assert [item["sessionId"] for item in tail["sessions"]] == ids[:1]
    finally:
        writer.pool.close_all()


def test_failed_session_snapshot_restores_pooled_connection(env):
    with env.kb.connection(OWNER) as db:
        with pytest.raises(sqlite3.OperationalError, match="readonly"):
            with env.kb.read_snapshot(OWNER) as reader:
                reader.execute("DELETE FROM agent_sessions WHERE 0")
        assert not db.in_transaction
        assert db.execute("PRAGMA query_only").fetchone()[0] == 0
        with env.kb.transaction(OWNER):
            with env.kb.read_snapshot(OWNER) as nested:
                assert nested.execute("PRAGMA query_only").fetchone()[0] == 1
            assert db.in_transaction
            db.execute("DELETE FROM agent_sessions WHERE 0")


@pytest.mark.parametrize("size", [28, 100])
def test_page_matches_individual_summaries(env, monkeypatch, size):
    runtime = service(env)
    study = env.studies[OWNER]
    old = env.clock() - 366 * 86400
    cold = env.kb.create_session(OWNER, study_id=study, now=old)
    env.kb.append_message(OWNER, cold, "old", role="user", now=old)
    archive_inactive_sessions(env.kb, OWNER, now=env.clock())
    foreign = env.kb.create_session(OTHER, title="foreign")
    ids = [cold] + [
        env.kb.create_session(OWNER, study_id=study if i < size - 4 else None, title="")
        for i in range(1, size)
    ]
    env.kb.append_message(OWNER, ids[1], "derive title", role="user")
    env.kb.upsert_kb_source(OWNER, "daily-parent", source_type="public_daily")
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE agent_sessions SET title='', title_origin='pending' WHERE session_id=?",
            (ids[1],),
        )
        db.execute("UPDATE agent_sessions SET title='private' WHERE session_id=?", (ids[2],))
        db.execute("INSERT INTO agent_source_refs VALUES('daily-parent','session',?)", (ids[2],))
        db.execute(
            "INSERT INTO kb_tombstones VALUES('public_daily','daily-parent',1,1,?)", (env.clock(),)
        )
    original = env.control.connection
    entries = 0

    def counted():
        nonlocal entries
        entries += 1
        return original()

    monkeypatch.setattr(env.control, "connection", counted)
    expected = {sid: runtime.sessions.summary(OWNER, sid) for sid in ids}
    before = entries
    entries = 0
    page = runtime.sessions.list(OWNER, QueryParams("limit=100"))
    # The number of control checkouts for a page must stay bounded even
    # as the number of sessions (and independent summary cost) grows.
    assert entries < before and entries <= 8
    assert page["total"] == size
    assert {r["sessionId"]: r for r in page["sessions"]} == expected
    assert foreign not in expected and expected[ids[2]]["title"] == ""
    assert expected[cold]["archivedAt"] and expected[cold]["messageCount"] == 1
    assert expected[ids[1]]["title"] == "derive title"


@pytest.mark.parametrize("change", ["member", "project", "deleted_project", "session", "tombstone"])
def test_page_fenced_during_read(env, monkeypatch, change):
    runtime = service(env)
    sid = env.kb.create_session(OWNER, study_id=env.studies[OWNER])
    checked = runtime.sessions._checked_page

    def race(*args):
        rows = checked(*args)
        if change == "member":
            with env.control.transaction() as db:
                db.execute("UPDATE wb_auth_members SET status='disabled' WHERE user_id=?", (OWNER,))
        elif change == "deleted_project":
            with env.control.transaction() as db:
                db.execute(
                    "INSERT INTO wb_research_tombstones VALUES('study',?,?,?,?, 'deleted')",
                    (env.studies[OWNER], OWNER, env.studies[OWNER], env.clock()),
                )
        elif change == "project":
            with env.control.transaction() as db:
                db.execute(
                    "UPDATE wb_research_studies SET owner_user_id=? WHERE id=?",
                    (OTHER, env.studies[OWNER]),
                )
        else:
            with env.kb.transaction(OWNER) as db:
                if change == "session":
                    db.execute(
                        "UPDATE agent_sessions SET deleted_at=? WHERE session_id=?",
                        (env.clock(), sid),
                    )
                else:
                    db.execute(
                        "INSERT INTO kb_tombstones VALUES('session',?,1,1,?)",
                        ("session:" + sid, env.clock()),
                    )
        return rows

    monkeypatch.setattr(runtime.sessions, "_checked_page", race)
    with pytest.raises(AgentRuntimeError):
        runtime.sessions.list(OWNER, QueryParams())


templates, worlds, sealed = matrix.templates, matrix.worlds, selection.sealed


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_selection_disconnect_during_slow_index(worlds, sealed, monkeypatch, request, caplog, kind):
    if kind == "sage":
        request.getfixturevalue("isolated")
    world, chip = selection.configured(worlds, sealed, monkeypatch)
    caplog.set_level(logging.INFO)
    entered = asyncio.Event()

    async def answer(**kwargs):
        assert kwargs["evidence"].data["selectedContent"]["items"]
        entered.set()
        await asyncio.Event().wait()

    world.runtime.answer_generator = answer
    turn = world.reserve("private prompt sentinel", references=[chip])
    size = 28 if kind == "python" else 100
    with world.kb.transaction(matrix.OWNER):
        for i in range(1, size):
            world.kb.create_session(
                matrix.OWNER, study_id=world.study["id"] if i < size - 4 else None
            )
    # Exercise a due touch once, then keep the normal production interval.
    with world.control.transaction() as db:
        db.execute(
            "UPDATE wb_auth_sessions SET last_seen_at=last_seen_at-180 WHERE user_id=?",
            (matrix.OWNER,),
        )
    original = SessionService.list

    started, release = threading.Event(), threading.Event()

    def slow(self, *args):
        started.set()
        assert release.wait(15), "a blocked session list stalled the other routes"
        return original(self, *args)

    monkeypatch.setattr(SessionService, "list", slow)

    async def exercise():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=world.app),
            base_url=matrix.ORIGIN,
            headers=world.headers(),
        ) as client:

            async def get(path):
                result = await client.get(path)
                assert result.status_code == 200

            async with asyncio.TaskGroup() as group:
                lists = [group.create_task(get("/api/agent/sessions?limit=100")) for _ in range(3)]
                try:
                    assert await asyncio.to_thread(started.wait, 10)
                    await asyncio.gather(get("/healthz"), get("/api/session"))
                    async with matrix.Browser(world, turn) as browser:
                        # The stream must be accepted while the index is still blocked.
                        assert not any(task.done() for task in lists)
                        release.set()
                        await asyncio.wait_for(entered.wait(), 15)
                        await browser.disconnect()
                finally:
                    release.set()

            world.clock.value += 16
            await get("/api/agent/turns/" + turn["turnId"])
            async with asyncio.timeout(5):
                while sum(r.msg == "agent_timing" for r in caplog.records) < 4:
                    await asyncio.sleep(0.01)

    world.client.portal.call(exercise)

    events = [
        json.loads(r.getMessage().removeprefix("agent_lifecycle "))
        for r in caplog.records
        if r.name.endswith(".lifecycle")
    ]
    names = [r["event"] for r in events]
    print(names)
    assert (
        names.index("stream_handshake_accepted")
        < names.index("executor_ready")
        < names.index("disconnect")
    )
    assert [r["executor_kind"] for r in events if r["event"] == "executor_ready"] == [kind]
    records = [r for r in caplog.records if r.msg == "agent_timing"]
    lines = [MetadataOnlyFormatter().format(r) for r in records]
    print(lines)
    assert len(records) == 4
    assert [r.kind for r in records].count("events") == 1
    assert any(r.touch_last_seen_ms > 0 for r in records)
    assert max(r.slot_wait_ms for r in records) > 0
    assert all(r.first_header_ms > 0 and r.auth_db_ms > 0 for r in records)
    assert all(r.list_ms > 0 and r.session_count == size for r in records if r.kind == "sessions")
    for secret in (
        matrix.OWNER,
        "private prompt sentinel",
        world.headers()["Cookie"],
        turn["turnId"],
    ):
        assert all(secret not in line for line in lines)


def test_no_loop_sql_on_session_and_turn_routes(env, monkeypatch):
    app, runtime = harness.app_for(env)
    original = sqlite3.connect
    counts = dict(connect=0, execute=0, close=0)

    def observe(key):
        try:
            asyncio.get_running_loop()
        except RuntimeError:
            return
        counts[key] += 1

    class Connection(_FencedConnection):
        def close(self):
            observe("close")
            super().close()

    def connect(*args, **kwargs):
        observe("connect")
        kwargs["factory"] = Connection
        db = original(*args, **kwargs)
        db.set_trace_callback(lambda _: observe("execute"))
        return db

    monkeypatch.setattr(sqlite3, "connect", connect)

    async def exercise():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url=harness.ORIGIN,
            headers=harness.headers(env),
        ) as client:
            created = await client.post("/api/agent/sessions", json={"reuseEmpty": True})
            assert created.status_code == 201
            sid = created.json()["sessionId"]
            assert (
                await client.post("/api/agent/sessions", json={"reuseEmpty": True})
            ).status_code == 200
            assert (await client.get("/api/agent/sessions")).status_code == 200
            turn = await client.post(
                f"/api/agent/sessions/{sid}/turns",
                json={"message": "offline"},
                headers={"Idempotency-Key": str(uuid4())},
            )
            assert turn.status_code == 201
            tid = turn.json()["turnId"]
            session = f"/api/agent/sessions/{sid}"
            result = f"/api/agent/turns/{tid}"
            for path in (
                "/api/agent/usage",
                "/api/agent/workspace",
                session,
                result,
                result + "/sources",
            ):
                reply = await client.get(path)
                assert reply.status_code == 200, (path, reply.text)
            assert (await client.patch(session, json={"title": "rename"})).status_code == 200
            assert (await client.post(result + "/cancel", json={})).status_code == 202
            assert (await client.delete(session)).status_code == 200
        print("hot routes", counts)
        assert counts == dict(connect=0, execute=0, close=0)
        await runtime.aclose()

    asyncio.run(exercise())


def test_timing_logger_failure_does_not_replace_cancellation(monkeypatch):
    from research_workbench import request_timing

    samples = []

    def broken(message, *, extra):
        samples.append(extra)
        raise RuntimeError("bad sink")

    monkeypatch.setattr(logging.getLogger(request_timing.__name__), "info", broken)

    async def cancelled(*_):
        raise asyncio.CancelledError

    with pytest.raises(asyncio.CancelledError):
        asyncio.run(request_timing.observe("events", cancelled, {}, None, None))
    assert len(samples) == 1 and samples[0]["first_header_ms"] is None


@pytest.mark.parametrize("index", [True, False])
def test_repeated_cancel_holds_slot_through_pool_close(env, index):
    runtime = service(env)
    entered = [threading.Event() for _ in range(3)]
    release = [threading.Event() for _ in range(2)]
    closing, allow_close, closed = threading.Event(), threading.Event(), threading.Event()

    def work(worker, state, i):
        if i == 0:
            pool = worker.kb_store.pool
            close = pool.close_all

            def gated_close():
                closing.set()
                try:
                    assert allow_close.wait(10)
                finally:
                    close()
                closed.set()

            pool.close_all = gated_close
        with worker.kb_store.connection(OWNER):
            entered[i].set()
            if i == 2:
                assert closed.is_set()
            else:
                assert release[i].wait(10)
                if i == 0 and index:
                    raise RuntimeError("cancelled worker failed")

    async def run():
        tasks = []

        def start(i):
            state = TurnRuntimeState(str(i), OWNER, "", 1)
            job = (
                runtime.requests.run(runtime, OWNER, work, state, i, lane="history")
                if index
                else context_work(runtime, state, work, i)
            )
            tasks.append(asyncio.create_task(job))

        try:
            for i in range(2):
                start(i)
                assert await asyncio.to_thread(entered[i].wait, 5)
            start(2)
            for reason in ("first", "second"):
                tasks[0].cancel(reason)
                await asyncio.sleep(0)
            await asyncio.sleep(0)
            assert not tasks[0].done()
            release[0].set()
            assert await asyncio.to_thread(closing.wait, 5)
            assert not entered[2].is_set()
            allow_close.set()
            with pytest.raises(asyncio.CancelledError, match="first"):
                await tasks[0]
            await asyncio.wait_for(tasks[2], 5)
            assert entered[2].is_set()
        finally:
            allow_close.set()
            for event in release:
                event.set()
            await asyncio.gather(*tasks, return_exceptions=True)
        # A fresh operation can acquire capacity again after both
        # cancellation and close. Avoid inspecting semaphore internals.
        start(2)
        await asyncio.wait_for(tasks[-1], 5)
        await runtime.aclose()

    asyncio.run(run())


@pytest.mark.parametrize("change", ["rename", "archive", "source", "policy", "unstable"])
def test_page_recomputes_changed_snapshot_once(env, monkeypatch, change):
    runtime = service(env)
    study = env.studies[OWNER]
    old = env.clock() - 366 * 86400
    sid = env.kb.create_session(OWNER, study_id=study, title="old", now=old)
    if change == "archive":
        env.kb.append_message(OWNER, sid, "old", role="user", now=old)
    if change in ("source", "policy"):
        env.kb.upsert_kb_source(OWNER, "daily-parent", source_type="public_daily")
        with env.kb.transaction(OWNER) as db:
            db.execute("INSERT INTO agent_source_refs VALUES('daily-parent','session',?)", (sid,))
    checked = runtime.sessions._checked_page
    calls = 0

    def race(*args):
        nonlocal calls
        calls += 1
        if change == "source" and calls == 2:
            with env.kb.transaction(OWNER) as db:
                db.execute("UPDATE kb_sources SET state='blocked' WHERE source_key='daily-parent'")
        result = checked(*args)
        if calls == 1 or (calls == 3 and change == "unstable"):
            if change == "archive":
                archive_inactive_sessions(env.kb, OWNER, now=env.clock())
            elif change != "source":
                with env.kb.transaction(OWNER) as db:
                    db.execute(
                        "UPDATE agent_sessions SET title=? WHERE session_id=?",
                        ("new" if calls == 1 else "again", sid),
                    )
                if change == "policy":
                    env.control.upsert_project_settings(OWNER, study, use_public_daily=False)
        return result

    monkeypatch.setattr(runtime.sessions, "_checked_page", race)
    if change == "unstable":
        with pytest.raises(AgentRuntimeError) as caught:
            runtime.sessions.list(OWNER, QueryParams())
        assert caught.value.code == "state_conflict"
    else:
        item = runtime.sessions.list(OWNER, QueryParams())["sessions"][0]
        if change == "archive":
            assert item["archivedAt"] and item["messageCount"] == 1
        else:
            assert item["title"] == ("new" if change == "rename" else "")
    assert calls == 4
