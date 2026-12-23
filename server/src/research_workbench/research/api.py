"""Private research routes; authentication must be injected by the composed app."""

import asyncio
import json
import logging
import sqlite3

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import JSONResponse, StreamingResponse
from fastapi.routing import APIRoute
from starlette.background import BackgroundTask

from ..archive_contract import ADMIN_RECORDS, ADMIN_REPORTS, OWNER_ARCHIVES
from ..http_ranges import byte_range
from .errors import ResearchError, missing

LOG = logging.getLogger(__name__)
HEADERS = {
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
}
STUDIES = "/api/research/studies"
MAX_BODY_BYTES = 8192


def _error(exc):
    headers = {}
    if exc.retry_after is not None:
        headers["Retry-After"] = str(max(1, int(exc.retry_after) + 1))
    return JSONResponse(
        {"detail": {"code": exc.code, "message": exc.message}},
        status_code=exc.status,
        headers=headers,
    )


class PrivateRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def private(request):
            try:
                response = await handler(request)
            except ResearchError as exc:
                response = _error(exc)
            except HTTPException as exc:
                response = JSONResponse(
                    {"detail": exc.detail}, status_code=exc.status_code, headers=exc.headers
                )
            except sqlite3.Error as exc:
                LOG.error("Workbench research storage unavailable (%s)", type(exc).__name__)
                response = _error(
                    ResearchError("storage_unavailable", "研究存储暂不可用，请稍后重试。", 503)
                )
            for key, value in HEADERS.items():
                response.headers.setdefault(key, value)
            return response

        return private


def _denied(request: Request):
    raise HTTPException(401, {"code": "unauthenticated", "message": "请先登录后再访问研究。"})


async def _body(request, allowed, required=()):
    if (
        request.headers.get("content-type", "").split(";", 1)[0].strip().lower()
        != "application/json"
    ):
        raise ResearchError("invalid_content_type", "请使用JSON格式提交。", 415)
    chunks = bytearray()
    try:
        async with asyncio.timeout(10):
            async for chunk in request.stream():
                if len(chunks) + len(chunk) > MAX_BODY_BYTES:
                    raise ResearchError("request_too_large", "提交内容过长。", 413)
                chunks.extend(chunk)
    except TimeoutError:
        raise ResearchError("request_timeout", "提交超时，请检查原提交结果。", 408) from None
    try:
        payload = json.loads(chunks)
    except (ValueError, UnicodeError):
        raise ResearchError("invalid_input", "提交内容无效。", 422) from None
    if not isinstance(payload, dict) or set(payload) - set(allowed) or set(required) - set(payload):
        raise ResearchError("invalid_input", "提交字段无效，请检查后重试。", 422)
    return payload


def _key(request):
    values = request.headers.getlist("idempotency-key")
    if len(values) != 1:
        raise ResearchError("invalid_idempotency_key", "请提供唯一的提交确认标记。", 422)
    return values[0]


def _paging(request):
    try:
        limit = int(request.query_params.get("limit", "20"))
        offset = int(request.query_params.get("offset", "0"))
    except ValueError:
        raise ResearchError("invalid_input", "分页参数无效。", 422) from None
    return dict(limit=limit, offset=offset)


def _limit(request):
    try:
        return int(request.query_params.get("limit", "20"))
    except ValueError:
        raise ResearchError("invalid_input", "分页参数无效。", 422) from None


def _filters(request):
    return dict(
        user_id=request.query_params.get("user_id"),
        study_id=request.query_params.get("study_id"),
        from_=request.query_params.get("from"),
        until=request.query_params.get("until"),
        cursor=request.query_params.get("cursor"),
        limit=_limit(request),
    )


def _report_response(store, user, report_id, fmt, request, *, study_id=None, admin=False):
    if fmt not in {"html", "json", "pdf"}:
        raise missing()
    download = request.query_params.get("download", "0").lower()
    if download not in {"0", "1", "false", "true"}:
        raise ResearchError("invalid_input", "下载参数无效。", 422)
    head = request.method == "HEAD"
    disposition = "attachment" if download in {"1", "true"} else "inline"
    headers = {
        "Content-Disposition": f'{disposition}; filename="research-{report_id}.{fmt}"',
        "Cache-Control": "no-store",
    }
    if fmt == "html":
        headers["Content-Security-Policy"] = (
            "default-src 'none'; style-src 'unsafe-inline'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'self'; sandbox"
        )
    if fmt == "pdf":
        headers["Accept-Ranges"] = "bytes"
    status = 200

    def select(item):
        # Decide which bytes to retain after authorization. Integrity and revocation
        # checks still complete before we can send any response, including a 304.
        nonlocal status
        size = item["byte_length"]
        etag = headers["ETag"] = '"' + item["sha256"] + '"'
        if any(
            tag.strip().removeprefix("W/") in {"*", etag}
            for tag in request.headers.get("if-none-match", "").split(",")
        ):
            status = 304
            return 0, 0
        headers["Content-Length"] = str(size)
        if head:
            return 0, 0
        if fmt == "pdf" and request.headers.get("if-range", etag) == etag:
            ranges = request.headers.getlist("range")
            selected = byte_range(ranges[0], size) if len(ranges) == 1 else None
            if selected is False:
                status = 416
                headers["Content-Range"] = f"bytes */{size}"
                headers["Content-Length"] = "0"
                return 0, 0
            if selected:
                start, end = selected
                status = 206
                headers["Content-Range"] = f"bytes {start}-{end}/{size}"
                headers["Content-Length"] = str(end - start + 1)
                return start, end - start + 1
        return 0, size

    stream, item = store.open_artifact(
        user, report_id, fmt, study_id=study_id, admin=admin, head=head, select=select
    )
    if head or status in (304, 416):
        stream.close()
        return Response(
            status_code=status,
            media_type=item["content_type"] if status == 200 else None,
            headers=headers,
        )
    remaining = int(headers["Content-Length"])

    def chunks():
        left = remaining
        try:
            while left:
                part = stream.read(min(65536, left))
                if not part:
                    break
                left -= len(part)
                yield part
        finally:
            stream.close()

    return StreamingResponse(
        chunks(),
        status_code=status,
        media_type=item["content_type"],
        headers=headers,
        background=BackgroundTask(stream.close),
    )


class ResearchService:
    def __init__(
        self,
        store,
        *,
        member_dependency=None,
        admin_dependency=None,
        worker=None,
        model_identity=None,
    ):
        self.store = store
        self.worker = worker
        self.model_identity = model_identity
        self.router = APIRouter(route_class=PrivateRoute)
        member = member_dependency or _denied
        admin = admin_dependency or _denied
        router = self.router

        @router.get(STUDIES)
        def studies(request: Request, user=Depends(member)):
            return store.list_studies(
                user, **_paging(request), search=request.query_params.get("search", "")
            )

        @router.post(STUDIES)
        async def create_study(request: Request, user=Depends(member)):
            payload = await _body(request, {"name", "description"}, {"name"})
            result, reused = await asyncio.to_thread(
                store.create_study, user, **payload, idempotency_key=_key(request)
            )
            return JSONResponse(
                {**result, "reused": reused},
                status_code=200 if reused else 201,
                headers={"Location": f"{STUDIES}/{result['id']}"},
            )

        @router.api_route(f"{STUDIES}/{{study_id}}", methods=["GET", "HEAD"])
        def study(study_id: str, user=Depends(member)):
            return store.get_study(user, study_id)

        @router.patch(f"{STUDIES}/{{study_id}}")
        async def update_study(study_id: str, request: Request, user=Depends(member)):
            payload = await _body(request, {"name", "description"})
            return await asyncio.to_thread(store.update_study, user, study_id, **payload)

        @router.delete(f"{STUDIES}/{{study_id}}", status_code=204)
        def delete_study(study_id: str, user=Depends(member)):
            store.delete_study(user, study_id)
            return Response(status_code=204)

        @router.get(f"{STUDIES}/{{study_id}}/jobs")
        def jobs(study_id: str, request: Request, user=Depends(member)):
            return store.list_jobs(user, study_id, **_paging(request))

        @router.post(f"{STUDIES}/{{study_id}}/jobs")
        async def submit(study_id: str, request: Request, user=Depends(member)):
            payload = await _body(request, {"query", "days"}, {"query"})
            return await asyncio.to_thread(self._submit, user, study_id, payload, _key(request))

        @router.api_route(f"{STUDIES}/{{study_id}}/jobs/{{job_id}}", methods=["GET", "HEAD"])
        def job(study_id: str, job_id: str, user=Depends(member)):
            return store.get_job(user, study_id, job_id)

        @router.delete(f"{STUDIES}/{{study_id}}/jobs/{{job_id}}", status_code=204)
        def delete_job(study_id: str, job_id: str, user=Depends(member)):
            store.delete_job(user, study_id, job_id)
            return Response(status_code=204)

        @router.post(f"{STUDIES}/{{study_id}}/jobs/{{job_id}}/retry")
        async def retry(study_id: str, job_id: str, request: Request, user=Depends(member)):
            await _body(request, set())
            return await asyncio.to_thread(
                self._submit, user, study_id, {}, _key(request), retry_of=job_id
            )

        @router.api_route(
            f"{STUDIES}/{{study_id}}/jobs/{{job_id}}/report.{{fmt}}", methods=["GET", "HEAD"]
        )
        def report(study_id: str, job_id: str, fmt: str, request: Request, user=Depends(member)):
            return _report_response(store, user, job_id, fmt, request, study_id=study_id)

        conversations = "/api/research/conversations"

        @router.get(conversations)
        def conversation_list(request: Request, user=Depends(member)):
            return store.list_conversations(
                user, **_paging(request), search=request.query_params.get("search", "")
            )

        @router.post(conversations)
        async def conversation_create(request: Request, user=Depends(member)):
            payload = await _body(request, {"name", "projectId"}, {"name"})
            result, reused = await asyncio.to_thread(
                store.create_conversation, user, **payload, idempotency_key=_key(request)
            )
            return JSONResponse({**result, "reused": reused}, status_code=200 if reused else 201)

        @router.api_route(conversations + "/{conversation_id}", methods=["GET", "HEAD"])
        def conversation_get(conversation_id: str, user=Depends(member)):
            return store.get_conversation(user, conversation_id)

        @router.patch(conversations + "/{conversation_id}")
        async def conversation_update(conversation_id: str, request: Request, user=Depends(member)):
            payload = await _body(request, {"name"}, {"name"})
            return await asyncio.to_thread(
                store.update_conversation, user, conversation_id, **payload
            )

        @router.delete(conversations + "/{conversation_id}", status_code=204)
        def conversation_delete(conversation_id: str, user=Depends(member)):
            store.delete_conversation(user, conversation_id)
            return Response(status_code=204)

        @router.get(conversations + "/{conversation_id}/jobs")
        def conversation_jobs(conversation_id: str, request: Request, user=Depends(member)):
            return store.list_conversation_jobs(user, conversation_id, **_paging(request))

        @router.post(conversations + "/{conversation_id}/jobs")
        async def conversation_submit(conversation_id: str, request: Request, user=Depends(member)):
            payload = await _body(request, {"query", "days"}, {"query"})
            return await asyncio.to_thread(
                self._submit_conversation, user, conversation_id, payload, _key(request)
            )

        @router.api_route(
            conversations + "/{conversation_id}/jobs/{job_id}", methods=["GET", "HEAD"]
        )
        def conversation_job(conversation_id: str, job_id: str, user=Depends(member)):
            return store.get_conversation_job(user, conversation_id, job_id)

        @router.delete(conversations + "/{conversation_id}/jobs/{job_id}", status_code=204)
        def conversation_job_delete(conversation_id: str, job_id: str, user=Depends(member)):
            store.delete_conversation_job(user, conversation_id, job_id)
            return Response(status_code=204)

        @router.post(conversations + "/{conversation_id}/jobs/{job_id}/retry")
        async def conversation_retry(
            conversation_id: str, job_id: str, request: Request, user=Depends(member)
        ):
            await _body(request, set())
            return await asyncio.to_thread(
                self._submit_conversation, user, conversation_id, {}, _key(request), retry_of=job_id
            )

        @router.get("/api/research/reports")
        def owner_reports(request: Request, user=Depends(member)):
            return store.list_owner_reports(
                user, cursor=request.query_params.get("cursor"), limit=_limit(request)
            )

        @router.api_route("/api/research/reports/{report_id}", methods=["GET", "HEAD"])
        def owner_report(report_id: str, user=Depends(member)):
            return store.get_owner_report(user, report_id)

        @router.get(OWNER_ARCHIVES)
        def archives(request: Request, user=Depends(member)):
            return store.list_archives(
                user,
                study_id=request.query_params.get("study_id"),
                cursor=request.query_params.get("cursor"),
                limit=_limit(request),
            )

        @router.delete(OWNER_ARCHIVES + "/{report_id}")
        def delete_archive(report_id: str, user=Depends(member)):
            result = store.delete_archive(user, report_id)
            return JSONResponse(
                result, status_code=200 if result["deleteState"] == "complete" else 202
            )

        @router.get(ADMIN_RECORDS)
        def records(request: Request, user=Depends(admin)):
            return store.admin_records(
                user, **_filters(request), status=request.query_params.get("status")
            )

        @router.get(ADMIN_RECORDS + "/{job_id}")
        def record(job_id: str, user=Depends(admin)):
            return store.admin_record(user, job_id)

        @router.get(ADMIN_REPORTS)
        def reports(request: Request, user=Depends(admin)):
            return store.admin_reports(
                user, **_filters(request), archive=request.query_params.get("archive", "all")
            )

        @router.get(ADMIN_REPORTS + "/{report_id}")
        def report_metadata(report_id: str, user=Depends(admin)):
            return store.admin_report(user, report_id)

        @router.api_route(ADMIN_REPORTS + "/{report_id}/report.{fmt}", methods=["GET", "HEAD"])
        def admin_report(report_id: str, fmt: str, request: Request, user=Depends(admin)):
            return _report_response(store, user, report_id, fmt, request, admin=True)

        @router.get("/api/research/usage")
        def usage(user=Depends(member)):
            return store.usage(user)

        @router.get("/api/admin/research/queue")
        def admin_queue(request: Request, user=Depends(admin)):
            return store.admin_queue(user, **_paging(request))

        @router.get("/api/admin/research/usage")
        def admin_usage(request: Request, user=Depends(admin)):
            return store.admin_usage(user, day=request.query_params.get("day"))

    def _submit(self, user, study_id, payload, key, retry_of=None):
        ready = self.worker is not None and self.worker.ready()
        model = self.model_identity() if self.model_identity else None
        if retry_of is None:
            result, reused = self.store.enqueue(
                user, study_id, **payload, idempotency_key=key, model=model, ready=ready
            )
        else:
            result, reused = self.store.retry(
                user, study_id, retry_of, idempotency_key=key, model=model, ready=ready
            )
        if self.worker is not None:
            self.worker.notify()
        return JSONResponse(
            {**result, "reused": reused},
            status_code=202,
            headers={"Location": f"{STUDIES}/{study_id}/jobs/{result['id']}"},
        )

    def _submit_conversation(self, user, conversation_id, payload, key, retry_of=None):
        result, reused = self.store.enqueue_conversation(
            user,
            conversation_id,
            **payload,
            idempotency_key=key,
            retry_of=retry_of,
            model=self.model_identity() if self.model_identity else None,
            ready=self.worker is not None and self.worker.ready(),
        )
        if self.worker is not None:
            self.worker.notify()
        return JSONResponse(
            {**result, "reused": reused},
            status_code=202,
            headers={
                "Location": f"/api/research/conversations/{conversation_id}/jobs/{result['id']}"
            },
        )
