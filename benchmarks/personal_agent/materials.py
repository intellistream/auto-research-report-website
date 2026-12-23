"""Material preparation for L1 replay fixtures and frozen L2 snapshots.

L1 never downloads: bundled synthetic review fixtures are used verbatim and
source-id placeholders are clearly marked replay stubs so protocol tests cannot
be mistaken for evidence about real papers or code.

L2 resolves the frozen public source manifest before a live run and records
bytes, SHA-256, observation time, content type and source locator.  Failures are
reported as blocked/unsupported; nothing is silently substituted.
"""

from __future__ import annotations

import hashlib
import ipaddress
import json
import re
from dataclasses import dataclass
from datetime import datetime, timezone
from html.parser import HTMLParser
from pathlib import Path
from typing import Any, Iterable
from urllib.parse import urlsplit

import httpx

from .dataset import DatasetError, load_source_manifest, sha256_bytes

MAX_SOURCE_BYTES = 12 * 1024 * 1024
PUBLIC_SCHEMES = {"http", "https"}
BLOCKED_HOSTS = {"localhost", "127.0.0.1", "::1", "0.0.0.0"}


class MaterialError(RuntimeError):
    """A material could not be resolved or safely prepared."""

    def __init__(self, code: str, *, detail: str = ""):
        self.code = code
        self.detail = detail
        super().__init__(code)


@dataclass(frozen=True)
class PreparedMaterial:
    name: str
    filename: str
    content: bytes
    mime: str
    kind: str  # fixture | replay_stub | frozen_source
    source_id: str | None = None
    fixture_path: str | None = None
    receipt: dict[str, Any] | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "name": self.name,
            "filename": self.filename,
            "bytes": len(self.content),
            "sha256": sha256_bytes(self.content),
            "mime": self.mime,
            "kind": self.kind,
            "source_id": self.source_id,
            "fixture_path": self.fixture_path,
            "receipt": self.receipt,
        }


def _safe_dataset_path(root: Path, relative: str) -> Path:
    target = (root / relative).resolve()
    fixture_root = (root / "fixtures").resolve()
    if target != fixture_root and fixture_root not in target.parents:
        raise MaterialError("fixture_path_escape", detail=relative)
    if not target.is_file():
        raise MaterialError("fixture_missing", detail=relative)
    return target


def fixture_material(root: Path, relative: str) -> PreparedMaterial:
    path = _safe_dataset_path(root, relative)
    data = path.read_bytes()
    return PreparedMaterial(
        name=path.name,
        filename=path.name,
        content=data,
        mime="text/markdown",
        kind="fixture",
        fixture_path=relative,
        receipt={
            "kind": "fixture",
            "fixture_path": relative,
            "sha256": sha256_bytes(data),
            "bytes": len(data),
        },
    )


def replay_stub_material(source_id: str, source: dict[str, Any], *, filename: str | None = None) -> PreparedMaterial:
    """Create an explicit non-evidence replay stub for protocol-only L1 runs."""
    title = str(source.get("title", source_id))
    url = str(source.get("url", ""))
    body = "\n".join(
        [
            "# L1 replay material (NOT the original source)",
            "",
            f"- source_id: {source_id}",
            f"- title: {title}",
            f"- locator: {url}",
            f"- type: {source.get('type', '')}",
            "",
            "This file is a deterministic placeholder used only to exercise evidence",
            "upload, manifest confirmation, stage receipts and artifact plumbing in L1.",
            "It is not a copy of the source and must never be used for factual scoring.",
            "",
        ]
    ).encode("utf-8")
    name = filename or (re.sub(r"[^A-Za-z0-9._-]+", "_", source_id) + ".md")
    return PreparedMaterial(
        name=name,
        filename=name,
        content=body,
        mime="text/markdown",
        kind="replay_stub",
        source_id=source_id,
        receipt={
            "kind": "replay_stub_not_real_source",
            "source_id": source_id,
            "sha256": sha256_bytes(body),
        },
    )


def prepare_l1_materials(
    root: Path,
    task: dict[str, Any],
    turn: dict[str, Any],
    sources: dict[str, dict[str, Any]] | None = None,
) -> tuple[list[PreparedMaterial], list[PreparedMaterial]]:
    """Return (attachments, selections) for one turn.

    ``attach_*`` entries are uploaded by the runner; ``select_*`` entries must
    reference materials attached earlier in the same task/session, or are
    attached now when no earlier copy exists (single-turn skill tasks).
    """
    sources = sources or load_source_manifest(root)
    attached: list[PreparedMaterial] = []
    selected: list[PreparedMaterial] = []
    for relative in turn.get("attach_fixture_paths", []) or []:
        material = fixture_material(root, relative)
        attached.append(material)
        selected.append(material)
    for relative in turn.get("select_fixture_paths", []) or []:
        material = fixture_material(root, relative)
        if not any(m.fixture_path == relative for m in attached):
            selected.append(material)
    for source_id in turn.get("attach_source_ids", []) or []:
        if source_id not in sources:
            raise MaterialError("unknown_source", detail=source_id)
        material = replay_stub_material(source_id, sources[source_id])
        attached.append(material)
        selected.append(material)
    for source_id in turn.get("select_source_ids", []) or []:
        if source_id not in sources:
            raise MaterialError("unknown_source", detail=source_id)
        if not any(m.source_id == source_id for m in attached):
            selected.append(replay_stub_material(source_id, sources[source_id]))
    return attached, selected


class _TextExtractor(HTMLParser):
    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in {"script", "style", "noscript", "svg"}:
            self.skip += 1
        elif tag in {"p", "div", "br", "li", "h1", "h2", "h3", "h4", "tr"}:
            self.parts.append("\n")

    def handle_endtag(self, tag):
        if tag in {"script", "style", "noscript", "svg"} and self.skip:
            self.skip -= 1
        elif tag in {"p", "div", "li", "h1", "h2", "h3", "h4", "tr"}:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)

    def text(self) -> str:
        lines = [re.sub(r"[ \t]+", " ", line).strip() for line in "".join(self.parts).splitlines()]
        return "\n".join(line for line in lines if line)


def html_to_text(raw: bytes) -> str:
    parser = _TextExtractor()
    parser.feed(raw.decode("utf-8", errors="replace"))
    return parser.text()


def github_blob_to_raw(url: str) -> str | None:
    """Resolve a pinned GitHub blob URL to its raw content URL."""
    parsed = urlsplit(url)
    if parsed.hostname not in {"github.com", "www.github.com"}:
        return None
    match = re.match(r"^/([^/]+)/([^/]+)/blob/([0-9a-fA-F]{40})/(.+)$", parsed.path)
    if not match:
        return None
    owner, repo, revision, path = match.groups()
    return f"https://raw.githubusercontent.com/{owner}/{repo}/{revision}/{path}"


def _validate_public_url(url: str) -> str:
    parsed = urlsplit(url)
    if parsed.scheme not in PUBLIC_SCHEMES or not parsed.hostname:
        raise MaterialError("unsupported_url", detail=url)
    if parsed.username or parsed.password:
        raise MaterialError("credentials_in_url", detail=url)
    if parsed.hostname in BLOCKED_HOSTS or parsed.hostname.endswith(".local"):
        raise MaterialError("private_url_rejected", detail=url)
    try:
        address = ipaddress.ip_address(parsed.hostname)
    except ValueError:
        address = None
    if address is not None and (
        address.is_private or address.is_loopback or address.is_link_local or address.is_multicast or address.is_reserved
    ):
        raise MaterialError("private_url_rejected", detail=url)
    return url


def _looks_pdf(raw: bytes) -> bool:
    return raw.startswith(b"%PDF-")


class SourceSnapshotter:
    """Fetch and freeze public manifest sources with persisted receipts."""

    def __init__(
        self,
        root: Path,
        cache_dir: Path,
        *,
        transport: httpx.BaseTransport | None = None,
        timeout: float = 30.0,
        user_agent: str = "sage-pa-bench/0.1 (frozen public source snapshot)",
    ) -> None:
        self.root = root
        self.cache_dir = cache_dir
        self.sources = load_source_manifest(root)
        self.transport = transport
        self.timeout = timeout
        self.user_agent = user_agent
        self._receipts: dict[str, dict[str, Any]] = {}

    def _receipt_path(self, source_id: str) -> Path:
        safe = re.sub(r"[^A-Za-z0-9._-]+", "_", source_id)
        directory = self.cache_dir / "sources" / safe
        directory.mkdir(parents=True, exist_ok=True)
        return directory / "receipt.json"

    def _load_receipt(self, source_id: str) -> dict[str, Any] | None:
        path = self._receipt_path(source_id)
        if path.is_file():
            value = json.loads(path.read_text(encoding="utf-8"))
            if value.get("source_id") == source_id and value.get("status") in {"ready", "blocked"}:
                return value
        return None

    def _persist(self, receipt: dict[str, Any]) -> None:
        source_id = receipt["source_id"]
        path = self._receipt_path(source_id)
        path.write_text(json.dumps(receipt, ensure_ascii=False, indent=2, sort_keys=True), encoding="utf-8")
        self._receipts[source_id] = receipt

    def _save(self, receipt: dict[str, Any], raw: bytes, suffix: str, mime: str) -> None:
        directory = self._receipt_path(receipt["source_id"]).parent
        filename = "content" + suffix
        target = directory / filename
        target.write_bytes(raw)
        receipt["path"] = str(target.relative_to(self.cache_dir))
        receipt["sha256"] = sha256_bytes(raw)
        receipt["bytes"] = len(raw)
        receipt["content_type"] = mime
        self._persist(receipt)

    def resolve(self, source_id: str, *, refresh: bool = False) -> PreparedMaterial:
        if source_id not in self.sources:
            raise MaterialError("unknown_source", detail=source_id)
        source = self.sources[source_id]
        if not refresh:
            cached = self._load_receipt(source_id)
            if cached is not None:
                if cached.get("status") == "blocked":
                    raise MaterialError(cached.get("code", "source_unavailable"), detail=source_id)
                path = self.cache_dir / cached["path"]
                if path.is_file() and sha256_bytes(path.read_bytes()) == cached["sha256"]:
                    return PreparedMaterial(
                        name=path.name,
                        filename=path.name,
                        content=path.read_bytes(),
                        mime=cached.get("content_type", "application/octet-stream"),
                        kind="frozen_source",
                        source_id=source_id,
                        receipt=cached,
                    )
        url = source.get("url", "")
        source_type = source.get("type", "")
        observed_at = datetime.now(timezone.utc).isoformat()
        receipt: dict[str, Any] = {
            "source_id": source_id,
            "source_type": source_type,
            "title": source.get("title", ""),
            "url": url,
            "observed_at": observed_at,
            "status": "blocked",
        }
        try:
            if source_type in {"repo"}:
                raise MaterialError("repo_index_not_a_single_document", detail=url)
            if source_type == "paper":
                raw_url = _validate_public_url(url)
            elif source_type == "code":
                raw_url = github_blob_to_raw(url) or url
                raw_url = _validate_public_url(raw_url)
            elif source_type in {"docs", "paper_landing", "web", "pr"}:
                raw_url = _validate_public_url(url)
            else:
                raise MaterialError("unsupported_source_type", detail=source_type)
            headers = {"User-Agent": self.user_agent, "Accept": "*/*"}
            with httpx.Client(
                transport=self.transport,
                timeout=self.timeout,
                follow_redirects=True,
                headers=headers,
            ) as client:
                response = client.get(raw_url)
            receipt["http_status"] = response.status_code
            receipt["final_url"] = str(response.url)
            # Followed redirects must still resolve to a public HTTP(S) URL.
            _validate_public_url(receipt["final_url"])
            if response.status_code != 200:
                raise MaterialError(f"http_{response.status_code}", detail=raw_url)
            raw = response.content
            if not raw:
                raise MaterialError("empty_response", detail=raw_url)
            if len(raw) > MAX_SOURCE_BYTES:
                raise MaterialError("source_too_large", detail=f"{len(raw)} bytes")
            content_type = response.headers.get("content-type", "").split(";", 1)[0].strip().lower()
            receipt["remote_content_type"] = content_type
            if source_type == "paper":
                if not _looks_pdf(raw):
                    raise MaterialError("paper_not_pdf", detail=content_type or "unknown")
                receipt["revision"] = _revision_from_url(receipt["final_url"])
                receipt["status"] = "ready"
                self._save(receipt, raw, ".pdf", "application/pdf")
                return self._prepared(source_id, raw, ".pdf", "application/pdf", receipt)
            if content_type in {"text/html", "application/xhtml+xml"} or raw.lstrip().lower().startswith(b"<!doctype html") or raw.lstrip().startswith(b"<html"):
                text = html_to_text(raw).encode("utf-8")
                if not text.strip():
                    raise MaterialError("html_without_text", detail=raw_url)
                receipt["conversion"] = "html_to_text"
                receipt["status"] = "ready"
                self._save(receipt, text, ".md", "text/markdown")
                return self._prepared(source_id, text, ".md", "text/markdown", receipt)
            if content_type.startswith("application/pdf") or _looks_pdf(raw):
                raise MaterialError("unexpected_pdf_for_source", detail=source_type)
            receipt["revision"] = _revision_from_url(receipt["final_url"])
            receipt["status"] = "ready"
            self._save(receipt, raw, ".txt", "text/plain")
            return self._prepared(source_id, raw, ".txt", "text/plain", receipt)
        except MaterialError as exc:
            receipt.update(status="blocked", code=exc.code, detail=exc.detail[:300])
            self._persist(receipt)
            raise
        except httpx.HTTPError as exc:
            receipt.update(status="blocked", code="network_error", detail=type(exc).__name__)
            self._persist(receipt)
            raise MaterialError("network_error", detail=type(exc).__name__) from None

    def _prepared(self, source_id: str, raw: bytes, suffix: str, mime: str, receipt: dict[str, Any]) -> PreparedMaterial:
        safe = re.sub(r"[^A-Za-z0-9._-]+", "_", source_id)
        return PreparedMaterial(
            name=safe + suffix,
            filename=safe + suffix,
            content=raw,
            mime=mime,
            kind="frozen_source",
            source_id=source_id,
            receipt=receipt,
        )

    def prepare_turn(
        self,
        root: Path,
        turn: dict[str, Any],
        *,
        attached_sources: set[str] | None = None,
        refresh: bool = False,
    ) -> tuple[list[PreparedMaterial], list[PreparedMaterial]]:
        """Prepare L2 (attachments, selections) for one turn.

        Missing/failed source resolution raises MaterialError so the runner can
        record ``blocked``/``unsupported`` rather than silently skipping it.
        """
        attached_sources = attached_sources or set()
        attached: list[PreparedMaterial] = []
        selected: list[PreparedMaterial] = []
        selected_fixture_paths: set[str] = set()
        selected_source_ids: set[str] = set()
        for relative in turn.get("attach_fixture_paths", []) or []:
            material = fixture_material(root, relative)
            attached.append(material)
            if material.fixture_path not in selected_fixture_paths:
                selected.append(material)
                selected_fixture_paths.add(material.fixture_path or relative)
        for relative in turn.get("select_fixture_paths", []) or []:
            material = fixture_material(root, relative)
            if material.fixture_path not in selected_fixture_paths:
                selected.append(material)
                selected_fixture_paths.add(material.fixture_path or relative)
        for source_id in turn.get("attach_source_ids", []) or []:
            material = self.resolve(source_id, refresh=refresh)
            attached.append(material)
            if source_id not in selected_source_ids:
                selected.append(material)
                selected_source_ids.add(source_id)
            attached_sources.add(source_id)
        for source_id in turn.get("select_source_ids", []) or []:
            if source_id in selected_source_ids:
                continue
            # A select-only turn with no earlier attachment is still an
            # explicit material request; resolve it instead of dropping it.
            material = self.resolve(source_id, refresh=refresh)
            if source_id not in attached_sources:
                attached.append(material)
                attached_sources.add(source_id)
            selected.append(material)
            selected_source_ids.add(source_id)
        return attached, selected


def _revision_from_url(url: str) -> str | None:
    match = re.search(r"/([0-9a-f]{40})(?:/|$)", url)
    return match.group(1) if match else None


def collect_required_sources(tasks: Iterable[dict[str, Any]]) -> list[str]:
    """All source ids referenced by attach/select lists in execution order."""
    seen: list[str] = []
    for task in tasks:
        for turn in task.get("turns", []):
            for key in ("attach_source_ids", "select_source_ids"):
                for source_id in turn.get(key, []) or []:
                    if source_id not in seen:
                        seen.append(source_id)
    return seen
