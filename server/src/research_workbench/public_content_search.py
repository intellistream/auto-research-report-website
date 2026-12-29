"""Immutable term postings over the exact coordinates of one sealed publication.

No query data is retained. Tokenization matches the private search tokenizer,
including technical identifiers, CJK bigrams and Unicode compatibility forms.
"""

import hashlib
import re
import unicodedata
from array import array
from collections import Counter, defaultdict, deque
from contextlib import ExitStack
from dataclasses import dataclass
from itertools import zip_longest
from math import isqrt
from urllib.parse import quote

from .public_content_source import (
    SourceResolutionError,
    parse_source_identity,
    project_document,
)
from .public_daily_index import DATE, Constraints, DailyEntry, daily_entries
from .report_release import (
    ReleaseValidationError,
    searchable_topic_path,
    validate_topic_page_mapping,
    verify_file,
)
from .retrieval.tree_builder import build_search_text, search_terms

CATALOG = "word-reports/catalog.json"
TOPICS = "word-reports/topics.json"
PAGES = "feedback-pages/index.json"
MAX_DOCUMENTS = 4096
MAX_SCAN_BYTES = 32 * 1024 * 1024
MAX_RESULTS = 20


def topic_pages(index):
    """Current topic views only; old immutable snapshots are not discovery entries."""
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
    return [entry for row in zip_longest(*groups.values()) for entry in row if entry]


def _tokens(query):
    if not isinstance(query, str) or not query.strip() or len(query) > 4000:
        raise SourceResolutionError("invalid_query")
    # Long technical words and CJK bigrams retain more signal than single symbols.
    tokens = list(dict.fromkeys(build_search_text(query).split()))
    tokens = [token for token in tokens if len(token) > 1][:64] or tokens[:8]
    return tokens


def _term_spans(text, wanted, phrases=()):
    composed = unicodedata.normalize("NFKC", text)
    normalized = composed.casefold()
    hits = {}
    for term, start, end in search_terms(normalized):
        if term in wanted:
            hits.setdefault(term, (start, end))
    for rank, phrase in enumerate(phrases):
        if phrase and (start := normalized.find(phrase)) >= 0:
            hits[rank] = (start, start + len(phrase))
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
        left, right = terms.get(rank, terms[matched[0]])
        start = max(0, left - 100, right - 600)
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


@dataclass(frozen=True, slots=True)
class Source:
    identity: str
    title: str
    path: str
    work: str = ""

    def for_entry(self, entry):
        return Source(self.identity, f"{self.title} · {entry.title}"[:300], self.path, entry.work)


def _candidates(read, page_index):
    topics = read(TOPICS)["topics"]
    days = read(CATALOG)["days"]
    reports = [
        (f"topic:{topic['id']}@{topic['report']['version']}", topic.get("title", topic["id"]))
        for topic in topics
        if topic.get("report", {}).get("version")
    ] + [
        (f"daily:{day}@{record['current']}", day + " 日报")
        for day, record in sorted(days.items(), reverse=True)
    ]
    pages = topic_pages(page_index)
    result = []
    for report, page in zip_longest(reports, pages):
        if report:
            identity, title = report
            kind, key, version = parse_source_identity(identity)
            folder = key if kind == "daily" else f"topic-reports/{key}"
            result.append((f"word-reports/{folder}/{version}/report.json", report, None))
        if page:
            result.append((f"feedback-pages/documents/{page[1]}.json", None, page))
    return result


def _source(path, document, report, page, page_index):
    if page:
        route, version = page
        try:
            validate_topic_page_mapping(page_index, route, version, document.get("route"))
        except ReleaseValidationError:
            raise SourceResolutionError("version_mismatch") from None
        identity, title = f"page:{document['page']}@{version}", document["title"]
    else:
        identity, title = report
    return Source(identity, str(title)[:300], path)


def _blocks(source, projected, page, document, entries):
    items = {entry.pointer: source.for_entry(entry) for entry in entries}
    for pointer, text in projected.items():
        if page:
            row = document["blocks"][int(pointer.rsplit("/", 1)[1])]
            if row.get("media") or row.get("imageUrl") or row.get("fingerprint"):
                continue
        if isinstance(text, str) and text.strip():
            owner = items.get(pointer.partition("/paragraphs/")[0], source) if items else source
            yield owner, pointer, text


def _result(source, anchor, text):
    key = hashlib.sha256((source.identity + anchor).encode()).hexdigest()
    return dict(
        resourceId="public:" + key,
        title=source.title,
        text=text,
        target=dict(dailyReportId=source.identity, anchor=anchor),
        mode="sealed_keyword",
    )


def _entry_result(source, entry, paragraphs):
    # Reader order can differ from the JSON array (the source line goes last).
    # Keep the full short entry, or a bounded prefix ending in its final visible
    # paragraph. Multi-block positions replay through the same v2 selection API.
    first = last = None
    pieces = []
    remaining = 600
    for pointer, text in paragraphs:
        if not first and not text.strip():
            continue
        if remaining < 1:
            break
        first = first or pointer
        last = pointer
        pieces.append(text[:remaining])
        remaining -= len(text) + 1
    if not pieces:
        return None
    ptr = quote(first, safe="")
    if last == first:
        anchor = f"pub-sel:v1?ptr={ptr}&s=0&e={len(pieces[0])}"
    else:
        anchor = f"pub-sel:v2?ptr={ptr}&s=0&to={quote(last, safe='')}&e={len(pieces[-1])}"
    return _result(source.for_entry(entry), anchor, "\n".join(pieces))


def _check(cancelled):
    if cancelled is not None and cancelled.is_set():
        raise TimeoutError


@dataclass(frozen=True, slots=True)
class PublicationIndex:
    # One dense integer per (term, block) pair. No SQLite tokenizer can split
    # our already-tokenized terms a second time. Readers never take a lock.
    postings: dict[str, array]
    blocks: tuple[tuple[Source, str, str], ...]
    projected: dict[str, dict[str, str]]
    reports: dict[str, Source]
    daily: dict[str, tuple[DailyEntry, ...]]
    scanned: int
    total: int

    @classmethod
    def build(cls, files, read, *, cancelled=None):
        page_index = read(PAGES) if PAGES in files else {}
        candidates = _candidates(read, page_index)
        postings = defaultdict(lambda: array("I"))
        blocks = []
        daily, projected, reports = {}, {}, {}
        scanned = size = 0
        for path, report, page in candidates[:MAX_DOCUMENTS]:
            _check(cancelled)
            metadata = files.get(path)
            if metadata is None:
                raise SourceResolutionError("source_unavailable")
            size += metadata["size"]
            if size > MAX_SCAN_BYTES:
                break
            if page and metadata["sha256"] != page[1]:
                raise SourceResolutionError("artifact_mismatch")
            document = read(path)
            source = _source(path, document, report, page, page_index)
            projection = project_document(source.identity, document)
            projected[source.identity] = projection
            if report and report[0].startswith("daily:"):
                reports[parse_source_identity(source.identity)[1]] = source
                daily[path] = tuple(daily_entries(document))
            for block in _blocks(source, projection, page, document, daily.get(path, ())):
                _check(cancelled)
                for term in set(build_search_text(block[2]).split()):
                    postings[term].append(len(blocks))
                blocks.append(block)
            scanned += 1
        return cls(
            dict(postings), tuple(blocks), projected, reports, daily, scanned, len(candidates)
        )

    def matching_entries(self, constraints, cancelled):
        results, selected, seen = [], set(), set()
        for day, source in self.reports.items():
            if constraints.dates and day not in constraints.dates:
                continue
            _check(cancelled)
            for entry in self.daily[source.path]:
                if not constraints.includes(entry.work):
                    continue
                key = entry.work or (day, entry.pointer)
                if key in seen:
                    continue
                prefix = entry.pointer + "/paragraphs/"
                row = _entry_result(
                    source,
                    entry,
                    (
                        (ptr, text)
                        for ptr, text in self.projected[source.identity].items()
                        if ptr.startswith(prefix)
                    ),
                )
                if row:
                    if len(results) == MAX_RESULTS:
                        return results, selected, True
                    seen.add(key)
                    results.append(row)
                    selected.add(source.path)
        return results, selected, self.scanned < self.total

    def _selective_terms(self, tokens):
        # CJK unigrams/bigrams often cross word boundaries. Only promote whole
        # longer terms with short posting lists, bounded by sqrt(block count).
        limit = isqrt(len(self.blocks))
        return sorted(
            (t for t in tokens if len(t) > 2 and 0 < len(self.postings.get(t, ())) <= limit),
            key=lambda t: len(self.postings[t]),
        )

    def ranked(self, tokens, phrase, cancelled, *, selective=()):
        counts = Counter()
        for token in tokens:
            _check(cancelled)
            counts.update(self.postings.get(token, ()))
        # Prefer more matching terms and substantive paragraphs over navigation
        # labels and boilerplate. Break ties by document, then reading order.
        seen = Counter()

        def order(block):
            source, pointer, text = self.blocks[block]
            fragment = pointer.startswith("/intro/") or len(text) < 24
            # CJK bigrams can match in unrelated parts of one paragraph.
            exact = bool(
                phrase
                and counts[block] == len(tokens)
                and phrase in unicodedata.normalize("NFKC", text).casefold()
            )
            key = (-counts[block], not exact, fragment, source.identity)
            seen[key] += 1
            return key[0], key[1], fragment, seen[key], block

        ranked = sorted(sorted(counts), key=order)
        if not selective:
            yield from ranked
            return

        # Keep most slots in the original order. Interleave the strongest
        # passages per selective term, preferring blocks covering several.
        matches = defaultdict(list)
        for token in selective:
            _check(cancelled)
            for block in self.postings[token]:
                matches[block].append(token)
        shortlists = defaultdict(list)
        for block in ranked:
            for token in matches.get(block, ()):
                shortlists[token].append(block)
        for blocks in shortlists.values():
            blocks.sort(key=lambda b: -len(matches[b]))
        promoted = {}
        for group in zip_longest(*(shortlists[t][:2] for t in selective)):
            for block in group:
                if block is not None and len(promoted) < MAX_RESULTS // 4:
                    promoted[block] = None
        yield from promoted
        yield from (block for block in ranked if block not in promoted)

    def search(self, query, expansions, cancelled):
        constraints = Constraints.parse(query)
        literal = (
            DATE.sub(" ", unicodedata.normalize("NFKC", query)).strip()
            if constraints.dates
            else query
        )
        if constraints.pulls or not literal:
            return self.matching_entries(constraints, cancelled)
        allowed = {self.reports[d].identity for d in constraints.dates if d in self.reports}
        queries = (literal, *expansions[:2])
        groups = [_tokens(q) for q in queries]
        phrases = tuple(
            unicodedata.normalize("NFKC", q).casefold().strip()
            if len(tokens) > 1 and len(q) <= 100
            else ""
            for q, tokens in zip(queries, groups, strict=True)
        )
        # Only the literal query gets reserved slots. Anchor its bounded
        # excerpt on the selective match even if a common term occurs earlier.
        selective = self._selective_terms(groups[0]) if len(groups[0]) > 1 else []
        if selective:
            groups[0] = selective + [t for t in groups[0] if t not in selective]
        wanted = set().union(*groups)
        windows, results, selected = {}, [], set()
        excerpts, works = set(), set()
        for rank, tokens in enumerate(groups):
            for index in self.ranked(
                tokens, phrases[rank], cancelled, selective=selective if rank == 0 else ()
            ):
                _check(cancelled)
                source, pointer, text = self.blocks[index]
                if constraints.dates and source.identity not in allowed:
                    continue
                if source.work and (rank, source.work) in works:
                    continue
                if index not in windows:
                    windows[index] = _windows(text, _term_spans(text, wanted, phrases), groups)
                for priority, _, start, end, _, _ in windows[index]:
                    if rank != priority:
                        continue
                    excerpt = text[start:end]
                    if excerpt in excerpts:
                        continue
                    if len(results) == MAX_RESULTS:
                        return results, selected, True
                    anchor = f"pub-sel:v1?ptr={quote(pointer, safe='')}&s={start}&e={end}"
                    results.append(_result(source, anchor, excerpt))
                    excerpts.add(excerpt)
                    if source.work:
                        works.add((rank, source.work))
                    selected.add(source.path)
        return results, selected, self.scanned < self.total


def search_publications(resolver, query, *, expansions=(), cancelled=None):
    if not isinstance(query, str) or not query.strip() or len(query) > 4000:
        raise SourceResolutionError("invalid_query")
    _check(cancelled)
    with ExitStack() as leases:
        root, files, reader = leases.enter_context(resolver.snapshot(with_reader=True))
        index = getattr(reader, "search", None)
        if index is None:
            # Report-only releases predate paired topic pages. Keep both leases
            # for the entire operation, never cache a cross-publication result.
            page_root, page_files = root, files
            if PAGES not in files and resolver.static is not None:
                page_root, page_files = leases.enter_context(resolver.snapshot(website_asset=True))
                files = {
                    **{p: m for p, m in page_files.items() if p.startswith("feedback-pages/")},
                    **files,
                }

            def read(path):
                return resolver.read_document(
                    page_root if path.startswith("feedback-pages/") else root, files, path
                )

            index = PublicationIndex.build(files, read, cancelled=cancelled)
            results, _, truncated = index.search(query, expansions, cancelled)
        else:
            results, selected, truncated = index.search(query, expansions, cancelled)
            # A successful lookup is never evidence that the source bytes are
            # still available. Also re-check the catalogs on a negative answer.
            for path in sorted(selected | {CATALOG, TOPICS, PAGES}):
                _check(cancelled)
                try:
                    verify_file(root, path, files[path])
                except ReleaseValidationError:
                    raise SourceResolutionError("artifact_mismatch") from None
        return dict(
            results=results,
            mode="sealed_keyword",
            scannedDocuments=index.scanned,
            totalDocuments=index.total,
            truncated=truncated,
        )
