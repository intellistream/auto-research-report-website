"""Real ASGI material/SSE rejection routes and CSRF; explicit storage/ledger doubles.

No guarded store replacement, model call or paid ledger is created. The shared
portable fixture owns the in-memory SQLite pin/source data only.
"""

import asyncio
from types import SimpleNamespace
from unittest.mock import Mock

import httpx
import test_card_answer_evidence as cards
from fastapi import FastAPI, Request

from research_workbench.agent_runtime import api, context_work
from research_workbench.agent_runtime.access import AgentAccess
from research_workbench.agent_runtime.sse import fail
from research_workbench.auth.security import csrf_token, fingerprint

body_source, runtime, offline = cards.body_source, cards.runtime, cards.offline


def test_public_permission_is_not_login_loss_at_http_and_sse_boundaries(runtime, monkeypatch):
    service, db = runtime.service, runtime.db
    db.executescript("""
        CREATE TABLE agent_session_materials(session_id TEXT,chip_id TEXT,file_id TEXT,chip_json TEXT,
          UNIQUE(session_id,chip_id));
        CREATE TABLE local_files(file_id TEXT,state TEXT,parse_version TEXT,deleted_at REAL);
    """)
    token, other = "a" * 43, "b" * 43
    denied = set()
    paid = Mock(side_effect=AssertionError("Paid work must not start"))

    def authorize(owner, epoch, *, auth_session_hash=None, **kwargs):
        expected = fingerprint(other if owner == "other-owner" else token)
        if auth_session_hash != expected:
            raise fail("unauthenticated")
        if owner in denied:
            raise fail("authz_stale")
        return dict(authz_version=1)

    service.ledger = SimpleNamespace(authorize=authorize, reserve_turn=paid)
    service.answer_generator = paid
    service.access = AgentAccess(service.ledger, None)
    service.session = lambda owner, identity: service.live_session(owner, identity)

    async def run(worker, owner, operation, *args, **kwargs):
        return operation(worker, *args)

    async def work(worker, state, operation, **kwargs):
        return operation(worker, state)

    service.requests = SimpleNamespace(run=run)
    monkeypatch.setattr(context_work, "context_work", work)
    monkeypatch.setattr(api, "AgentRuntimeService", lambda **kwargs: service)

    def member(request: Request):
        return dict(
            user_id="other-owner" if request.cookies.get("workbench_session") == other else "owner",
            authz_version=1,
        )

    app = FastAPI()
    app.include_router(api.build_agent_runtime_router(member_dependency=member))

    @app.get("/api/session")
    async def session(request: Request):
        service.access.authenticate(request, member(request))
        return dict(authenticated=True)

    async def load_state(owner, turn):
        if owner != "owner":
            raise fail("not_found")
        return runtime.state

    async def connect(state, **kwargs):
        service.verify_sources(state, state.source_ids)
        raise AssertionError("A disabled source must not open a stream")

    service.load_state = load_state
    service.streams = SimpleNamespace(connect=connect)
    pin = runtime.pin()
    chip = runtime.chip(pin)
    path = "/api/agent/sessions/session/materials"
    headers = {"origin": "https://offline.test", "x-csrf-token": csrf_token(token)}

    async def check():
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app),
            base_url="https://offline.test",
            cookies={"workbench_session": token},
        ) as client:
            # Public is on by default; no card is selected merely by pinning.
            assert runtime.settings["use_public_daily"] is True
            initial = await client.get(path)
            assert initial.status_code == 200, initial.text
            assert initial.json()["references"] == []
            body = dict(studyId="p1", add=[chip], remove=[])
            runtime.settings["use_public_daily"] = False
            disabled = await client.patch(path, json=body, headers=headers)
            assert (
                disabled.status_code == 403
                and disabled.json()["detail"]["code"] == "public_source_disabled"
            )
            assert (await client.get("/api/session")).json()["authenticated"] is True
            assert db.execute("SELECT count(*) FROM agent_session_materials").fetchone()[0] == 0
            rejected_turn = await client.post(
                "/api/agent/sessions/session/turns",
                json=dict(message="Use the selected card", references=[chip]),
                headers={**headers, "idempotency-key": "offline-denied-turn"},
            )
            assert rejected_turn.status_code == 403
            assert rejected_turn.json()["detail"]["code"] == "public_source_disabled"
            paid.assert_not_called()
            runtime.settings["use_public_daily"] = True  # Explicit test user choice.
            selected = await client.patch(path, json=body, headers=headers)
            assert (
                selected.status_code == 200
                and selected.json()["references"][0]["evidenceId"] == pin.id
            )
            item = cards.select(runtime, pin)
            cards.card_evidence.register(service, runtime.state, [item])
            runtime.settings["use_public_daily"] = False
            events = await client.get("/api/agent/turns/turn/events", headers=headers)
            assert (
                events.status_code == 403
                and events.json()["detail"]["code"] == "public_source_disabled"
            )
            assert (
                "SELECTED_BODY" not in events.text
                and "text/event-stream" not in events.headers["content-type"]
            )
            cancelled = await client.patch(
                path, json=dict(studyId="p1", add=[], remove=[chip["id"]]), headers=headers
            )
            assert cancelled.status_code == 200 and cancelled.json()["references"] == []
            assert runtime.settings["use_public_daily"] is False
            # CSRF/project rejection is 403/404; credentials remain valid.
            bad_csrf = await client.patch(
                path, json=body, headers={**headers, "x-csrf-token": "invalid"}
            )
            assert bad_csrf.status_code == 403 and bad_csrf.json()["detail"]["code"] == "forbidden"
            assert (await client.get("/api/session")).status_code == 200
            client.cookies.set("workbench_session", other)
            foreign = await client.get(path)
            assert foreign.status_code == 404
            client.cookies.clear()
            assert (await client.get(path)).status_code == 401
            client.cookies.set("workbench_session", token)
            denied.add("owner")
            assert (await client.get(path)).json()["detail"]["code"] == "authz_stale"
            paid.assert_not_called()

    asyncio.run(check())
