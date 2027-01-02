"""Cookie/CSRF-authenticated file API. Upload bodies are streamed, never multipart-spooled publicly."""

import asyncio
import hashlib
import os
import re
import threading
import weakref
from urllib.parse import quote

from anyio import to_thread
from fastapi import Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from fastapi.routing import APIRoute
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from ..agent_runtime.api import strict_body
from ..agent_runtime.sse import AgentRuntimeError
from ..auth import paperguard
from ..blocking import drain_thread
from ..service_router import ServiceRouter
from .catalog import composer_files
from .errors import fail
from .page_transport import PageOutput, extract_page, page_unavailable
from .service import LocalFileService, uuid_value


def _write_chunk(fd, digest, chunk):
    digest.update(chunk)
    view = memoryview(chunk)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError("upload stalled")
        view = view[written:]


def _read_chunk(fd, size, offset, revalidate):
    revalidate()
    chunk = os.pread(fd, size, offset)
    if not chunk:
        raise fail("storage_unavailable")
    return chunk


class FileStreamingResponse(StreamingResponse):
    """Close owned files even if sending headers fails before iteration starts."""

    def __init__(self, *args, close, **kwargs):
        super().__init__(*args, **kwargs)
        self._close_file = weakref.finalize(self, close)

    def close(self):
        self._close_file()

    async def __call__(self, scope, receive, send):
        try:
            await super().__call__(scope, receive, send)
        finally:
            self.close()


class FileRoute(APIRoute):
    def get_route_handler(self):
        handler = super().get_route_handler()

        async def protected(request):
            try:
                config = getattr(request.app.state, "workbench_config", None)
                if request.method not in {"GET", "HEAD"} and config is not None:
                    from ..archive_backup import RECOVERY_GENERATION_BLOCK

                    if config.maintenance or (config.data_dir / RECOVERY_GENERATION_BLOCK).exists():
                        raise fail("storage_unavailable")
                response = await handler(request)
            except (HTTPException, AgentRuntimeError) as error:
                response = JSONResponse(
                    dict(detail=error.detail), status_code=error.status_code, headers=error.headers
                )
            except Exception:
                error = fail("storage_unavailable")
                response = JSONResponse(dict(detail=error.detail), status_code=error.status_code)
            response.headers["Cache-Control"] = "no-store"
            response.headers["X-Content-Type-Options"] = "nosniff"
            response.headers["Vary"] = "Cookie"
            return response

        return protected


def parameters(request, allowed):
    params = dict(request.query_params)
    if set(params) - set(allowed) or any(len(request.query_params.getlist(k)) != 1 for k in params):
        raise fail("invalid_request")
    return params


def number(raw, minimum, maximum=99_999_999):
    if not raw.isascii() or not raw.isdigit() or len(raw) > 8 or not minimum <= int(raw) <= maximum:
        raise fail("invalid_request")
    return int(raw)


def pagination(params):
    return dict(
        limit=number(params.get("limit", "50"), 1, 100),
        offset=number(params.get("offset", "0"), 0, 100000),
    )


def read_context(params):
    if set(params) & {"sessionId"} and params.get("manage") == "true":
        raise fail("invalid_request")
    if "manage" in params and params["manage"] not in {"true", "false"}:
        raise fail("invalid_request")
    return dict(session_id=params.get("sessionId"), manage=params.get("manage") == "true")


def build_local_files_router(
    *, access, member_dependency, tree_cache=None
) -> ServiceRouter[LocalFileService]:
    control_store, kb_store = access.ledger.control_store, access.ledger.kb_store
    service = LocalFileService(
        control_store, kb_store, clock=access.ledger.clock, tree_cache=tree_cache
    )
    router = ServiceRouter(service, route_class=FileRoute)
    auth = access.authenticate

    def authenticate(request, member):
        return auth(request, member, write=request.method not in {"GET", "HEAD"})[0]

    def administrator(request, member):
        owner = authenticate(request, member)
        with control_store.connection() as db:
            role = db.execute(
                "SELECT role,status FROM wb_auth_members WHERE user_id=?", (owner,)
            ).fetchone()
        if role is None or role["status"] != "active" or role["role"] != "admin":
            raise fail("forbidden")
        return owner

    @router.get("/api/agent/local-files/limits")
    def limits(request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        parameters(request, set())
        return service.usage(owner)

    @router.get("/api/agent/local-files/upload-receipt")
    def receipt(request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        params = parameters(request, {"sessionId", "studyId"})
        keys = request.headers.getlist("idempotency-key")
        if len(keys) != 1 or ("sessionId" in params) == ("studyId" in params):
            raise fail("invalid_request")
        return service.receipt(
            owner, keys[0], dict(scope="session" if "sessionId" in params else "study", **params)
        )

    @router.get("/api/admin/local-files/limits")
    def admin_limits(request: Request, member=Depends(member_dependency)):
        administrator(request, member)
        parameters(request, set())
        return dict(limits=service.limits())

    @router.put("/api/admin/local-files/limits")
    async def update_limits(request: Request, member=Depends(member_dependency)):
        await run_in_threadpool(administrator, request, member)
        parameters(request, set())
        body = await strict_body(
            request,
            {"singleFileBytes", "accountBytes", "accountFiles"},
            {"singleFileBytes", "accountBytes", "accountFiles"},
        )
        await run_in_threadpool(administrator, request, member)
        return await run_in_threadpool(service.set_limits, body)

    @router.post("/api/agent/local-files", status_code=202)
    async def upload(request: Request, member=Depends(member_dependency)):
        owner = await run_in_threadpool(authenticate, request, member)
        params = parameters(request, {"filename", "sessionId", "studyId", "referenceSessionId"})
        reference_session = params.pop("referenceSessionId", None)
        if (
            reference_session is not None
            and params.get("sessionId", reference_session) != reference_session
        ):
            raise fail("invalid_request")
        if ("sessionId" in params) == ("studyId" in params) or "filename" not in params:
            raise fail("invalid_request")
        keys = request.headers.getlist("idempotency-key")
        lengths = request.headers.getlist("content-length")
        types = request.headers.getlist("content-type")
        if (
            len(keys) != 1
            or len(types) > 1
            or len(lengths) > 1
            or (lengths and (not lengths[0].isdigit() or len(lengths[0]) > 12))
        ):
            raise fail("invalid_request")
        length = int(lengths[0]) if lengths else None
        target = (
            dict(scope="session", sessionId=params["sessionId"])
            if "sessionId" in params
            else dict(scope="study", studyId=params["studyId"])
        )
        marked = request.headers.getlist(paperguard.MANUSCRIPT)
        scope = None
        if marked:
            projects = getattr(request.app.state, "paperguard_projects", None)
            if (
                marked != ["1"]
                or not paperguard.active(request)
                or target["scope"] != "study"
                or reference_session is not None
                or projects is None
            ):
                raise fail("forbidden")

            def current_scope():
                actor = auth(request, member, write=True)
                return projects.open_project(actor, target["studyId"], write=True)

            scope = await run_in_threadpool(current_scope)
            if scope.owner != owner:
                raise fail("forbidden")
        admission = await run_in_threadpool(
            service.begin,
            owner,
            params["filename"],
            types[0] if types else "",
            keys[0],
            target,
            length,
            manuscript=scope,
        )
        admission["referenceSessionId"] = reference_session
        size = 0
        digest = hashlib.sha256()
        descriptor = None
        first = bytearray()
        try:
            with service.directory(owner) as directory:
                descriptor = os.open(
                    admission["uploadId"] + ".part",
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                    0o600,
                    dir_fd=directory,
                )
            async with asyncio.timeout(120):
                async for chunk in request.stream():
                    size += len(chunk)
                    if size > admission["limits"]["singleFileBytes"][admission["format"]]:
                        raise fail("file_too_large")
                    if len(first) < 8192:
                        first.extend(chunk[: 8192 - len(first)])
                    if chunk:
                        await drain_thread(_write_chunk, descriptor, digest, chunk)
            if length is not None and size != length:
                raise fail("invalid_content")
            if admission["format"] == "pdf" and not bytes(first).lstrip().startswith(b"%PDF-"):
                raise fail("invalid_content")
            if scope is not None:
                await drain_thread(
                    service.check_manuscript, owner, admission, digest.hexdigest(), size
                )
            elif admission["format"] != "pdf":
                # Full strict validation is performed by the child; reject obvious
                # binary/mismatched input at admission without decoding a split codepoint.
                if (
                    bytes(first).startswith((b"%PDF-", b"PK\x03\x04", b"\x89PNG"))
                    or b"\x00" in first
                    and not bytes(first).startswith((b"\xff\xfe", b"\xfe\xff"))
                ):
                    raise fail("invalid_content")
            await drain_thread(os.fsync, descriptor)
            os.close(descriptor)
            descriptor = None
            await run_in_threadpool(authenticate, request, member)
            await run_in_threadpool(service.target, owner, target)
            if scope is not None and await run_in_threadpool(current_scope) != scope:
                raise fail("forbidden")
            return await run_in_threadpool(
                service.finish, owner, admission, digest.hexdigest(), size
            )
        finally:
            if descriptor is not None:
                os.close(descriptor)
            await run_in_threadpool(service.abort, owner, admission)

    @router.get("/api/agent/local-files")
    def listing(request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        params = parameters(request, {"sessionId", "studyId", "limit", "offset", "view"})
        if "view" in params:
            if params["view"] != "composer" or set(params) != {"view", "sessionId"}:
                raise fail("invalid_request")
            session = uuid_value(params["sessionId"])
            with kb_store.read_snapshot(owner) as db, control_store.connection() as control:
                return dict(files=composer_files(db, control, owner, session))
        if "sessionId" in params and "studyId" in params:
            raise fail("invalid_request")
        return service.list(
            owner,
            session_id=params.get("sessionId"),
            study_id=params.get("studyId"),
            **pagination(params),
        )

    @router.get("/api/agent/local-files/{file_id}")
    def detail(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        params = parameters(request, {"sessionId", "studyId"})
        if "sessionId" in params and "studyId" in params:
            raise fail("invalid_request")
        return service.detail(
            owner, file_id, session_id=params.get("sessionId"), study_id=params.get("studyId")
        )

    @router.get("/api/agent/local-files/{file_id}/reader")
    def reader(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        params = parameters(request, {"sessionId", "studyId"})
        if "sessionId" in params and "studyId" in params:
            raise fail("invalid_request")
        return service.reader(
            owner, file_id, session_id=params.get("sessionId"), study_id=params.get("studyId")
        )

    @router.post("/api/agent/local-files/{file_id}/bindings")
    async def bind(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = await run_in_threadpool(authenticate, request, member)
        parameters(request, set())
        body = await strict_body(request, {"scope", "sessionId", "studyId"}, {"scope"})
        await run_in_threadpool(authenticate, request, member)
        return await run_in_threadpool(service.bind, owner, file_id, body)

    @router.delete("/api/agent/local-files/{file_id}/bindings/{binding_id}")
    def unbind(file_id: str, binding_id: str, request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        parameters(request, set())
        return service.unbind(owner, file_id, binding_id)

    @router.post("/api/agent/local-files/{file_id}/retry")
    async def retry(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = await run_in_threadpool(authenticate, request, member)
        parameters(request, set())
        body = await strict_body(request, {"retryMissing"}, optional=True)
        if "retryMissing" in body and type(body["retryMissing"]) is not bool:
            raise fail("invalid_request")
        await run_in_threadpool(authenticate, request, member)
        return await run_in_threadpool(
            service.retry, owner, file_id, retry_missing=body.get("retryMissing", False)
        )

    @router.delete("/api/agent/local-files/{file_id}")
    def delete(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        parameters(request, set())
        return service.delete(owner, file_id)

    @router.get("/api/agent/local-files/{file_id}/text-position")
    def text_position(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        params = parameters(request, {"sessionId", "parseVersion", "start", "end"})
        if (
            set(params) != {"sessionId", "parseVersion", "start", "end"}
            or not params["parseVersion"]
        ):
            raise fail("invalid_request")
        start, end = number(params["start"], 0), number(params["end"], 1)
        if end <= start or end - start > 20000:
            raise fail("invalid_request")
        return service.text_position(
            owner, file_id, uuid_value(params["sessionId"]), params["parseVersion"], start, end
        )

    @router.get("/api/agent/local-files/{file_id}/content")
    def content(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = authenticate(request, member)
        params = parameters(
            request, {"sessionId", "manage", "parseVersion", "limit", "offset", "page"}
        )
        return service.content(
            owner,
            file_id,
            **read_context(params),
            version=params.get("parseVersion"),
            page=number(params["page"], 1) if "page" in params else None,
            **pagination(params),
        )

    @router.get("/api/agent/local-files/{file_id}/locations/{location_id}")
    def location(
        file_id: str, location_id: str, request: Request, member=Depends(member_dependency)
    ):
        owner = authenticate(request, member)
        params = parameters(request, {"sessionId", "manage"})
        return service.location(owner, file_id, location_id, **read_context(params))

    def authorized_original(owner, file_id, context, version):
        with kb_store.connection(owner) as db:
            file = service.authorize(owner, db, file_id, **context)
            if (
                version
                and not db.execute(
                    "SELECT 1 FROM local_file_locations WHERE file_id=? AND parse_version=? LIMIT 1",
                    (file_id, version),
                ).fetchone()
            ):
                raise fail("location_unavailable")
            return file

    @router.api_route("/api/agent/local-files/{file_id}/pages/{page}", methods=["GET", "HEAD"])
    async def page_original(
        file_id: str, page: str, request: Request, member=Depends(member_dependency)
    ):
        owner = await run_in_threadpool(authenticate, request, member)
        params = parameters(request, {"sessionId", "manage", "parseVersion"})
        context = read_context(params)
        version = params.get("parseVersion")
        if not version:
            raise fail("invalid_request")
        page_no = number(page, 1)
        file = await run_in_threadpool(authorized_original, owner, file_id, context, version)
        if file["format"] != "pdf":
            raise page_unavailable("unsupported_format")

        # Published coverage is the cheap physical page-count check. Old versions
        # without that metadata are probed in the same bounded child, not parsed
        # in the API process. Do not infer total pages from indexed text alone.
        def read_count():
            with kb_store.connection(owner) as db:
                row = db.execute(
                    "SELECT json_extract(coverage_json,'$.totalPages') FROM local_file_versions WHERE file_id=? AND parse_version=?",
                    (file_id, version),
                ).fetchone()
                return row[0] if row else None

        total_pages = await run_in_threadpool(read_count)
        known_count = type(total_pages) is int and total_pages > 0
        if known_count and page_no > total_pages:
            raise fail("not_found")
        source, info = await run_in_threadpool(service.original_descriptor, owner, file)
        descriptor = source.fileno()
        output = None

        def close():
            nonlocal descriptor, output
            original_fd, artifact = descriptor, output
            descriptor = output = None
            try:
                if artifact is not None:
                    artifact.close()
            finally:
                if original_fd is not None:
                    source.close()

        async def produce(*, probe=False):
            # A cancelled HTTP task may stop awaiting its thread. Give that
            # thread an independently owned duplicate, so closing the request's
            # FD cannot make a delayed child inherit an unrelated reused FD.
            worker_source_fd: int | None = os.dup(source.fileno())
            ownership = threading.Lock()
            abandoned = False
            handoff_output: PageOutput | None = None

            def work():
                nonlocal worker_source_fd, handoff_output
                with ownership:
                    if abandoned:
                        return None
                    local_fd, worker_source_fd = worker_source_fd, None
                try:
                    extracted = extract_page(local_fd, page_no, probe=probe)
                    try:
                        with ownership:
                            if not abandoned:
                                handoff_output, extracted = extracted, None
                    finally:
                        if extracted is not None:
                            extracted.close()
                finally:
                    if local_fd is not None:
                        os.close(local_fd)
                # A retained cancellation traceback can keep AnyIO's Future
                # alive. Never give that Future ownership of a PageOutput.
                return None

            # Keep cancellation prompt even with AnyIO 4.17+ waiting by default.
            # Explicitly reclaim unclaimed input and output on either side of
            # the handoff, without depending on traceback release or GC.
            try:
                await to_thread.run_sync(work, abandon_on_cancel=True)
            except BaseException:
                with ownership:
                    abandoned = True
                    unclaimed_fd, worker_source_fd = worker_source_fd, None
                    discard_output, handoff_output = handoff_output, None
                try:
                    if discard_output is not None:
                        discard_output.close()
                finally:
                    if unclaimed_fd is not None:
                        os.close(unclaimed_fd)
                raise
            with ownership:
                result, handoff_output = handoff_output, None
            return result

        def revalidate():
            authenticate(request, member)
            authorized_original(owner, file_id, context, version)
            current = os.fstat(descriptor)
            if (
                current.st_nlink != 1
                or current.st_size != info.st_size
                or current.st_mtime_ns != info.st_mtime_ns
                or current.st_ctime_ns != info.st_ctime_ns
            ):
                raise fail("storage_unavailable")

        try:
            if request.method == "HEAD":
                if not known_count:
                    await produce(probe=True)
                await run_in_threadpool(revalidate)
                response = Response(media_type="application/pdf")
                del response.headers["Content-Length"]
                close()
                return response
            output = await produce()
            # A delete, revoked binding, expired login or retired version during
            # extraction must be rejected before any PDF response is returned.
            await run_in_threadpool(revalidate)
            size = os.fstat(output.descriptor).st_size

            async def stream():
                try:
                    offset = 0
                    while offset < size:
                        chunk = await drain_thread(
                            _read_chunk,
                            output.descriptor,
                            min(65536, size - offset),
                            offset,
                            revalidate,
                        )
                        offset += len(chunk)
                        yield chunk
                finally:
                    close()

            return FileStreamingResponse(
                stream(),
                close=close,
                media_type="application/pdf",
                headers={
                    "Content-Length": str(size),
                    "Content-Disposition": "inline; filename*=UTF-8''"
                    + quote(f"{file['filename']}-page-{page_no}.pdf", safe=""),
                },
                background=BackgroundTask(close),
            )
        except BaseException:
            close()
            raise

    @router.get("/api/agent/local-files/{file_id}/original")
    async def original(file_id: str, request: Request, member=Depends(member_dependency)):
        owner = await run_in_threadpool(authenticate, request, member)
        params = parameters(request, {"sessionId", "manage", "parseVersion"})
        context = read_context(params)
        file = await run_in_threadpool(
            authorized_original, owner, file_id, context, params.get("parseVersion")
        )
        source, info = await run_in_threadpool(service.original_descriptor, owner, file)
        descriptor = source.fileno()
        close_lock = threading.Lock()

        def close():
            nonlocal descriptor
            with close_lock:
                owned, descriptor = descriptor, None
            if owned is not None:
                source.close()

        try:
            start, end = 0, info.st_size - 1
            status = 200
            if "range" in request.headers:
                ranges = request.headers.getlist("range")
                match = re.fullmatch(r"bytes=([0-9]*)-([0-9]*)", ranges[0])
                if (
                    len(ranges) != 1
                    or not match
                    or not any(match.groups())
                    or any(len(value) > 20 for value in match.groups())
                ):
                    raise HTTPException(416, headers={"Content-Range": f"bytes */{info.st_size}"})
                left, right = match.groups()
                if left:
                    start = int(left)
                    end = min(int(right), end) if right else end
                else:
                    start = max(0, info.st_size - int(right))
                if not 0 <= start <= end < info.st_size:
                    raise HTTPException(416, headers={"Content-Range": f"bytes */{info.st_size}"})
                status = 206

            def revalidate():
                authenticate(request, member)
                with kb_store.connection(owner) as db:
                    service.authorize(owner, db, file_id, **context)

            async def stream():
                offset = start
                try:
                    while offset <= end:
                        chunk = await drain_thread(
                            _read_chunk,
                            descriptor,
                            min(65536, end - offset + 1),
                            offset,
                            revalidate,
                        )
                        offset += len(chunk)
                        yield chunk
                finally:
                    close()

            headers = {
                "Accept-Ranges": "bytes",
                "Content-Length": str(end - start + 1),
                "Content-Disposition": "attachment; filename*=UTF-8''"
                + quote(file["filename"], safe=""),
            }
            if status == 206:
                headers["Content-Range"] = f"bytes {start}-{end}/{info.st_size}"
            return FileStreamingResponse(
                stream(),
                close=close,
                status_code=status,
                headers=headers,
                media_type="application/pdf"
                if file["format"] == "pdf"
                else "application/octet-stream",
                background=BackgroundTask(close),
            )
        except BaseException:
            close()
            raise

    return router
