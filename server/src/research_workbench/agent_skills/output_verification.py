"""Bounded locator checks. A page hit never proves a claim."""

import re
from collections import Counter, defaultdict

from .nature_skill_prompts import (
    _H2,
    STAGE_PROMPTS,
    _material_ids,
    _outside_code_fences,
    _substantive_body,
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
    r" *+(pp?\. *+)?([0-9]{1,8}+)(?: *+[-–—] *+(?:pp?\. *+)?([0-9]{1,8}+))?"
    r"(?: *+,? *+(Fig(?:ure)?\.?|Tab(?:le)?\.?|图|表) *+([0-9]{1,4}+)(?: ++caption)?)?",
    re.I,
)
SEP = re.compile(r" *+(?:vs\.?|[,，、;；]) *+", re.I)
OTHER_SOURCE = re.compile(r"[\w.-]{1,128} +(?=pp?\.)", re.ASCII | re.I)
REFERENCE = re.compile(r"^ {0,3}\[([^\[\]\r\n]{1,256})\]:[ \t]*([^\r\n]{1,2048})$")
SUFFIX = re.compile(r"\[([^\[\]\r\n]{0,256})\]")
ORDINARY_REF = re.compile(r"\[([^\[\]\r\n]{1,256})\](?:\[([^\[\]\r\n]{0,256})\])?")
TARGET = re.compile(
    r"(<[^<>\r\n\0]+>|[^\s<>\0]+)"
    r"""(?:[ \t]+(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\((?:\\.|[^()\\])*\)))?"""
)
DESTINATION = re.compile(
    r"(?:(?:https?|ftps?)://|mailto:|[/?#]|\.\.?/|[\w~.%+-]+/|[\w~.%+-]+\.[a-z][a-z0-9]{0,15}(?=[?#]|$))",
    re.I,
)


def is_destination(value):
    target = TARGET.fullmatch(value.strip())
    if not target:
        return False
    path = target[1]
    if path.startswith("<"):
        path = path[1:-1]
    return bool(DESTINATION.match(path))


def ordinary_labels(fragment):
    for match in ORDINARY_REF.finditer(fragment):
        if match[2] is None and fragment.startswith("(", match.end()):
            continue
        yield label(match[2] or match[1])


def label(value):
    return " ".join(value.casefold().split())


def link_end(line, start, pos, definitions, used):
    """Remove real destinations only. Prose in parentheses is not a URL."""
    ref = SUFFIX.match(line, pos)
    if ref:
        key = label(ref[1] or line[start + 1 : pos - 1])
        if key in definitions:
            used.add(key)
            return ref.end()
    if not line.startswith("(", pos):
        return pos
    depth = 1
    escaped = False
    quote = None
    for index in range(pos + 1, min(pos + 2049, len(line))):
        char = line[index]
        if char in "\r\n\0":
            break
        if escaped:
            escaped = False
        elif char == "\\":
            escaped = True
        elif quote:
            if char == quote:
                quote = None
        elif char in ("'", '"') and line[index - 1] in " \t":
            quote = char
        elif char == "(":
            depth += 1
            if depth > 8:
                break
        elif char == ")":
            depth -= 1
            if not depth:
                if is_destination(line[pos + 1 : index]):
                    return index + 1
                break
    return pos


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


def parse(text, match):
    """Consume only recognizable tokens on an unterminated marker."""
    start = match.end()
    key = KEY.match(text, start)
    end = key.end() if key else start
    alias = key[0] if key else ""
    atoms = []
    overflow = mixed = False
    while True:
        pos = end
        if atoms:
            sep = SEP.match(text, end)
            if not sep:
                break
            pos = sep.end()
            source = OTHER_SOURCE.match(text, pos)
            if source:
                pos = source.end()
                mixed = True
        atom = ATOM.match(text, pos)
        if not atom or (not atoms and not atom[1]):
            break
        end = atom.end()
        # Beyond the budget, keep scanning complete tokens for the delimiter
        # without retaining or expanding any additional locators.
        if len(atoms) >= 32 or end - match.start() >= 256:
            overflow = True
        if not overflow or not atoms:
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


def verify(stage, markdown, materials, *, finish="stop", elapsed=0, chars=None):
    sources = defaultdict(lambda: defaultdict(lambda: defaultdict(list)))
    aliases = _material_ids(materials)
    for item in materials:
        if item["text"].strip():
            version = (item.get("sourceKey"), item.get("parseVersion"), item.get("revision"))
            sources[item["evidenceId"]][version][item.get("page")].append(item["text"])
    counts, issues = Counter(), []
    groups = atoms = located = stored = 0
    pieces = []

    def issue(code, block=0):
        counts[code] += 1
        if len(issues) < 512:
            issues.append(dict(blockId=f"b{block}", ordinal=atoms, code=code, validSpanIds=[]))

    def append(value):
        nonlocal stored, finish
        if len(value) > LIMIT - stored:
            value = value[: LIMIT - stored]
            if finish != "billing_unknown":
                finish = "transport_limit"
        pieces.append(value)
        stored += len(value)

    masked = text_nodes(markdown)
    lines = masked.splitlines(True)
    definitions = {}
    definition_parts = []
    used = set()
    ordinary = set()
    for block, line in enumerate(lines, 1):
        definition = REFERENCE.fullmatch(line.rstrip("\r\n"))
        if definition and is_destination(definition[2]):
            definitions[block] = label(definition[1])
    labels = set(definitions.values())
    offset = 0
    for block, line in enumerate(lines, 1):
        raw = markdown[offset : offset + len(line)]
        offset += len(line)
        if block in definitions:
            # Defer removal until forward and backward references are resolved.
            definition_parts.append((definitions[block], len(pieces)))
            append(raw)
            continue
        locators = line.replace("\t", " ").replace("　", " ")
        cursor = 0
        for match in OPEN.finditer(locators):
            if match.start() < cursor:
                continue
            if labels:
                ordinary.update(ordinary_labels(line[cursor : match.start()]))
            append(raw[cursor : match.start()])
            groups += 1
            cursor, key, items, error = parse(locators, match)
            if match[1] == "[" and raw[cursor - 1 : cursor] == "]":
                cursor = link_end(line, match.start(), cursor, labels, used)
            for atom in items or [None]:
                atoms += 1
                code, value = (
                    (error, None) if error else locate(aliases.get(key, key), atom, sources)
                )
                if code:
                    issue(code, block)
                    append(PENDING)
                else:
                    located += 1
                    append(value)
        if labels:
            ordinary.update(ordinary_labels(line[cursor:]))
        append(raw[cursor:])
    for key, index in definition_parts:
        if key in used and key not in ordinary:
            body = pieces[index].rstrip("\r\n")
            pieces[index] = pieces[index][len(body) :]
            stored -= len(body)
    if finish == "stop" and not atoms and sources:
        issue("missing_citation", len(masked.splitlines()))
        append("\n" + PENDING)
    sections = list(_H2.finditer(masked))
    required = STAGE_PROMPTS[stage.stage.stageKey].headings
    seen = []
    bodies = set()
    for i, heading in enumerate(sections):
        title = (heading[1] or heading[2] or "").strip()
        if title in required:
            seen.append(title)
        end = sections[i + 1].start() if i + 1 < len(sections) else len(masked)
        body = _substantive_body(masked[heading.end() : end])
        if (
            len(body) < (8 if title in {"核心问题", "可证伪问题"} else 16)
            or len(set(body)) < 6
            or body in bodies
        ):
            issue("thin_section", i + 1)
        bodies.add(body)
    if tuple(seen) != required and markdown:
        issue("heading_missing")
    if stage.skillKey == "paper_reading" and markdown:
        issue("visual_unverified")
    if finish != "stop":
        issue(finish)
    return "".join(pieces), dict(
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
