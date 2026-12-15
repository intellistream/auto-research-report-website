"""Bounded keyword retrieval from the site's sealed current publications.

Reuses publication manifests and selection projections; no duplicate index,
external network access, private database access or model inference.
"""

import hashlib
import heapq
import re
import unicodedata
from collections import defaultdict, deque
from contextlib import ExitStack
from itertools import zip_longest
from urllib.parse import quote

from .public_content_source import (
    SourceResolutionError,
    parse_source_identity,
    project_daily,
    project_topic,
    resolve_document,
)
from .report_release import (
    ReleaseValidationError,
    searchable_topic_path,
    validate_topic_page_mapping,
)
from .retrieval.tree_builder import build_search_text, search_terms

MAX_DOCUMENTS = 50
MAX_SCAN_BYTES = 32 * 1024 * 1024
MAX_RESULTS = 20


def topic_pages(resolver, root, files):
    """Current topic views only; old immutable snapshots are not discovery entries."""
    if "feedback-pages/index.json" not in files:
        return [], {}  # Older deployments may publish reports without page snapshots.
    index = resolver.read_document(root, files, "feedback-pages/index.json")
    if not isinstance(index, dict):
        raise SourceResolutionError("source_unavailable")
    groups, seen = defaultdict(list), set()
    # Main views before detail cards, distributed across topics rather than allowing
    # one large topic to consume the entire bounded scan.
    for route, version in sorted(
        index.items(), key=lambda item: ("card=" in item[0], "?" in item[0], item[0])
    ):
        topic_path = searchable_topic_path(route)
        if topic_path is None:
            continue
        if not isinstance(version, str) or not re.fullmatch(r"[a-f0-9]{64}", version):
            raise SourceResolutionError("source_unavailable")
        if version not in seen:
            groups[topic_path].append((route, version))
            seen.add(version)
    return [entry for row in zip_longest(*groups.values()) for entry in row if entry], index


def _tokens(query):
    if not isinstance(query, str) or not query.strip() or len(query) > 4000:
        raise SourceResolutionError("invalid_query")
    # Long technical words and CJK bigrams retain more signal than single symbols.
    tokens = list(dict.fromkeys(build_search_text(query).split()))
    tokens = [token for token in tokens if len(token) > 1][:64] or tokens[:8]
    return tokens


def _term_spans(text, wanted):
    composed = unicodedata.normalize("NFKC", text)
    normalized = composed.casefold()
    hits = {}
    for term, start, end in search_terms(normalized):
        if term in wanted:
            hits.setdefault(term, (start, end))
    if not hits or (text == composed and len(text) == len(normalized)):
        return hits

    # NFKD(input) and NFD(NFKC(input)) contain the same code points.
    # Canonical reordering preserves the order of identical code points.
    # Pair occurrences to handle composition, combining marks and expansions.
    positions = defaultdict(deque)
    for index, char in enumerate(text):
        for point in unicodedata.normalize("NFKD", char):
            positions[point].append(index)
    offsets = []
    for char in composed:
        indices = [positions[point].popleft() for point in unicodedata.normalize("NFD", char)]
        offsets.extend([(min(indices), max(indices) + 1)] * len(char.casefold()))
    return {
        term: (min(i for i, _ in offsets[start:end]), max(j for _, j in offsets[start:end]))
        for term, (start, end) in hits.items()
    }


def _windows(text, terms, groups):
    # Each group has its own anchor in original Unicode coordinates. Coalesce
    # only when a bounded excerpt can still show both groups' hits.
    windows = []
    for rank, tokens in enumerate(groups):
        matched = [token for token in tokens if token in terms]
        if not matched:
            continue
        left, right = terms[matched[0]]
        start = max(0, left - 100)
        end = min(len(text), start + 600)
        for index, (priority, score, a, b, lo, hi) in enumerate(windows):
            low, high = min(lo, left), max(hi, right)
            if start < b and end > a and high - low <= 600:
                merged = max(min(a, start), high - 600)
                windows[index] = (priority, score, merged, min(len(text), merged + 600), low, high)
                break
        else:
            windows.append((rank, len(matched), start, end, left, right))
    return windows


def search_publications(resolver, query, *, expansions=(), cancelled=None):
    # Tokenize each block once, retaining the literal query's scoring priority.
    groups = [_tokens(q) for q in (query, *expansions[:2])]
    wanted = set().union(*groups)
    with ExitStack() as leases:
        root, files = leases.enter_context(resolver.snapshot())
        catalog = resolver.read_document(root, files, "word-reports/catalog.json")
        topics = resolver.read_document(root, files, "word-reports/topics.json")
        identities = [
            (f"topic:{topic['id']}@{topic['report']['version']}", topic.get("title", topic["id"]))
            for topic in topics["topics"]
            if topic.get("report", {}).get("version")
        ] + [
            (f"daily:{day}@{record['current']}", day + " 日报")
            for day, record in sorted(catalog["days"].items(), reverse=True)
        ]
        # Reuse the already held paired v2 lease. A second acquisition could
        # otherwise combine a catalog from one batch with pages from the next.
        page_root, page_files = root, files
        if "feedback-pages/index.json" not in files and resolver.static is not None:
            page_root, page_files = leases.enter_context(resolver.snapshot(website_asset=True))
        pages, page_index = topic_pages(resolver, page_root, page_files)
        candidates = [
            entry
            for row in zip_longest(
                [(False, item) for item in identities], [(True, item) for item in pages]
            )
            for entry in row
            if entry
        ]
        heap, scanned, size, matches = [], 0, 0, 0
        for is_page, entry in candidates[:MAX_DOCUMENTS]:
            if cancelled is not None and cancelled.is_set():
                raise TimeoutError
            if is_page:
                route, version = entry
                path = f"feedback-pages/documents/{version}.json"
                source_root, source_files = page_root, page_files
            else:
                identity, title = entry
                kind, key, version = parse_source_identity(identity)
                folder = key if kind == "daily" else f"topic-reports/{key}"
                path = f"word-reports/{folder}/{version}/report.json"
                source_root, source_files = root, files
            metadata = source_files.get(path)
            if metadata is None:
                raise SourceResolutionError("source_unavailable")
            if size + metadata["size"] > MAX_SCAN_BYTES:
                break
            if is_page and metadata["sha256"] != version:
                raise SourceResolutionError("artifact_mismatch")
            document = resolver.read_document(source_root, source_files, path)
            size += metadata["size"]
            scanned += 1
            if is_page:
                try:
                    validate_topic_page_mapping(page_index, route, version, document.get("route"))
                except ReleaseValidationError:
                    raise SourceResolutionError("version_mismatch") from None
                identity, title = f"page:{document['page']}@{version}", document["title"]
                blocks = {
                    f"/blocks/{i}": row["text"]
                    for i, row in enumerate(document["blocks"])
                    if not (row.get("media") or row.get("imageUrl") or row.get("fingerprint"))
                }
            else:
                blocks = project_daily(document) if kind == "daily" else project_topic(document)
            for pointer, text in blocks.items():
                if not isinstance(text, str) or not text.strip():
                    continue
                terms = _term_spans(text, wanted)
                if cancelled is not None and cancelled.is_set():
                    raise TimeoutError
                for rank, score, start, end, _, _ in _windows(text, terms, groups):
                    anchor = f"pub-sel:v1?ptr={quote(pointer, safe='')}&s={start}&e={end}"
                    resolved = resolve_document(identity, anchor, document)
                    resource = "public:" + hashlib.sha256((identity + anchor).encode()).hexdigest()
                    if any(row[2]["resourceId"] == resource for row in heap):
                        continue
                    item = dict(
                        resourceId=resource,
                        title=str(title)[:300],
                        text=resolved["highlightText"],
                        target=resolved["target"],
                        mode="sealed_keyword",
                    )
                    matches += 1
                    heapq.heappush(heap, ((-rank, score), -matches, item))
                    if len(heap) > MAX_RESULTS:
                        heapq.heappop(heap)
        return dict(
            results=[row[2] for row in sorted(heap, reverse=True)],
            mode="sealed_keyword",
            scannedDocuments=scanned,
            totalDocuments=len(candidates),
            truncated=scanned < len(candidates) or matches > MAX_RESULTS,
        )
