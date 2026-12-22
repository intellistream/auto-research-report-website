"""Anonymous timings using offline answers and the isolated SAGE protocol stub."""

import asyncio
import json
import logging
import math
import time
from uuid import uuid4

import httpx
import pytest
import test_agent_runtime_and_sse as harness
from fastapi import FastAPI, HTTPException
from test_agent_runtime_and_sse import ORIGIN, OWNER, PRIVATE, app_for, headers, reserve
from test_interactive_sage_wiring import isolated as isolated

from research_workbench.agent_runtime import build_agent_runtime_router
from research_workbench.agent_runtime import sse as sse_module
from research_workbench.agent_runtime.interactive import InteractiveRuntime
from research_workbench.agent_runtime.interactive_adapter import ExecutorConfig, InteractiveAdapter
from research_workbench.agent_runtime.sse import (
    LIFECYCLE_TIMINGS,
    LifecycleFormatter,
    StreamCoordinator,
    observe_lifecycle,
)
from research_workbench.auth.models import AuthConfig

env = harness.env


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_handshake_and_startup_timings_are_anonymous(env, request, monkeypatch, caplog, kind):
    if kind == "sage":
        request.getfixturevalue("isolated")
    caplog.set_level(logging.INFO, logger="research_workbench.agent_runtime.sse.lifecycle")

    async def member():
        # Include host authentication dependency time, before the route is entered.
        await asyncio.sleep(0.01)
        return env.members[OWNER]

    async def answer(**_):
        yield {"text": "private-answer-sentinel", "paragraphIndex": 0}
        yield {"text": "private-answer-tail", "paragraphIndex": 0}

    router = build_agent_runtime_router(
        member_dependency=member,
        control_store=env.control,
        kb_store=env.kb,
        research_store=env.research,
        clock=env.clock,
        auth_config=AuthConfig(ORIGIN),
        answer_generator=answer,
        heartbeat_seconds=0.03,
    )
    app = FastAPI()
    app.include_router(router)
    service = router.service
    load = service.load_state

    async def delayed_read(*args):
        await asyncio.sleep(0.01)
        return await load(*args)

    monkeypatch.setattr(service, "load_state", delayed_read)
    prepare = StreamCoordinator._prepare_connection

    def delayed_lease(self, *args):
        time.sleep(0.01)
        return prepare(self, *args)

    monkeypatch.setattr(StreamCoordinator, "_prepare_connection", delayed_lease)
    row = reserve(env)
    caplog.clear()

    async def scenario():
        runtime = None
        if kind == "sage":
            runtime = InteractiveRuntime(service, ExecutorConfig.from_env())
        state = await load(OWNER, row["turn_id"])
        await state.lock.acquire()
        connecting = asyncio.Event()
        connect = service.streams.connect

        async def mark_connection(*args, **kwargs):
            connecting.set()
            return await connect(*args, **kwargs)

        monkeypatch.setattr(service.streams, "connect", mark_connection)

        async def release():
            await connecting.wait()
            await asyncio.sleep(0.02)
            state.lock.release()

        unlock = asyncio.create_task(release())
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app),
                base_url=ORIGIN,
                headers=headers(env) | {"X-Request-ID": PRIVATE},
            ) as client:
                response = await client.post(f"/api/agent/turns/{row['turn_id']}/events")
                assert response.status_code == 200
                assert "event: message.delta" in response.text
                assert "event: turn.completed" in response.text
        finally:
            await unlock
            if runtime is not None:
                await runtime.aclose()
            await service.aclose()

    asyncio.run(scenario())
    records = [
        json.loads(record.getMessage().removeprefix("agent_lifecycle "))
        for record in caplog.records
        if record.name.endswith(".lifecycle")
    ]
    handshake = next(r for r in records if r["event"] == "stream_handshake_accepted")
    fields = set(LIFECYCLE_TIMINGS) - {"executor_ready_ms", "first_token_ms"}
    assert fields <= handshake.keys()
    assert handshake["auth_ms"] >= 10
    assert handshake["state_read_ms"] >= 10
    assert handshake["lock_wait_ms"] >= 10
    assert handshake["lease_tx_ms"] >= 10
    assert (
        sum(handshake[key] for key in fields - {"handshake_total_ms"})
        <= handshake["handshake_total_ms"] + 0.01
    )
    ready = [r for r in records if r["event"] == "executor_ready"]
    first = [r for r in records if r["event"] == "first_token"]
    assert len(ready) == len(first) == 1
    assert "executor_ready_ms" in ready[0] and "first_token_ms" in first[0]
    assert ready[0]["executor_kind"] == first[0]["executor_kind"] == kind
    assert first[0]["first_token_ms"] >= ready[0]["executor_ready_ms"]
    for record in records:
        for key in LIFECYCLE_TIMINGS:
            if key in record:
                assert type(record[key]) in (int, float)
                assert math.isfinite(record[key]) and record[key] >= 0
    for secret in (
        PRIVATE,
        OWNER,
        env.tokens[OWNER],
        headers(env)["X-CSRF-Token"],
        "private-answer-sentinel",
        "private-answer-tail",
        "Cookie",
        "Traceback",
    ):
        assert secret not in caplog.text


def test_production_formatter_filters_timing_values_and_unknown_metadata():
    data = dict(
        event="executor_ready",
        at="2026-12-14T00:00:00Z",
        request_id=str(uuid4()),
        executor_kind="sage",
        auth_ms=1.23456,
        state_read_ms=True,
        lock_wait_ms=-1,
        reconcile_ms=float("inf"),
        lease_tx_ms=float("nan"),
        handshake_total_ms="secret-token",
        executor_ready_ms=0,
        first_token_ms=7,
        username=PRIVATE,
        filename=PRIVATE,
        exception=PRIVATE,
    )
    record = logging.LogRecord(
        "test", logging.INFO, "", 0, "agent_lifecycle %s", (json.dumps(data),), None
    )
    result = LifecycleFormatter().format(record)
    safe = json.loads(result.removeprefix("agent_lifecycle "))
    assert safe == {
        "event": "executor_ready",
        "at": data["at"],
        "request_id": data["request_id"],
        "executor_kind": "sage",
        "auth_ms": 1.235,
        "executor_ready_ms": 0,
        "first_token_ms": 7,
    }
    assert PRIVATE not in result and "secret-token" not in result
    data["executor_kind"] = PRIVATE
    record.args = (json.dumps(data),)
    assert "executor_kind" not in LifecycleFormatter().format(record)


@pytest.mark.parametrize("point", ["payload", "encoding", "info"])
def test_observation_failures_cannot_escape(monkeypatch, point):
    def broken(*args, **kwargs):
        raise RuntimeError("observation failure")

    target, name = {
        "payload": (sse_module, "_lifecycle_payload"),
        "encoding": (sse_module, "json_line"),
        "info": (sse_module.LIFECYCLE_LOG, "info"),
    }[point]
    monkeypatch.setattr(target, name, broken)
    observe_lifecycle("executor_ready", at=0, timings={"executor_ready_ms": 1})
    if point != "info":
        record = logging.LogRecord(
            "test",
            logging.INFO,
            "",
            0,
            "agent_lifecycle %s",
            (json.dumps({"event": "executor_ready", "at": "2026-12-14T00:00:00Z"}),),
            None,
        )
        assert LifecycleFormatter().format(record) == "agent_lifecycle internal_error"


def test_observation_preserves_base_exception_cancellation(monkeypatch):
    failure = asyncio.CancelledError("cancel-observation")

    def cancelled(*args, **kwargs):
        raise failure

    monkeypatch.setattr(sse_module.LIFECYCLE_LOG, "info", cancelled)
    with pytest.raises(asyncio.CancelledError) as caught:
        observe_lifecycle("executor_ready", at=0)
    assert caught.value is failure


@pytest.mark.parametrize("kind", ["python", "sage"])
@pytest.mark.parametrize("point", ["info", "callback"])
@pytest.mark.parametrize("producer_error", [False, True])
def test_ready_observation_failure_preserves_producer_outcome(
    request, monkeypatch, kind, point, producer_error
):
    if kind == "sage":
        monkeypatch.delenv("PR3_REAL_PYTHON", raising=False)
        request.getfixturevalue("isolated")
    entered, delivered = [], []
    failure = LookupError("original producer outcome")

    def broken(*args, **kwargs):
        raise RuntimeError("observation failure")

    monkeypatch.setattr(sse_module.LIFECYCLE_LOG, "info", broken)

    def ready(elapsed_ms):
        if point == "callback":
            broken()
        observe_lifecycle("executor_ready", at=0, timings={"executor_ready_ms": elapsed_ms})

    async def native(send):
        entered.append(True)
        await send(b": ping\n\n")

    async def frames():
        entered.append(True)
        yield b": ping\n\n"

    async def send(frame):
        delivered.append(frame)
        if producer_error:
            raise failure

    async def scenario():
        adapter = InteractiveAdapter(
            ExecutorConfig.from_env() if kind == "sage" else ExecutorConfig()
        )
        task = adapter.run(
            native if kind == "python" else None,
            send,
            frames=frames() if kind == "sage" else None,
            on_ready=ready,
        )
        if producer_error:
            with pytest.raises(LookupError) as caught:
                await task
            assert caught.value is failure
        else:
            result = await task
            if kind == "python":
                assert result is None
            else:
                assert result.frames == 1 and result.build == "stub"

    asyncio.run(scenario())
    assert entered == [True] and delivered == [b": ping\n\n"]


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_ready_callback_preserves_cancellation(request, monkeypatch, kind):
    if kind == "sage":
        monkeypatch.delenv("PR3_REAL_PYTHON", raising=False)
        request.getfixturevalue("isolated")
    failure = asyncio.CancelledError("cancel-ready")
    entered = []

    def ready(_):
        raise failure

    async def native(send):
        entered.append(True)

    async def frames():
        entered.append(True)
        yield b": ping\n\n"

    async def send(frame):
        pass

    async def scenario():
        adapter = InteractiveAdapter(
            ExecutorConfig.from_env() if kind == "sage" else ExecutorConfig()
        )
        with pytest.raises(asyncio.CancelledError) as caught:
            await adapter.run(
                native if kind == "python" else None,
                send,
                frames=frames() if kind == "sage" else None,
                on_ready=ready,
            )
        assert caught.value is failure

    asyncio.run(scenario())
    assert not entered


@pytest.mark.parametrize("after_release", [True, False])
def test_disconnect_cancelled_during_lease_release_is_drained(env, monkeypatch, after_release):
    """A watcher can cancel the response while its iterator is closing."""

    async def scenario():
        service = harness.service(env)
        row = reserve(env)
        harness.terminal(env, row)
        state = service.state(OWNER, row["turn_id"])
        handle = await service.streams.connect(
            state, auth_session_hash=harness.fingerprint(env.tokens[OWNER])
        )
        entered, leave = asyncio.Event(), asyncio.Event()
        original = sse_module.stream_work

        async def stop_during_release(*args, **kwargs):
            value = await original(*args, **kwargs)
            if not entered.is_set() and (state.connection_id is None) == after_release:
                entered.set()
                await leave.wait()
            return value

        monkeypatch.setattr(sse_module, "stream_work", stop_during_release)
        disconnect = asyncio.create_task(
            service.streams.disconnect(state, handle.connection_id, handle.fence)
        )
        try:
            await asyncio.wait_for(entered.wait(), 2)
            disconnect.cancel()
            await asyncio.sleep(0)
            disconnect.cancel()
            leave.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(disconnect, 2)
            assert not state.connected.is_set() and state.connection_id is None
            assert not state.allow_new_side_effects and not state.lock.locked()
            assert not service.streams._lease_current(state, handle.connection_id, handle.fence)
            await service.streams.disconnect(state, handle.connection_id, handle.fence)
            assert not state.connected.is_set()
        finally:
            leave.set()
            await handle.aclose()
            await service.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("kind", ["python", "sage"])
@pytest.mark.parametrize("failed_event", [None, "stream_handshake_accepted"])
def test_asgi_logging_failure_cannot_strand_connection(
    env, request, monkeypatch, kind, failed_event
):
    if kind == "sage":
        monkeypatch.delenv("PR3_REAL_PYTHON", raising=False)
        request.getfixturevalue("isolated")
    entered, lock_states = [], []

    async def answer(**_):
        entered.append(True)
        yield {"text": "offline-answer", "paragraphIndex": 0}
        yield {"text": "-tail", "paragraphIndex": 0}

    app, service = app_for(env, answer_generator=answer)
    row = reserve(env)

    async def scenario():
        runtime = InteractiveRuntime(service, ExecutorConfig.from_env()) if kind == "sage" else None
        state = await service.load_state(OWNER, row["turn_id"])
        original = sse_module.LIFECYCLE_LOG.info

        def info(message, value):
            event = json.loads(value)["event"]
            if event in {"executor_ready", "first_token"}:
                lock_states.append(state.lock.locked())
            if failed_event is None or event == failed_event:
                raise RuntimeError("observation failure")
            return original(message, value)

        monkeypatch.setattr(sse_module.LIFECYCLE_LOG, "info", info)
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
            ) as client:
                response = await client.post(f"/api/agent/turns/{row['turn_id']}/events")
                assert response.status_code == 200
                assert (
                    "offline-answer" in response.text and "event: turn.completed" in response.text
                )
            assert not state.connected.is_set() and state.connection_id is None
            assert state.task.done() and state.task.exception() is None
        finally:
            if runtime is not None:
                await runtime.aclose()
            await service.aclose()

    asyncio.run(scenario())
    assert entered == [True] and lock_states == [False, False]


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_cancelled_lock_wait_emits_one_complete_handshake_and_recovers(
    env, request, monkeypatch, caplog, kind
):
    if kind == "sage":
        monkeypatch.delenv("PR3_REAL_PYTHON", raising=False)
        request.getfixturevalue("isolated")
    caplog.set_level(logging.INFO, logger=sse_module.LIFECYCLE_LOG.name)
    app, service = app_for(env, answer_generator=lambda **_: "offline-answer")
    row = reserve(env)

    async def scenario():
        runtime = InteractiveRuntime(service, ExecutorConfig.from_env()) if kind == "sage" else None
        state = await service.load_state(OWNER, row["turn_id"])
        await state.lock.acquire()
        connecting = asyncio.Event()
        connect = service.streams.connect

        async def marked(*args, **kwargs):
            connecting.set()
            return await connect(*args, **kwargs)

        monkeypatch.setattr(service.streams, "connect", marked)
        pending = None
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
            ) as client:
                caplog.clear()
                pending = asyncio.create_task(
                    client.post(f"/api/agent/turns/{row['turn_id']}/events")
                )
                await asyncio.wait_for(connecting.wait(), 5)
                await asyncio.sleep(0.02)
                pending.cancel("original-request-cancellation")
                with pytest.raises(asyncio.CancelledError) as caught:
                    await pending
                assert caught.value.args == ("original-request-cancellation",)
                records = [
                    json.loads(r.getMessage().removeprefix("agent_lifecycle "))
                    for r in caplog.records
                    if r.name == sse_module.LIFECYCLE_LOG.name
                ]
                assert len(records) == 1 and records[0]["status"] == "cancelled"
                record = records[0]
                assert (
                    set(LIFECYCLE_TIMINGS) - {"executor_ready_ms", "first_token_ms"}
                    <= record.keys()
                )
                assert record["lock_wait_ms"] > 0 and record["handshake_total_ms"] > 0
                assert record["reconcile_ms"] == record["lease_tx_ms"] == 0
                assert (
                    state.lock.locked()
                    and not state.connected.is_set()
                    and state.connection_id is None
                )
                state.lock.release()
                response = await client.post(f"/api/agent/turns/{row['turn_id']}/events")
                assert response.status_code == 200 and "event: turn.completed" in response.text
                assert not state.connected.is_set() and state.connection_id is None
        finally:
            if pending is not None and not pending.done():
                pending.cancel()
                await asyncio.gather(pending, return_exceptions=True)
            if state.lock.locked():
                state.lock.release()
            if runtime is not None:
                await runtime.aclose()
            await service.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("before_auth", [True, False])
def test_prevalidation_and_member_denial_have_distinct_auth_timings(env, caplog, before_auth):
    calls = []

    async def member():
        calls.append(True)
        await asyncio.sleep(0.01)
        raise HTTPException(401)

    router = build_agent_runtime_router(
        member_dependency=member,
        control_store=env.control,
        kb_store=env.kb,
        research_store=env.research,
        clock=env.clock,
    )
    app = FastAPI()
    app.include_router(router)
    row = reserve(env)
    caplog.set_level(logging.INFO, logger=sse_module.LIFECYCLE_LOG.name)
    caplog.clear()

    async def scenario():
        try:
            async with httpx.AsyncClient(
                transport=httpx.ASGITransport(app=app), base_url=ORIGIN, headers=headers(env)
            ) as client:
                suffix = "?token=private-query-sentinel" if before_auth else ""
                response = await client.post(f"/api/agent/turns/{row['turn_id']}/events" + suffix)
                assert response.status_code == (400 if before_auth else 401)
        finally:
            await router.service.aclose()

    asyncio.run(scenario())
    records = [
        json.loads(r.getMessage().removeprefix("agent_lifecycle "))
        for r in caplog.records
        if r.name == sse_module.LIFECYCLE_LOG.name
    ]
    assert len(records) == 1 and records[0]["status"] == "rejected"
    assert (records[0]["auth_ms"] == 0) if before_auth else (records[0]["auth_ms"] >= 10)
    assert calls == ([] if before_auth else [True])
    assert "private-query-sentinel" not in caplog.text
