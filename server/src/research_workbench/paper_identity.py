"""Shared arXiv identity parser; no network or model dependencies."""

from __future__ import annotations

import re
from urllib.parse import urlsplit

ARXIV_ID_PATTERN = r"^(?:[0-9]{4}\.[0-9]{4,5}|[a-z][a-z.-]+/[0-9]{7})$"


def parse_arxiv_id(value: str) -> tuple[str, int | None]:
    """Separate identity/version; a bare identity has no inferred version."""
    if not isinstance(value, str) or len(value) > 500:
        raise ValueError("arXiv ID must be a bounded string")
    candidate = value.strip()
    if candidate.lower().startswith("arxiv:"):
        candidate = candidate[6:].strip()
    elif "://" in candidate:
        if re.search(r"[\\\x00-\x20\x7f]", candidate):
            raise ValueError("invalid arXiv URL")
        url = urlsplit(candidate)
        if url.scheme not in {"http", "https"} or url.netloc.lower() not in {
            "arxiv.org",
            "www.arxiv.org",
            "export.arxiv.org",
        }:
            raise ValueError("expected an arxiv.org URL")
        match = re.fullmatch(r"/(?:abs|pdf|html)/(.+)", url.path)
        if not match:
            raise ValueError("expected an arXiv abstract, PDF or HTML URL")
        candidate = match[1].removesuffix(".pdf")
    match = re.fullmatch(r"(.+?)(?:v([1-9][0-9]*))?", candidate)
    if not match or not re.fullmatch(ARXIV_ID_PATTERN, match[1]):
        raise ValueError("invalid arXiv identity")
    version = int(match[2]) if match[2] else None
    if version is not None and version > 2_147_483_647:
        raise ValueError("arXiv version is too large")
    return match[1], version


def resolve_paper_identity(values):
    try:
        declared = [parse_arxiv_id(value) for value in values if value]
    except ValueError:
        return None
    ids = {identity for identity, _ in declared}
    versions = {version for _, version in declared if version is not None}
    if len(ids) != 1 or len(versions) > 1:
        return None
    return dict(
        arxivId=declared[0][0],
        version=next(iter(versions), None),
        prKey=None,
        baseSha=None,
        headSha=None,
        checkedAt=None,
    )
