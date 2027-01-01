"""Manifest creation, explicit confirmation and readback."""

from fastapi import Depends, Request
from pydantic import field_validator
from starlette.concurrency import run_in_threadpool

from ..agent_runtime.access import AgentAccess
from ..agent_runtime.api import strict_body
from ..project_evidence.api import EvidenceRoute, parameters
from ..project_evidence.resolver import EvidenceResolver
from ..research_contracts import (
    CreateMaterialManifest,
    Digest,
    MaterialManifestView,
    ResumeSkillRun,
)
from ..service_router import ServiceRouter
from .artifact_store import ArtifactStore
from .library_preview import PreviewRequest, preview_library
from .material_manifest import MaterialManifestStore
from .skill_charges import budget


class ConfirmManifest(ResumeSkillRun):
    expectedDigest: Digest
    confirmExplicit: bool

    @field_validator("confirmExplicit", mode="before")
    @classmethod
    def explicit(cls, value):
        if value is not True:
            raise ValueError("explicit confirmation required")
        return value


def build_material_manifest_router(
    *,
    access: AgentAccess,
    resolver: EvidenceResolver,
    member_dependency,
    packet_config=None,
) -> ServiceRouter[MaterialManifestStore]:
    service: MaterialManifestStore = ArtifactStore(access, resolver)
    service.packet_config = packet_config
    router = ServiceRouter(service, prefix="/api/agent", route_class=EvidenceRoute)

    @router.post("/sessions/{sessionId}/research-materials/preview", status_code=201)
    async def preview(sessionId: str, request: Request, member=Depends(member_dependency)):
        actor = await run_in_threadpool(
            service.authenticate,
            request,
            member,
            write=True,
            write_denial="viewer_read_only",
        )
        parameters(request, set())
        fields = set(PreviewRequest.model_fields)
        body = PreviewRequest.model_validate(
            await strict_body(request, fields, fields - {"judgmentRefs"})
        )
        preview = await run_in_threadpool(preview_library, service, actor, sessionId, body)
        estimate = await run_in_threadpool(budget, service, member, preview["estimatedMaxCalls"])
        if estimate:
            preview["budget"] = estimate
        return preview

    @router.post(
        "/sessions/{sessionId}/material-manifests",
        status_code=201,
        response_model=MaterialManifestView,
    )
    async def create(sessionId: str, request: Request, member=Depends(member_dependency)):
        actor = await run_in_threadpool(
            service.authenticate,
            request,
            member,
            write=True,
            write_denial="viewer_read_only",
        )
        parameters(request, set())
        raw = await strict_body(
            request,
            set(CreateMaterialManifest.model_fields),
            set(CreateMaterialManifest.model_fields) - {"judgmentRefs"},
        )
        body = CreateMaterialManifest.model_validate(raw)
        return await run_in_threadpool(service.create, actor, sessionId, body)

    @router.post(
        "/sessions/{sessionId}/material-manifests/{manifestId}/confirm",
        response_model=MaterialManifestView,
    )
    async def confirm(
        sessionId: str, manifestId: str, request: Request, member=Depends(member_dependency)
    ):
        actor = await run_in_threadpool(
            service.authenticate,
            request,
            member,
            write=True,
            write_denial="viewer_read_only",
        )
        parameters(request, set())
        fields = set(ConfirmManifest.model_fields)
        body = ConfirmManifest.model_validate(await strict_body(request, fields, fields))
        return await run_in_threadpool(
            service.confirm_for_session, actor, sessionId, manifestId, body
        )

    @router.get("/material-manifests/{manifestId}", response_model=MaterialManifestView)
    def get(manifestId: str, request: Request, member=Depends(member_dependency)):
        parameters(request, set())
        return service.get(request, member, manifestId)

    return router
