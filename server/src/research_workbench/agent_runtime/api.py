"""Opt-in router factory; this module does not install routes or start services.

Isolated tests still use real v4 sessions: call control_store.create_v4_session,
then send the returned token as workbench_session (or __Host-workbench_session).
There is no header authentication bypass. A composing auth dependency may place
its already verified session fingerprint in request.state.auth_session_hash.
"""

from __future__ import annotations

import asyncio
import json
from functools import lru_cache
from time import monotonic, time
from uuid import uuid4

from fastapi import Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import TypeAdapter, ValidationError

from ..auth.security import cookie, csrf_token, fingerprint, read_binding
from ..request_timing import measure, observe, record
from ..service_router import ServiceRouter
from . import http_contracts as wire
from .engine import AgentRuntimeService
from .ledger import member_field, validate_idempotency_key
from .session_creation import SessionScope
from .session_service import turns_query
from .skill_contract import requested_skill
from .source_graph import DEFAULT_SETTINGS
from .sse import (
    ERROR_STATUS,
    SSE_HEADERS,
    AgentRuntimeError,
    CancellableSSEResponse,
    fail,
    json_line,
    observe_lifecycle,
)

_FORBIDDEN_QUERY = frozenset(
    {"token", "csrf", "csrf_token", "session", "access_token", "api_key", "authorization"}
)
_HTTP_HEADERS = {
    key: value
    for key, value in SSE_HEADERS.items()
    if key not in {"Content-Type", "X-Accel-Buffering"}
}


class AgentRoute(APIRoute):
    async def handle(self, scope, receive, send):
        if self.path.endswith("/{turn_id}/events"):
            return await observe("events", super().handle, scope, receive, send)
        if self.path.endswith(("/sessions", "/workspace")) and scope["method"] == "GET":
            return await observe("sessions", super().handle, scope, receive, send)
        return await super().handle(scope, receive, send)

    def get_route_handler(self):
        handler = super().get_route_handler()

        async def protected(request):
            handshake = self.path == "/api/agent/turns/{turn_id}/events"
            began = monotonic()
            code = "internal_error"
            response = None
            cancelled = False
            if handshake:
                request.state.agent_observation_id = str(uuid4())
                request.state.agent_handshake_began = began
                request.state.agent_handshake_timings = dict(
                    auth_ms=0, state_read_ms=0, lock_wait_ms=0, reconcile_ms=0, lease_tx_ms=0
                )
            try:
                try:
                    if any(key.lower() in _FORBIDDEN_QUERY for key in request.query_params):
                        raise fail("invalid_request")
                    response = await handler(request)
                except AgentRuntimeError as exc:
                    code = exc.code
                    response = JSONResponse({"detail": exc.detail}, status_code=exc.status_code)
                except HTTPException as exc:
                    code = {
                        400: "invalid_request",
                        401: "unauthenticated",
                        403: "forbidden",
                        404: "not_found",
                    }.get(exc.status_code, "internal_error")
                    if isinstance(exc.detail, dict) and exc.detail.get("code") in ERROR_STATUS:
                        code = exc.detail["code"]
                    safe = fail(code)
                    response = JSONResponse({"detail": safe.detail}, status_code=safe.status_code)
                except Exception:
                    safe = fail("internal_error")
                    response = JSONResponse({"detail": safe.detail}, status_code=500)
                if response.status_code == 429:
                    response.headers.setdefault("Retry-After", "1")
                for key, value in _HTTP_HEADERS.items():
                    response.headers.setdefault(key, value)
                return response
            except asyncio.CancelledError:
                cancelled = True
                raise
            finally:
                if handshake:
                    try:
                        elapsed_ms = (monotonic() - began) * 1000
                        timings = request.state.agent_handshake_timings
                        auth_began = getattr(request.state, "agent_auth_began", None)
                        if auth_began is not None and not getattr(
                            request.state, "agent_auth_finished", False
                        ):
                            timings["auth_ms"] = (monotonic() - auth_began) * 1000
                        timings["handshake_total_ms"] = elapsed_ms
                        rejected = response is None or response.status_code >= 400
                        observe_lifecycle(
                            "stream_handshake_rejected"
                            if rejected
                            else "stream_handshake_accepted",
                            at=time(),
                            request_id=request.state.agent_observation_id,
                            # Set only after load_state verifies ownership.
                            turn_id=getattr(request.state, "agent_observed_turn", None),
                            reason=(getattr(request.state, "agent_handshake_reason", None) or code)
                            if rejected and not cancelled
                            else None,
                            status="cancelled"
                            if cancelled
                            else "rejected"
                            if rejected
                            else "accepted",
                            duration_ms=elapsed_ms,
                            timings=timings,
                        )
                    except Exception:
                        pass  # Neither a response nor cancellation may be replaced by logging.

        return protected


def _unique_object(pairs):
    value = {}
    for key, item in pairs:
        if key in value:
            raise ValueError("duplicate key")
        value[key] = item
    return value


def _reject_constant(_):
    raise ValueError("invalid constant")


async def strict_body(request, allowed, required=(), *, optional=False):
    types = request.headers.getlist("content-type")
    is_json = len(types) == 1 and types[0].split(";", 1)[0].strip().lower() == "application/json"
    if not is_json and not optional:
        raise fail("invalid_request")
    data = bytearray()
    try:
        async with asyncio.timeout(10):
            async for chunk in request.stream():
                if len(data) + len(chunk) > 128 * 1024:
                    raise AgentRuntimeError(413, "invalid_request")
                data.extend(chunk)
        if not data and optional and not types:
            return {}
        if not is_json:
            raise fail("invalid_request")
        value = json.loads(
            data.decode("utf-8"), object_pairs_hook=_unique_object, parse_constant=_reject_constant
        )
        # Also rejects overflow floats (1e999) and unpaired Unicode surrogates.
        json_line(value)
    except (ValueError, UnicodeError, RecursionError, TimeoutError):
        raise fail("invalid_request") from None
    if isinstance(allowed, wire.JsonInput):
        try:
            return allowed.adapter.validate_python(value)
        except ValidationError:
            raise fail("invalid_request") from None
    if type(value) is not dict or set(value) - set(allowed) or set(required) - set(value):
        raise fail("invalid_request")
    return value


@lru_cache(maxsize=16)
def _adapter(model):
    return TypeAdapter(model)


def _response(request, value, status):
    # Private queries must encode in the worker. A raw Response bypasses
    # FastAPI validation, so enforce the declared wire projection here.
    model = request.scope["route"].response_model
    if model is None:
        return JSONResponse(value, status_code=status)
    adapter = _adapter(model)
    data = adapter.dump_json(adapter.validate_python(value))
    return Response(data, status_code=status, media_type="application/json")


def text_field(value, *, maximum=32000, minimum=1):
    if not isinstance(value, str) or not minimum <= len(value.strip()) <= maximum:
        raise fail("invalid_request")
    return value.strip()


def build_agent_runtime_router(
    *, member_dependency, **service_options
) -> ServiceRouter[AgentRuntimeService]:
    service = AgentRuntimeService(**service_options)
    router = ServiceRouter(service, prefix="/api/agent", route_class=AgentRoute)
    authenticate = service.access.authenticate
    control_store, clock = service.control_store, service.clock

    def detached_request(request):
        # Authentication publishes only opaque status fields back on the loop.
        scope = dict(request.scope)
        scope["state"] = dict(scope.get("state", {}))
        return Request(scope)

    async def authenticate_async(request, member, *, stream=False, session_id=None, write=False):
        detached = detached_request(request)

        def check(worker):
            result = authenticate(detached, member, stream=stream, write=write)
            if session_id is not None:
                worker.session(result[0], session_id)
                authenticate(detached, member, write=True)
            return result

        try:
            # Authentication, stream connection and cancellation must still
            # progress while all ordinary read slots are occupied.
            return await service.requests.run(
                service, member_field(member, "user_id"), check, lane="control"
            )
        finally:
            for name in (
                "agent_authz_version",
                "agent_auth_session_hash",
                "agent_handshake_reason",
            ):
                if hasattr(detached.state, name):
                    setattr(request.state, name, getattr(detached.state, name))

    async def private_query(
        request, member, read, *, verify=None, lane="query", status=200, bind_login=False
    ):
        """DB reads, final access checks and serialization share one worker lease."""
        detached = detached_request(request)

        def project(worker):
            owner, _, _ = authenticate(detached, member)
            result = read(worker, owner, detached)
            authenticate(detached, member)
            if verify is not None:
                verify(worker, owner, result)
            response = _response(detached, result, status)
            if bind_login:
                # Correlate speculative reads with the confirmed login.
                # Never accepted as a credential or CSRF token.
                for name in ("__Host-workbench_session", "workbench_session"):
                    token = cookie(detached, name)
                    if token and fingerprint(token) == detached.state.agent_auth_session_hash:
                        response.headers["X-Workspace-Binding"] = read_binding(csrf_token(token))
                        break
            return response

        return await service.requests.run(
            service, member_field(member, "user_id"), project, lane=lane
        )

    @router.post(
        "/sessions",
        status_code=201,
        operation_id="createSession",
        response_model=wire.AgentSession,
        openapi_extra=wire.CREATE.openapi,
        responses={200: {"model": wire.AgentSession, "description": "Reused empty session"}},
    )
    async def create_session(request: Request, member=Depends(member_dependency)):
        owner, epoch, session_hash = await authenticate_async(request, member, write=True)
        body = await strict_body(request, wire.CREATE)
        return await service.requests.run(
            service,
            owner,
            insert_session,
            owner,
            epoch,
            session_hash,
            body,
            detached_request(request),
            lane="write",
        )

    def insert_session(service, owner, epoch, session_hash, body, request):
        title = text_field(body.get("title", ""), maximum=200, minimum=0)
        scope = SessionScope(body.get("studyId"), session_hash)
        mode, consent = body.get("memoryMode", "confirm_first"), body.get("consentVersion")
        if mode == "auto_commit_with_undo":
            if consent is None or not consent.strip():
                raise fail("invalid_request")
        elif consent is not None:
            raise fail("invalid_request")
        draft = body.get("draftId")
        session_id, reused = scope.create(service, owner, epoch, title, mode, consent, draft)
        payload = service.sessions.mutation_result(owner, session_id, epoch, session_hash)
        if draft and (
            payload["studyId"] != scope.study_id
            or payload["archivedAt"] is not None
            or payload.get("messageCount", 0)
        ):
            raise fail("state_conflict")
        return _response(request, payload, 200 if reused else 201)

    @router.get("/workspace", operation_id="getWorkspace", response_model=wire.WorkspacePage)
    @router.post(
        "/workspace",
        operation_id="queryWorkspace",
        response_model=wire.WorkspacePage,
        openapi_extra=wire.QUERY.openapi,
    )
    async def workspace(request: Request, member=Depends(member_dependency)):
        from .workspace_index import workspace_index

        # Keep search terms, position tokens and selected IDs out of access logs.
        if request.query_params:
            raise fail("invalid_request")
        params = await strict_body(request, wire.QUERY) if request.method == "POST" else {}

        def read(worker, owner, detached):
            with measure("list_ms"):
                result = workspace_index(worker, owner, params)
            record("session_count", len(result["sessions"]))
            return result

        return await private_query(request, member, read, bind_login=True)

    @router.get(
        "/sessions",
        operation_id="listSessions",
        response_model=wire.AgentSessionListPage,
        openapi_extra=wire.SESSION_PARAMS,
    )
    async def sessions(request: Request, member=Depends(member_dependency)):
        def read(worker, owner, detached):
            with measure("list_ms"):
                result = worker.sessions.list(owner, detached.query_params)
            record("session_count", len(result["sessions"]))
            return result

        return await private_query(request, member, read)

    async def session_write(request, member, session_id):
        if request.query_params:
            raise fail("invalid_request")
        return await authenticate_async(request, member, session_id=session_id)

    @router.patch(
        "/sessions/{session_id}",
        operation_id="renameSession",
        response_model=wire.AgentSession,
        openapi_extra=wire.RENAME.openapi,
    )
    async def rename_session(session_id: str, request: Request, member=Depends(member_dependency)):
        owner, epoch, session_hash = await session_write(request, member, session_id)
        body = await strict_body(request, wire.RENAME)
        return await service.requests.run(
            service,
            owner,
            lambda worker: worker.sessions.rename(
                owner, session_id, body["title"], epoch, session_hash
            ),
            lane="write",
        )

    async def mutate(owner, reason, operation):
        if hasattr(service, "interactive"):
            return await service.interactive.mutate(owner, reason, operation)
        return await operation()

    @router.patch(
        "/sessions/{session_id}/project",
        operation_id="moveSession",
        response_model=wire.AgentSession,
        openapi_extra=wire.MOVE.openapi,
    )
    async def move_session(session_id: str, request: Request, member=Depends(member_dependency)):
        owner, epoch, session_hash = await session_write(request, member, session_id)
        body = await strict_body(request, wire.MOVE)
        expected = (
            {"expected_study_id": body["expectedStudyId"]} if "expectedStudyId" in body else {}
        )

        def move(worker):
            return worker.sessions.move(
                owner, session_id, body["studyId"], epoch, session_hash, **expected
            )

        return await mutate(
            owner, "move_session", lambda: service.requests.run(service, owner, move, lane="write")
        )

    @router.delete(
        "/sessions/{session_id}", operation_id="deleteSession", response_model=wire.SessionDeleted
    )
    async def delete_session(session_id: str, request: Request, member=Depends(member_dependency)):
        owner, epoch, session_hash = await session_write(request, member, session_id)
        await strict_body(request, set(), optional=True)
        return await mutate(
            owner,
            "delete_session",
            lambda: service.sessions.delete(owner, session_id, epoch, session_hash),
        )

    @router.get("/sessions/{session_id}")
    async def session_detail(session_id: str, request: Request, member=Depends(member_dependency)):
        from ..local_files.catalog import composer_files
        from .answer_policy import pending_session_usage

        first_page = "turns_cursor" not in request.query_params

        def read(worker, owner, detached):
            # private_query authenticates again before verify, which performs
            # the one complete live-source recheck for the projected page.
            result, _ = worker.history_candidate(
                owner, session_id, **turns_query(detached.query_params)
            )
            return result

        def verify(worker, owner, result):
            worker.revalidate_session_detail(owner, result)
            # Historical identities carry owner, turn, message and content
            # digests. Keep their transitive closure inside the authority.
            for message in result["messages"]:
                message["sourceRefs"] = [
                    key for key in message["sourceRefs"] if not key.startswith("history:")
                ]
            if first_page:
                # Resolve the initial page's grants on live handles, not an archive.
                with worker.kb_store.read_snapshot(owner) as db, control_store.connection() as ctl:
                    result["composerFiles"] = composer_files(db, ctl, owner, session_id)
                    # A session-wide admission snapshot, independent of the visible turn page.
                    result["usageBlocked"] = (
                        worker.answer_generator is not None
                        and pending_session_usage(ctl, owner, session_id)
                    )

        return await private_query(
            request, member, read, verify=verify, lane="history", bind_login=first_page
        )

    @router.post("/turns", status_code=201)
    async def start_conversation(request: Request, member=Depends(member_dependency)):
        return await submit_turn(None, request, member)

    @router.get("/sessions/{session_id}/materials")
    @router.patch("/sessions/{session_id}/materials")
    async def materials(session_id: str, request: Request, member=Depends(member_dependency)):
        from .context_work import context_work
        from .session_materials import session_materials
        from .sse import TurnRuntimeState

        if request.query_params:
            raise fail("invalid_request")
        write = request.method == "PATCH"
        owner, epoch, _ = await authenticate_async(request, member, write=write)
        fields = {"add", "remove", "studyId"}
        body = await strict_body(request, fields, fields) if write else None
        detached = detached_request(request)
        state = TurnRuntimeState("materials", owner, session_id, epoch)

        def access(worker, snapshot):
            authenticate(detached, member, write=write)
            result = session_materials(worker, snapshot, body)
            authenticate(detached, member, write=write)
            return result

        return JSONResponse(await context_work(service, state, access, content=False))

    @router.post("/sessions/{session_id}/turns", status_code=201)
    async def create_turn(session_id: str, request: Request, member=Depends(member_dependency)):
        return await submit_turn(session_id, request, member)

    @router.post("/turn-receipt")
    async def first_turn_receipt(request: Request, member=Depends(member_dependency)):
        return await submit_turn(None, request, member, receipt_only=True)

    @router.post("/sessions/{session_id}/turn-receipt")
    async def turn_receipt(session_id: str, request: Request, member=Depends(member_dependency)):
        return await submit_turn(session_id, request, member, receipt_only=True)

    @router.post(
        "/turn-receipt/void",
        operation_id="voidFirstTurnSubmission",
        response_model=wire.TurnVoidDecision,
    )
    async def void_first_turn(request: Request, member=Depends(member_dependency)):
        return await submit_turn(None, request, member, void_only=True)

    @router.post(
        "/sessions/{session_id}/turn-receipt/void",
        operation_id="voidTurnSubmission",
        response_model=wire.TurnVoidDecision,
    )
    async def void_turn(session_id: str, request: Request, member=Depends(member_dependency)):
        return await submit_turn(session_id, request, member, void_only=True)

    async def submit_turn(session_id, request, member, *, receipt_only=False, void_only=False):
        owner, epoch, login = await authenticate_async(
            request, member, session_id=session_id, write=session_id is None
        )
        if request.query_params:
            raise fail("invalid_request")
        keys = request.headers.getlist("idempotency-key")
        if len(keys) != 1:
            raise fail("invalid_request")
        key = validate_idempotency_key(keys[0])
        # Legacy clients can still request a lookup. No header can turn the
        # dedicated receipt route into a submission.
        legacy = request.headers.getlist("x-turn-receipt-only")
        if legacy and legacy != ["1"]:
            raise fail("invalid_request")
        receipt_only = receipt_only or bool(legacy)
        fields = {"message", "tool", "arguments", "references", "excludedFileIds"}
        if session_id is None or void_only:
            fields.add("studyId")
        body = await strict_body(request, fields, {"message"})
        first = None
        expected_study = None
        if void_only and session_id is not None:
            if "studyId" not in body:
                raise fail("invalid_request")
            expected_study = body.pop("studyId")
            if expected_study is not None:
                text_field(expected_study, maximum=200)
        if session_id is None:
            study = body.pop("studyId", None)
            if study is not None:
                text_field(study, maximum=200)
            # Attachments and selection chips require existing session grants.
            if body.get("references", []) != [] or body.get("excludedFileIds", []) != []:
                raise fail("invalid_request")
            body.pop("excludedFileIds", None)
            first = SessionScope(study, login)
        text_field(body["message"])
        if len(body["message"]) > 32000:
            raise fail("invalid_request")
        # Validate without rewriting the original question sent to the model.
        if "arguments" in body and "tool" not in body:
            raise fail("invalid_request")
        if "tool" in body:
            service.skills.registry.resolve(body["tool"], body.get("arguments", {}))
        local = isinstance(body.get("references"), list) and any(
            isinstance(chip, dict) and chip.get("kind") == "local_file"
            for chip in body["references"]
        )
        check_budget = getattr(service.answer_generator, "check_budget", None)
        if local and check_budget is not None:
            check_budget(body["message"])
        from .context_work import context_work
        from .skill_contract import SkillContext
        from .sse import TurnRuntimeState

        detached = detached_request(request)
        pending = TurnRuntimeState("pending", owner, session_id, epoch)

        def reserve_local(worker, snapshot):
            if local or hasattr(service, "interactive"):
                authenticate(detached, member, write=True)
            from .answer_policy import ordinary_request, pending_session_usage

            automatic = ordinary_request(body)
            normalized = dict(body)
            if automatic and session_id is not None and "references" not in body:
                from .session_materials import session_materials

                # Freeze the conversation's pointers at admission. Never replay a
                # retrieved hit, a failed attempt or an old assistant message.
                saved = session_materials(worker, snapshot)["references"]
                if saved:
                    omitted = body.get("excludedFileIds", [])
                    if type(omitted) is not list:
                        raise fail("invalid_request")
                    saved = [c for c in saved if not c.get("fileId") or c["fileId"] not in omitted]
                    if any(c.get("unavailable") for c in saved):
                        raise fail("version_conflict")
                    normalized["references"] = saved
                    normalized["selectionOrigin"] = "inherited"
            if "references" in normalized:
                normalized["references"] = worker.references.resolve(
                    owner,
                    normalized["references"],
                    current_files=automatic,
                    context=SkillContext(worker.skills, snapshot),
                )
                if (
                    not local
                    and check_budget is not None
                    and any(c["kind"] == "local_file" for c in normalized["references"])
                ):
                    check_budget(body["message"])
            if normalized.get("tool") in {"decompose_report", "report_section_reader"}:
                worker.skills.reference_arguments(
                    normalized["tool"],
                    normalized.get("arguments", {}),
                    normalized.get("references", []),
                )
            if "excludedFileIds" in normalized:
                from ..local_files.retrieval import validate_exclusions

                normalized["excludedFileIds"] = validate_exclusions(
                    worker,
                    owner,
                    session_id,
                    normalized["excludedFileIds"],
                    normalized.get("references", []),
                )
            try:
                versions = worker.references.snapshot_arguments(
                    owner, normalized.get("tool"), normalized.get("arguments", {})
                )
            except AgentRuntimeError:
                versions = None
            if normalized.get("tool") in {"research_query", "research_query_draft"}:
                arguments = normalized.get("arguments", {})
                for project_key in ("projectId", "studyId"):
                    if project_key in arguments and arguments[project_key] is not None:
                        if not isinstance(arguments[project_key], str):
                            raise fail("invalid_request")
                        worker.project_settings(owner, arguments[project_key])
            if not local and not hasattr(service, "interactive"):
                authenticate(detached, member, write=True)
            if void_only:

                def validate_scope():
                    # Recheck live sources under the same writer as the fence;
                    # do not allow changed material versions to authorize unlock.
                    if "references" in normalized:
                        resolved = worker.references.resolve(
                            owner,
                            normalized["references"],
                            current_files=automatic,
                            context=SkillContext(worker.skills, snapshot),
                        )
                        if resolved != normalized["references"]:
                            raise fail("version_conflict")
                    if (
                        versions is not None
                        and worker.references.snapshot_arguments(
                            owner, normalized.get("tool"), normalized.get("arguments", {})
                        )
                        != versions
                    ):
                        raise fail("version_conflict")
                    if authenticate(detached, member, write=True) != (owner, epoch, login):
                        raise fail("authz_stale")

                return worker.ledger.void_turn(
                    owner,
                    session_id,
                    normalized,
                    key,
                    epoch,
                    login=login,
                    first=first,
                    validate_scope=validate_scope,
                    expected_study_id=expected_study,
                ), None
            guard_usage = automatic and not first and worker.answer_generator is not None

            def check_new_turn(db):
                if pending_session_usage(db, owner, session_id):
                    raise fail("usage_pending")

            # Refuse a stale page before reservation. Recheck under the
            # control writer lock if a paid call appears after this read.
            paused = False
            if guard_usage and not receipt_only:
                with worker.control_store.connection() as db:
                    paused = pending_session_usage(db, owner, session_id)
            if receipt_only or paused:
                row = worker.ledger.turn_receipt(
                    owner,
                    session_id,
                    normalized,
                    key,
                    epoch,
                    first=first,
                    missing="usage_pending" if paused else "receipt_not_found",
                )
                status = worker.turn_payload(owner, row["turn_id"])
                authenticate(detached, member, write=True)
                session = None
                if first:
                    session = worker.sessions.mutation_result(
                        owner, row["session_id"], epoch, login
                    )
                    authenticate(detached, member, write=True)
                    if session["studyId"] != first.study_id or session["archivedAt"] is not None:
                        raise fail("state_conflict")
                worker.revalidate_receipt(owner, status, normalized, epoch, first=first)
                if authenticate(detached, member, write=True) != (owner, epoch, login):
                    raise fail("authz_stale")
                return dict(
                    row, state=status["state"], settlementState=status["settlementState"]
                ), session
            row = worker.ledger.reserve_turn(
                owner,
                session_id,
                normalized,
                idempotency_key=key,
                authz_version=epoch,
                report_argument_versions=versions,
                check_new_turn=check_new_turn if guard_usage else None,
                first=first,
            )
            # Quota states (reserved, settled, released) are not conversation
            # states. A late retry can arrive even after the answer finished.
            if row["created"]:
                row = dict(row, state="prepared", settlementState="pending")
            else:
                status = worker.turn_payload(owner, row["turn_id"])
                row = dict(row, state=status["state"], settlementState=status["settlementState"])
            if first:
                payload = worker.sessions.mutation_result(owner, row["session_id"], epoch, login)
                if payload["studyId"] != first.study_id or payload["archivedAt"] is not None:
                    raise fail("state_conflict")
                return row, payload
            return row, None

        row, session = await context_work(service, pending, reserve_local)
        if void_only:
            return row
        turn = dict(
            turnId=row["turn_id"],
            sessionId=row["session_id"],
            state=row["state"],
            settlementState=row["settlementState"],
            eventsUrl=f"/api/agent/turns/{row['turn_id']}/events",
            reservationId=row["turn_id"],
            requestedSkill=requested_skill(body),
        )
        return dict(session=session, turn=turn) if first else turn

    async def turn_response(request, member, turn_id, status=200, *, receipt=False):
        def read(worker, owner, detached):
            if detached.query_params:
                raise fail("invalid_request")
            return worker.turn_payload(owner, turn_id)

        def verify(worker, owner, result):
            worker.revalidate_turn_payload(owner, result)
            if receipt:
                from .charge_receipt import charge_receipt

                projection = charge_receipt(worker.control_store, owner, result)
                result.clear()
                result.update(projection)

        return await private_query(
            request,
            member,
            read,
            verify=verify,
            lane="history" if request.method == "GET" else "control",
            status=status,
        )

    @router.get("/turns/{turn_id}")
    async def turn_status(turn_id: str, request: Request, member=Depends(member_dependency)):
        return await turn_response(request, member, turn_id)

    @router.get("/turns/{turn_id}/charge-receipt", response_model=wire.ChargeReceipt)
    async def turn_charge_receipt(
        turn_id: str, request: Request, member=Depends(member_dependency)
    ):
        return await turn_response(request, member, turn_id, receipt=True)

    @router.get("/turns/{turn_id}/sources")
    async def retrieval_sources(turn_id: str, request: Request, member=Depends(member_dependency)):
        from .retrieval_history import turn_sources

        def read(worker, owner, detached):
            if detached.query_params:
                raise fail("invalid_request")
            return turn_sources(worker, owner, turn_id)

        return await private_query(request, member, read, lane="history")

    async def begin_member_auth(request: Request):
        request.state.agent_auth_began = monotonic()

    async def stream_member(_=Depends(begin_member_auth), member=Depends(member_dependency)):
        return member

    @router.get("/turns/{turn_id}/events")
    @router.post("/turns/{turn_id}/events")
    async def events(turn_id: str, request: Request, member=Depends(stream_member)):
        timings = request.state.agent_handshake_timings
        try:
            owner, _, session_hash = await authenticate_async(request, member, stream=True)
        finally:
            timings["auth_ms"] = (monotonic() - request.state.agent_auth_began) * 1000
            request.state.agent_auth_finished = True
        if request.method == "POST":
            await strict_body(request, set(), optional=True)
        began = monotonic()
        try:
            state = await service.load_state(owner, turn_id)
        finally:
            timings["state_read_ms"] = (monotonic() - began) * 1000
        request.state.agent_observed_turn = state.turn_id
        headers = request.headers.getlist("last-event-id")
        if len(headers) > 1:
            raise fail("stream_resume_unavailable")
        handle = await service.streams.connect(
            state,
            auth_session_hash=session_hash,
            last_event_id=headers[0] if headers else None,
            timings=timings,
        )
        return CancellableSSEResponse(service.streams, state, handle)

    @router.post("/turns/{turn_id}/cancel")
    async def cancel(turn_id: str, request: Request, member=Depends(member_dependency)):
        owner, _, _ = await authenticate_async(request, member)
        if request.query_params:
            raise fail("invalid_request")
        await service.load_state(owner, turn_id)
        await strict_body(request, set(), optional=True)
        detached = detached_request(request)
        changed = await service.cancel_turn(
            turn_id, authorize=lambda: authenticate(detached, member, write=True)
        )
        return await turn_response(request, member, turn_id, 202 if changed else 200)

    @router.get("/usage")
    async def usage(request: Request, member=Depends(member_dependency)):
        return await private_query(
            request,
            member,
            lambda worker, *_: worker.ledger.get_dual_track_usage(
                member, research_store=worker.research_store
            ),
        )

    @router.get(
        "/projects/{study_id}/settings",
        operation_id="getProjectSettings",
        response_model=wire.ProjectKnowledgeSettings,
    )
    async def settings(study_id: str, request: Request, member=Depends(member_dependency)):
        return await private_query(
            request, member, lambda worker, owner, _: worker.project_settings(owner, study_id)
        )

    @router.patch(
        "/projects/{study_id}/settings",
        operation_id="updateProjectSettings",
        response_model=wire.ProjectKnowledgeSettings,
        openapi_extra=wire.PATCH.openapi,
    )
    async def update_settings(study_id: str, request: Request, member=Depends(member_dependency)):
        owner, epoch, session_hash = await authenticate_async(request, member, write=True)
        await service.requests.run(
            service, owner, lambda worker: worker.project_settings(owner, study_id)
        )
        body = await strict_body(request, wire.PATCH)
        if not body:
            raise fail("invalid_request")
        return await mutate(
            owner,
            "settings",
            lambda: service.requests.run(
                service,
                owner,
                save_settings,
                owner,
                epoch,
                session_hash,
                study_id,
                body,
                lane="write",
            ),
        )

    def save_settings(service, owner, epoch, session_hash, study_id, body):
        with control_store.transaction() as control:
            service.ledger.authorize(
                owner, epoch, write=True, auth_session_hash=session_hash, db=control
            )
            current = service.project_settings(owner, study_id)
            settings = current | body
            control.execute(
                "INSERT INTO wb_project_settings(study_id,owner_user_id,use_reports,use_notes,use_global_memory,use_public_daily,updated_at) VALUES(?,?,?,?,?,?,?) ON CONFLICT(study_id) DO UPDATE SET use_reports=excluded.use_reports,use_notes=excluded.use_notes,use_global_memory=excluded.use_global_memory,use_public_daily=excluded.use_public_daily,updated_at=excluded.updated_at",
                (study_id, owner, *(int(settings[key]) for key in DEFAULT_SETTINGS), clock()),
            )
            if "use_global_memory" in body:
                control.execute(
                    "INSERT INTO wb_runtime_meta(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                    ("memory_choice:v2:" + study_id, str(int(body["use_global_memory"]))),
                )
            return settings

    return router
