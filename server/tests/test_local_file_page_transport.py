"""Single-page source transport: real PDFs, unchanged authorization and bounded fallback."""

import ast
import asyncio
import gc
import inspect
import json
import os
import threading
import weakref
from types import SimpleNamespace
from urllib.parse import urlencode
from uuid import uuid4

import anyio
import pymupdf
import pytest
import test_local_files as harness
from fastapi import HTTPException
from starlette.requests import Request

from research_workbench.local_files import api, page_transport

OWNER = harness.OWNER
env, files, no_network = harness.env, harness.files, harness.no_network
START_TIMEOUT = 30
CANCEL_TIMEOUT = 1


def document(*, special=False):
    with pymupdf.open() as doc:
        for number in range(3):
            page = doc.new_page(width=420, height=560)
            page.insert_text(
                (48, 70),
                f"PAGE-{number + 1}: source transport preserves physical pages and original text.",
                fontsize=9,
            )
            page.insert_text(
                (48, 90), "Original research content, experiment evidence and results."
            )
        page = doc[1]
        page.set_cropbox(pymupdf.Rect(20, 30, 400, 530))
        page.set_rotation(90)
        page.add_highlight_annot(pymupdf.Rect(28, 28, 270, 45)).update()
        note = page.add_freetext_annot(
            pymupdf.Rect(55, 120, 290, 160), "VISIBLE ANNOTATION", fontsize=11
        )
        note.update()
        widget = pymupdf.Widget()
        widget.field_name = "research-field"
        widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        widget.field_value = "VISIBLE FORM FIELD"
        widget.rect = pymupdf.Rect(50, 180, 290, 220)
        widget.text_fontsize = 11
        page.add_widget(widget)
        if special:
            doc.add_ocg("optional-layer")
        return doc.tobytes()


def published(files, *, special=False):
    raw = document(special=special)
    file = harness.ready(files, text=raw, filename="original.pdf")
    return raw, file


def page_route(files):
    for group in files[0].app.routes:
        for route in getattr(getattr(group, "original_router", None), "routes", [group]):
            if getattr(route, "name", "") == "page_original":
                return route
    raise AssertionError("Page route not installed")


def target(file, page=2):
    return f"/api/agent/local-files/{file['fileId']}/pages/{page}"


def context(files, file):
    return dict(sessionId=files[4], parseVersion=file["parseVersion"])


def raw_path(files, file):
    return files[1].root / "private-agents" / OWNER / "local-files" / (file["fileId"] + ".raw")


def assert_private(response):
    assert response.headers["cache-control"] == "no-store"
    assert response.headers["x-content-type-options"] == "nosniff"
    assert response.headers["vary"] == "Cookie"


def test_extracts_exact_physical_page_with_crop_rotation_fonts_annotations_and_widget(files):
    raw, file = published(files)
    response = files[0].get(target(file), params=context(files, file))
    assert response.status_code == 200, response.text
    assert_private(response)
    assert response.headers["content-type"] == "application/pdf"
    assert int(response.headers["content-length"]) == len(response.content)
    with (
        pymupdf.open(stream=raw, filetype="pdf") as source,
        pymupdf.open(stream=response.content, filetype="pdf") as output,
    ):
        assert len(output) == 1
        original, copied = source[1], output[0]
        assert "PAGE-2" in copied.get_text() and "PAGE-1" not in copied.get_text()
        assert copied.mediabox == original.mediabox
        assert copied.cropbox == original.cropbox
        assert copied.rotation == original.rotation == 90
        assert {f[3] for f in copied.get_fonts()} == {f[3] for f in original.get_fonts()}
        assert [(a.type[0], tuple(a.rect)) for a in copied.annots()] == [
            (a.type[0], tuple(a.rect)) for a in original.annots()
        ]
        assert [(w.field_name, w.field_value, tuple(w.rect)) for w in copied.widgets()] == [
            (w.field_name, w.field_value, tuple(w.rect)) for w in original.widgets()
        ]
        # Compare real rendered pixels with visible annotations and widget appearances.
        for scale in (1, 1.5):
            expected = original.get_pixmap(matrix=pymupdf.Matrix(scale, scale), annots=True)
            actual = copied.get_pixmap(matrix=pymupdf.Matrix(scale, scale), annots=True)
            assert (actual.width, actual.height) == (expected.width, expected.height)
            assert actual.samples == expected.samples
    original = files[0].get(
        f"/api/agent/local-files/{file['fileId']}/original",
        params=context(files, file),
        headers={"Range": "bytes=0-15"},
    )
    assert original.status_code == 206 and original.content == raw[:16]


def test_head_uses_saved_physical_page_count_and_does_not_extract(files, monkeypatch):
    _, file = published(files)

    def forbidden(*args, **kwargs):
        raise AssertionError("Known page-count HEAD must not extract or reparse")

    monkeypatch.setattr(api, "extract_page", forbidden)
    response = files[0].head(target(file, 3), params=context(files, file))
    assert response.status_code == 200 and not response.content
    assert_private(response)
    assert "content-length" not in response.headers
    assert files[0].head(target(file, 4), params=context(files, file)).status_code == 404


@pytest.mark.parametrize("method", ["GET", "HEAD"])
def test_scope_login_version_and_delete_semantics(files, env, method):
    _, file = published(files)
    request = files[0].request
    params = context(files, file)
    assert request(method, target(file), params=params, headers={"Cookie": ""}).status_code == 401
    unavailable = dict(params, sessionId=env.kb.create_session(OWNER))
    assert request(method, target(file), params=unavailable).status_code == 403
    assert (
        request(method, target(file), params=dict(params, parseVersion="retired")).status_code
        == 409
    )
    assert request(method, target(file), params=dict(sessionId=files[4])).status_code == 400
    assert (
        request(method, target(dict(file, fileId=str(uuid4()))), params=params).status_code == 404
    )
    assert (
        request(method, target(file), params=dict(manage="true", parseVersion="v1")).status_code
        == 200
    )
    files[1].delete(OWNER, file["fileId"])
    assert request(method, target(file), params=params).status_code == 410


@pytest.mark.parametrize("page,status", [(0, 400), (-1, 400), ("bad", 400), (4, 404), (99999, 404)])
def test_invalid_or_outside_physical_pages(files, page, status):
    _, file = published(files)
    for method in ("GET", "HEAD"):
        response = files[0].request(method, target(file, page), params=context(files, file))
        assert response.status_code == status
        assert_private(response)


def test_historical_version_and_legacy_missing_count_use_original_not_indexed_page_guess(
    files, monkeypatch
):
    _, file = published(files)
    with files[1].kb.transaction(OWNER) as db:
        # Model an older published version lacking coverage metadata. The latest
        # version's coverage must not be substituted for that historical source.
        db.execute(
            "UPDATE local_file_versions SET coverage_json='{}' WHERE file_id=?",
            (file["fileId"],),
        )
        db.execute(
            "INSERT INTO local_file_versions VALUES(?,'v2',?)",
            (file["fileId"], json.dumps(dict(totalPages=1))),
        )
        db.execute("UPDATE local_files SET parse_version='v2' WHERE file_id=?", (file["fileId"],))
    calls = []
    real = api.extract_page

    def tracked(*args, **kwargs):
        calls.append(kwargs.get("probe", False))
        return real(*args, **kwargs)

    monkeypatch.setattr(api, "extract_page", tracked)
    params = context(files, file)
    assert files[0].head(target(file, 3), params=params).status_code == 200
    assert files[0].head(target(file, 4), params=params).status_code == 404
    assert files[0].get(target(file, 3), params=params).status_code == 200
    assert calls == [True, True, False]


def test_optional_layers_use_explicit_503_fallback_and_original_range_still_works(files):
    raw, file = published(files, special=True)
    response = files[0].get(target(file), params=context(files, file))
    assert response.status_code == 503, response.text
    detail = response.json()["detail"]
    assert detail["code"] == "page_unavailable" and detail["reason"] == "unsupported_structure"
    assert isinstance(detail["message"], str) and detail["message"].strip()
    assert set(detail) == {"code", "message", "reason"}
    assert_private(response)
    assert files[0].head(target(file), params=context(files, file)).status_code == 200
    fallback = files[0].get(
        f"/api/agent/local-files/{file['fileId']}/original",
        params=context(files, file),
        headers={"Range": "bytes=0-31"},
    )
    assert fallback.status_code == 206 and fallback.content == raw[:32]


@pytest.mark.parametrize("mode", ["busy", "timeout", "output_limit"])
def test_bounded_concurrency_time_and_output_return_recoverable_503(files, monkeypatch, mode):
    _, file = published(files)
    if mode == "busy":
        assert page_transport._PAGE_SLOTS.acquire(blocking=False)
        assert page_transport._PAGE_SLOTS.acquire(blocking=False)
    elif mode == "timeout":
        monkeypatch.setattr(page_transport, "PAGE_TIMEOUT", 0.000001)
    else:
        monkeypatch.setattr(page_transport, "MAX_PAGE_BYTES", 8)
    try:
        response = files[0].get(target(file), params=context(files, file))
    finally:
        if mode == "busy":
            page_transport._PAGE_SLOTS.release()
            page_transport._PAGE_SLOTS.release()
    assert response.status_code == 503, response.text
    assert response.json()["detail"]["code"] == "page_unavailable"
    assert response.json()["detail"]["reason"] == (
        "resource_limit" if mode == "output_limit" else mode
    )
    assert_private(response)
    assert not any(
        "local-file-page" in os.readlink(f"/proc/self/fd/{fd}")
        for fd in os.listdir("/proc/self/fd")
        if os.path.exists(f"/proc/self/fd/{fd}")
    )


@pytest.mark.parametrize(
    "action,status", [("scope", 403), ("delete", 410), ("version", 409), ("login", 401)]
)
def test_revalidates_authority_after_extraction_before_returning_bytes(
    files, env, monkeypatch, action, status
):
    _, file = published(files)
    real = api.extract_page

    def changed(*args, **kwargs):
        output = real(*args, **kwargs)
        if action == "scope":
            files[1].unbind(OWNER, file["fileId"], file["bindings"][0]["bindingId"])
        elif action == "delete":
            files[1].delete(OWNER, file["fileId"])
        elif action == "version":
            with env.kb.transaction(OWNER) as db:
                db.execute("DELETE FROM local_file_locations WHERE file_id=?", (file["fileId"],))
        else:
            with env.control.transaction() as db:
                db.execute("UPDATE wb_auth_sessions SET revoked_at=1 WHERE user_id=?", (OWNER,))
        return output

    monkeypatch.setattr(api, "extract_page", changed)
    response = files[0].get(target(file), params=context(files, file))
    assert response.status_code == status, response.text
    assert not response.content.startswith(b"%PDF")
    assert_private(response)


def test_revalidates_during_stream_and_closes_both_fds(files, env, monkeypatch):
    _, file = published(files)
    route = page_route(files)
    request = Request(
        dict(
            type="http",
            method="GET",
            path=target(file),
            scheme="https",
            server=("workbench.sage.org.ai", 443),
            query_string=urlencode(context(files, file)).encode(),
            app=files[0].app,
            headers=[
                (k.lower().encode(), v.encode()) for k, v in harness.harness.headers(env).items()
            ],
        )
    )
    real = os.pread
    monkeypatch.setattr(api.os, "pread", lambda fd, count, offset: real(fd, min(count, 16), offset))

    async def exercise():
        response = await route.endpoint(file["fileId"], "2", request, env.members[OWNER])
        first = await anext(response.body_iterator)
        assert first.startswith(b"%PDF") and len(first) == 16
        files[1].delete(OWNER, file["fileId"])
        with pytest.raises(HTTPException) as error:
            await anext(response.body_iterator)
        assert error.value.status_code == 410
        await response.background()

    asyncio.run(exercise())


@pytest.mark.parametrize(
    "mutation,expected", [("missing", 404), ("hardlink", 503), ("symlink", 503), ("size", 503)]
)
def test_reuses_secure_original_fd_checks(files, tmp_path, mutation, expected):
    raw, file = published(files)
    path = raw_path(files, file)
    if mutation == "missing":
        path.unlink()
    elif mutation == "hardlink":
        os.link(path, tmp_path / "linked")
    elif mutation == "symlink":
        path.unlink()
        source = tmp_path / "external.pdf"
        source.write_bytes(raw)
        path.symlink_to(source)
    else:
        path.write_bytes(raw + b"changed")
    for method in ("GET", "HEAD"):
        response = files[0].request(method, target(file), params=context(files, file))
        assert response.status_code == expected, (mutation, response.text)
        assert_private(response)


def test_rechecks_original_fd_metadata_after_extraction(files, monkeypatch):
    _, file = published(files)
    real = api.extract_page

    def changed(*args, **kwargs):
        output = real(*args, **kwargs)
        with raw_path(files, file).open("ab") as original:
            original.write(b"mutation")
        return output

    monkeypatch.setattr(api, "extract_page", changed)
    response = files[0].get(target(file), params=context(files, file))
    assert (
        response.status_code == 503 and response.json()["detail"]["code"] == "storage_unavailable"
    )


def test_other_owner_cannot_read_or_probe_same_file(files, env):
    _, file = published(files)
    dependency = page_route(files).dependant.dependencies[0].call
    files[0].app.dependency_overrides[dependency] = lambda: env.members[harness.OTHER]
    try:
        for method in ("GET", "HEAD"):
            response = files[0].request(
                method,
                target(file),
                params=dict(manage="true", parseVersion="v1"),
                headers=harness.harness.headers(env, harness.OTHER),
            )
            assert response.status_code == 404
            assert_private(response)
    finally:
        del files[0].app.dependency_overrides[dependency]


def test_project_and_global_scope_reuse_same_page_and_revocation(files, env):
    _, file = published(files)
    service = files[1]
    project_session = env.kb.create_session(OWNER, study_id=env.studies[OWNER])
    independent = env.kb.create_session(OWNER)
    study_binding = service.bind(
        OWNER, file["fileId"], dict(scope="study", studyId=env.studies[OWNER])
    )
    binding = next(b for b in study_binding["file"]["bindings"] if b["scope"] == "study")
    params = dict(sessionId=project_session, parseVersion="v1")
    for method in ("GET", "HEAD"):
        assert files[0].request(method, target(file), params=params).status_code == 200
    service.unbind(OWNER, file["fileId"], binding["bindingId"])
    assert files[0].get(target(file), params=params).status_code == 403
    value = service.bind(OWNER, file["fileId"], dict(scope="global"))
    global_binding = next(b for b in value["file"]["bindings"] if b["scope"] == "global")
    params["sessionId"] = independent
    assert files[0].get(target(file), params=params).status_code == 200
    service.unbind(OWNER, file["fileId"], global_binding["bindingId"])
    assert files[0].head(target(file), params=params).status_code == 403
    # The original conversation association remains valid.
    assert files[0].head(target(file), params=context(files, file)).status_code == 200


@pytest.mark.parametrize(
    "style,expected",
    [
        ("zero_bs", 200),
        ("zero_border", 200),
        ("visible", 503),
        ("appearance", 503),
        ("uncertain", 503),
    ],
)
def test_cross_page_links_only_allow_proven_invisible_canvas_appearance(files, style, expected):
    with pymupdf.open(stream=document(), filetype="pdf") as doc:
        doc[1].insert_link(
            dict(
                kind=pymupdf.LINK_GOTO,
                **{"from": pymupdf.Rect(50, 80, 160, 110), "page": 0, "to": pymupdf.Point(20, 20)},
            )
        )
        intermediate = doc.tobytes()
    with pymupdf.open(stream=intermediate, filetype="pdf") as doc:
        xref = doc[1].get_links()[0]["xref"]
        if style == "zero_border":
            doc.xref_set_key(xref, "BS", "null")
            doc.xref_set_key(xref, "Border", "[0 0 0]")
        elif style == "visible":
            doc.xref_set_key(xref, "BS", "<< /W 1 /S /S >>")
        elif style == "appearance":
            appearance = doc.get_new_xref()
            doc.update_object(appearance, "<< /Type /XObject /Subtype /Form /BBox [0 0 110 30] >>")
            doc.update_stream(appearance, b"1 0 0 rg 0 0 110 30 re f")
            doc.xref_set_key(xref, "AP", f"<< /N {appearance} 0 R >>")
        elif style == "uncertain":
            doc.xref_set_key(xref, "BS", "null")
            doc.xref_set_key(xref, "Border", "null")
        raw = doc.tobytes()
    file = harness.ready(files, text=raw, filename="cross-page-links.pdf")
    response = files[0].get(target(file), params=context(files, file))
    assert response.status_code == expected, response.text
    if expected == 503:
        assert response.json()["detail"]["reason"] == "unsupported_structure"
        return
    with (
        pymupdf.open(stream=raw, filetype="pdf") as source,
        pymupdf.open(stream=response.content, filetype="pdf") as copied,
    ):
        assert len(copied) == 1 and not copied[0].get_links()
        for scale in (1, 1.5):
            before = source[1].get_pixmap(matrix=pymupdf.Matrix(scale, scale), annots=True)
            after = copied[0].get_pixmap(matrix=pymupdf.Matrix(scale, scale), annots=True)
            assert (after.width, after.height, after.samples) == (
                before.width,
                before.height,
                before.samples,
            )


def test_slow_responses_hold_slots_until_artifacts_are_closed(files, env):
    _, file = published(files)
    route = page_route(files)
    request = Request(
        dict(
            type="http",
            method="GET",
            path=target(file),
            scheme="https",
            server=("workbench.sage.org.ai", 443),
            query_string=urlencode(context(files, file)).encode(),
            app=files[0].app,
            headers=[
                (k.lower().encode(), v.encode()) for k, v in harness.harness.headers(env).items()
            ],
        )
    )

    async def exercise():
        responses = []
        try:
            for _ in range(2):
                responses.append(
                    await route.endpoint(file["fileId"], "2", request, env.members[OWNER])
                )
            with pytest.raises(HTTPException) as error:
                await route.endpoint(file["fileId"], "2", request, env.members[OWNER])
            assert error.value.status_code == 503 and error.value.detail["reason"] == "busy"
        finally:
            for response in responses:
                # Covers a response abandoned before its body iterator even starts.
                await response.background()

    asyncio.run(exercise())
    assert files[0].get(target(file), params=context(files, file)).status_code == 200


@pytest.mark.parametrize("cancel", ["task", "scope", "repeated", "before_return"])
def test_cancelled_request_keeps_worker_source_fd_valid_and_discards_output(
    files, env, monkeypatch, cancel
):
    _, file = published(files)
    route = page_route(files)
    request = Request(
        dict(
            type="http",
            method="GET",
            path=target(file),
            scheme="https",
            server=("workbench.sage.org.ai", 443),
            query_string=urlencode(context(files, file)).encode(),
            app=files[0].app,
            headers=[
                (k.lower().encode(), v.encode()) for k, v in harness.harness.headers(env).items()
            ],
        )
    )
    started, release, done = threading.Event(), threading.Event(), threading.Event()
    output_closed = threading.Event()
    failures = []
    sources, worker_fds, output_fds = [], [], []
    inputs = SourceDescriptors(sources, monkeypatch)
    outputs = []
    real = api.extract_page
    run_sync = api.to_thread.run_sync
    original_descriptor = files[1].original_descriptor
    output_close = page_transport.PageOutput.close

    def opened(*args, **kwargs):
        source, info = original_descriptor(*args, **kwargs)
        sources.append(source)
        return source, info

    def closed(output):
        descriptor = output.descriptor
        output_close(output)
        if descriptor in output_fds:
            output_closed.set()

    def extracted(descriptor, *args, **kwargs):
        output = real(descriptor, *args, **kwargs)
        output_fds.append(output.descriptor)
        outputs.append(weakref.ref(output))
        return output

    def delayed(descriptor, *args, **kwargs):
        worker_fds.append(descriptor)
        try:
            # Also cancel with an anonymous output and slot already owned by
            # the worker, before the request can pick up its returned result.
            output = extracted(descriptor, *args, **kwargs) if cancel == "before_return" else None
            started.set()
            assert release.wait(START_TIMEOUT)
            assert os.fstat(descriptor).st_size == file["byteLength"]
            return output if output is not None else extracted(descriptor, *args, **kwargs)
        except BaseException as error:
            failures.append(error)
            raise

    async def tracked(work, *args, **kwargs):
        if getattr(work, "__name__", None) != "work":
            return await run_sync(work, *args, **kwargs)

        def finished():
            try:
                return work()
            finally:
                done.set()

        return await run_sync(finished, *args, **kwargs)

    monkeypatch.setattr(api, "extract_page", delayed)
    monkeypatch.setattr(api.to_thread, "run_sync", tracked)
    monkeypatch.setattr(files[1], "original_descriptor", opened)
    monkeypatch.setattr(page_transport.PageOutput, "close", closed)

    async def exercise():
        scopes, cancellations = [], []

        async def scoped_request():
            with anyio.CancelScope() as scope:
                scopes.append(scope)
                try:
                    return await route.endpoint(file["fileId"], "2", request, env.members[OWNER])
                except asyncio.CancelledError:
                    cancellations.append(True)
                    raise

        task = asyncio.create_task(
            scoped_request()
            if cancel == "scope"
            else route.endpoint(file["fileId"], "2", request, env.members[OWNER])
        )
        try:
            assert await asyncio.to_thread(started.wait, START_TIMEOUT)
            if cancel == "scope":
                scopes[0].cancel()
            else:
                for _ in range(3 if cancel == "repeated" else 1):
                    task.cancel()
            done_set, _ = await asyncio.wait((task,), timeout=CANCEL_TIMEOUT)
            assert task in done_set
            assert not done.is_set()
            if cancel == "scope":
                assert await task is None
                assert scopes[0].cancelled_caught and cancellations == [True]
            else:
                with pytest.raises(asyncio.CancelledError):
                    await task
            assert len(sources) == 1 and sources[0].closed
            assert len(worker_fds) == 1
            assert os.fstat(worker_fds[0]).st_size == file["byteLength"]
        finally:
            release.set()
            try:
                assert await asyncio.to_thread(done.wait, START_TIMEOUT)
            finally:
                try:
                    finished, _ = await asyncio.wait((task,), timeout=START_TIMEOUT)
                    assert task in finished
                    if task.cancelled():
                        with pytest.raises(asyncio.CancelledError):
                            await task
                    else:
                        response = task.result()
                        if response is not None:
                            response.close()
                finally:
                    assert await asyncio.to_thread(output_closed.wait, START_TIMEOUT)

    try:
        asyncio.run(exercise())
        assert not failures
        assert len(output_fds) == len(inputs.records) == 1
        inputs.assert_closed()
        for reference in outputs:
            output = reference()
            assert output is None or output.descriptor is None
        acquired = 0
        try:
            for _ in range(2):
                assert page_transport._PAGE_SLOTS.acquire(blocking=False)
                acquired += 1
        finally:
            for _ in range(acquired):
                page_transport._PAGE_SLOTS.release()
    finally:
        inputs.finish()


class SourceDescriptors:
    """Observe source dup ownership and atomically reuse closed FDs as sentinels."""

    def __init__(self, sources, monkeypatch):
        self.records = []
        self._active = True
        self._lock = threading.Lock()
        self._close = os.close
        self._sentinel = os.open(os.devnull, os.O_RDONLY)
        self._identity = self.identity(self._sentinel)
        self._gc_enabled = gc.isenabled()
        duplicate = os.dup

        def tracked_dup(descriptor):
            result = duplicate(descriptor)
            if not self._active:
                return result
            # Request-side duplication runs in the event loop; output creation
            # runs in the worker. Match the actual live source as well.
            try:
                asyncio.get_running_loop()
            except RuntimeError:
                return result
            if any(not source.closed and source.fileno() == descriptor for source in sources):
                with self._lock:
                    self.records.append(
                        SimpleNamespace(fd=result, closes=0, identity=self.identity(result))
                    )
            return result

        def tracked_close(descriptor):
            if not self._active:
                self._close(descriptor)
                return
            with self._lock:
                record = next((record for record in self.records if record.fd == descriptor), None)
                if record is not None:
                    record.closes += 1
                    if record.closes == 1:
                        # dup2 atomically closes the owned source and reuses
                        # its number. No other thread can steal an open/close
                        # gap, and a later close will damage this sentinel.
                        os.dup2(self._sentinel, descriptor, inheritable=False)
                        return
            self._close(descriptor)

        monkeypatch.setattr(api.os, "dup", tracked_dup)
        monkeypatch.setattr(api.os, "close", tracked_close)
        gc.disable()

    @staticmethod
    def identity(descriptor):
        info = os.fstat(descriptor)
        return info.st_dev, info.st_ino, info.st_mode, info.st_rdev

    def assert_open(self):
        for record in self.records:
            assert record.closes == 0
            assert self.identity(record.fd) == record.identity

    def assert_closed(self):
        assert self.identity(self._sentinel) == self._identity
        for record in self.records:
            assert record.closes == 1
            assert self.identity(record.fd) == self._identity

    def finish(self):
        try:
            # Pressure assertions have finished and request tasks/retained
            # exceptions have left their scope. Detect delayed finalizer closes.
            gc.collect()
            self.assert_closed()
        finally:
            self._active = False
            try:
                for record in self.records:
                    try:
                        identity = self.identity(record.fd)
                    except OSError:
                        continue
                    if identity in {self._identity, record.identity}:
                        self._close(record.fd)
            finally:
                self._close(self._sentinel)
                if self._gc_enabled:
                    gc.enable()


def assert_page_slots_free():
    acquired = 0
    try:
        for _ in range(2):
            assert page_transport._PAGE_SLOTS.acquire(blocking=False)
            acquired += 1
    finally:
        for _ in range(acquired):
            page_transport._PAGE_SLOTS.release()


@pytest.fixture
def cancellation_page(files, env, monkeypatch):
    _, file = published(files)
    route = page_route(files)
    request = Request(
        dict(
            type="http",
            method="GET",
            path=target(file),
            scheme="https",
            server=("workbench.sage.org.ai", 443),
            query_string=urlencode(context(files, file)).encode(),
            app=files[0].app,
            headers=[
                (k.lower().encode(), v.encode()) for k, v in harness.harness.headers(env).items()
            ],
        )
    )
    case = SimpleNamespace(
        file=file,
        release=threading.Event(),
        sources=[],
        inputs=[],
        outputs=[],
        closed=[],
        workers=[],
        callbacks=[],
        failures=[],
        limiter=None,
        real_extract=api.extract_page,
    )
    descriptors = SourceDescriptors(case.sources, monkeypatch)
    case.descriptors = descriptors
    case.inputs = descriptors.records
    original_descriptor = files[1].original_descriptor
    run_sync, output_close = api.to_thread.run_sync, page_transport.PageOutput.close

    def opened(*args, **kwargs):
        source, info = original_descriptor(*args, **kwargs)
        case.sources.append(source)
        return source, info

    def output_closed(output):
        descriptor = output.descriptor
        try:
            output_close(output)
        finally:
            if descriptor is not None:
                case.closed.append(id(output))

    async def tracked(work, *args, **kwargs):
        if getattr(work, "__name__", None) != "work":
            return await run_sync(work, *args, **kwargs)
        worker = SimpleNamespace(started=threading.Event(), done=threading.Event())
        case.workers.append(worker)
        case.callbacks.append(work)

        def finished():
            worker.started.set()
            try:
                result = work()
                assert result is None  # Future must never own the output.
                return None
            except BaseException as error:
                case.failures.append(error)
                raise
            finally:
                worker.done.set()

        if case.limiter is not None:
            kwargs["limiter"] = case.limiter
        return await run_sync(finished, *args, **kwargs)

    def call():
        return route.endpoint(file["fileId"], "2", request, env.members[OWNER])

    case.call = call
    monkeypatch.setattr(files[1], "original_descriptor", opened)
    monkeypatch.setattr(api.to_thread, "run_sync", tracked)
    monkeypatch.setattr(page_transport.PageOutput, "close", output_closed)
    try:
        yield case
    finally:
        case.release.set()
        try:
            for worker in case.workers:
                if worker.started.is_set():
                    assert worker.done.wait(START_TIMEOUT)
        finally:
            try:
                for reference in case.outputs:
                    output = reference()
                    if output is not None:
                        output.close()
            finally:
                descriptors.finish()


@pytest.mark.parametrize("cancel", ["scope", "task", "unconsumed"])
@pytest.mark.parametrize("stage", ["before_output", "before_return"])
def test_retained_cancellations_release_outputs_without_gc(
    cancellation_page, files, monkeypatch, cancel, stage
):
    case = cancellation_page

    async def exercise():
        ready = [threading.Event(), threading.Event()]
        lock = threading.Lock()
        scopes, errors, tasks = [], [], []
        next_worker = 0

        def extract(descriptor, *args, **kwargs):
            nonlocal next_worker
            with lock:
                index = next_worker
                next_worker += 1

            def make():
                output = case.real_extract(descriptor, *args, **kwargs)
                case.outputs.append(weakref.ref(output))
                return output

            output = make() if stage == "before_return" else None
            ready[index].set()
            assert case.release.wait(START_TIMEOUT)
            assert os.fstat(descriptor).st_size == case.file["byteLength"]
            return output if output is not None else make()

        async def scoped():
            with anyio.CancelScope() as scope:
                scopes.append(scope)
                try:
                    return await case.call()
                except asyncio.CancelledError as error:
                    errors.append(error)
                    raise

        monkeypatch.setattr(api, "extract_page", extract)
        try:
            for started in ready:
                tasks.append(asyncio.create_task(scoped() if cancel == "scope" else case.call()))
                assert await asyncio.to_thread(started.wait, START_TIMEOUT)
            for scope in scopes:
                scope.cancel()
            if cancel != "scope":
                for task in tasks:
                    task.cancel()
            done, _ = await asyncio.wait(tasks, timeout=CANCEL_TIMEOUT)
            assert len(done) == 2
            assert not any(worker.done.is_set() for worker in case.workers)
            if cancel == "task":
                for task in tasks:
                    try:
                        await task
                    except asyncio.CancelledError as error:
                        errors.append(error)
            assert cancel == "unconsumed" or len(errors) == 2
            assert all(source.closed for source in case.sources)
            assert len(case.inputs) == 2
            case.descriptors.assert_open()
            case.release.set()
            for worker in case.workers:
                assert await asyncio.to_thread(worker.done.wait, START_TIMEOUT)
            assert not gc.isenabled()
            assert len(case.outputs) == len(case.closed) == 2
            for reference in case.outputs:
                output = reference()
                assert output is None or output.descriptor is None
            case.descriptors.assert_closed()
            assert not case.failures
            assert_page_slots_free()
            # Keep errors and the unconsumed tasks alive through a real GET.
            monkeypatch.setattr(api, "extract_page", case.real_extract)
            response = files[0].get(target(case.file), params=context(files, case.file))
            assert response.status_code == 200, response.text
            assert response.content.startswith(b"%PDF")
            assert len(tasks) == 2
            assert cancel == "unconsumed" or all(error.__traceback__ for error in errors)
            case.descriptors.assert_closed()
            assert_page_slots_free()
        finally:
            case.release.set()
            try:
                for task in tasks:
                    if not task.done():
                        task.cancel()
                await asyncio.gather(*tasks, return_exceptions=True)
            finally:
                for worker in case.workers:
                    if worker.started.is_set():
                        assert await asyncio.to_thread(worker.done.wait, START_TIMEOUT)

    asyncio.run(exercise())


def test_queued_cancellation_closes_unclaimed_input_without_gc(cancellation_page, monkeypatch):
    case = cancellation_page

    async def exercise():
        limiter = anyio.CapacityLimiter(1)
        case.limiter = limiter
        queued = asyncio.Event()
        acquire = type(limiter).acquire_on_behalf_of
        errors = []

        async def waiting(current, borrower):
            if current is limiter:
                queued.set()
            await acquire(current, borrower)

        def forbidden(*args, **kwargs):
            raise AssertionError("An abandoned queued callback must not extract")

        monkeypatch.setattr(api, "extract_page", forbidden)
        task = None
        try:
            async with limiter:
                monkeypatch.setattr(type(limiter), "acquire_on_behalf_of", waiting)
                task = asyncio.create_task(case.call())
                await asyncio.wait_for(queued.wait(), START_TIMEOUT)
                assert limiter.statistics().tasks_waiting == 1
                task.cancel()
                done, _ = await asyncio.wait((task,), timeout=CANCEL_TIMEOUT)
                assert task in done
                try:
                    await task
                except asyncio.CancelledError as error:
                    errors.append(error)
                assert len(errors) == 1 and errors[0].__traceback__
                assert not gc.isenabled()
                assert len(case.inputs) == 1
                case.descriptors.assert_closed()
                assert all(source.closed for source in case.sources)
                assert not any(worker.started.is_set() for worker in case.workers)
            # Simulate dispatch racing with cancellation after queue release.
            assert await asyncio.to_thread(case.callbacks[0]) is None
            assert case.inputs[0].closes == 1
            case.descriptors.assert_closed()
            assert not case.outputs and not case.failures
            assert_page_slots_free()
        finally:
            if task is not None:
                if not task.done():
                    task.cancel()
                await asyncio.gather(task, return_exceptions=True)

    asyncio.run(exercise())


def test_page_input_stays_raw_and_sentinel_survives_success(cancellation_page, files):
    case = cancellation_page
    tree = ast.parse(inspect.getsource(api.build_local_files_router))
    produce = next(
        node
        for node in ast.walk(tree)
        if isinstance(node, ast.AsyncFunctionDef) and node.name == "produce"
    )
    assert not any(
        isinstance(node, ast.Call)
        and isinstance(node.func, ast.Attribute)
        and node.func.attr == "fdopen"
        for node in ast.walk(produce)
    )
    response = files[0].get(target(case.file), params=context(files, case.file))
    assert response.status_code == 200, response.text
    assert response.content.startswith(b"%PDF")
    assert len(case.inputs) == 1
    case.descriptors.assert_closed()
    assert_page_slots_free()


def test_dup_failure_preserves_independent_sentinel(cancellation_page, monkeypatch):
    case = cancellation_page

    def broken(descriptor):
        raise OSError("source duplication failed")

    monkeypatch.setattr(api.os, "dup", broken)
    with pytest.raises(OSError, match="source duplication failed"):
        asyncio.run(case.call())
    assert not case.inputs and not case.workers
    assert all(source.closed for source in case.sources)
    case.descriptors.assert_closed()
    assert_page_slots_free()
