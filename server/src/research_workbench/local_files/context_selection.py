"""Deterministic bilingual lexical selection; no model or external service."""

import os
import re
from collections import defaultdict, deque

from ..agent_runtime.context_work import check_cancelled


def ranked_segments(files, query, state):
    query = query[:4096].lower()
    terms = set(re.findall(r"[a-z][a-z0-9_.-]{1,63}", query))
    for phrase in re.findall(r"[\u3400-\u9fff]+", query):
        terms.add(phrase[:32])
        terms.update(phrase[i : i + 2] for i in range(min(len(phrase) - 1, 64)))
    terms.difference_update({"please", "this", "that", "the", "what", "介绍", "请问", "总结"})
    terms = sorted(terms)[:96]
    pages = {
        int(next(value for value in match if value))
        for match in re.findall(r"\bp\s*(\d+)\b|\bpage\s*(\d+)\b|第\s*(\d+)\s*页", query)
    }
    overview = any(
        word in query for word in ("总结", "概述", "概括", "全文", "summary", "summar", "overview")
    )
    scored, by_page = [], defaultdict(list)
    for fi, file in enumerate(files):
        for si, segment in enumerate(file["segments"]):
            check_cancelled(state)
            location = segment.get("location", {})
            page = location.get("page", location.get("heading", 0))
            text = segment["text"].lower()
            heading = str(location.get("heading", "")).lower()
            score = sum(min(4, text.count(term)) * (2 if len(term) > 2 else 1) for term in terms)
            score += sum(5 for term in terms if term in heading)
            if page in pages:
                score += 1000
            entry = (fi, si)
            scored.append((score, entry))
            by_page[fi, page].append((score, entry))
    lexical = not overview and any(score > 0 for score, _ in scored)
    result, seen = [], set()

    def add(entry):
        if entry not in seen:
            seen.add(entry)
            result.append(entry)

    if lexical:
        # One strong seed per page first, so repeated terms cannot monopolize
        # the budget. Requested pages take precedence, then lexical strength.
        queues = []
        scores = {entry: score for score, entry in scored}
        for entries in by_page.values():
            entries.sort(key=lambda item: (-item[0], item[1]))
            queues.append(deque(entry for score, entry in entries if score))
        queues.sort(key=lambda q: -scores[q[0]] if q else 1)
        seeds = []
        for _ in range(4):
            for queue in queues:
                if queue:
                    seeds.append(queue.popleft())
        for entry in seeds[: min(16, len(seeds))]:
            add(entry)
        for fi, si in seeds:
            add((fi, si))
            for neighbor in (si - 1, si + 1):
                if 0 <= neighbor < len(files[fi]["segments"]):
                    add((fi, neighbor))
    # Abstract/front matter + headings + uniform page coverage, also available
    # when Chinese wording has no English lexical match in an academic paper.
    representatives = []
    for entries in by_page.values():
        representatives.append(entries[0][1])
    for fi, file in enumerate(files):
        if file["segments"]:
            add((fi, 0))
    # Bisect the page sequence to retain document-wide coverage even when the
    # budget cannot hold one segment from every page.
    queue = deque([(0, len(representatives))])
    while queue:
        lo, hi = queue.popleft()
        if lo >= hi:
            continue
        mid = (lo + hi) // 2
        add(representatives[mid])
        queue.extend([(lo, mid), (mid + 1, hi)])
    for fi, file in enumerate(files):
        for si, segment in enumerate(file["segments"]):
            if segment.get("location", {}).get("heading") or re.match(
                r"^(?:abstract|摘要|\d+(?:\.\d+)*\s+[A-Z])", segment["text"]
            ):
                add((fi, si))
    for _, entry in sorted(scored, key=lambda item: (-item[0], item[1])):
        add(entry)
    return result, "relevance" if lexical else "representative"


def indexed_ranked_segments(files, query, state, hits=()):
    """Literal index hits, authorized page/heading groups and adjacent original text.

    No intent, page number or table number is inferred from the question. The
    standalone legacy preview above remains independent of ordinary answers.
    """
    from ..agent_storage.user_kb_store import build_search_text

    tokens = set(build_search_text(query[:4096]).casefold().split())
    # Single CJK characters have little discriminating value; retain indexed
    # ASCII literals (including numbers) and CJK pairs without semantic rules.
    tokens = {t for t in tokens if t.isascii() or len(t) > 1}
    indexed = {h.get("resourceId"): len(hits) - i for i, h in enumerate(hits)}
    result = []
    matched = False
    for fi, file in enumerate(files):
        segments = file["segments"]
        groups = defaultdict(list)
        scores = {}
        for si, segment in enumerate(segments):
            check_cancelled(state)
            loc = segment.get("location", {})
            group = (loc.get("kind"), loc.get("page", loc.get("heading", "")))
            groups[group].append(si)
            words = set(build_search_text(segment["text"]).casefold().split())
            scores[si] = (indexed.get(segment["resourceId"], 0), len(tokens & words))
        order, seen = [], set()

        def add(si):
            if 0 <= si < len(segments) and si not in seen:
                seen.add(si)
                order.append((fi, si))

        grouped = list(groups.values())
        group_index = {si: gi for gi, members in enumerate(grouped) for si in members}
        seeds = sorted(
            (si for si in scores if any(scores[si])),
            key=lambda si: (tuple(-v for v in scores[si]), si),
        )
        matched |= bool(seeds)
        # Seed neighborhoods first, then complete their physical groups. A
        # boundary includes the next/previous group's edge (e.g. a split table).
        for si in seeds:
            for neighbor in range(si - 2, si + 3):
                add(neighbor)
        for si in seeds:
            for neighbor in grouped[group_index[si]]:
                add(neighbor)
        # With no lexical hit, each group receives original text before deeper
        # coverage. Bisect within groups so a short prefix cannot hide the tail.
        queues = []
        for members in grouped:
            indices = [0]
            pending = deque([(1, len(members))])
            while pending:
                lo, hi = pending.popleft()
                if lo < hi:
                    mid = (lo + hi) // 2
                    indices.append(mid)
                    pending.extend(((lo, mid), (mid + 1, hi)))
            queues.append(deque(members[i] for i in indices))
        while any(queues):
            for queue in queues:
                if queue:
                    add(queue.popleft())
        result.append(order)
    from itertools import zip_longest

    return [
        entry for batch in zip_longest(*result) for entry in batch if entry is not None
    ], "relevance" if matched else "representative"


def excerpt_files(files, entries, mode):
    selected = defaultdict(set)
    for fi, si in entries:
        selected[fi].add(si)
    result = []
    for fi, file in enumerate(files):
        segments = [s for si, s in enumerate(file["segments"]) if si in selected[fi]]
        if not segments:
            continue
        result.append(
            dict(
                file,
                segments=segments,
                selection=dict(
                    mode=mode,
                    notice="Bounded excerpts selected locally; not a full-document reading. Do not claim complete coverage.",
                    selectedSegments=len(segments),
                    totalSegments=file.get("contextStats", {}).get(
                        "totalSegments", len(file["segments"])
                    ),
                    coveredPages=sorted(
                        {s["location"]["page"] for s in segments if "page" in s["location"]}
                    ),
                ),
            )
        )
    return result


def range_tools_enabled():
    """Opt in explicitly; legacy selection has no dependency on this switch."""
    return os.environ.get("WORKBENCH_RANGE_TOOLS_MODE", "off").strip().lower() in {
        "on",
        "enabled",
    }


class EvidenceRangeError(ValueError):
    def __init__(self, code):
        self.code = code
        super().__init__(code)


def evidence_segment_indices(segments, *, page=None, segment_range=None, line_range=None):
    """Select whole existing segments, never slice text or synthesize positions.

    Segment/line bounds are inclusive and one-based. A line interval expands to
    every overlapping segment (including a complete JSON/code/table segment).
    Physical pages and line numbers come only from the persisted location map.
    """
    if not range_tools_enabled():
        raise EvidenceRangeError("disabled")
    if sum(value is not None for value in (page, segment_range, line_range)) > 1:
        raise EvidenceRangeError("invalid_request")
    if page is not None:
        if type(page) is not int or page < 1:
            raise EvidenceRangeError("invalid_request")
        indices = [i for i, s in enumerate(segments) if s.get("location", {}).get("page") == page]
    elif segment_range is not None or line_range is not None:
        bounds = segment_range if segment_range is not None else line_range
        if (
            not isinstance(bounds, (list, tuple))
            or len(bounds) != 2
            or any(type(n) is not int or n < 1 for n in bounds)
            or bounds[1] < bounds[0]
        ):
            raise EvidenceRangeError("invalid_request")
        first, last = bounds
        if segment_range is not None:
            if last > len(segments):
                raise EvidenceRangeError("range_out_of_bounds")
            indices = list(range(first - 1, last))
        else:
            locations = [s.get("location", {}) for s in segments]
            ends = [p["lineEnd"] for p in locations if type(p.get("lineEnd")) is int]
            if not ends:
                raise EvidenceRangeError("unsupported_range")
            if last > max(ends):
                raise EvidenceRangeError("range_out_of_bounds")
            indices = [
                i
                for i, loc in enumerate(locations)
                if type(loc.get("lineStart")) is int
                and type(loc.get("lineEnd")) is int
                and loc["lineStart"] <= last
                and loc["lineEnd"] >= first
            ]
    else:
        return list(range(len(segments)))
    if not indices:
        raise EvidenceRangeError("range_out_of_bounds")
    return indices


def evidence_range_index(segments, included=()):
    """Describe the exact complement using model-readable segment ranges."""
    if not range_tools_enabled():
        raise EvidenceRangeError("disabled")
    included = set(included)
    omitted, start = [], None
    for index in range(len(segments) + 1):
        missing = index < len(segments) and index not in included
        if missing and start is None:
            start = index
        elif not missing and start is not None:
            omitted.append({"segment_range": [start + 1, index]})
            start = None
    pages = [s.get("location", {}).get("page") for s in segments]
    return dict(
        omitted_ranges=omitted,
        total_segments=len(segments),
        total_pages=max((p for p in pages if type(p) is int and p > 0), default=0),
        total_chars=sum(len(s["text"]) for s in segments),
    )


def evidence_preview_indices(segments, query, state, *, limit=12):
    """Keep head/tail and existing lexical/representative seeds, deterministically."""
    if not range_tools_enabled():
        raise EvidenceRangeError("disabled")
    if type(limit) is not int or not 1 <= limit <= 50 or not isinstance(query, str):
        raise EvidenceRangeError("invalid_request")
    if not segments:
        return []
    ranked, _ = ranked_segments([{"segments": segments}], query, state)
    chosen = list(dict.fromkeys([0, len(segments) - 1] + [i for _, i in ranked]))
    return sorted(chosen[:limit])
