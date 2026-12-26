"""Version-pinned public text coordinates shared by Notes and future feedback.

No network, schema migration, new storage or model call. Read only manifest-sealed
artifacts through the existing live-snapshot lease / SafeDirectory boundary.
"""

import hashlib
import re
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import date
from functools import lru_cache
from urllib.parse import quote, unquote

from .public_daily_projection import SPACE, _reader_summary
from .public_daily_projection import project_daily as project_daily
from .public_reader_note_policy import is_internal_review as _internal_review
from .report_release import (
    MAX_JSON_BYTES,
    REPORTS_V2,
    ReleaseValidationError,
    SafeDirectory,
    strict_json_loads,
    verify_file,
)

PUBLIC_PROJECTION = "public-text-v1"

_evidence_documents = ContextVar("verified_evidence_documents", default=None)


@contextmanager
def evidence_documents():
    """Share only decoding and block projection during one synchronous project read.

    The cache key contains the exact bytes verified on that read. A new lease,
    digest check, coordinate validation and media checks are still required
    for every reference. Do not retain selection text or authorization results.
    """

    @lru_cache(maxsize=4)
    def decode(identity, analysis, raw):
        document = strict_json_loads(raw)
        return document, project_document(identity, document, analysis=analysis)

    token = _evidence_documents.set(decode)
    try:
        yield
    finally:
        _evidence_documents.reset(token)
        decode.cache_clear()


def _page_blocks(document):
    # Match publicPinnedBlocks after the resolver has verified the stored bytes.
    daily = bool(re.match(r"^/reports/\d{4}-\d{2}-\d{2}(?:\?|$)", document.get("route", "")))
    rows = document["blocks"]
    title = document.get("title")
    dirty_header = daily and any(
        b.get("context") == title and _internal_review(b["text"]) for b in rows
    )
    numbers = {b["text"] for b in rows if re.fullmatch(r"[VAP]\d+", b["text"])}
    papers = sum(n.startswith("P") for n in numbers)
    pending = any("待核对" in b["text"] or _internal_review(b["text"]) for b in rows)
    blocks = {}
    for i, row in enumerate(rows):
        text, context = row["text"], row.get("context", "")
        if _internal_review(context) or (
            dirty_header
            and context == title
            and text == "工程 PR 从 vLLM 与 vLLM Ascend 两仓北京时间当日合入的条目中筛选。"
        ):
            continue
        if not text.strip() or _internal_review(text):
            if not daily or context != title:
                continue
            text = _reader_summary(len(numbers), papers, pending)
        blocks[f"/blocks/{i}"] = text
    return blocks


class SourceResolutionError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def parse_source_identity(identity):
    if not isinstance(identity, str) or len(identity) > 300:
        raise SourceResolutionError("invalid_source")
    match = re.fullmatch(r"(daily|topic|page):([a-z0-9][a-z0-9-]*)@([a-f0-9]{64})", identity)
    if not match:
        raise SourceResolutionError("invalid_source")
    kind, key, version = match.groups()
    if kind == "daily":
        try:
            if not re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}", key):
                raise ValueError
            date.fromisoformat(key)
        except ValueError:
            raise SourceResolutionError("invalid_source") from None
    return kind, key, version


def decode_public_anchor(anchor):
    if not isinstance(anchor, str) or len(anchor) > 1000:
        raise SourceResolutionError("invalid_anchor")
    match = re.fullmatch(
        r"pub-sel:v1\?ptr=([^&]+)&s=(0|[1-9][0-9]{0,15})&e=([1-9][0-9]{0,15})", anchor
    )
    if match:
        first, start, end = match.groups()
        last = None
    else:
        match = re.fullmatch(
            r"pub-sel:v2\?ptr=([^&]+)&s=(0|[1-9][0-9]{0,15})&to=([^&]+)&e=(0|[1-9][0-9]{0,15})",
            anchor,
        )
        if not match:
            raise SourceResolutionError("invalid_anchor")
        first, start, last, end = match.groups()

    def pointer(encoded):
        try:
            value = unquote(encoded, errors="strict")
        except UnicodeDecodeError:
            raise SourceResolutionError("invalid_anchor") from None
        if (
            not re.fullmatch(
                r"/(?:[A-Za-z]+|0|[1-9][0-9]*)(?:/(?:[A-Za-z]+|0|[1-9][0-9]*))*", value
            )
            or quote(value, safe="") != encoded
        ):
            raise SourceResolutionError("invalid_anchor")
        return value

    start, end = int(start), int(end)
    if max(start, end) > 9007199254740991 or (last is None and start >= end) or first == last:
        raise SourceResolutionError("invalid_anchor")
    return pointer(first), start, pointer(last) if last else None, end


def project_topic(report):
    blocks = {"/abstract": report["abstract"]}
    for s, section in enumerate(report["sections"]):
        for p, text in enumerate(section["paragraphs"]):
            blocks[f"/sections/{s}/paragraphs/{p}"] = text
        for b, sub in enumerate(section.get("subsections", [])):
            for p, text in enumerate(sub["paragraphs"]):
                blocks[f"/sections/{s}/subsections/{b}/paragraphs/{p}"] = text
        if section.get("conclusion"):
            blocks[f"/sections/{s}/conclusion"] = section["conclusion"]
    for i, text in enumerate(report["limitations"]):
        blocks[f"/limitations/{i}"] = text
    return blocks


def project_document(identity, document, *, analysis=False):
    """Project the exact text and pointer coordinates used to replay a citation."""
    kind, key, version = parse_source_identity(identity)
    if not isinstance(document, dict):
        raise SourceResolutionError("source_unavailable")
    if kind == "page":
        if document.get("page") != key:
            raise SourceResolutionError("version_mismatch")
        blocks = _page_blocks(document)
    elif analysis:
        if document.get("topic") != key:
            raise SourceResolutionError("version_mismatch")
        blocks = {}
        for i, section in enumerate(document["sections"]):
            base = f"/analysis/{i}"
            blocks[f"{base}/title"] = section["title"]
            for j, group in enumerate(section["groups"]):
                blocks[f"{base}/{j}/title"] = group["title"]
                for k, text in enumerate(group["paragraphs"]):
                    blocks[f"{base}/{j}/{k}"] = text
    elif (kind == "daily" and (document.get("day"), document.get("sha256")) != (key, version)) or (
        kind == "topic" and document.get("version") != version
    ):
        raise SourceResolutionError("version_mismatch")
    else:
        blocks = project_daily(document) if kind == "daily" else project_topic(document)
    return blocks


def _excerpt(blocks, pointer, start, last, end, expected_text=None):
    if pointer not in blocks or (last or pointer) not in blocks:
        raise SourceResolutionError("position_mismatch")
    if start > len(blocks[pointer]) or end > len(blocks[last or pointer]):
        raise SourceResolutionError("position_mismatch")
    selected_keys = [pointer]
    if last:
        keys = list(blocks)
        a, b = keys.index(pointer), keys.index(last)
        if a >= b:
            raise SourceResolutionError("position_mismatch")
        selected_keys = keys[a : b + 1]
        pieces = [
            blocks[pointer][start:],
            *(blocks[k] for k in keys[a + 1 : b]),
            blocks[last][:end],
        ]
        excerpt = "\n".join(pieces)
    else:
        excerpt = blocks[pointer][start:end]
    # ECMAScript trim whitespace; do not use Python's broader str.isspace set.
    if re.fullmatch(SPACE, excerpt) or len(excerpt) > 20000:
        raise SourceResolutionError("invalid_excerpt")
    if expected_text is not None and excerpt != expected_text:
        raise SourceResolutionError("quote_mismatch")
    if any(re.search(r"[\ud800-\udfff]", blocks[key]) for key in selected_keys):
        raise SourceResolutionError("invalid_unicode")
    return excerpt


def resolve_document(identity, anchor, document, expected_text=None):
    kind, _, _ = parse_source_identity(identity)
    selection = decode_public_anchor(anchor)
    blocks = project_document(
        identity, document, analysis=kind == "topic" and selection[0].startswith("/analysis/")
    )
    return _from_projection(identity, anchor, selection, document, blocks, expected_text)


def _from_projection(identity, anchor, selection, document, blocks, expected_text):
    pointer, start, last, end = selection
    excerpt = _excerpt(blocks, pointer, start, last, end, expected_text)
    extra = {}
    if identity.startswith("page:"):
        first_row = document["blocks"][int(pointer.split("/")[-1])]
        extra["pageTitle"] = document["title"]
        extra["context"] = first_row["context"]
        if not last and first_row.get("imageUrl"):
            extra["imageUrl"] = first_row["imageUrl"]
        if not last and first_row.get("media"):
            extra["media"] = first_row["media"]
    return {
        **extra,
        "target": {"dailyReportId": identity, "anchor": anchor},
        "highlightText": excerpt,
        "projectionVersion": PUBLIC_PROJECTION,
        "blockPointer": pointer,
        **({"endBlockPointer": last} if last else {}),
        "start": start,
        "end": end,
    }


class PublicSourceResolver:
    def __init__(self, static=None, *, live_manager=lambda: None):
        self.static = static
        self.live_manager = live_manager

    @contextmanager
    def snapshot(self, *, website_asset=False, feedback_page=False, with_reader=False):
        """One sealed publication lease for a bounded read operation."""
        snapshot, root = None, None
        try:
            manager = None if website_asset and not feedback_page else self.live_manager()
            snapshot = manager.acquire() if manager is not None else None
            if snapshot is not None and feedback_page and snapshot.release_format != REPORTS_V2:
                snapshot.release()
                snapshot = None
            if snapshot:
                root, files = snapshot.root, snapshot.files
            elif self.static is not None:
                root, files = SafeDirectory(self.static.directory), self.static.files
            else:
                raise SourceResolutionError("source_unavailable")
            if with_reader:
                # Take the prepared model from this exact lease. Calling
                # static.publication() here could acquire a newer generation.
                reader = (
                    getattr(snapshot, "reader", None)
                    if snapshot
                    else getattr(getattr(self.static, "reader", None), "fallback", None)
                )
                yield root, files, reader
            else:
                yield root, files
        except (SourceResolutionError, TimeoutError):
            raise
        except (ValueError, KeyError, TypeError, OSError):
            raise SourceResolutionError("source_unavailable") from None
        finally:
            if snapshot:
                snapshot.release()
            elif root is not None:
                root.close()

    @staticmethod
    def read_document(root, files, path):
        metadata = files.get(path)
        if metadata is None:
            raise SourceResolutionError("source_unavailable")
        raw = root.read(path, size=metadata["size"], limit=MAX_JSON_BYTES)
        if hashlib.sha256(raw).hexdigest() != metadata["sha256"]:
            raise SourceResolutionError("artifact_mismatch")
        return strict_json_loads(raw)

    def resolve(self, target, expected_text=None, *, for_generation=False):
        resolved, _ = self._resolve(target, expected_text, for_generation=for_generation)
        return resolved

    def resolve_for_evidence(self, target):
        """Return the validated excerpt and its document from one publication lease."""
        return self._resolve(target, documents=_evidence_documents.get())

    def verified_text(self, target, expected_text=None):
        """Verify bytes on every read. Reuse only the sealed, exact text projection."""
        resolved, _ = self._resolve(target, expected_text, text_only=True)
        return resolved["highlightText"]

    def _resolve(
        self, target, expected_text=None, *, for_generation=False, text_only=False, documents=None
    ):
        identity, anchor = target.get("dailyReportId"), target.get("anchor")
        kind, key, version = parse_source_identity(identity)
        selection = decode_public_anchor(anchor)
        pointer, start, last, end = selection
        analysis = kind == "topic" and pointer.startswith("/analysis/")
        folder = key if kind == "daily" else f"topic-reports/{key}"
        path = f"word-reports/{folder}/{version}/report.json"
        # Editorial analysis ships with the website, independently of the live report release.
        if analysis:
            path = f"analysis-text/{key}/{version}.json"
        if kind == "page":
            path = f"feedback-pages/documents/{version}.json"
        website_asset = analysis or kind == "page"
        with self.snapshot(
            website_asset=website_asset, feedback_page=kind == "page", with_reader=True
        ) as (
            root,
            files,
            reader,
        ):
            metadata = files.get(path)
            if metadata is None:
                raise SourceResolutionError("source_unavailable")
            raw = root.read(path, size=metadata["size"], limit=MAX_JSON_BYTES)
            digest = hashlib.sha256(raw).hexdigest()
            if digest != metadata["sha256"] or (website_asset and digest != version):
                raise SourceResolutionError("artifact_mismatch")
            if text_only and not analysis and getattr(reader, "search", None):
                blocks = reader.search.projected.get(identity)
                if blocks is not None:
                    excerpt = _excerpt(blocks, pointer, start, last, end, expected_text)
                    return {"highlightText": excerpt}, None
            if documents is not None and len(raw) <= 512 * 1024:
                document, blocks = documents(identity, analysis, raw)
                result = _from_projection(
                    identity, anchor, selection, document, blocks, expected_text
                )
            else:
                document = strict_json_loads(raw)
                result = resolve_document(identity, anchor, document, expected_text)
            if for_generation and kind == "page":
                route = document.get("route", "").partition("?")[0]
                if not re.fullmatch(
                    r"/(?:topics/[a-z0-9-]+|reports/[0-9]{4}-[0-9]{2}-[0-9]{2})", route
                ):
                    raise SourceResolutionError("not_report_body")
                first = int(result["blockPointer"].split("/")[-1])
                end = int(result.get("endBlockPointer", result["blockPointer"]).split("/")[-1])
                if any(
                    block.get("fingerprint") or block.get("media") or block.get("imageUrl")
                    for block in document["blocks"][first : end + 1]
                ):
                    raise SourceResolutionError("not_report_body")
            if media := result.get("media"):
                if not re.fullmatch(r"[a-f0-9]{64}", media):
                    raise SourceResolutionError("artifact_mismatch")
                image_path = f"feedback-pages/media/{media}.png"
                image_meta = files.get(image_path)
                if image_meta is None:
                    raise SourceResolutionError("source_unavailable")
                if image_meta["sha256"] != media:
                    raise SourceResolutionError("artifact_mismatch")
                try:
                    verify_file(root, image_path, dict(image_meta))
                except ReleaseValidationError as error:
                    if error.reason == "file_hash":
                        raise SourceResolutionError("artifact_mismatch") from None
                    raise
            result["artifactSha256"] = metadata["sha256"]
            return result, document


def is_public_selection(target):
    return str(target.get("dailyReportId", "")).startswith(("daily:", "topic:", "page:")) or str(
        target.get("anchor", "")
    ).startswith("pub-sel:")
