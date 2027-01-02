"""Serve sealed public bytes through opened FDs, with representation-specific validators."""

import hashlib
import mimetypes
import os
import re
from contextlib import nullcontext
from pathlib import Path

from starlette.exceptions import HTTPException
from starlette.responses import Response, StreamingResponse

from .blocking import drain_thread
from .http_ranges import byte_range
from .reader_delivery import PRIVATE, ROUTE, ReaderTemplate
from .report_release import (
    CHUNK_SIZE,
    ENCODINGS_MANIFEST,
    ENCODINGS_MANIFEST_SCHEMA,
    HEX64,
    MAX_JSON_BYTES,
    REPORTS_V2,
    SafeDirectory,
    is_immutable_report_path,
    is_internal_path,
    safe_relative_path,
    strict_json_loads,
    validate_encodings,
    validate_schema,
    verify_stream,
)
from .security import (
    CANONICAL_PATH_KEY,
    STATIC_CACHE_MARKER_KEY,
    CacheTier,
    StaticCacheMarker,
    canonicalize_request_path,
    error_response,
    is_forbidden_path,
)

RECEIPT_NAME = "workbench-release.json"
ASSET_MEMORY = 24 * 1024 * 1024
VITE_HASH = re.compile(
    r"^assets/[A-Za-z0-9._-]+-(?:[0-9a-f]{8,}|(?=[A-Za-z0-9_-]{8,}\.)(?=.*[A-Z0-9_])[A-Za-z0-9_-]{8,})\.[A-Za-z0-9]+$"
)


def _startup_assets(root, files, encodings, native):
    """Reserve memory once per process for verified client code, never user requests."""

    # Prefer the wire representation, then small identity bodies. Retired
    # clients and oversized shards continue through the same FD-backed path.
    def priority(name):
        return (not name.endswith((".css", ".js", ".mjs")), files[name]["size"], name)

    ordered = sorted(native, key=priority)
    first = [encodings[name]["gzipPath"] if name in encodings else name for name in ordered]
    other = [name for name in ordered if name in encodings]
    budget = ASSET_MEMORY
    bodies = {}
    for name in first + other:
        metadata = files[name]
        size = metadata["size"]
        if size > budget:
            continue
        body = root.read(name, size=size, limit=size)
        if hashlib.sha256(body).hexdigest() != metadata["sha256"]:
            raise ValueError("workbench asset changed during startup")
        bodies[name] = body
        budget -= size
    return bodies


PAGE_RECOVERY_EXCLUDED_ROOTS = frozenset(
    {
        "assets",
        "card-evidence",
        "encoded",
        "word-reports",
        "reader",
        "group-research",
        "feedback-pages",
        "topic-papers",
        "topic-reports",
        "data",
        "evidence",
        "analysis-text",
    }
)


def is_recovery_page_path(path):
    """Only extension-less, public-looking page paths get the HTML 404 shell."""
    parts = path.split("/")
    return (
        bool(parts)
        and all(part and "." not in part for part in parts)
        and (parts[0].casefold() not in PAGE_RECOVERY_EXCLUDED_ROOTS)
    )


def cache_tier(path, immutable_assets):
    name = path.lstrip("/")
    if path in {"/", "/index.html"}:
        return CacheTier.HTML_ENTRY
    if (
        name in immutable_assets
        or is_immutable_report_path(name)
        or re.fullmatch(r"word-reports/topic-index/[0-9a-f]{64}/[a-z0-9-]+\.json", name)
        or re.fullmatch(r"reader/[0-9a-f]{64}/[a-z]+\.json", name)
        or re.fullmatch(r"group-research/versions/[0-9a-f]{64}/.+", name)
    ):
        return CacheTier.IMMUTABLE
    if name in {
        "word-reports/catalog.json",
        "word-reports/flow-index.json",
        "word-reports/topics.json",
        "group-research/index.json",
    }:
        return CacheTier.INDEX_SHORT
    if name == "theme-init.js" or name.startswith(("evidence/", "data/")):
        return CacheTier.STATIC_MEDIUM
    return CacheTier.NO_STORE


def _header_values(scope, name):
    return [v.decode("latin-1") for k, v in scope.get("headers", []) if k.lower() == name]


def negotiate_encoding(values, has_gzip):
    """Default to identity when absent/empty; honor explicit gzip preferences.

    Gzip wins equal quality; wildcard quality also applies to implicit identity.
    Invalid quality values are unacceptable; duplicate codings use the lowest q.
    """
    if not values:
        return "identity"
    quality = {}
    for entry in ",".join(values).split(","):
        if not entry.strip():
            continue
        parts = [part.strip() for part in entry.split(";")]
        coding = parts[0].lower()
        q = 1.0
        if len(parts) > 1:
            match = re.fullmatch(r"q\s*=\s*(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)", parts[1], re.I)
            q = float(match[1]) if match and len(parts) == 2 else 0.0
        quality[coding] = min(quality.get(coding, q), q)
    if not quality:
        return "identity"
    if "gzip" in quality and "identity" not in quality and "*" not in quality:
        return "gzip" if has_gzip and quality["gzip"] > 0 else "identity"
    star = quality.get("*")
    identity_q = (
        quality["identity"] if "identity" in quality else (star if star is not None else 1.0)
    )
    gzip_q = quality.get("gzip", star if star is not None else 0.0) if has_gzip else 0.0
    if gzip_q > 0 and gzip_q >= identity_q:
        return "gzip"
    if identity_q > 0:
        return "identity"
    return None


def _not_modified(values, etag):
    # Entity tags can contain commas; do not split quoted opaque tags.
    for value in values:
        if value.strip() == "*":
            return True
        for match in re.finditer(r'(?:^|,)\s*(?:W/)?("[^"\x00-\x20\x7f]*")\s*(?=,|$)', value):
            if match[1] == etag:
                return True
    return False


class WorkbenchStaticFiles:
    @classmethod
    def for_server(cls, config, *, cache_token=None):
        return cls(
            config.web_dir,
            cache_token=cache_token,
            prepare_search=True,
            defer_fallback=config.reports_dir is not None,
        )

    def __init__(
        self,
        directory,
        *,
        cache_token=None,
        live_reports=None,
        prepare_search=False,
        defer_fallback=False,
    ):
        self.directory = Path(directory).absolute()
        self.cache_token = cache_token
        self.live_reports = live_reports
        with SafeDirectory(self.directory) as root:
            receipt = strict_json_loads(root.read(RECEIPT_NAME, limit=MAX_JSON_BYTES))
            if (
                not isinstance(receipt, dict)
                or receipt.get("format") != "research-workbench-web-v1"
                or receipt.get("api") != "same-origin"
                or receipt.get("base") != "/"
                or receipt.get("mode") != "workbench"
                or not isinstance(receipt.get("sourceCommit"), str)
                or not re.fullmatch(r"[0-9a-f]{40}", receipt["sourceCommit"])
                or not isinstance(receipt.get("files"), dict)
                or "index.html" not in receipt["files"]
            ):
                raise ValueError("a reviewed same-origin workbench build receipt is required")
            files = {}
            try:
                for name, expected in receipt["files"].items():
                    safe_relative_path(name)
                    if (
                        Path(name).suffix.lower()
                        in {".db", ".sqlite", ".sqlite3", ".key", ".pem", ".log"}
                        or not isinstance(expected, str)
                        or not re.fullmatch(HEX64, expected)
                    ):
                        raise ValueError("workbench static artifact verification failed")
                    if name.startswith("encoded/"):
                        # The encodings manifest must cover this path. Its
                        # compressed bytes and identity are checked together.
                        files[name] = {"sha256": expected}
                        continue
                    with os.fdopen(root.open(name), "rb") as stream:
                        size = os.fstat(stream.fileno()).st_size
                        verify_stream(stream, size, expected)
                    files[name] = {"sha256": expected, "size": size}
                self.encodings, self.immutable_assets = self._encodings(root, files)
                self._assets = _startup_assets(
                    root,
                    files,
                    self.encodings,
                    self.immutable_assets.difference(receipt.get("retainedAssets", {})),
                )
                self.reader = (
                    ReaderTemplate(
                        root, files, prepare_search=prepare_search, defer_fallback=defer_fallback
                    )
                    if "reader/config.json" in files
                    else None
                )
            except OSError:
                raise ValueError("workbench static artifact verification failed") from None
        self.files = files
        self.allowed_files = frozenset(files)
        self.source_commit = receipt["sourceCommit"]

    def publication(self):
        # The projection owns its bytes and is independent of the leased FDs.
        snapshot = self.live_reports.acquire() if self.live_reports is not None else None
        try:
            return snapshot.reader if snapshot and snapshot.reader else self.reader.fallback
        finally:
            if snapshot:
                snapshot.release()

    @staticmethod
    def _encodings(root, files):
        try:
            root.stat(ENCODINGS_MANIFEST)
            present = True
        except FileNotFoundError:
            present = False
        try:
            root.stat("encoded")
            encoded_present = True
        except FileNotFoundError:
            encoded_present = False
        declared = {name for name in files if name.startswith("encoded/")}
        if not present:
            if encoded_present or declared or ENCODINGS_MANIFEST in files:
                raise ValueError("unsealed encoding sidecars")
            return {}, frozenset(name for name in files if VITE_HASH.fullmatch(name))
        if ENCODINGS_MANIFEST not in files:
            raise ValueError("unsealed encoding manifest")
        manifest = strict_json_loads(
            root.read(
                ENCODINGS_MANIFEST, size=files[ENCODINGS_MANIFEST]["size"], limit=MAX_JSON_BYTES
            )
        )
        validate_schema(manifest, ENCODINGS_MANIFEST_SCHEMA)
        encodings = validate_encodings(root, files, manifest["files"])
        covered = {v["gzipPath"] for v in encodings.values()}
        if covered != declared:
            raise ValueError("unsealed encoding sidecars")
        for encoding in encodings.values():
            sidecar = files[encoding["gzipPath"]]
            if sidecar["sha256"] != encoding["gzipSha256"]:
                raise ValueError("encoding receipt mismatch")
            sidecar["size"] = encoding["gzipSize"]
        actual = set()
        if encoded_present:
            with root.child("encoded") as encoded:
                actual = {"encoded/" + path for path in encoded.inventory()}
        if actual != covered:
            raise ValueError("unsealed encoding sidecars")
        immutable = (
            frozenset(
                name
                for name in manifest["immutableAssets"]
                if name.startswith("assets/") and name in files
            )
            if "immutableAssets" in manifest
            else frozenset(name for name in files if VITE_HASH.fullmatch(name))
        )
        return encodings, immutable

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return
        path = (
            scope.get(CANONICAL_PATH_KEY)
            if CANONICAL_PATH_KEY in scope
            else canonicalize_request_path(scope)
        )
        # The exact reviewed SPA routes map to a public shell, never a file
        # under /research. Unknown private paths still fail closed.
        # The legacy portal must read the bookmark fragment before the SPA starts.
        route = bool(
            self.reader
            and self.reader.csp
            and path
            and path != "/workloads/index.html"
            and ROUTE.fullmatch(path)
        )
        if path is None or (is_forbidden_path(path) and not route):
            raise HTTPException(404)
        name = "index.html" if path == "/" or route else path.lstrip("/")
        recovery = False
        if not route and name != "index.html" and self.reader and self.reader.csp:
            slug = path.strip("/")
            try:
                safe_relative_path(slug)
            except ValueError:
                slug = ""
            if slug and slug not in self.files and is_recovery_page_path(slug):
                # Unknown browser page: keep the public shell so the SPA can
                # render its recovery content, but never claim HTTP 200/404 JSON.
                recovery = True
                name = "index.html"
        try:
            safe_relative_path(name)
        except ValueError:
            raise HTTPException(404) from None
        if is_internal_path(name) or name in {"reader/render.cjs", "reader/config.json"}:
            raise HTTPException(404)
        if scope["method"] not in {"GET", "HEAD"}:
            raise HTTPException(405)
        snapshot = (
            self.live_reports.acquire()
            if self.live_reports is not None
            and name.startswith(("word-reports/", "feedback-pages/"))
            else None
        )
        if (
            snapshot is not None
            and name.startswith("feedback-pages/")
            and snapshot.release_format != REPORTS_V2
        ):
            snapshot.release()
            snapshot = None
        publication = (
            self.publication().entry(path, scope.get("query_string"))
            if self.reader and name == "index.html"
            else None
        )
        descriptors = []
        try:
            files = snapshot.files if snapshot else self.files
            encodings = snapshot.encodings if snapshot else self.encodings
            if name not in files:
                raise HTTPException(404)
            encoding = encodings.get(name)
            selected = negotiate_encoding(
                _header_values(scope, b"accept-encoding"),
                publication is not None or encoding is not None,
            )
            if selected is None:
                response = error_response(406, "not_acceptable", "No acceptable representation.")
                if scope["method"] == "HEAD":
                    response.body = b""
                await response(scope, receive, send)
                return
            compressed = selected == "gzip"
            if publication is not None:
                memory = publication.compressed if compressed else publication.identity
                size, etag = memory.size, memory.etag
                body = None
            else:
                identity = files[name]
                wire = encoding["gzipPath"] if compressed else name
                size = encoding["gzipSize"] if compressed else identity["size"]
                digest = encoding["gzipSha256"] if compressed else identity["sha256"]
                etag = f'"sha256-{digest}{"-gzip" if compressed else ""}"'
                body = self._assets.get(wire) if snapshot is None else None
                if body is None:
                    # Opening a cold file may itself block. Transfer ownership
                    # before returning from the worker even on cancellation.
                    def open_file():
                        source = (
                            nullcontext(snapshot.root)
                            if snapshot
                            else SafeDirectory(self.directory)
                        )
                        with source as root:
                            descriptors.append(root.open(wire, size=size))

                    try:
                        await drain_thread(open_file)
                    except (OSError, ValueError):
                        raise HTTPException(404) from None
            media_type = mimetypes.guess_type(name)[0] or "application/octet-stream"
            if media_type.startswith("text/") or media_type in {
                "application/javascript",
                "application/json",
            }:
                media_type += "; charset=utf-8"
            headers = {"ETag": etag, "Content-Type": media_type, "Content-Length": str(size)}
            if publication and self.reader.csp:
                headers["Content-Security-Policy"] = self.reader.csp
            if snapshot is not None:
                headers["X-Reports-Snapshot-Id"] = snapshot.snapshot_id
            if publication is not None or encoding:
                headers["Vary"] = "Accept-Encoding"
            if compressed:
                headers["Content-Encoding"] = "gzip"
            else:
                headers["Accept-Ranges"] = "bytes"
            status = (
                404
                if recovery
                else 304
                if _not_modified(_header_values(scope, b"if-none-match"), etag)
                else 200
            )
            if status == 304:
                for key in ("Content-Length", "Content-Type", "Content-Encoding", "Accept-Ranges"):
                    headers.pop(key, None)
            start, length = 0, size
            if status == 200 and scope["method"] == "GET" and not compressed:
                ranges = _header_values(scope, b"range")
                if_range = _header_values(scope, b"if-range")
                if len(ranges) == 1 and (not if_range or if_range == [etag]):
                    selected_range = byte_range(ranges[0], size)
                    if selected_range is False:
                        status = 416
                        headers["Content-Range"] = f"bytes */{size}"
                        headers["Content-Length"] = "0"
                    elif selected_range is not None:
                        start, end = selected_range
                        length = end - start + 1
                        status = 206
                        headers["Content-Range"] = f"bytes {start}-{end}/{size}"
                        headers["Content-Length"] = str(length)

            async def static_send(message):
                if (
                    message["type"] == "http.response.start"
                    and self.cache_token is not None
                    and message["status"] in {200, 304}
                    and scope["method"] in {"GET", "HEAD"}
                ):
                    tier = cache_tier(path, self.immutable_assets)
                    if publication and self.reader.csp:
                        tier = (
                            CacheTier.NO_STORE
                            if path.rstrip("/") in PRIVATE
                            else CacheTier.READER_ENTRY
                        )
                    elif (
                        snapshot is not None
                        and snapshot.release_format == REPORTS_V2
                        and name
                        in {
                            "word-reports/catalog.json",
                            "word-reports/flow-index.json",
                            "word-reports/topics.json",
                        }
                    ):
                        tier = CacheTier.NO_STORE
                    message[STATIC_CACHE_MARKER_KEY] = StaticCacheMarker(
                        self.cache_token, path, tier
                    )
                await send(message)

            async def chunks():
                remaining = length
                while remaining:
                    chunk = await drain_thread(
                        os.pread,
                        descriptors[0],
                        min(CHUNK_SIZE, remaining),
                        start + length - remaining,
                    )
                    if not chunk:
                        raise OSError("sealed representation truncated")
                    remaining -= len(chunk)
                    yield chunk

            if scope["method"] == "HEAD" or status in {304, 416}:
                response = Response(status_code=status, headers=headers)
            elif body is not None or publication is not None:
                if publication is not None:
                    body = memory.body
                response = Response(
                    body[start : start + length], status_code=status, headers=headers
                )
            else:
                response = StreamingResponse(chunks(), status_code=status, headers=headers)
            await response(scope, receive, static_send)
        finally:
            for fd in descriptors:
                os.close(fd)
            if snapshot is not None:
                snapshot.release()
