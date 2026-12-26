"""Concurrency checks through the real HTTP and event journal paths."""

# ruff: noqa: F811 -- shared real storage fixture

import asyncio
import sqlite3
import threading
from contextlib import contextmanager

import httpx
import pytest
from test_agent_runtime_and_sse import (
    ORIGIN,
    OWNER,
    app_for,
    env,  # noqa: F401
    headers,
    no_network,  # noqa: F401
    service,
)
from test_agent_ux_recovery import abandoned

from research_workbench.agent_runtime import (
    AgentRuntimeError,
    AgentRuntimeService,
    SkillContext,
    SkillRuntime,
)
from research_workbench.agent_runtime.ledger import AgentLedgerManager
from research_workbench.agent_runtime.request_work import Admission
from research_workbench.agent_runtime.session_service import SessionService


@pytest.mark.parametrize("mode", ["legacy", "unified"])
def test_text_turn_and_optional_memory_never_open_or_query_sql_on_event_loop(
    env, monkeypatch, mode
):
    from test_agent_memory_extraction import Extractor
    from test_agent_model_retrieval import stream_response
    from test_agent_runtime_and_sse import frames

    from research_workbench.agent_runtime.answer_llm import (
        AnswerLLMConfig,
        OpenAICompatibleAnswerLLMClient,
        build_answer_generator,
    )
    from research_workbench.agent_storage.read_fence import _FencedConnection
    from research_workbench.agent_storage.user_kb_store import UserKBConnectionPool

    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    connect = sqlite3.connect
    loop_sql, sent = [], []
    loop_thread = None

    class CountedConnection(_FencedConnection):
        def execute(self, *args, **kwargs):
            if threading.get_ident() == loop_thread:
                loop_sql.append("query")
            return super().execute(*args, **kwargs)

    def counted_connect(*args, **kwargs):
        if threading.get_ident() == loop_thread:
            loop_sql.append("connect")
        kwargs["factory"] = CountedConnection
        return connect(*args, **kwargs)

    def provider(_request):
        sent.append(1)
        return stream_response('{"paragraphs":[{"text":"ok","sources":[]}]}')

    monkeypatch.setattr(sqlite3, "connect", counted_connect)
    env.kb.pool.close_all()
    env.kb.pool = UserKBConnectionPool(env.kb.data_dir, revocation_dir=env.kb.revocation_dir)
    memory = Extractor()
    model = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="offline"), transport=httpx.MockTransport(provider)
    )
    app, runtime = app_for(
        env,
        memory_client=memory,
        answer_generator=build_answer_generator(model, allow_fallback=False),
    )

    async def scenario():
        nonlocal loop_thread
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
            ) as client:
                loop_thread = threading.get_ident()
                session = (await client.post("/api/agent/sessions", json={})).json()["sessionId"]
                turn = (
                    await client.post(
                        f"/api/agent/sessions/{session}/turns",
                        json={
                            "message": "我默认使用中文回答。",
                            "tool": "note_lookup",
                            "arguments": {},
                        },
                        headers={"Idempotency-Key": session},
                    )
                ).json()
                response = await client.get(turn["eventsUrl"])
                assert frames(response.content)[-1]["payload"]["status"] == "completed"
        finally:
            loop_thread = None
            await runtime.aclose()
            await model.aclose()

    asyncio.run(scenario())
    assert len(sent) == len(memory.requests) == 1
    assert not loop_sql


@pytest.mark.parametrize("operation", ["usage", "history", "sources", "rename"])
def test_slow_request_cannot_stall_workspace_or_return_after_logout(env, monkeypatch, operation):
    row, _, _ = abandoned(env, lease_seconds=60)
    app, runtime = app_for(env)
    turn = "/api/agent/turns/" + row["turn_id"]
    target, name, path = {
        "usage": (AgentLedgerManager, "get_dual_track_usage", "/api/agent/usage"),
        "history": (AgentRuntimeService, "turn_payload", turn),
        "sources": (AgentRuntimeService, "turn_payload", turn + "/sources"),
        "rename": (SessionService, "rename", "/api/agent/sessions/" + row["session_id"]),
    }[operation]
    original = getattr(target, name)
    entered, release = threading.Event(), threading.Event()

    def stalled(*args, **kwargs):
        entered.set()
        assert release.wait(10)
        return original(*args, **kwargs)

    monkeypatch.setattr(target, name, stalled)

    async def run():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
        ) as client:
            operation_request = (
                client.patch(path, json={"title": "must not be committed"})
                if operation == "rename"
                else client.get(path)
            )
            task = asyncio.create_task(operation_request)
            try:
                assert await asyncio.to_thread(entered.wait, 5)
                response = await asyncio.wait_for(client.get("/api/agent/workspace"), 5)
                assert response.status_code == 200 and not task.done()
                with env.control.transaction() as db:
                    db.execute("UPDATE wb_auth_sessions SET revoked_at=1")
            finally:
                release.set()
                result = await task
                await runtime.aclose()
            assert result.status_code == 401
            with env.kb.connection(OWNER) as db:
                assert not db.execute(
                    "SELECT 1 FROM agent_sessions WHERE title=?", ("must not be committed",)
                ).fetchone()

    asyncio.run(run())


def test_queue_limits_and_cancellation_leave_capacity_for_other_owners():
    async def run():
        gate = Admission(2, 1, limit=3, owner_limit=2)

        async def request(owner):
            async with gate.acquire(owner):
                return owner

        async with gate.acquire("first"):
            queued = asyncio.create_task(request("first"))
            await asyncio.sleep(0)
            with pytest.raises(AgentRuntimeError) as full:
                await request("first")
            assert full.value.status_code == 429
            assert await asyncio.wait_for(request("second"), 1) == "second"
            queued.cancel()
            with pytest.raises(asyncio.CancelledError):
                await queued
            gate.wait = 0.01
            with pytest.raises(AgentRuntimeError) as slow:
                await request("first")
            assert slow.value.status_code == 429
        assert await request("first") == "first"
        with pytest.raises(TimeoutError, match="database"):
            async with gate.acquire("second"):
                raise TimeoutError("database")
        # Bound long-lived per-owner bookkeeping as well as worker count.
        assert not gate.owners and not gate.count

    asyncio.run(run())


def test_text_event_writes_do_not_stall_session_list_or_detail(env, monkeypatch):
    row, _, _ = abandoned(env, lease_seconds=60)
    app, runtime = app_for(env)
    state = runtime.state(OWNER, row["turn_id"])
    original = AgentRuntimeService._emit_checked

    async def scenario():
        loop = asyncio.get_running_loop()
        started, release = asyncio.Event(), threading.Event()

        def blocked_emit(self, *args):
            loop.call_soon_threadsafe(started.set)
            assert release.wait(15), "session reads stalled behind the write"
            return original(self, *args)

        monkeypatch.setattr(AgentRuntimeService, "_emit_checked", blocked_emit)
        write = asyncio.create_task(
            runtime.emit(state, "message.delta", {"messageId": "m", "text": "part"})
        )
        try:
            # Both actual HTTP reads must finish before we let the writer proceed.
            # Timeouts only prevent a deadlocked test from hanging the suite.
            await asyncio.wait_for(started.wait(), timeout=10)
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
            ) as client:
                for path in ("/api/agent/sessions", f"/api/agent/sessions/{row['session_id']}"):
                    response = await client.get(path)
                    assert response.status_code == 200, response.text
            assert not write.done()
        finally:
            release.set()
            try:
                await write
            finally:
                await runtime.aclose()

    asyncio.run(scenario())
    with env.kb.connection(OWNER) as db:
        events = db.execute(
            "SELECT seq FROM agent_turn_events WHERE turn_id=? ORDER BY seq", (state.turn_id,)
        )
        assert next(events)[0] == 1


def test_revocation_during_offloaded_list_still_denies_response(env, monkeypatch):
    row, _, _ = abandoned(env, lease_seconds=60)
    app, runtime = app_for(env)
    original = SessionService.list

    def revoke(self, *args):
        result = original(self, *args)
        with self.runtime.control_store.transaction() as db:
            db.execute("UPDATE wb_auth_sessions SET revoked_at=1")
        return result

    monkeypatch.setattr(SessionService, "list", revoke)

    async def scenario():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
        ) as client:
            assert (await client.get("/api/agent/sessions")).status_code == 401
        await runtime.aclose()

    asyncio.run(scenario())


def test_event_revocation_is_checked_inside_worker(env, monkeypatch):
    row, _, _ = abandoned(env, lease_seconds=60)
    runtime = service(env)
    state = runtime.state(OWNER, row["turn_id"])
    with env.control.transaction() as db:
        db.execute(
            "UPDATE wb_auth_members SET authz_version=authz_version+1 WHERE user_id=?", (OWNER,)
        )
    with pytest.raises(AgentRuntimeError):
        asyncio.run(
            runtime.emit(state, "message.delta", dict(messageId="m", text="must not escape"))
        )
    with env.kb.connection(OWNER) as db:
        assert db.execute("SELECT count(*) FROM agent_turn_events").fetchone()[0] == 0
    asyncio.run(runtime.aclose())


def test_cancelled_tree_build_drains_thread_and_returns_cache_lease(env, monkeypatch):
    row, _, _ = abandoned(env, lease_seconds=60)
    runtime = service(env)
    entered, released, closed = threading.Event(), threading.Event(), threading.Event()

    @contextmanager
    def lease(self, context):
        entered.set()
        assert released.wait(2)
        try:
            yield object()
        finally:
            closed.set()

    monkeypatch.setattr(SkillRuntime, "_tree_lease", lease)

    async def scenario():
        state = runtime.state(OWNER, row["turn_id"])
        task = asyncio.create_task(
            runtime.skills._private_decision_search(SkillContext(runtime.skills, state), "KV cache")
        )
        assert await asyncio.to_thread(entered.wait, 2)
        task.cancel()
        released.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert closed.is_set()
        await runtime.aclose()

    asyncio.run(scenario())
