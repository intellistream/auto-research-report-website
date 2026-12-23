"""Cookie-authenticated independent judgment and matrix endpoints."""

import re

from fastapi import Request, Response
from fastapi.exceptions import RequestValidationError
from pydantic import ValidationError
from starlette.concurrency import run_in_threadpool

from ..agent_runtime.access import AgentAccess
from ..agent_runtime.api import strict_body
from ..agent_runtime.reference_contract import uuid_id
from ..project_evidence.api import EvidenceRoute, parameters, project_dependency
from ..project_evidence.resolver import EvidenceResolver, fail
from ..research_contracts import CONDITION_FIELDS, WriteJudgment
from ..service_router import ServiceRouter
from .reader import JudgmentQuery
from .store import ProjectJudgmentsStore


def if_match(request, *, required):
    matches = request.headers.getlist("if-match")
    if not matches and not required:
        return None
    match = (
        re.fullmatch(r'(?:"([1-9][0-9]{0,9})"|([1-9][0-9]{0,9}))', matches[0])
        if len(matches) == 1
        else None
    )
    if match and int(match[1] or match[2]) <= 2_147_483_647:
        return int(match[1] or match[2])
    raise fail(409, "version_conflict")


async def write_body(request):
    raw = await strict_body(
        request,
        set(WriteJudgment.model_fields),
    )
    try:
        return WriteJudgment.model_validate(raw)
    except (ValidationError, RequestValidationError) as exc:
        from fastapi import HTTPException

        raise HTTPException(
            422,
            {
                "code": "judgment_validation",
                "errors": [
                    {"field": ".".join(map(str, e["loc"])), "code": e["type"], "message": e["msg"]}
                    for e in exc.errors()
                ],
            },
        ) from None


def build_project_judgments_router(
    *,
    access: AgentAccess,
    resolver: EvidenceResolver,
    member_dependency,
) -> ServiceRouter[ProjectJudgmentsStore]:
    service = ProjectJudgmentsStore(access, resolver)
    router = ServiceRouter(service, prefix="/api/agent/projects", route_class=EvidenceRoute)

    scoped = project_dependency(service, member_dependency)

    @router.get("/{projectId}/judgments")
    def list_judgments(request: Request, scope=scoped):
        return page(request, scope, matrix=False)

    @router.get("/{projectId}/mechanism-matrix")
    def matrix(request: Request, scope=scoped):
        return page(request, scope, matrix=True)

    def page(request, scope, *, matrix):
        filters = set(CONDITION_FIELDS) if matrix else {"lifecycle", "epistemicStatus"}
        params = parameters(
            request,
            {
                "cursor",
                "limit",
                "judgmentId",
                "mechanismKey",
                "includeHistory",
                *filters,
            },
        )
        limit = params.pop("limit", "50")
        cursor = params.pop("cursor", None)
        if not re.fullmatch(r"[1-9][0-9]{0,2}", limit) or int(limit) > 100:
            raise fail(422, "invalid_limit")
        if "judgmentId" in params:
            params["judgmentId"] = uuid_id(params["judgmentId"])
        for key in ("lifecycle", "epistemicStatus"):
            if key in params and params[key] not in (
                {"active", "superseded", "retracted"}
                if key == "lifecycle"
                else {"hypothesis", "supported_in_scope", "refuted", "inconclusive"}
            ):
                raise fail(422, "invalid_filter")
        history = params.pop("includeHistory", "false")
        if history not in {"true", "false"}:
            raise fail(422, "invalid_filter")
        conditions = None
        if matrix:
            if any(not value.strip() for value in params.values()):
                raise fail(422, "invalid_filter")
            conditions = tuple((key, params.pop(key)) for key in CONDITION_FIELDS if key in params)
        query = JudgmentQuery(**params, includeHistory=history == "true", conditions=conditions)
        return query.page(service, scope, cursor=cursor, limit=int(limit))

    @router.post("/{projectId}/judgments", status_code=201)
    async def create_judgment(request: Request, response: Response, scope=scoped):
        parameters(request, set())
        body = await write_body(request)
        card = await run_in_threadpool(service.save, scope, body)
        response.headers["ETag"] = f'"{card.revision}"'
        return card

    @router.patch("/{projectId}/judgments/{judgmentId}")
    async def revise_judgment(
        judgmentId: str,
        request: Request,
        response: Response,
        scope=scoped,
    ):
        parameters(request, set())
        body = await write_body(request)
        card = await run_in_threadpool(
            service.save,
            scope,
            body,
            judgmentId,
            if_match(request, required=True),
        )
        response.headers["ETag"] = f'"{card.revision}"'
        return card

    @router.delete("/{projectId}/judgments/{judgmentId}", status_code=204)
    def delete_judgment(judgmentId: str, request: Request, scope=scoped):
        parameters(request, set())
        service.remove(scope, judgmentId, if_match(request, required=False))
        return Response(status_code=204)

    return router
