"""Offline storage-delay injection through the real HTTP and event journal paths."""

# ruff: noqa: F811 -- shared real storage fixture

import asyncio
import json
import threading
import time
from contextlib import contextmanager
from unittest.mock import patch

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
from research_workbench.agent_runtime import engine as engine_module
from research_workbench.agent_runtime.engine import AgentRuntimeService, SkillContext, SkillRuntime
from research_workbench.agent_runtime.session_service import SessionService


async def loop_samples(operation):
    samples, done = [], asyncio.Event()

    async def ticker():
        while not done.is_set():
            start = time.monotonic()
            await asyncio.sleep(0.005)
            samples.append(max(0, time.monotonic() - start - 0.005) * 1000)

    task = asyncio.create_task(ticker())
    await asyncio.sleep(0)
    try:
        result = await operation()
        await asyncio.sleep(0.01)
        return result, samples
    finally:
        done.set()
        await task


def p95(samples):
    return sorted(samples)[max(0, (95 * len(samples) + 99) // 100 - 1)]


def test_text_event_writes_do_not_stall_session_list_or_detail(env):
    row, _, _ = abandoned(env, lease_seconds=60)
    app, runtime = app_for(env)
    state = runtime.state(OWNER, row["turn_id"])
    assert not state.local_context_turn  # Exercise an ordinary text turn, without files.
    original_emit, original_list = AgentRuntimeService._emit_checked, SessionService.list
    original_sample = engine_module.stage_sample
    writes_by_mode = {False: [], True: []}
    # Keep the controlled blocking signal larger than shared-runner filesystem
    # startup noise. All latency, thread, sequence and revocation checks stay strict.
    event_delay = 0.2
    threaded = False
    threads = {False: set(), True: set()}

    def sample(key, started, **kwargs):
        if key == "event_write_ms":
            writes_by_mode[threaded].append((time.monotonic() - started) * 1000)
        original_sample(key, started, **kwargs)

    def slow_emit(self, *args):
        threads[threaded].add(threading.get_ident())
        time.sleep(event_delay)
        return original_emit(self, *args)

    def slow_list(self, *args):
        time.sleep(0.03)
        return original_list(self, *args)

    async def scenario():
        nonlocal threaded
        loop_thread = threading.get_ident()

        async def writes():
            timings = []
            for i in range(6):
                start = time.monotonic()
                payload = dict(messageId="m", text=f"part {i}")
                if threaded:
                    await runtime.emit(state, "message.delta", payload)
                else:
                    runtime._emit_checked(state, "message.delta", payload, (), None)
                    writes_by_mode[False].append((time.monotonic() - start) * 1000)
                timings.append((time.monotonic() - start) * 1000)
            return timings

        # Exercise the former synchronous branch using the identical stores/delay.
        before, before_lag = await loop_samples(writes)
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
        ) as client:

            async def request(i, submitted):
                path = (
                    "/api/agent/sessions"
                    if i % 2 == 0
                    else f"/api/agent/sessions/{row['session_id']}"
                )
                response = await client.get(path)
                assert response.status_code == 200, response.text
                return (time.monotonic() - submitted) * 1000

            async def mixed():
                submitted = time.monotonic()
                return await asyncio.gather(writes(), *(request(i, submitted) for i in range(8)))

            before_mixed, _ = await loop_samples(mixed)
            threaded = True
            after, after_lag = await loop_samples(mixed)
        list_times = after[1::2]
        detail_times = after[2::2]
        print(
            "UX_IO_METRICS "
            + json.dumps(
                dict(
                    injected_event_delay_ms=event_delay * 1000,
                    requests=8,
                    before_loop_p95_ms=p95(before_lag),
                    after_loop_p95_ms=p95(after_lag),
                    before_event_p95_ms=p95(before),
                    after_event_p95_ms=p95(after[0]),
                    before_event_write_p95_ms=p95(writes_by_mode[False]),
                    after_event_write_p95_ms=p95(writes_by_mode[True]),
                    session_list_before_p95_ms=p95(before_mixed[1::2]),
                    session_list_p95_ms=p95(list_times),
                    session_detail_p95_ms=p95(detail_times),
                )
            )
        )
        assert max(before_lag) >= 40
        assert threads[False] == {loop_thread} and loop_thread not in threads[True]
        assert max(after_lag) < 100
        assert p95(after_lag) < p95(before_lag) * 0.5
        assert p95(list_times) < 1000
        assert p95(list_times) < p95(before_mixed[1::2]) * 0.85
        with env.kb.connection(OWNER) as db:
            sequences = [
                r[0]
                for r in db.execute(
                    "SELECT seq FROM agent_turn_events WHERE turn_id=? ORDER BY seq",
                    (state.turn_id,),
                )
            ]
        assert sequences == list(range(1, 19))
        await runtime.aclose()

    with (
        patch.object(AgentRuntimeService, "_emit_checked", slow_emit),
        patch.object(SessionService, "list", slow_list),
        patch.object(engine_module, "stage_sample", sample),
    ):
        asyncio.run(scenario())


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
