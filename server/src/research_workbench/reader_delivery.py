"""Public read models. All byte representations are prepared before publication."""

from __future__ import annotations

import base64
import gzip
import hashlib
import re
import zlib
from dataclasses import dataclass
from functools import lru_cache
from typing import Literal

from fastapi import APIRouter, Request
from pydantic import BaseModel, ConfigDict, Field
from starlette.responses import Response

from .public_content_search import PublicationIndex
from .reader_index import PAGES, ReaderIndex, encode
from .reader_lookup import LookupIndex, add_lookup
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
    r"|(?:topics|group-mods)(?:/[a-z0-9-]+)?|rsi-support|contributors"
    r"|workloads(?:/[a-zA-Z0-9_~!@.-]+)*|feedback(?:-source/[a-z0-9-]+)?"
    r"|research(?:/archives|/admin)?|login|register)/?"
)
PRIVATE = {"/research", "/research/admin", "/research/archives", "/login", "/register", "/feedback"}
VARIANT = re.compile(
    r"/group-mods\?researchMod=[a-z0-9][a-z0-9-]{0,63}(?:&section=compare)?"
    r"|/topics/(?:aclgraph|operator-optimization|speculative-decoding)\?view=analysis"
)


@dataclass(frozen=True)
class Representation:
    tail: bytes
    etag: str
    prefix: bytes = b""

    @property
    def size(self):
        return len(self.prefix) + len(self.tail)

    @property
    def body(self):
        return self.prefix + self.tail

    @classmethod
    def of(cls, tail, prefix=b""):
        digest = hashlib.sha256(prefix)
        digest.update(tail)
        return cls(tail, '"sha256-' + digest.hexdigest() + '"', prefix)


@dataclass(frozen=True)
class Document:
    identity: Representation
    compressed: Representation


class DocumentPrefix:
    """Reuse a public header across documents without combining gzip members."""

    def __init__(self, header):
        self.header = header
        self.encoder = zlib.compressobj(level=6, wbits=31)
        self.compressed = self.encoder.compress(header)

    def finish(self, tail):
        # The copy retains the sliding dictionary and CRC of the common
        # header. Store the wire response whole for the hot, compressed path.
        encoder = self.encoder.copy()
        wire = self.compressed + encoder.compress(tail) + encoder.flush()
        return Document(Representation.of(tail, self.header), Representation.of(wire))


@dataclass(frozen=True)
class ReaderPublication:
    index: ReaderIndex
    shell: Document
    pages: dict[str, Document]
    search: PublicationIndex | None
    lookup: LookupIndex | None = None

    def entry(self, path, query):
        # Never hand a link to a pinned revision or a filter the default markup.
        path = "/" if path == "/index.html" else path.rstrip("/") or "/"
        if query and path not in PRIVATE:
            if len(query) > 128 or not query.isascii():
                return self.shell
            path += "?" + query.decode("ascii")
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


def route_assets(root, files, defaults, variants):
    """Share sealed styles and retain only exact, public module hints."""
    if not isinstance(variants, dict) or len(variants) > 256:
        raise ReleaseValidationError("reader_variants")
    sheets, groups = {}, {}

    def styles(assets):
        names = tuple(asset for asset in assets if asset.endswith(".css"))
        if names not in groups:
            for name in names:
                if name not in sheets:
                    sheets[name] = inline_style(root, files, name)
            groups[names] = b"".join(sheets[name] for name in names)
        return groups[names]

    routes = {route: styles(assets) for route, assets in defaults.items()}
    preloads = {}
    for route, assets in variants.items():
        if (
            not VARIANT.fullmatch(route)
            or not isinstance(assets, list)
            or not 1 <= len(assets) <= 96
        ):
            raise ReleaseValidationError("reader_variant")
        links = []
        for asset in assets:
            if (
                not isinstance(asset, str)
                or asset not in files
                or not re.fullmatch(r"assets/[\w.-]+\.(?:js|css)", asset, re.ASCII)
            ):
                raise ReleaseValidationError("reader_variant_asset")
            if asset.endswith(".js"):
                links.append(
                    b'<link rel="modulepreload" crossorigin href="/' + asset.encode("ascii") + b'">'
                )
        preloads[route] = b"".join(links)
        routes[route] = styles(assets)
    return routes, preloads


class ReaderTemplate:
    """Only an audited website contributes markup. An overlay supplies JSON, never HTML."""

    def __init__(self, root, files, *, prepare_search=False, defer_fallback=False):
        self.prepare_search = prepare_search
        self.config = strict_json_loads(verified(root, files, "reader/config.json"))
        variants = self.config.pop("variants", {})
        self.preloads = {}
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
            self.styles, self.preloads = route_assets(root, files, strict_json_loads(raw), variants)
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
            shared = START + encode(seed) + END
            shell = DocumentPrefix(self.before).finish(shared + self.after)
            rendered = self.before.replace(b"<html ", b'<html data-rendered="" ', 1)
            documents = {}

            @lru_cache(maxsize=4)
            def template(styles):
                return DocumentPrefix(rendered + styles)

            def styled(path, route, body):
                # A direct visit knows its own annotation revision. Keep it
                # in this document only; navigations use the bounded query.
                local = shared
                if path in index.pages and path not in PRIVATE:
                    local = START + encode(dict(seed, page=[path, index.pages[path]])) + END
                prefix = template(self.styles.get(route, b""))
                return prefix.finish(self.preloads.get(path, b"") + local + body)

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
                    and "?" not in path
                    and (path == "/topics/pipeline-reordering" or path[8:] in index.topic_by_id)
                ]
                variants = [
                    path
                    for path in self.preloads
                    if path.startswith("/group-mods?")
                    or path.partition("?")[0][8:] in index.topic_by_id
                ]
                for path, content, report in render(
                    self.node, self.program, seed, read, guides=guides, variants=variants
                ):
                    markup = (
                        b'<div id="root" data-route="'
                        + path.replace("&", "&amp;").encode("ascii")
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
                    if path.startswith("/workloads/"):
                        route = "/workloads"
                    documents[path] = styled(path, route, self.after.replace(MOUNT, markup))
            search = None
            if self.prepare_search and PAGES in files:
                search = PublicationIndex.build(files, lambda path: strict_json_loads(read(path)))
            lookup = LookupIndex.build(index, search) if search is not None else None
            return ReaderPublication(index, shell, documents, search, lookup)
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

    add_lookup(router, publication, response)
    return router
