"""Independent cookie-authenticated project evidence REST router."""

import re

from fastapi import Depends, HTTPException, Request, Response
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from fastapi.routing import APIRoute
from pydantic import ValidationError

from ..agent_runtime.access import AgentAccess
from ..agent_runtime.api import strict_body
from ..agent_runtime.reference_contract import uuid_id
from ..agent_runtime.sse import AgentRuntimeError
from ..archive_backup import RECOVERY_GENERATION_BLOCK
from ..research.errors import ResearchError
from ..service_router import ServiceRouter
from .access import ProjectScope, ProjectStore
from .resolver import EvidenceResolver, fail
from .store import AddEvidence, ProjectEvidenceStore


class EvidenceRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def protected(request):
            try:
                config = getattr(request.app.state, "workbench_config", None)
                if (
                    request.method not in {"GET", "HEAD"}
                    and config is not None
                    and (
                        config.maintenance or (config.data_dir / RECOVERY_GENERATION_BLOCK).exists()
                    )
                ):
                    raise fail(503, "storage_unavailable")
                response = await handler(request)
            except (ValidationError, RequestValidationError):
                error = fail(422, "invalid_request")
                response = JSONResponse({"detail": error.detail}, status_code=422)
            except ResearchError:
                error = fail(404, "not_found")
                response = JSONResponse({"detail": error.detail}, status_code=404)
            except (HTTPException, AgentRuntimeError) as error:
                status = (
                    422
                    if isinstance(error, AgentRuntimeError) and error.status_code == 400
                    else error.status_code
                )
                response = JSONResponse({"detail": error.detail}, status_code=status)
                if status in {429, 503} and request.method == "GET":
                    response.headers["Retry-After"] = "1"
            response.headers.update(
                {"Cache-Control": "no-store", "Vary": "Cookie", "X-Content-Type-Options": "nosniff"}
            )
            return response

        return protected


def parameters(request, allowed):
    params = dict(request.query_params)
    if (
        set(params) - allowed
        or any(len(request.query_params.getlist(key)) != 1 for key in params)
        or any(len(value) > 1024 for value in params.values())
    ):
        raise fail(422, "invalid_request")
    return params


def project_dependency(service: ProjectStore, member_dependency):
    # FastAPI dispatches this synchronous dependency to a worker, including
    # for body readers. Authenticate before parsing and recheck in the store.
    def project_scope(
        projectId: str, request: Request, member=Depends(member_dependency)
    ) -> ProjectScope:
        write = request.method not in {"GET", "HEAD"}
        actor = service.authenticate(
            request,
            member,
            write=write,
            write_denial="viewer_read_only" if write else "forbidden",
        )
        return service.open_project(actor, projectId, write=write)

    return Depends(project_scope)


def build_project_evidence_router(
    *,
    access: AgentAccess,
    resolver: EvidenceResolver,
    member_dependency,
) -> ServiceRouter[ProjectEvidenceStore]:
    service = ProjectEvidenceStore(access, resolver)
    router = ServiceRouter(service, prefix="/api/agent/projects", route_class=EvidenceRoute)

    scoped = project_dependency(service, member_dependency)

    @router.get("/{projectId}/evidence")
    def list_evidence(request: Request, scope=scoped):
        params = parameters(request, {"cursor", "limit", "kind", "arxivId", "prKey", "evidenceIds"})
        wanted = ()
        if "evidenceIds" in params:
            identities = params.pop("evidenceIds").split(",")
            if len(identities) > 24:
                raise fail(422, "invalid_filter")
            wanted = tuple(sorted({uuid_id(key) for key in identities}))
        raw_limit = params.pop("limit", "50")
        if not re.fullmatch(r"[1-9][0-9]{0,2}", raw_limit) or int(raw_limit) > 100:
            raise fail(422, "invalid_limit")
        if "kind" in params and params["kind"] not in {
            "local_file",
            "daily",
            "topic",
            "arxiv",
            "report_excerpt",
        }:
            raise fail(422, "invalid_kind")
        return service.list(scope, limit=int(raw_limit), wanted=wanted, **params)

    @router.post("/{projectId}/evidence", status_code=201)
    async def add_evidence(request: Request, scope=scoped):
        parameters(request, set())
        raw = await strict_body(
            request, set(AddEvidence.model_fields), {"sourceKey", "pinnedRevision", "locator"}
        )
        body = AddEvidence.model_validate(raw)
        # All SQLite/filesystem resolution happens off the event loop.
        from starlette.concurrency import run_in_threadpool

        return await run_in_threadpool(service.add, scope, body)

    @router.delete("/{projectId}/evidence/{evidenceId}", status_code=204)
    def remove_evidence(evidenceId: str, request: Request, scope=scoped):
        parameters(request, set())
        matches = request.headers.getlist("if-match")
        revision = None
        if len(matches) == 1:
            match = re.fullmatch(r'"?([1-9][0-9]{0,9})"?', matches[0])
            if match and matches[0].count('"') in {0, 2}:
                revision = int(match[1])
        service.remove(scope, evidenceId, revision)
        return Response(status_code=204)

    return router
