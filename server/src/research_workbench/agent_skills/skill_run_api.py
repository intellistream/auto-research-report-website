"""Off-loop skill-run API with durable SSE polling (persist before delivery)."""

import asyncio
import re
from typing import Literal

from fastapi import BackgroundTasks, Depends, HTTPException, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel

from ..agent_runtime.access import AgentAccess
from ..agent_runtime.api import strict_body
from ..agent_runtime.sse import AgentRuntimeError
from ..project_evidence.api import EvidenceRoute, parameters
from ..project_evidence.resolver import EvidenceResolver, fail
from ..research_contracts import (
    CancelSkillRun,
    CreateSkillRun,
    ResearchTurnInput,
    ResumeSkillRun,
    SkillArtifact,
    SkillRunView,
)
from ..scheduling import native_capacity
from ..service_router import ServiceRouter
from . import paper_dossier, slide_export
from . import research_turns as turns
from .artifact_store import ArtifactStore
from .material_manifest_api import ConfirmManifest
from .workflow_runner import WorkflowRunner


@native_capacity()
def _slides(source):
    return slide_export.generate(source)


class ConfirmAndStart(ConfirmManifest):
    skillKey: Literal["paper_reading", "problem_definition", "method_design", "review_diagnosis"]
    workflowVersion: Literal["v1", "research-v2"]


class SkillStartResolution(BaseModel):
    state: Literal["started", "not_started"]
    run: SkillRunView | None


class SkillRunRouter(ServiceRouter[ArtifactStore]):
    def __init__(self, store: ArtifactStore, runner: WorkflowRunner):
        super().__init__(store, prefix="/api/agent", route_class=EvidenceRoute)
        self.runner = runner


def build_skill_run_router(
    *,
    access: AgentAccess,
    resolver: EvidenceResolver,
    member_dependency,
    executor=None,
    timeouts=None,
    poll_seconds=0.25,
    defer_execution=False,
) -> SkillRunRouter:
    store = ArtifactStore(access, resolver)
    store.paper_window = getattr(getattr(executor, "config", None), "context_window_tokens", 128000)
    store.paper_request_bytes = getattr(
        getattr(executor, "config", None), "max_request_bytes", 128 * 1024
    )
    runner = WorkflowRunner(store, executor, timeouts=timeouts)
    router = SkillRunRouter(store, runner)

    async def identity(request, member, *, write=False, stream=False):
        return await asyncio.to_thread(store.identity, request, member, write=write, stream=stream)

    async def body(request, model):
        parameters(request, {"after"} if model is ResearchTurnInput else set())
        return model.model_validate(
            await strict_body(
                request,
                set(model.model_fields),
                {k for k, v in model.model_fields.items() if v.is_required()},
            )
        )

    @router.post("/sessions/{sessionId}/skill-runs", status_code=202, response_model=SkillRunView)
    async def create(
        sessionId: str,
        request: Request,
        background: BackgroundTasks,
        member=Depends(member_dependency),
    ):
        actor = await identity(request, member, write=True)
        payload = await body(request, CreateSkillRun)
        return await start(actor, sessionId, payload, background)

    @router.post(
        "/sessions/{sessionId}/material-manifests/{manifestId}/confirm-and-start",
        status_code=202,
        response_model=SkillRunView,
    )
    async def confirm_and_start(
        sessionId: str,
        manifestId: str,
        request: Request,
        background: BackgroundTasks,
        member=Depends(member_dependency),
    ):
        actor = await identity(request, member, write=True)
        confirmation = await body(request, ConfirmAndStart)
        payload = CreateSkillRun(
            skillKey=confirmation.skillKey,
            workflowVersion=confirmation.workflowVersion,
            manifestId=manifestId,
            requestKey=confirmation.requestKey,
        )
        return await start(actor, sessionId, payload, background, confirmation)

    @router.post(
        "/sessions/{sessionId}/material-manifests/{manifestId}/resolve-start",
        response_model=SkillStartResolution,
    )
    async def resolve_start(
        sessionId: str,
        manifestId: str,
        request: Request,
        member=Depends(member_dependency),
    ):
        actor = await identity(request, member, write=True)
        confirmation = await body(request, ConfirmAndStart)
        payload = CreateSkillRun(
            skillKey=confirmation.skillKey,
            workflowVersion=confirmation.workflowVersion,
            manifestId=manifestId,
            requestKey=confirmation.requestKey,
        )
        run = await asyncio.to_thread(
            store.resolve_start, actor, sessionId, payload, confirmation=confirmation
        )
        return SkillStartResolution(state="started" if run else "not_started", run=run)

    async def start(actor, sessionId, payload, background, confirmation=None):
        if runner.executor is None and not defer_execution:
            raise fail(503, "stage_executor_unavailable")
        result, created = await asyncio.to_thread(
            store.create_run, actor, sessionId, payload, confirmation=confirmation
        )
        if created and runner.executor is not None:
            background.add_task(runner.execute, actor, result.id)
        return result

    @router.get("/sessions/{sid}/research-turns")
    async def history(
        sid: str, request: Request, cursor: str = "", member=Depends(member_dependency)
    ):
        parameters(request, {"cursor"})
        return await asyncio.to_thread(
            turns.history, store, await identity(request, member), sid, cursor
        )

    @router.post("/sessions/{sid}/research-turns", status_code=202)
    async def follow(
        sid: str, request: Request, background: BackgroundTasks, member=Depends(member_dependency)
    ):
        actor = await identity(request, member, write=True)
        if runner.executor is None and not defer_execution:
            raise fail(503, "stage_executor_unavailable")
        rid, created = await asyncio.to_thread(
            turns.create,
            store,
            actor,
            sid,
            await body(request, ResearchTurnInput),
            request.query_params.get("after"),
        )
        result = await asyncio.to_thread(store.get_run, actor, rid)
        if result.state == "revoked":
            raise fail(409, "source_revoked")
        if created is None:
            error = fail(409, "matching_turn")
            error.detail.update(runId=rid, message="An identical turn already exists.")
            raise error
        if created and runner.executor is not None:
            background.add_task(runner.execute, actor, rid)
        return result

    @router.post("/research-turns/{rid}/accept")
    async def accept(rid: str, request: Request, member=Depends(member_dependency)):
        return await asyncio.to_thread(
            turns.accept,
            store,
            await identity(request, member, write=True),
            rid,
            await body(request, ResumeSkillRun),
        )

    @router.get("/skill-runs/{rid}/artifacts/{aid}/export")
    async def export(
        rid: str,
        aid: str,
        revision: int,
        format: Literal["md", "pptx"],
        request: Request,
        member=Depends(member_dependency),
    ):
        parameters(request, {"format", "revision"})
        actor = await identity(request, member)

        from .reader_text import export_names, readable_markdown

        def check():
            with store.access(actor, rid) as (db, _, row, manifest):
                cp = turns.guard(row)
                artifact, text = turns.document(db, row, aid, revision, store.clock())
                if format == "pptx" and row["state"] != "completed":
                    raise fail(409, "pptx_requires_completed")
                if format == "pptx":
                    paper_dossier.require_final(db, rid, aid, revision)
                prefix = "全稿数字、引文及幻灯片待重新核验\n\n" if cp.get("recheck") else ""
                if manifest._judgments_stale:
                    prefix += "引用的项目判断已变更或需复核，仅供追溯。\n\n"
                return prefix + text, export_names(db, manifest, artifact)

        # Parse once outside both writers. Revalidate the exact source and names
        # before each chunk, including changes hidden by display formatting.
        snapshot = await asyncio.to_thread(check)
        source = await asyncio.to_thread(readable_markdown, *snapshot)
        try:
            data = source.encode() if format == "md" else await asyncio.to_thread(_slides, source)
        except RuntimeError as exc:
            code = str(exc)
            raise fail(
                504 if code == "export_timeout" else 503,
                code if code in {"export_timeout", "export_busy"} else "export_unavailable",
            ) from None
        except ValueError:
            raise fail(422, "pptx_invalid_content") from None
        except OSError:
            raise fail(503, "export_unavailable") from None

        def verify():
            if check() != snapshot:
                raise fail(409, "revision_conflict")

        await asyncio.to_thread(verify)

        async def chunks():
            for offset in range(0, len(data), 65536):
                try:
                    await asyncio.to_thread(verify)
                except HTTPException:
                    return
                yield data[offset : offset + 65536]

        return StreamingResponse(
            chunks(),
            headers={
                "Content-Type": "text/markdown; charset=utf-8"
                if format == "md"
                else "application/vnd.openxmlformats-officedocument.presentationml.presentation",
                "Content-Disposition": f'attachment; filename="research-v{revision}.{format}"',
                "Content-Length": str(len(data)),
            },
        )

    @router.get("/projects/{project}/paper-dossiers/{aid}")
    async def dossier(
        project: str,
        aid: str,
        revision: int,
        request: Request,
        response: Response,
        member=Depends(member_dependency),
    ):
        parameters(request, {"revision"})
        response.headers["Cache-Control"] = "no-store"
        return await asyncio.to_thread(
            paper_dossier.read, store, await identity(request, member), project, aid, revision
        )

    @router.get("/skill-runs/{runId}", response_model=SkillRunView)
    async def get(runId: str, request: Request, member=Depends(member_dependency)):
        parameters(request, set())
        return await asyncio.to_thread(store.get_run, await identity(request, member), runId)

    @router.post("/skill-runs/{runId}/resume", status_code=202, response_model=SkillRunView)
    async def resume(
        runId: str, request: Request, background: BackgroundTasks, member=Depends(member_dependency)
    ):
        actor = await identity(request, member, write=True)
        payload = await body(request, ResumeSkillRun)
        if runner.executor is None and not defer_execution:
            raise fail(503, "stage_executor_unavailable")
        result, resumed = await asyncio.to_thread(store.resume_run, actor, runId, payload)
        if resumed and runner.executor is not None:
            background.add_task(runner.execute, actor, runId)
        return result

    @router.post("/skill-runs/{runId}/cancel", response_model=SkillRunView)
    async def cancel(runId: str, request: Request, member=Depends(member_dependency)):
        actor = await identity(request, member, write=True)
        return await asyncio.to_thread(
            store.cancel_run, actor, runId, await body(request, CancelSkillRun)
        )

    @router.get("/skill-runs/{runId}/artifacts/{artifactId}", response_model=SkillArtifact)
    async def artifact(
        runId: str,
        artifactId: str,
        request: Request,
        response: Response,
        member=Depends(member_dependency),
    ):
        parameters(request, set())
        result, length = await asyncio.to_thread(
            store.get_artifact, await identity(request, member), runId, artifactId, with_length=True
        )
        response.headers["X-Artifact-Chars"] = str(length)
        return result

    @router.get("/skill-runs/{runId}/verification")
    @router.get("/skill-runs/{runId}/stage-content")
    async def verification(
        runId: str,
        request: Request,
        artifactId: str | None = None,
        attempt: int | None = None,
        stage: str | None = None,
        member=Depends(member_dependency),
    ):
        parameters(request, {"artifactId", "attempt", "stage"})
        return await asyncio.to_thread(
            store.get_verification,
            await identity(request, member),
            runId,
            artifactId,
            attempt,
            stage,
            request.url.path.endswith("/stage-content"),
        )

    @router.get("/skill-runs/{runId}/events")
    async def events(runId: str, request: Request, member=Depends(member_dependency)):
        parameters(request, set())
        ids = request.headers.getlist("last-event-id")
        if (
            len(ids) > 1
            or ids
            and (not re.fullmatch(r"[0-9]{1,16}", ids[0]) or int(ids[0]) > 9_007_199_254_740_991)
        ):
            raise fail(422, "invalid_event_cursor")
        after = int(ids[0]) if ids else None
        actor = await identity(request, member, stream=True)
        await asyncio.to_thread(store.next_event, actor, runId, after)

        async def stream():
            nonlocal after
            while True:
                # A yield returns control to the network. Reauthorize and read
                # just one current event after every resume; keep no old batch.
                try:
                    actor = await identity(request, member, stream=True)
                    event, terminal = await asyncio.to_thread(store.next_event, actor, runId, after)
                except (HTTPException, AgentRuntimeError):
                    return
                if event is not None:
                    after = event.seq
                    yield f"id: {event.seq}\nevent: {event.type}\ndata: {event.model_dump_json()}\n\n"
                    if event.type in {"source.revoked", "snapshot_required"}:
                        return
                    continue
                if terminal or await request.is_disconnected():
                    return
                await asyncio.sleep(poll_seconds)

        return StreamingResponse(
            stream(),
            media_type="text/event-stream",
            headers={"X-Accel-Buffering": "no", "Cache-Control": "no-store"},
        )

    return router
