"""Concurrency checks through the real HTTP and event journal paths."""

# ruff: noqa: F811 -- shared real storage fixture

import asyncio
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

from research_workbench.agent_runtime import AgentRuntimeError
from research_workbench.agent_runtime.engine import AgentRuntimeService, SkillContext, SkillRuntime
from research_workbench.agent_runtime.session_service import SessionService


def test_text_event_writes_do_not_stall_session_list_or_detail(env, monkeypatch):
    row, _, _ = abandoned(env, lease_seconds=60)
    app, runtime = app_for(env)
    state = runtime.state(OWNER, row["turn_id"])
    assert not state.local_context_turn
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
