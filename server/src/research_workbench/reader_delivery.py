"""Public read models. All byte representations are prepared before publication."""

from __future__ import annotations

import base64
import gzip
import hashlib
import re
from dataclasses import dataclass
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.responses import Response

from .public_content_search import PublicationIndex
from .reader_index import PAGES, ReaderIndex, encode
from .reader_render import render
from .report_release import MAX_JSON_BYTES, ReleaseValidationError, SafeDirectory, strict_json_loads
from .security import CSP, error_response

START = b'<script type="application/json" id="reader-seed">'
END = b"</script>"
BOOTSTRAP = b'<script id="reader-start">'
ROUTES = b'<script type="application/json" id="reader-routes">'
MOUNT = b'<div id="root"></div>'
STYLE = re.compile(
    rb'<link rel="stylesheet" data-site-style crossorigin href="/(assets/[\w.-]+\.css)">'
)
ROUTE = re.compile(
    r"/(?:reports(?:/(?:latest|[0-9]{4}-[0-9]{2}-[0-9]{2}))?"
    r"|(?:topics|group-mods)(?:/[a-z0-9-]+)?|contributors"
    r"|workloads(?:/[a-zA-Z0-9_~!@.-]+)*|feedback(?:-source/[a-z0-9-]+)?"
    r"|research(?:/archives|/admin)?|login|register)/?"
)
PRIVATE = {"/research", "/research/admin", "/research/archives", "/login", "/register", "/feedback"}


@dataclass(frozen=True)
class Representation:
    body: bytes
    etag: str

    @classmethod
    def of(cls, data):
        return cls(data, '"sha256-' + hashlib.sha256(data).hexdigest() + '"')


@dataclass(frozen=True)
class Document:
    identity: Representation
    compressed: Representation

    @classmethod
    def of(cls, data):
        return cls(
            Representation.of(data),
            Representation.of(gzip.compress(data, compresslevel=6, mtime=0)),
        )


@dataclass(frozen=True)
class ReaderPublication:
    index: ReaderIndex
    shell: Document
    pages: dict[str, Document]
    search: PublicationIndex | None

    def entry(self, path, query):
        # Never hand a link to a pinned revision or a filter the default markup.
        path = "/" if path == "/index.html" else path.rstrip("/") or "/"
        if query and path not in PRIVATE:
            return self.shell
        return self.pages.get(path, self.shell)


def verified(root, files, name):
    meta = files[name]
    raw = root.read(name, size=meta["size"], limit=MAX_JSON_BYTES)
    if hashlib.sha256(raw).hexdigest() != meta["sha256"]:
        raise ReleaseValidationError("reader_hash")
    return raw


def inline_style(root, files, asset):
    """Inline only sealed build output. Live report text is never treated as CSS."""
    if asset not in files or not re.fullmatch(r"assets/[\w.-]+\.css", asset, re.ASCII):
        raise ReleaseValidationError("reader_style")
    body = verified(root, files, asset)
    if not body.strip() or b"</style" in body.lower():
        raise ReleaseValidationError("reader_style")
    return b'<style data-site-href="/' + asset.encode("ascii") + b'">' + body + b"</style>"


class ReaderTemplate:
    """Only an audited website contributes markup. An overlay supplies JSON, never HTML."""

    def __init__(self, root, files, *, prepare_search=False, defer_fallback=False):
        self.prepare_search = prepare_search
        self.config = strict_json_loads(verified(root, files, "reader/config.json"))
        self.pages = verified(root, files, PAGES)
        self.before, start, tail = verified(root, files, "index.html").partition(START)
        original, end, self.after = tail.partition(END)
        if not start or not end or START in self.after:
            raise ReleaseValidationError("reader_template")
        self.baseline = strict_json_loads(original)["key"]
        self.csp = None
        self.program = None
        self.styles = {}
        if "reader/render.cjs" in files:
            self.program = verified(root, files, "reader/render.cjs")
            self.node = root.path.parent / "renderer/node"
            _, begin, script = self.before.partition(BOOTSTRAP)
            code, close, _ = script.partition(END)
            if not begin or not close or self.after.count(MOUNT) != 1:
                raise ReleaseValidationError("reader_bootstrap")
            digest = base64.b64encode(hashlib.sha256(code).digest()).decode("ascii")
            self.csp = CSP.replace("script-src 'self'", f"script-src 'self' 'sha256-{digest}'")
            self.before = self.before.replace(
                b"<html ", b'<html data-reader="" data-edition="workbench" ', 1
            )
            _, marker, mapping = self.before.partition(ROUTES)
            raw, closed, _ = mapping.partition(END)
            if not marker or not closed:
                raise ReleaseValidationError("reader_routes")
            self.before = STYLE.sub(
                lambda m: inline_style(root, files, m[1].decode("ascii")), self.before
            )
            for route, assets in strict_json_loads(raw).items():
                self.styles[route] = b"".join(
                    inline_style(root, files, asset) for asset in assets if asset.endswith(".css")
                )
        self._sealed = root.path, files
        self._baseline_files = {}
        # Always bind the seed to the sealed index. If a publication manager
        # owns startup, it selects which edition needs SSR and full-text search.
        self.fallback = self.build(root, files, baseline=True, index_only=defer_fallback)

    def prepare(self, snapshot):
        if snapshot is None:
            if self.fallback is None:
                directory, files = self._sealed
                with SafeDirectory(directory) as root:
                    self.fallback = self.build(root, files, baseline=True)
            return self.fallback
        # Live snapshots are already hash-verified. Reuse the sealed release's
        # immutable objects only when every consumed asset is byte-identical,
        # including the current reports embedded in the pre-rendered pages.
        if self.fallback is not None and all(
            snapshot.files.get(path, {}).get("sha256") == digest
            or (path == PAGES and path not in snapshot.files)
            for path, digest in self._baseline_files.items()
        ):
            return self.fallback
        return self.build(snapshot.root, snapshot.files)

    def build(self, root, files, *, baseline=False, index_only=False):
        def read(path):
            if baseline:
                self._baseline_files[path] = files[path]["sha256"]
            return (
                self.pages if path == PAGES and path not in files else verified(root, files, path)
            )

        try:
            index = ReaderIndex(read, **self.config)
            if baseline and index.key != self.baseline:
                raise ReleaseValidationError("reader_batch")
            if index_only:
                return None
            seed = dict(index.seed, server=True)
            head = self.before + START + encode(seed) + END
            documents = {}

            def styled(path, route, body):
                # A direct visit knows its own annotation revision. Keep it
                # in this document only; navigations use the bounded query.
                page_head = head
                if path in index.pages and path not in PRIVATE:
                    page_seed = dict(seed, page=[path, index.pages[path]])
                    page_head = self.before + START + encode(page_seed) + END
                marked = page_head.replace(
                    b"<html ", b'<html data-rendered-path="' + path.encode("ascii") + b'" ', 1
                )
                return Document.of(marked + self.styles.get(route, b"") + body)

            # Private routes share only build-time CSS. Identity and content
            # are supplied by separate, authorised no-store requests.
            for path in PRIVATE.intersection(self.styles):
                documents[path] = styled(path, path, self.after)
            if self.program and self.node.is_file():
                # Guide paths must be known by the sealed application and
                # present in this publication. The pipeline guide is static.
                guides = [
                    path
                    for path in self.styles
                    if path.startswith("/topics/")
                    and (path == "/topics/pipeline-reordering" or path[8:] in index.topic_by_id)
                ]
                for path, content, report in render(
                    self.node, self.program, seed, read, guides=guides
                ):
                    markup = (
                        b'<div id="root" data-route="'
                        + path.encode("ascii")
                        + b'">'
                        + content
                        + b"</div>"
                    )
                    if report is not None:
                        markup += (
                            b'<script type="application/json" id="reader-report">'
                            + encode(report)
                            + END
                        )
                    route = "daily" if path.startswith("/reports/") else path
                    documents[path] = styled(path, route, self.after.replace(MOUNT, markup))
            search = None
            if self.prepare_search and PAGES in files:
                search = PublicationIndex.build(files, lambda path: strict_json_loads(read(path)))
            return ReaderPublication(index, Document.of(head + self.after), documents, search)
        except ReleaseValidationError:
            raise
        except (
            TypeError,
            ValueError,
            KeyError,
            AttributeError,
            IndexError,
            StopIteration,
        ) as error:
            raise ReleaseValidationError("reader_projection") from error


class ReaderQuery(BaseModel):
    model_config = ConfigDict(extra="forbid", strict=True)
    key: str = Field(pattern=r"^[a-f0-9]{64}$")
    kind: Literal["command", "archive", "evidence", "page", "topic"]
    category: Literal["all", "topic", "pr", "mod", "directory"] = "all"
    id: str = Field(default="", pattern=r"^[a-z0-9][a-z0-9-]{0,127}$")
    query: str = Field(default="", max_length=512)
    source: str = Field(default="", max_length=128)
    repo: str = Field(default="", max_length=32)
    month: str = Field(default="", max_length=7)
    stage: str = Field(default="", max_length=64)
    day: str = Field(default="", max_length=10)
    start: str = Field(default="", max_length=10)
    end: str = Field(default="", max_length=10)
    offset: int = Field(default=0, ge=0, le=1_000_000)
    limit: int = Field(default=40, ge=1, le=96)
    route: str = Field(default="", max_length=4096)

    def execute(self, index):
        needle = self.query.strip()
        if self.kind == "command":
            return index.command(needle, min(self.limit, 40), self.category)
        if self.kind == "evidence":
            return index.evidence(
                start=self.start,
                end=self.end,
                day=self.day,
                source=self.source,
                stage=self.stage,
                query=needle,
                offset=self.offset,
                limit=self.limit,
            )
        if self.kind == "archive":
            return index.archive(
                month=self.month,
                repo=self.repo,
                stage=self.stage,
                query=needle,
                offset=self.offset,
                limit=self.limit,
            )
        if self.kind == "topic":
            topic = index.topic_by_id.get(self.id)
            return dict(schemaVersion=index.topic_schema, topics=[topic] if topic else [])
        return dict(version=index.pages.get(self.route))


def reader_router(publication, negotiate):
    router = APIRouter(prefix="/api/reader")

    @router.get("/snapshot")
    def snapshot(request: Request):
        index = publication().index
        tag = f'W/"{index.key}"'
        if request.headers.get("if-none-match") in (tag, tag[2:]):
            return Response(status_code=304, headers={"ETag": tag, "Vary": "Accept-Encoding"})
        return response(dict(index.seed, server=True), request, {"ETag": tag})

    # Search terms and selection routes stay out of URLs and access logs.
    @router.post("/query")
    def query(body: ReaderQuery, request: Request):
        index = publication().index
        if index.key != body.key:
            return error_response(409, "snapshot_changed", "日报已更新，请重新加载。")
        return response(body.execute(index), request, {})

    def response(data, request, headers):
        raw = encode(data)
        encoding = negotiate(request.headers.getlist("accept-encoding"), True)
        if encoding is None:
            return error_response(406, "not_acceptable", "No acceptable representation.")
        if encoding == "gzip":
            raw = gzip.compress(raw, compresslevel=3, mtime=0)
            headers["Content-Encoding"] = "gzip"
        headers["Vary"] = "Accept-Encoding"
        return Response(raw, media_type="application/json", headers=headers)

    return router
