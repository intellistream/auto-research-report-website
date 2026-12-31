"""Bounded locator checks. A page hit never proves a claim."""

import re
from bisect import bisect_left, bisect_right
from collections import Counter, defaultdict
from dataclasses import dataclass

from markdown_it import MarkdownIt
from markdown_it.rules_inline import autolink, html_inline, image, link

from .claim_checks import research_block
from .nature_skill_prompts import (
    _H2,
    METHOD_HEADINGS,
    PAPER_PARTS,
    PAPER_SUBHEADINGS,
    _h2_sections,
    _material_ids,
    _outside_code_fences,
    _substantive_body,
    heading_contracts,
    normalize_heading,
    paper_structure_issues,
    reading_subsections,
)

CAPACITY = 200_000
LIMIT = 400_000
PENDING = "[待核对页码]"
OPEN = re.compile(r"([\[［【(（])[ \t　]*材料[ \t　]*[:：][ \t　]*")
CLOSE = dict(zip("[［【(（", "]］】)）", strict=True))
KEY = re.compile(r"[\w.-]{1,128}", re.ASCII)
# Match against the whole (size-limited) line, never a sliced partial token.
# Possessive spaces avoid backtracking over arbitrarily long padding.
ATOM = re.compile(
    r" *+(pp?\. *+)?([0-9]++)(?: *+[-–—] *+(?:pp?\. *+)?([0-9]++))?"
    r"(?: *+,? *+(Fig(?:ure)?\.?|Tab(?:le)?\.?|图|表) *+([0-9]++)(?: ++caption)?)?",
    re.I,
)
SEP = re.compile(r" *+(?:vs\.?|[,，、;；]) *+", re.I)
OTHER_SOURCE = re.compile(r"[\w.-]{1,128} +(?=pp?\.)", re.ASCII | re.I)
REFERENCE = re.compile(r"^ {0,3}\[([^\[\]\r\n]{1,256})\]:[ \t]*+")
RATIO = re.compile(
    r"(?:[\w.µμ%+-]+/(?:[munµμ]?s|sec|mins?|hours?|h|day|tok(?:ens?)?|req(?:uests?)?|"
    r"[kmgt]?i?b|gpu|w|joules?|ops?|cycles?|samples?|images?|batches|step|epoch|node|core)"
    r"|(?:ttft|tpot|tps|qps|rps|latency|throughput|speedup|flops|cost|tokens?)/[\w.%-]+)",
    re.I,
)
SUFFIX = re.compile(r"\[([^\[\]\r\n]{0,256})\]")
ORDINARY_REF = re.compile(r"\[([^\[\]\r\n]{1,256})\](?:\[([^\[\]\r\n]{0,256})\])?")
TARGET = re.compile(
    r"(<[^<>\r\n\0]*>|[^\s<>\0]+)"
    r"""(?:[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?"""
)
DESTINATION = re.compile(
    r"(?:(?:https?|ftps?)://|mailto:|[/?#]|\.\.?/|[\w~.%+-]+/|[\w~.%+-]+\.[a-z][a-z0-9]{0,15}(?=[?#]|$))",
    re.I,
)
_NEGATIVE = (
    r"(?:缺少?|缺乏|缺失|没有|未(?:开展|进行|做|测|提供|评估|给出|展示)|未给|尚无|不存在|无(?!法|关|需)"
    r"|\b(?:no|missing|absent|lack(?:s|ing)?|without|never|not\s+(?:evaluated|tested|conducted|provided|performed))\b)"
)
_SUBJECT = r"(?:消融|负载|数据集|实验|\b(?:ablation|workload|dataset|experiment)s?\b)"
ABSENCE = re.compile(rf"{_NEGATIVE}.{{0,64}}{_SUBJECT}|{_SUBJECT}.{{0,64}}{_NEGATIVE}", re.I)
PROCESS_NEGATION = re.compile(
    r"(?:没有|未|无)(?:发生|出现|观察到|记录到)?(?:任何)?(?:失败|报错|错误|崩溃)"
    r"|\b(?:no|without|not\s+(?:observing|reporting))\s+(?:(?:any|runtime|execution|reported|unexpected|fatal)\s+){0,3}(?:errors?|failures?|crashes?|exceptions?)\b",
    re.I,
)
PLACEHOLDER = re.compile(
    r"\[[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*sid[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*\]",
    re.I,
)
ELLIPSIS = re.compile(r"\[[ \t]*([0-9a-fA-F]{4,16}(?:\.{2,}|…))[ \t]*\]")


def absence_locations(text, materials):
    """Use only the authorized scan directory, never invent a table number."""
    topics = set()
    if re.search(r"ablation|消融", text, re.I):
        topics.add("ablation")
    if re.search(r"workload|dataset|负载|数据集", text, re.I):
        topics.add("workload")
    records = {}
    sources = list(
        dict.fromkeys(
            source
            for item in materials
            for source in item.get("evidenceCoverage", {}).get("scannedPagesBySource", {})
        )
    )

    def page_number(value):
        return (
            value if isinstance(value, int) and not isinstance(value, bool) and value > 0 else None
        )

    def merge(entry, authoritative):
        title = entry.get("label", entry.get("title", ""))
        match = re.match(r"(figure|fig\.?|table|tab\.?|图|表)\s*(\d+)", title, re.I)
        kind = (
            ("table" if match[1].casefold().startswith(("tab", "表")) else "figure")
            if match
            else "section"
        )
        number = str(int(match[2])) if match else " ".join(title.casefold().split())
        raw_page = entry.get("page")
        page = page_number(raw_page)
        complete = bool(entry.get("complete", False)) and (raw_page is None or page is not None)
        key = (entry["sourceKey"], page, kind, number)
        if key in records:
            if authoritative:
                records[key]["complete"] &= complete
                records[key]["topics"].update(entry.get("topics", []))
            return
        records[key] = dict(
            entry,
            page=page,
            label=title,
            complete=complete,
            topics=set(entry.get("topics", [])),
        )

    # Explicit directory conflicts stay incomplete even after topics merge.
    # Caption fallbacks have no completeness declaration and cannot downgrade
    # or upgrade an existing authoritative directory record.
    for item in materials:
        coverage = item.get("evidenceCoverage", {})
        for entry in [*coverage.get("figuresAndTables", []), *coverage.get("sections", [])]:
            merge(entry, True)
    for item in materials:
        caption = re.match(
            r"^(?:figure|fig\.?|table|tab\.?|图|表)\s*\d+", item.get("text", ""), re.I
        )
        if caption or item.get("kind") == "heading":
            merge(
                dict(
                    sourceKey=item.get("sourceKey", item["evidenceId"]),
                    page=item.get("page"),
                    label=caption[0] if caption else item["text"][:140],
                    title=item["text"],
                ),
                False,
            )
    locations, fallback = [], []
    for entry in records.values():
        key = (entry["sourceKey"], entry.get("page"), entry["label"])
        if key[0] not in sources:
            sources.append(key[0])
        # Only public ordinal/page/table locators leave the private directory.
        # Section titles can contain paths or internal identifiers; an unknown
        # label is safer than publishing that arbitrary text.
        label = re.match(r"(figure|fig\.?|table|tab\.?|图|表)\s*(\d+)", key[2], re.I)
        public_label = label[0].title() if label and len(label[0]) <= 80 else None
        page = page_number(key[1])
        lost_coordinate = (key[1] is not None and page is None) or (
            bool(key[2]) and public_label is None
        )
        loc = dict(
            sourceIndex=sources.index(key[0]) + 1,
            page=page,
            label=public_label,
            complete=bool(entry.get("complete", False))
            and not lost_coordinate
            and (page is not None or public_label is not None),
        )
        fallback.append(loc)
        entry_topics = set(entry.get("topics", []))
        if topics & entry_topics or (
            topics
            and any(
                re.search(
                    r"ablation|消融" if t == "ablation" else r"workload|dataset|负载|数据集",
                    entry.get("title", ""),
                    re.I,
                )
                for t in topics
            )
        ):
            locations.append(loc)
    unique = {}
    for loc in locations or fallback:
        key = (loc["sourceIndex"], loc["page"], loc["label"])
        if key in unique:
            unique[key]["complete"] &= loc["complete"]
        else:
            unique[key] = loc
    return list(unique.values())[:12]


def is_destination(value):
    target = TARGET.fullmatch(value.strip())
    if not target:
        return False
    path = target[1]
    if path.startswith("<"):
        return True
    if RATIO.fullmatch(path) or re.fullmatch(r"[A-Z][A-Z0-9_-]*/[A-Z][A-Z0-9_-]*", path):
        return False
    return bool(DESTINATION.match(path))


def ordinary_labels(fragment):
    for match in ORDINARY_REF.finditer(fragment):
        if match[2] is None and fragment.startswith("(", match.end()):
            continue
        yield label(match[2] or match[1])


def label(value):
    return " ".join(value.casefold().split())


def reference_lines(lines):
    """A definition occupies at most a label, destination and title line."""
    definitions = {}
    for block, line in enumerate(lines, 1):
        match = REFERENCE.match(line)
        if not match or block in definitions or len(line) > 2048:
            continue
        value = line[match.end() :].strip(" \t\r\n")
        last = block
        size = len(line)
        if not value and last < len(lines) and size + len(lines[last]) <= 2048:
            size += len(lines[last])
            value = lines[last].strip(" \t\r\n")
            last += 1
        # CommonMark binds even a bare word on the next line. That is not
        # evidence that the word is disposable: it may be adjacent prose.
        if not TARGET.fullmatch(value):
            continue
        key = label(match[1])
        if not is_destination(value):
            # Protect only the definition opener. Process following prose normally.
            definitions[block] = (key, True, False)
            continue
        if last < len(lines) and len(lines[last]) + size <= 2048:
            title = lines[last].strip(" \t\r\n")
            if title and TARGET.fullmatch(value + " " + title):
                last += 1
        for number in range(block, last + 1):
            definitions[number] = (key, number == last, True)
    return definitions


def link_end(text, start, pos, definitions, used):
    """Bounded scan across soft breaks only at target/title boundaries."""
    ref = SUFFIX.match(text, pos)
    if ref:
        key = label(ref[1] or text[start + 1 : pos - 1])
        if key in definitions:
            used.add(key)
            return ref.end()
    if not text.startswith("(", pos):
        return pos
    depth = 1
    escaped = False
    quote = None
    breaks = 0
    for index in range(pos + 1, min(pos + 2049, len(text))):
        char = text[index]
        if char == "\0":
            break
        if char == "\n":
            breaks += 1
            if breaks > 3 or quote or depth != 1:
                break
            continue
        if escaped:
            escaped = False
        elif char == "\\":
            escaped = True
        elif quote:
            if char == quote:
                quote = None
        elif char in ("'", '"') and text[index - 1].isspace():
            quote = char
        elif char == "(":
            depth += 1
            if depth > 8:
                break
        elif char == ")":
            depth -= 1
            if not depth:
                target = text[pos + 1 : index]
                if re.search(r"\n[ \t]*\r?\n", target):
                    break
                if is_destination(re.sub(r"\r?\n[ \t]*", " ", target)):
                    return index + 1
                break
    return pos


def needs_gap(text, pos):
    if not text.startswith("(", pos):
        return False
    # A bare metric is also a valid CommonMark destination. Separate it
    # from the label, keeping ordinary multi-word qualifications intact.
    note = text[pos + 1 : pos + 2049].partition(")")[0].strip()
    return not re.search(r"\s", note) or bool(re.match(r"""\S+[ \t]*(?:\r?\n[ \t]*)?["'(]""", note))


def text_nodes(markdown):
    masked = list(_outside_code_fences(markdown))
    # Masked fences are blank lines too. Preserve offsets across soft breaks.
    paragraph = []
    for token in re.finditer(r"^[ \t]*\r?$|\x60+", "".join(masked), re.M):
        if token[0].startswith("\x60"):
            paragraph.append(token)
        else:
            mask_spans(masked, paragraph)
            paragraph = []
    mask_spans(masked, paragraph)
    return "".join(masked)


PAGE_RUN = re.compile(r"(\[材料:[\w.-]{1,128} p\.[0-9]+\])(?:[ \t]*\1)+")


def compact_pages(markdown, diagnostic=None):
    """Fold only consecutive identical page labels outside Markdown code."""
    parts, cursor, folded = [], 0, 0
    for match in PAGE_RUN.finditer(text_nodes(markdown)):
        folded += match[0].count(match[1]) - 1
        parts.extend((markdown[cursor : match.start()], match[1]))
        cursor = match.end()
    parts.append(markdown[cursor:])
    if diagnostic is not None:
        diagnostic["foldedPageLabels"] = folded
    return "".join(parts)


def mask_spans(masked, ticks):
    ends, pairs = {}, {}
    for tick in reversed(ticks):
        n = len(tick[0])
        if n in ends:
            pairs[tick.start()] = ends[n]
        ends[n] = tick.end()
    stop = 0
    for tick in ticks:
        start = tick.start()
        if start >= stop and start in pairs:
            stop = pairs[start]
            masked[start:stop] = ["\0"] * (stop - start)


def _protect_markdown_rule(rule):
    def scan(state, silent):
        start = state.pos
        # Image alt parsing creates a new inline state with local coordinates.
        # Only the outer rule has coordinates in the source being scanned.
        depth = state.env.get("citation_depth", 0)
        state.env["citation_depth"] = depth + 1
        try:
            matched = rule(state, silent)
        finally:
            state.env["citation_depth"] = depth
        if matched and not silent and not depth:
            state.env["citation_ranges"].append((start, state.pos))
        return matched

    return scan


_CITATION_MARKDOWN = MarkdownIt("commonmark")
for _name, _rule in (
    ("link", link),
    ("image", image),
    ("html_inline", html_inline),
    ("autolink", autolink),
):
    _CITATION_MARKDOWN.inline.ruler.at(_name, _protect_markdown_rule(_rule))


_DOLLAR = re.compile(r"(?<![\\$])\${1,2}(?!\$)")
_MONEY = re.compile(r"\$(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?[KMBkmb万亿]?")
_PRICE_UNIT = re.compile(
    r"/(?:\d+(?:\.\d+)?[kKmMbB](?:[ \t]+[A-Za-z]{2,})?"
    r"|[A-Za-z]{2,}|[\u4e00-\u9fff]+)"
)
_CURRENCY_PREFIX = re.compile(r"(?<![A-Za-z])[A-Z]{1,3}$")
_PRICE_PROSE = re.compile(r"[\u4e00-\u9fff，。；：、！？]|[;:?]")


def _price_context(text, start, limit):
    """Return (amount end, explicit currency/rate) at an independent price."""
    amount = _MONEY.match(text, start, limit)
    if not amount:
        return None
    end = amount.end()
    unit = _PRICE_UNIT.match(text, end, limit)
    if unit:
        end = unit.end()
    if end < limit and (text[end].isascii() and (text[end].isalnum() or text[end] == "_")):
        return None
    # A one-letter denominator is a mathematical variable, not a price unit.
    if end < limit and text[end] == "/":
        return None
    explicit = bool(_CURRENCY_PREFIX.search(text[max(0, start - 4) : start]))
    return end, bool(explicit or unit or amount[0][-1] in "万亿")


def _price_before_reference(text, start):
    # Bounded lookback permits rates such as $0.05/token[SID], while ordinary
    # identifier subscripts remain protected. Math is independently masked.
    dollar = text.rfind("$", max(0, start - 96), start)
    if dollar < 0:
        return False
    price = _price_context(text, dollar, start)
    return bool(price and price[0] == start)


def _normalize_citation_input(markdown):
    """CommonMark newline normalization with exact original boundary offsets."""
    if "\r" not in markdown:
        return markdown, range(len(markdown) + 1)
    text, boundaries, pos = [], [0], 0
    while pos < len(markdown):
        char = markdown[pos]
        pos += 1
        if char == "\r":
            if pos < len(markdown) and markdown[pos] == "\n":
                pos += 1
            char = "\n"
        text.append(char)
        boundaries.append(pos)
    return "".join(text), boundaries


def _mask_math(text):
    # Consume delimiter pairs together. Prices never participate as closing
    # delimiters; a later independent formula therefore keeps its own opener.
    masked = list(text)
    newlines = [match.start() for match in re.finditer("\n", text)]
    dollars = list(_DOLLAR.finditer(text))
    index = 0
    while index < len(dollars):
        opener = dollars[index]
        index += 1
        line = bisect_left(newlines, opener.end())
        limit = newlines[line] if opener[0] == "$" and line < len(newlines) else len(text)
        price = _price_context(text, opener.start(), limit) if opener[0] == "$" else None
        if price and price[1]:
            continue
        if opener[0] == "$$":
            while index < len(dollars) and dollars[index][0] != "$$":
                index += 1
        closer = dollars[index] if index < len(dollars) else None
        paired = bool(closer and closer.start() < limit and closer[0] == opener[0])
        if paired and opener[0] == "$":
            paired = not text[closer.start() - 1].isspace() and not (
                closer.end() < len(text)
                and text[closer.end()].isascii()
                and text[closer.end()].isdigit()
            )
            paired = paired and not _price_context(text, closer.start(), limit)
        if price and (not paired or _PRICE_PROSE.search(text, price[0], closer.start())):
            continue
        end = closer.end() if paired else limit
        masked[opener.start() : end] = [
            "\n" if c == "\n" else "\0" for c in text[opener.start() : end]
        ]
        # An unclosed formula protects the rest of its physical line (display
        # math: EOF). Never reinterpret its interior delimiters as new spans.
        while index < len(dollars) and dollars[index].start() < end:
            index += 1
    return "".join(masked)


def _citation_mask(markdown):
    # Use the installed CommonMark parser for block boundaries and nested
    # links/images rather than approximating nested Markdown with flat regexes.
    original = markdown
    markdown, boundaries = _normalize_citation_input(markdown)
    masked = list(text_nodes(markdown))
    offsets = [0, *[match.end() for match in re.finditer("\n", markdown)], len(markdown)]

    def protect(start, end):
        masked[start:end] = ["\n" if c == "\n" else "\0" for c in markdown[start:end]]

    env, blocks = {}, []
    _CITATION_MARKDOWN.block.parse(markdown, _CITATION_MARKDOWN, env, blocks)
    for token in blocks:
        if token.type in {"code_block", "fence", "html_block"} and token.map:
            protect(offsets[token.map[0]], offsets[token.map[1]])
    text = "".join(masked)
    env["citation_ranges"] = []
    _CITATION_MARKDOWN.inline.parse(text, _CITATION_MARKDOWN, env, [])
    for start, end in env["citation_ranges"]:
        protect(start, end)
    # CommonMark leaves an unclosed inline comment as text. It is still
    # non-evidence; consume through its closer or EOF, preserving other prose.
    comments = "".join(masked)
    cursor = 0
    for opener in re.finditer(r"<!--", comments):
        if opener.start() < cursor:
            continue
        closer = markdown.find("-->", opener.end())
        cursor = closer + 3 if closer >= 0 else len(comments)
        protect(opener.start(), cursor)
    # Definitions are not part of the visible citation-bearing prose.
    definitions = reference_lines(markdown.splitlines(True))
    for number, line in enumerate(markdown.splitlines(True), 1):
        if number in definitions:
            protect(offsets[number - 1], offsets[number])
    # Escaped brackets and identifier subscripts are literal text. An explicit
    # material marker is never a subscript, even after an English term or number.
    text = "".join(masked)
    for match in ORDINARY_REF.finditer(text):
        start, end = match.span()
        before = text[start - 1] if start else ""
        if (
            before
            and re.match(r"[A-Za-z0-9_\\!]", before)
            and not _price_before_reference(text, start)
            and not (re.match(r"[A-Za-z0-9_]", before) and OPEN.match(text, start))
        ):
            protect(start, end)
    normalized_mask = _mask_math("".join(masked))
    if "\r" not in original:
        return normalized_mask
    # All public parser spans address the unchanged original Markdown.
    return "".join(
        "\0" * (boundaries[i + 1] - boundaries[i])
        if char == "\0"
        else original[boundaries[i] : boundaries[i + 1]]
        for i, char in enumerate(normalized_mask)
    )


def _plain_context(text, start, end):
    if "\0" in text[start:end]:
        return False
    before = text[start - 1] if start else ""
    after = text[end] if end < len(text) else ""
    if (
        before
        and re.match(r"[A-Za-z0-9_\\\\!]", before)
        and not _price_before_reference(text, start)
    ):
        return False
    return not (after and after in "(:")


def _material_context(text, start, end):
    # Prose often attaches an explicit material marker directly to an English
    # term or number (vLLM[材料:M1 p.2], Table 3[材料:M1 p.11]). Escaped or
    # image-like openers stay literal, matching the ordinary-reference rules.
    if "\0" in text[start:end]:
        return False
    before = text[start - 1] if start else ""
    after = text[end] if end < len(text) else ""
    if before and re.match(r"[\\!]", before):
        return False
    return not (after and after in "(:")


_MARKDOWN_BRACKET = re.compile(r"\[\[([^\[\]\r\n]{1,256})\]\]|\[([^\[\]\r\n]{1,256})\]")
_UUID = re.compile(r"[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}")


def _citation_text(span, sid):
    evidence = span.get("evidenceId") or sid
    page = span.get("page")
    return f"[材料:{evidence}{f' p.{page}' if page else ''}]"


@dataclass(frozen=True, slots=True)
class CitationRecord:
    start: int
    end: int
    block: int
    section: str
    sid: str | None
    locator: str | None
    located: bool
    error: str | None = None
    spanIds: tuple[str, ...] = ()


@dataclass(frozen=True, slots=True)
class CitationParse:
    markdown: str
    records: tuple[CitationRecord, ...]
    issues: tuple[tuple[str, int], ...]

    @property
    def cited(self):
        return {
            sid
            for record in self.records
            if record.located
            for sid in (record.spanIds or ((record.sid,) if record.sid else ()))
        }


def _ellipsis_context(text, start, end):
    # A truncated hexadecimal example is ordinary text unless the surrounding
    # sentence explicitly identifies it as a citation.
    left = text[max(0, start - 32) : start].rsplit("\n", 1)[-1]
    right = text[end : end + 32].split("\n", 1)[0]
    return bool(re.search(r"引文|引用|出处|\b(?:citation|cite|source)\b", left + right, re.I))


def parse_research_citations(markdown, spans, *, materials=None, include_material=True):
    """One offset-preserving parse supplies grounding, accounting and rendering."""
    # Every supported reference/diagnostic has brackets or a material opener.
    # Keep bare SID inputs on the full path too; this shortcut changes neither
    # the public return shape nor any candidate's parsing/protection semantics.
    if (
        "[" not in markdown
        and not OPEN.search(markdown)
        and not re.search(r"[0-9a-fA-F]{16}", markdown)
    ):
        return CitationParse(markdown, (), ())
    text = _citation_mask(markdown)
    lines = [m.start() for m in re.finditer(r"\r\n?|\n", markdown)]
    normalized, boundaries = _normalize_citation_input(markdown)
    headings = list(_H2.finditer(text_nodes(normalized)))
    heading_offsets = [boundaries[heading.start()] for heading in headings]
    titles = [normalize_heading(heading[1] or heading[2] or "") for heading in headings]
    prefixes = {sid[:n].casefold() for sid in spans for n in range(8, 16)}
    known_uuids = {
        match[0].casefold()
        for span in spans.values()
        for key in ("sid", "sourceKey", "evidenceId", "locationId", "id", "fileId", "nodeId")
        for value in (str(span.get(key, "")),)
        if not re.search(r"(?:https?|ftp)://", value, re.I)
        for match in _UUID.finditer(value)
    }
    packet = list(spans.values()) if materials is None else materials
    sources = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    by_evidence = defaultdict(list)
    for sid, span in spans.items():
        if span.get("text", "").strip() and span.get("evidenceId"):
            by_evidence[span["evidenceId"]].append(sid)
    for item in packet:
        if item.get("text", "").strip() and item.get("evidenceId"):
            version = (item.get("sourceKey"), item.get("parseVersion"), item.get("revision"))
            sources[item["evidenceId"]][version][item.get("page")].append(item["text"])
    aliases = _material_ids([item for item in packet if item.get("evidenceId")])
    edits, records, issues = [], [], []

    def location(start):
        index = bisect_right(heading_offsets, start) - 1
        return bisect_right(lines, start) + 1, titles[index] if index >= 0 else ""

    def record(start, end, sid, locator, error, span_ids=()):
        block, section = location(start)
        records.append(
            CitationRecord(start, end, block, section, sid, locator, error is None, error, span_ids)
        )
        if error:
            issues.append((error, block))

    def material_sid(identity, atom):
        candidates = by_evidence.get(identity, ())
        if atom is not None:
            lo, hi = int(atom[1]), int(atom[2] or atom[1])
            candidates = [sid for sid in candidates if lo <= (spans[sid].get("page") or 0) <= hi]
        return tuple(candidates)

    # Consume the full outer material label, including malformed nested
    # brackets, before the SID pass. An inner SID never repairs a bad label.
    pairs, stack = {}, []
    for position, char in enumerate(text):
        if char in CLOSE:
            stack.append((position, char))
        elif stack and char == CLOSE[stack[-1][1]]:
            begin, _ = stack.pop()
            pairs[begin] = position + 1
    sid_mask = list(text)
    consumed = 0
    locators = text.replace("\t", " ").replace("　", " ")
    for match in OPEN.finditer(text):
        if match.start() < consumed or not _material_context(text, match.start(), match.end()):
            continue
        start = match.start()
        stop, key, atoms, error = parse(locators, match)
        outer = pairs.get(start)
        if outer is None:
            outer = text.find("\n", match.end())
            outer = len(text) if outer < 0 else outer
        if outer != stop:
            error, atoms = "citation_syntax", []
        end = max(stop, outer)
        sid_mask[start:end] = ["\n" if c == "\n" else "\0" for c in text[start:end]]
        consumed = end
        if not include_material:
            continue
        # Accept a complete, unambiguous span pasted into the material form.
        # An explicit page, conflicting material ID or unknown key must still
        # pass the ordinary material validator; never guess from a prefix.
        sid = key.casefold()
        span = spans.get(sid)
        if (
            not error
            and atoms == [None]
            and re.fullmatch(r"[a-f0-9]{16}", sid)
            and key not in sources
            and key not in aliases
            and span
            and span.get("text", "").strip()
            and span.get("evidenceId")
            and len(sources.get(span["evidenceId"], {})) == 1
        ):
            value = _citation_text(span, sid)
            record(start, end, sid, value, None)
            edits.append((start, end, value))
            continue
        values = []
        for atom in atoms or [None]:
            identity = aliases.get(key, key)
            code, value = (error, None) if error else locate(identity, atom, sources)
            values.append(value or PENDING)
            sids = material_sid(identity, atom) if not code else ()
            if not code and atom is not None:
                for page in range(int(atom[1]), int(atom[2] or atom[1]) + 1):
                    page_sids = tuple(sid for sid in sids if spans[sid].get("page") == page)
                    record(
                        start,
                        end,
                        page_sids[0] if len(page_sids) == 1 else None,
                        f"[材料:{identity} p.{page}]",
                        None,
                        page_sids,
                    )
            else:
                record(start, end, sids[0] if len(sids) == 1 else None, value, code, sids)
        edits.append((start, end, "".join(values)))
    text = "".join(sid_mask)
    for match in _MARKDOWN_BRACKET.finditer(text):
        start, stop = match.span()
        if not _plain_context(text, start, stop):
            continue
        double = match[1] is not None
        content = match[1] if double else match[2]
        if re.match(r"\s*材料\s*[:：]", content):
            continue
        parts = [part.strip() for part in re.split(r"[,，、;；]", content)]
        if all(re.fullmatch(r"[0-9a-fA-F]{16}", part) for part in parts):
            values = []
            for token in parts:
                sid = token.casefold()
                span = spans.get(sid)
                error = (
                    None
                    if span is not None and span.get("text", "provided").strip()
                    else "unknown_alias"
                )
                value = _citation_text(span, sid) if error is None else PENDING
                values.append(value)
                record(
                    start,
                    stop,
                    sid if error is None else None,
                    value if error is None else None,
                    error,
                )
            edits.append((start, stop, "".join(values)))
        elif (
            not double
            and not (start and text[start - 1] == "]")
            and (
                re.fullmatch(r"[0-9a-fA-F]{8,15}", content)
                and content.casefold() in prefixes
                or re.fullmatch(r"[0-9a-fA-F]{17,40}", content)
            )
        ):
            record(start, stop, None, None, "citation_syntax")
            edits.append((start, stop, PENDING))
        elif _UUID.fullmatch(content) and content.casefold() in known_uuids:
            edits.append((start, stop, ""))
    placeholders = list(PLACEHOLDER.finditer(text))
    placeholders.extend(
        match
        for match in ELLIPSIS.finditer(text)
        if _ellipsis_context(text, match.start(), match.end())
    )
    for match in placeholders:
        if _plain_context(text, match.start(), match.end()):
            issues.append(("literal_sid", location(match.start())[0]))
            edits.append((*match.span(), PENDING))
    pieces, cursor = [], 0
    for start, end, value in sorted(edits):
        if start < cursor:
            continue
        pieces.extend((markdown[cursor:start], value))
        cursor = end
    pieces.append(markdown[cursor:])
    return CitationParse(
        "".join(pieces), tuple(sorted(records, key=lambda r: r.start)), tuple(issues)
    )


def normalize_research_citations(markdown, spans):
    # Preserve the public helper's historical tuple API. The executor retains
    # the full parse, including actual page-location failures.
    parsed = parse_research_citations(markdown, spans, include_material=False)
    return parsed.markdown, parsed.cited, list(parsed.issues)


def parse(text, match):
    """Consume only recognizable tokens on an unterminated marker."""
    start = match.end()
    key = KEY.match(text, start)
    end = key.end() if key else start
    alias = key[0] if key else ""
    atoms = []
    overflow = mixed = False
    first = True
    while True:
        pos = end
        if not first:
            sep = SEP.match(text, end)
            if not sep:
                break
            pos = sep.end()
            source = OTHER_SOURCE.match(text, pos)
            if source:
                pos = source.end()
                mixed = True
        atom = ATOM.match(text, pos)
        if not atom or (first and not atom[1]):
            break
        first = False
        end = atom.end()
        # Beyond the budget, keep scanning complete tokens for the delimiter
        # without retaining or expanding any additional locators.
        if (
            len(atoms) >= 32
            or end - match.start() >= 256
            or any(
                atom.end(group) - atom.start(group) > digits
                for group, digits in ((2, 8), (3, 8), (5, 4))
            )
        ):
            overflow = True
        if not overflow:
            atoms.append(atom.groups())
    # Scan only whitespace beyond the token budget, never adjacent prose.
    close = end
    while close < len(text) and text[close] in " \t　":
        close += 1
    if close < len(text) and text[close] in CLOSE.values():
        if mixed:
            return close + 1, alias, [], "ambiguous_locator"
        if key and not overflow and close - match.start() < 256 and text[close] == CLOSE[match[1]]:
            return close + 1, alias, atoms or [None], None
        return close + 1, alias, [], "citation_syntax"
    return end, alias, [], "citation_syntax"


def locate(identity, atom, sources):
    if identity not in sources:
        return "unknown_alias", None
    if len(sources[identity]) != 1:
        return "ambiguous_locator", None
    if atom is None:
        return None, f"[材料:{identity}]"
    _, first, last, label, number = atom
    lo, hi = int(first), int(last or first)
    if not 1 <= lo <= hi or hi - lo >= 64 or (label and lo != hi):
        return "ambiguous_locator", None
    pages = next(iter(sources[identity].values()))
    if any(page not in pages for page in range(lo, hi + 1)):
        return "page_outside_packet", None
    if label:
        kind = (
            r"(?:图|Fig(?:ure)?\.?)"
            if label.lower().startswith(("f", "图"))
            else r"(?:表|Tab(?:le)?\.?)"
        )
        if not any(re.search(rf"{kind}\s*{number}(?!\d)", value, re.I) for value in pages[lo]):
            return "ambiguous_locator", None
    return None, "".join(f"[材料:{identity} p.{page}]" for page in range(lo, hi + 1)) + (
        f"（{label}{number}）" if label else ""
    )


_PLACEHOLDER = re.compile(
    r"(?:暂无相关内容|无相关内容|暂无数据|请等待补充|待补充|待完善|无内容|暂无|暂缺|待定|不详|略同|同上|待核实|未提供|待查|未知)(?!\w)"
    r"|(?<![a-z0-9])(?:n\s*/\s*a|tbd|none)(?![a-z0-9])|(?<!\w)略(?!\w)",
    re.I,
)


def _reading_prose(section, title):
    section = re.sub(r"\[[^\]\n]*\]", "", section)
    # Remove numbered labels before punctuation is folded. Keep numbers in
    # measurements and do not strip single characters from words like 策略.
    section = re.sub(
        r"(?m)^[ \t>*#-]*[（(]?(?:\d+(?:\.\d+)*|[一二三四五六七八九十]+|[a-zA-Z])"
        r"[)）、.．:：][ \t]*(?=[（(【*]*" + re.escape(title) + ")",
        "",
        section,
    )
    section = section.replace(title, "")
    return _substantive_body(_PLACEHOLDER.sub("", section))


def complete_reading(markdown, spans, *, citations=None, report_contract_version=None, issues=None):
    """Check visible prose, not the research appendix, metadata or code examples."""

    def fail(code, block=0):
        if issues is not None:
            issues.append((code, block))
        return False

    citations = citations or parse_research_citations(markdown, spans)
    grounded_sections = {record.section for record in citations.records if record.located}
    visible = text_nodes(_normalize_citation_input(markdown)[0])
    sections = _h2_sections(visible)
    if tuple(title for title, _, _ in sections) == PAPER_PARTS:
        subsections = reading_subsections(sections)
        bodies = set()
        grounded = False
        for index, (title, _, raw) in enumerate(sections):
            section = re.sub(r"(?m)^ {0,3}#{3,6} .*?$", "", raw)
            prose = _reading_prose(section, title)
            minimum = 12 if title == "现有工作的不足" else 8
            repeated = title == "现有工作的不足" and re.fullmatch(r"(.{1,64}?)\1+", prose)
            if len(prose) < minimum or len(set(prose)) < 5 or prose in bodies or repeated:
                return fail("thin_section", index + 1)
            bodies.add(prose)
            for expected in PAPER_SUBHEADINGS.get(title, ()):
                body = subsections[title].get(expected)
                if body is None:
                    return fail("subheading_missing", index + 1)
                sub = re.sub(r"(?m)^ {0,3}#{4,6} .*?$", "", body)
                sub_prose = _reading_prose(sub, expected)
                if len(sub_prose) < 6 or len(set(sub_prose)) < 4:
                    return fail("thin_section", index + 1)
            if title in {"核心想法与设计", "实验与结果"} and title in grounded_sections:
                grounded = True
        return True if grounded else fail("reading_grounding_missing")
    contracts = heading_contracts("causal_chain_reading", report_contract_version)
    if len(contracts) == 1:
        return fail("heading_missing")
    required = set().union(*contracts)
    intros = ("背景", "核心问题", "背景与核心问题", "背景和核心问题")
    bodies, titles = set(), []
    grounded = False
    for index, (title, _, raw) in enumerate(sections):
        if title not in (*intros, *required):
            continue
        section = re.sub(r"(?m)^ {0,3}#{3,6} .*?$", "", raw)
        prose = _reading_prose(section, title)
        if (
            len(prose) < (12 if title in intros[2:] else 8)
            or len(set(prose)) < 5
            or prose in bodies
        ):
            return fail("thin_section", index + 1)
        titles.append(title)
        bodies.add(prose)
        if title in {"机制因果链", "实验与证据对照"} and title in grounded_sections:
            grounded = True
    legacy = ("机制因果链", "实验与证据对照", "反证与未知", "阅读限制")
    accepted = list(contracts[1:])
    accepted.extend(((*intros[:2], *legacy), (intros[2], *legacy), (intros[3], *legacy)))
    if not grounded:
        return fail("reading_grounding_missing")
    return tuple(titles) in accepted or fail("heading_missing")


def _retain_issue(issues, entry, finish):
    """Bound detail storage while keeping each code and its useful locators."""
    if len(issues) < 512:
        issues.append(entry)
        return
    counts = Counter(item["code"] for item in issues)
    code = entry["code"]
    if counts[code]:
        # A later locator can improve a stored representative of the same code.
        if entry.get("recheckLocations"):
            index = next(
                (
                    i
                    for i in range(len(issues) - 1, -1, -1)
                    if issues[i]["code"] == code and not issues[i].get("recheckLocations")
                ),
                None,
            )
            if index is not None:
                issues[index] = entry
        return

    def priority(value):
        if value == "billing_unknown":
            return 2
        return int(
            value
            in {
                "output_length",
                "transport_limit",
                "stage_output_invalid",
                "empty_output",
                "provider_error",
                "stage_timeout",
                "source_revoked",
            }
            or value == finish
            and finish != "stop"
        )

    duplicates = [i for i, item in enumerate(issues) if counts[item["code"]] > 1]
    candidates = duplicates or [
        i for i, item in enumerate(issues) if priority(item["code"]) < priority(code)
    ]
    if candidates:
        index = min(
            candidates,
            key=lambda i: (
                priority(issues[i]["code"]),
                bool(issues[i].get("recheckLocations")),
                -i,
            ),
        )
        issues[index] = entry


def merge_claim_diagnostics(diagnostic, warnings, details):
    """Keep totals and review details without displacing a terminal failure."""
    issues = diagnostic.setdefault("issues", [])
    for code in warnings:
        existing = next((c for c in diagnostic["codes"] if c["code"] == code), None)
        if existing:
            existing["count"] += 1
        else:
            diagnostic["codes"].append(dict(code=code, count=1))
        entry = dict(blockId="b0", ordinal=0, code=code, validSpanIds=[])
        _retain_issue(issues, entry, diagnostic["finish"])
        diagnostic["flagged"] += 1
        if diagnostic["finish"] == "stop":
            diagnostic["nextAction"] = "review"
    diagnostic.update(details)


def merge_stage_issues(diagnostic, entries):
    """Record structural failure reasons not already present from verify()."""
    present = {item["code"] for item in diagnostic["codes"]}
    for code, block in entries:
        if code in present:
            continue
        present.add(code)
        diagnostic["codes"].append(dict(code=code, count=1))
        _retain_issue(
            diagnostic.setdefault("issues", []),
            dict(blockId=f"b{block}", ordinal=0, code=code, validSpanIds=[]),
            diagnostic["finish"],
        )
        diagnostic["flagged"] += 1
        if diagnostic["finish"] == "stop":
            diagnostic["nextAction"] = "review"


def verify(
    stage,
    markdown,
    materials,
    *,
    finish="stop",
    elapsed=0,
    chars=None,
    citation_issues=(),
    citations=None,
    method_decision=None,
):
    research = getattr(stage, "workflowVersion", "") == "research-v2"
    recovery, appendix_codes = None, []
    if research:
        if chars is None:
            chars = len(markdown)
        markdown, _, appendix_codes, recovery = research_block(markdown)
        if recovery and recovery["retryRequired"] and finish == "stop":
            finish = "stage_output_invalid"
    if research:
        if citations is None:
            spans = {item["sid"]: item for item in materials if item.get("sid")}
            citations = parse_research_citations(markdown, spans, materials=materials)
        markdown = citations.markdown
    sources = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    aliases = _material_ids(materials)
    for item in materials:
        if item["text"].strip():
            version = (item.get("sourceKey"), item.get("parseVersion"), item.get("revision"))
            sources[item["evidenceId"]][version][item.get("page")].append(item["text"])
    counts, issues = Counter(), []
    groups = atoms = located = stored = 0
    pieces = []

    def issue(code, block=0, locations=None):
        counts[code] += 1
        entry = dict(blockId=f"b{block}", ordinal=atoms, code=code, validSpanIds=[])
        if locations:
            entry["recheckLocations"] = locations
        _retain_issue(issues, entry, finish)

    def append(value):
        nonlocal stored, finish
        if len(value) > LIMIT - stored:
            value = value[: LIMIT - stored]
            if finish != "billing_unknown":
                finish = "transport_limit"
        pieces.append(value)
        stored += len(value)

    for code in appendix_codes:
        issue(code)
    for code, block in citation_issues:
        issue(code, block)
    if research:
        groups = len({(record.start, record.end) for record in citations.records})
        atoms = len(citations.records)
        located = sum(record.located for record in citations.records)
        for code, block in citations.issues:
            issue(code, block)
    masked = text_nodes(markdown)
    # Replace visible placeholders explicitly; a legal-looking page elsewhere
    # cannot turn these unresolved citations into grounded evidence.
    citation_mask = _citation_mask(markdown)
    placeholders = [
        match
        for match in PLACEHOLDER.finditer(citation_mask)
        if not research
        if _plain_context(citation_mask, match.start(), match.end())
    ]
    placeholders.extend(
        match
        for match in ELLIPSIS.finditer(citation_mask)
        if not research
        and _ellipsis_context(citation_mask, match.start(), match.end())
        and _plain_context(citation_mask, match.start(), match.end())
    )
    placeholders.sort(key=lambda match: match.start())
    pieces_before, cursor = [], 0
    for match in placeholders:
        if match.start() < cursor:
            continue
        issue("literal_sid", citation_mask.count("\n", 0, match.start()) + 1)
        pieces_before.extend((markdown[cursor : match.start()], PENDING))
        cursor = match.end()
    pieces_before.append(markdown[cursor:])
    markdown = "".join(pieces_before)
    if stage.skillKey in {
        "review_diagnosis",
        "problem_definition",
        "method_design",
        "paper_reading",
    }:
        visible = text_nodes(markdown)
        offset = 0
        for block, raw_line in enumerate(markdown.splitlines(keepends=True), 1):
            text_line = visible[offset : offset + len(raw_line)]
            offset += len(raw_line)
            absence_text = PROCESS_NEGATION.sub(lambda m: " " * len(m[0]), text_line)
            if ABSENCE.search(absence_text) and not re.search(r"未核实|需回查原文", text_line):
                locations = absence_locations(text_line, materials)
                issue("unverified_absence", block, locations)
    masked = text_nodes(markdown)
    lines = masked.splitlines(True)
    definitions = reference_lines(lines)
    labels = {key for key, _, _ in definitions.values()}
    definition_parts = []
    material_parts = []
    used = set()
    ordinary = set()

    def marker(value):
        if labels:
            keys = {label(ref[1]) for ref in SUFFIX.finditer(value)} & labels
            if keys:
                used.update(keys)
                material_parts.append(len(pieces))
        append(value)

    offset = skip_until = 0
    for block, line in enumerate(lines, 1):
        start = offset
        offset += len(line)
        raw = markdown[start:offset]
        cursor = max(0, skip_until - start)
        if cursor >= len(line):
            continue
        if block in definitions and not cursor:
            key, last, removable = definitions[block]
            definition_parts.append((key, len(pieces), last, removable))
            append(raw)
            continue
        locators = line.replace("\t", " ").replace("　", " ")
        # A second label in [guide][材料:...] belongs to the guide.
        shared = set()
        if labels:
            for ref in ORDINARY_REF.finditer(line):
                if (
                    ref[2]
                    and label(ref[2]) in labels
                    and not OPEN.match(line, ref.start())
                    and ref[1] != "待核对页码"
                ):
                    shared.add(ref.start(2) - 1)
        for match in () if research else OPEN.finditer(locators):
            if match.start() < cursor or match.start() in shared:
                continue
            if labels:
                ordinary.update(ordinary_labels(line[cursor : match.start()]))
            append(raw[cursor : match.start()])
            groups += 1
            cursor, key, items, error = parse(locators, match)
            if match[1] == "[" and raw[cursor - 1 : cursor] == "]":
                if labels:
                    used.add(label(line[match.start() + 1 : cursor - 1]))
                skip_until = link_end(masked, start + match.start(), start + cursor, labels, used)
                cursor = skip_until - start
            for atom in items or [None]:
                atoms += 1
                code, value = (
                    (error, None) if error else locate(aliases.get(key, key), atom, sources)
                )
                if code:
                    issue(code, block)
                    marker(PENDING)
                else:
                    located += 1
                    marker(value)
            if needs_gap(masked, start + cursor) and pieces[-1].endswith("]"):
                append(" ")
        if labels:
            ordinary.update(ordinary_labels(line[cursor:]))
        append(raw[cursor:])
    if finish == "stop" and not atoms and sources:
        issue("missing_citation", len(lines))
        if not research:
            append("\n")
            marker(PENDING)
    for key, index, last, removable in definition_parts:
        if key in used and key not in ordinary:
            original = pieces[index]
            if removable:
                pieces[index] = original[len(original.rstrip("\r\n")) :] if last else ""
            else:
                # An escape keeps the literal bracket visible. At capacity use
                # a same-length full-width opener instead of losing the last character.
                pieces[index] = original.replace("[", r"\[" if stored < LIMIT else "［", 1)
            stored += len(pieces[index]) - len(original)
    # Shared shortcut definitions must continue to work for ordinary links.
    # Full-width brackets are visible in both plain text and CommonMark.
    shared_labels = ordinary & labels

    def unbind(match):
        return "［" + match[1] + "］" if label(match[1]) in shared_labels else match[0]

    for index in material_parts:
        pieces[index] = SUFFIX.sub(unbind, pieces[index])
    masked = _normalize_citation_input(masked)[0]
    sections = list(_H2.finditer(masked))
    contracts = heading_contracts(
        stage.stage.stageKey, getattr(stage, "reportContractVersion", None)
    )
    if method_decision in METHOD_HEADINGS:
        contracts = (METHOD_HEADINGS[method_decision],)
    required = set().union(*contracts)
    titles = [normalize_heading(heading[1] or heading[2] or "") for heading in sections]
    turn = getattr(stage.stage, "turn", "")
    supplement = "_read_" in stage.stage.stageKey
    strict_paper = (
        stage.skillKey == "paper_reading"
        and stage.stage.stageKey in {"causal_chain_reading", "ppt_outline_synthesis"}
        and not turn
        and not supplement
    )
    if strict_paper:
        legacy_contracts = [contract for contract in contracts if contract != PAPER_PARTS]
        heading_ok = tuple(titles) == PAPER_PARTS or any(
            tuple(title for title in titles if title in contract) == contract
            for contract in legacy_contracts
        )
    else:
        heading_ok = any(
            tuple(title for title in titles if title in contract) == contract
            for contract in contracts
        )
    if method_decision == "plan":
        for title, code in (
            ("控制项", "method_controls_missing"),
            ("资源上限", "method_resources_missing"),
            ("撤回判据", "method_stop_missing"),
            ("决策规则", "method_rule_missing"),
        ):
            if title not in titles:
                issue(code)
    seen = []
    bodies = set()
    for i, heading in enumerate(sections):
        title = titles[i]
        if title in required:
            seen.append(title)
        end = sections[i + 1].start() if i + 1 < len(sections) else len(masked)
        body = _substantive_body(masked[heading.end() : end])
        if (
            len(body) < (8 if title in {"核心问题", "可证伪问题", "问题是什么"} else 16)
            or len(set(body)) < 6
            or body in bodies
        ):
            issue("thin_section", i + 1)
        bodies.add(body)
    if not heading_ok and markdown and not turn and not supplement:
        issue("heading_missing")
    missing_subheadings = []
    if strict_paper and markdown:
        for code, block in paper_structure_issues(
            masked,
            stage.stage.stageKey,
            skill_key=stage.skillKey,
            turn=turn,
            supplement=supplement,
            report_contract_version=getattr(stage, "reportContractVersion", None),
            missing_subheadings=missing_subheadings,
        ):
            issue(code, block)
    if stage.skillKey == "paper_reading" and markdown:
        issue("visual_unverified")
    if finish != "stop":
        issue(finish)
    diagnostic = dict(
        attempt=stage.attempt,
        stage=stage.stage.stageKey,
        finish=finish,
        charsInBody=len(markdown) if chars is None else chars,
        charsStored=stored,
        elapsedMs=elapsed,
        groups=groups,
        atoms=atoms,
        located=located,
        supported=0,
        flagged=sum(counts.values()),
        codes=[dict(code=k, count=v) for k, v in counts.items()],
        issues=issues,
        nextAction="reconcile"
        if finish == "billing_unknown"
        else "retry"
        if finish != "stop"
        else "review"
        if counts
        else "continue",
    )
    if missing_subheadings:
        diagnostic["missingSubheadings"] = missing_subheadings
    if recovery:
        diagnostic["recovery"] = recovery
    rendered = "".join(pieces)
    if finish == "stop" and research:
        rendered = compact_pages(rendered, diagnostic)
        # atoms/located count all verified locators before display compaction.
        diagnostic["charsStored"] = len(rendered)
    return rendered, diagnostic
