"""Physical coordinates always refer to the immutable parser output."""

import hashlib
import json
import re
from typing import Protocol

from .claim_checks import ROW_ROLES

VERSION = "physical-1"


class Inspector(Protocol):
    def inspect(self, page: int, region: dict) -> dict: ...


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


# Only used to reproduce the checksum of a previously frozen index.
_OLD_TITLE = re.compile(
    r"^(?:#{1,6} |\d+(?:\.\d+)*\.? [A-Z]|abstract\b|methods?\b|experiments?\b|results\b|limitations\b|appendix\b|references\b|摘要|方法|实验|结果|局限|附录|参考文献)"
)
_TITLE = re.compile(
    r"(?:(?:\d+(?:\.\d+)*|[A-Z](?:\.\d+)*)[.)]?\s+|[一二三四五六七八九十]+、\s*)?"
    r"(?:abstract|introduction|background|related work|methods?|methodology|experiments?|"
    r"experimental setup|evaluation|results|discussion|limitations|conclusions?|appendix|references|"
    r"摘要|引言|背景|相关工作|方法|实验(?:设置|结果)?|评估|结果|讨论|局限性?|结论|附录|参考文献)\s*[:：]?",
    re.I,
)


def classify(line, legacy=False):
    for kind, pattern in (
        ("caption", r"^(?:fig(?:ure)?\.?|table|图|表)\s*\d"),
        ("axis", r"^(?:[xy][- ]?axis|横轴|纵轴)\b"),
        ("footnote", r"^(?:[*†‡]|注[:：]|footnote)"),
        ("table", r"\t|\|"),
        ("formula", r"\\(?:frac|sum)|[∑∫]|^.{1,40}\s*=\s*.+\(\d+\)$"),
    ):
        if re.search(pattern, line, re.I):
            return kind
    if legacy:
        title = _OLD_TITLE.match(line) or _OLD_TITLE.match(line.lower())
    else:
        title = re.fullmatch(r"#{1,6}\s+\S.*", line) or _TITLE.fullmatch(line)
    return "heading" if title else "body"


def reading_order(rows):
    """Sort column blocks within bands separated by full-width titles/tables."""
    band = []
    for row in sorted(rows, key=lambda r: (r[1] or 0, r[3].get("column", 0))):
        meta = row[3]
        box = meta.get("bbox")
        width = meta.get("pageWidth")
        column = None
        if width and isinstance(box, list) and len(box) == 4:
            if box[2] <= width * 0.51:
                column = 0
            elif box[0] >= width * 0.49:
                column = 1
        if band and (column is None or row[1] != band[0][2][1]):
            yield from (item[2] for item in sorted(band, key=lambda item: item[:2]))
            band = []
        if column is None:
            yield row
        else:
            band.append((column, box[1], row))
    yield from (item[2] for item in sorted(band, key=lambda item: item[:2]))


def scan(material, rows, pages, visual=(), legacy=False):
    """Rows in native reading order, or explicit column order when supplied."""
    source, version = material.sourceKey, material.pinnedRevision
    spans, section, headers = [], [], []
    bad, seen = set(), set()
    previous_table = None
    footers = set()
    rows = list(rows)
    for _, page, raw, meta in rows:
        if (not pages or page in pages) and meta.get("kind") in ("header", "footer"):
            footers.add(raw.strip())
    for loc, page, raw, meta in reading_order(rows):
        if pages and page not in pages:
            continue
        previous = None
        for match in re.finditer(r"\S(?:[^\n]*?-\n[a-z])?[^\n]*", raw):
            original = match.group().rstrip()
            line = original.replace("-\n", "")
            kind = meta.get("kind")
            if (kind == "heading" and not legacy) or kind not in {
                "header",
                "footer",
                "table",
                "formula",
                "caption",
                "axis",
                "footnote",
                "heading",
            }:
                kind = classify(line, legacy)
            if line in footers or kind == "footer":
                continue
            if kind != "table" and not re.search(r"continued|续表", line, re.I):
                previous_table = None
            if kind == "header":
                continue
            if "�" in line or meta.get("trusted") is False:
                bad.add(page)
            seen.add(page)
            if kind == "heading":
                number = re.match(r"\d+(?:\.\d+)*", line)
                depth = (
                    number.group().count(".") + 1
                    if number
                    else max(1, len(line) - len(line.lstrip("#")))
                )
                section = section[: depth - 1] + [line]
            extra = {"needsCheck": True} if page in bad else {}
            if "charStart" in meta:
                extra["blockOffset"] = meta["charStart"]
            if line != original:
                extra["removedOffsets"] = [
                    match.start() + m.start() for m in re.finditer("-\n", original)
                ]
            if kind == "body" and re.fullmatch(r"[\d.%,×+\-\s]+", line):
                kind = "axis"
            if kind == "table":
                cells = [v.strip() for v in re.split(r"\||\t", line.strip("|"))]
                if meta.get("headers"):
                    headers = meta["headers"]
                elif previous_table is None or previous_table not in (page, (page or 0) - 1):
                    headers = []
                previous_table = page
                if (
                    not any(re.search(r"\d", c) for c in cells[1:])
                    or (not legacy and cells[0].casefold() in ROW_ROLES)
                ) and not meta.get("headers"):
                    if len(headers) >= 8:
                        headers = []
                    headers.append(cells)
                    kind = "table_header"
                elif not headers or any(len(h) != len(cells) for h in headers) or len(cells) < 2:
                    kind = "locator_only"
                else:
                    extra.update(
                        headers=headers.copy(),
                        row=cells[0],
                        cells=cells[1:],
                        unit=meta.get("unit"),
                        conditions=meta.get("conditions", {}),
                        notes=meta.get("notes", []),
                    )
            if kind == "formula":
                number = re.search(r"\((\d+)\)$", line)
                extra.update(
                    number=number[1] if number else None,
                    needsCheck="�" in line or "?" in line,
                    variables=meta.get("variables", {}),
                )
            if (
                "bbox" in meta
                and isinstance(meta["bbox"], list)
                and len(meta["bbox"]) == 4
                and all(type(v) in (int, float) for v in meta["bbox"])
            ):
                extra["bbox"] = meta["bbox"]
            anchor = dict(
                sourceKey=source,
                parseVersion=version,
                page=page,
                locationId=loc,
                start=match.start(),
                end=match.start() + len(original),
                textHash=digest(original),
            )
            spans.append(
                dict(
                    **anchor,
                    **extra,
                    sid=digest(anchor)[:16],
                    kind=kind,
                    sectionPath=section,
                    paragraph=len(spans) + 1,
                    evidenceId=material.evidenceId,
                    revision=version,
                    text="" if kind == "locator_only" else line,
                    truncated=False,
                )
            )
            current = spans[-1]
            # Keep original line offsets and sids. Link only within the same node,
            # never across a blank line, heading, list boundary or layout change.
            if (
                previous
                and previous["kind"] == kind == "body"
                and raw[previous["end"] : current["start"]].count("\n") == 1
                and not previous["text"].endswith((".", "!", "?", "。", "！", "？"))
                and not re.match(r"(?:[-+•▪]|\d+[.)])\s", line)
            ):
                previous["continuesTo"] = current["sid"]
                current["continuesFrom"] = previous["sid"]
            previous = current
    for i, s in enumerate(spans):
        if s["kind"] == "formula":
            if i + 1 < len(spans) and re.match(r"(?i)where|其中|式中", spans[i + 1]["text"]):
                s["definitions"] = spans[i + 1]["sid"]
            s.update(
                before=spans[i - 1]["sid"] if i else None,
                after=spans[i + 1]["sid"] if i + 1 < len(spans) else None,
            )
    missing = {s["page"] for s in spans if s["kind"] == "locator_only" or s.get("needsCheck")}
    for s in spans:
        if s["page"] in bad:
            s["needsCheck"] = True
    return spans, dict(
        locatorOnly=sorted(missing - {None}),
        unparsed=sorted(pages - seen),
        untrusted=sorted(bad - {None}),
        visualPendingPages=sorted((set(visual) | missing | bad | (pages - seen)) & pages),
        review="仅核对文字层",
    )


def index(store, db, manifest, ranges, *, legacy=False):
    all_spans, issues = {}, {}
    for m in manifest.materials:
        if not m.selected:
            continue
        if m.sourceKey.startswith("local_file:"):
            key = (m.sourceKey[11:], m.pinnedRevision)
            info = json.loads(
                db.execute(
                    "SELECT coverage_json FROM local_file_versions WHERE file_id=? AND parse_version=?",
                    key,
                ).fetchone()[0]
            )
            pages = {p for a, b in ranges.get(m.evidenceId, []) for p in range(a, b + 1)}
            if not pages:
                pages = (
                    {m.locator.page}
                    if m.locator.page
                    else set(range(1, info.get("totalPages", 0) + 1))
                )
            visual = {
                r.get("page")
                for field in ("issues", "missing")
                for r in info.get(field, [])
                if isinstance(r, dict)
            }
            geometry = {
                p: json.loads(raw)
                for p, raw in db.execute(
                    "SELECT page_number,metadata_json FROM local_file_pages WHERE file_id=? AND parse_version=?",
                    key,
                )
                if not pages or p in pages
            }
            rows = (
                (
                    loc,
                    page,
                    text,
                    geometry.get(page, {})
                    | json.loads(meta)
                    | {"trusted": representation == "native"},
                )
                for loc, page, text, meta, representation in db.execute(
                    "SELECT l.location_id,l.page_number,n.body,l.location_json,l.representation FROM local_file_locations l JOIN kb_nodes n ON n.node_id=l.node_id "
                    "WHERE l.file_id=? AND l.parse_version=? AND n.source_id=? AND n.retention_class='source_excerpt' AND (? IS NULL OR l.location_id=?) ORDER BY l.ordinal",
                    (*key, m.sourceKey, m.locator.locationId, m.locator.locationId),
                )
            )
        else:
            pages, visual, info = set(), set(), {}
            rows = (
                (loc, page, text, {})
                for loc, page, text in store._segments(db, m, manifest.projectId)
            )
        spans, issues[m.evidenceId] = scan(m, rows, pages, visual, legacy)
        issues[m.evidenceId]["restricted"] = bool(
            (m.evidenceId in ranges and ranges[m.evidenceId] != [[1, info.get("totalPages", 0)]])
            or m.locator.page
            or m.locator.locationId
            or not m.sourceKey.startswith("local_file:")
        )
        all_spans.update((s["sid"], s) for s in spans)
    return all_spans, issues


_CAPTION = re.compile(r"^(fig(?:ure)?\.?|table|图|表)\s*(\d+)\b", re.I)


def evidence_topics(text):
    topics = []
    for topic, pattern in (
        (
            "ablation",
            r"ablation|in isolation|individual (?:techniques|components)|消融|单独|独立评估",
        ),
        ("workload", r"workload|dataset|负载|数据集"),
    ):
        if re.search(pattern, text, re.I):
            topics.append(topic)
    return topics


def table_parts(members):
    """Split only explicit, complete parser rows; keep every context location.

    Flattened cells without row boundaries cannot be safely sliced. They stay
    an unavailable group rather than being promoted to invented table rows.
    """
    rows = [s for s in members if s["kind"] == "table" and s.get("headers") and s.get("cells")]
    row_ids = {s["sid"] for s in rows}
    return [s for s in members if s["sid"] not in row_ids], rows


def evidence_groups(spans):
    """Packet dependencies only; never change physical SIDs or frozen indexes.

    PDF text often places table cells *before* the caption and splits a sentence
    into separate parser nodes. Group those locations for transport without
    granting them the stronger sentence/table binding used by verified_fact.
    """
    parent = {sid: sid for sid in spans}

    def root(sid):
        while parent[sid] != sid:
            parent[sid] = parent[parent[sid]]
            sid = parent[sid]
        return sid

    def join(ids):
        ids = list(ids)
        for sid in ids[1:]:
            parent[root(sid)] = root(ids[0])

    pages = {}
    for sid, span in spans.items():
        pages.setdefault((span["sourceKey"], span["page"]), []).append(sid)
    labels = {}
    for page, ids in pages.items():
        ids.sort(key=lambda sid: spans[sid]["paragraph"])
        tables = {}
        for pos, sid in enumerate(ids):
            match = _CAPTION.match(spans[sid]["text"])
            if not match or match[1].casefold() not in {"table", "表"}:
                continue
            members = [sid]
            # A run of flattened headers/cells terminates at prose, a heading,
            # or the previous caption. Numeric cells remain evidence, not axes
            # that may be dropped independently of the table.
            for before in reversed(ids[:pos]):
                s = spans[before]
                if s["kind"] in {"caption", "heading", "footnote"} or _CAPTION.match(s["text"]):
                    break
                if s["kind"] not in {"table", "table_header", "locator_only", "axis"} and (
                    len(s["text"]) > 110 or re.search(r"[.!?。！？]$", s["text"])
                ):
                    break
                members.append(before)
            tables[sid] = set(members)
            join(members)
        table_cells = {i: caption for caption, members in tables.items() for i in members}
        for pos, sid in enumerate(ids):
            s = spans[sid]
            match = _CAPTION.match(s["text"])
            if match:
                kind = "table" if match[1].casefold() in {"table", "表"} else "figure"
                key = (*page, kind, match[2])
                labels.setdefault(key, []).append(sid)
                members, chars = [sid], 0
                # Adjacent explanation includes continuation sentences, rather
                # than stopping at the caption's first full stop. A second
                # reference to the same figure/table joins its explanation too.
                for after in ids[pos + 1 :]:
                    nxt = spans[after]
                    if nxt["kind"] in {"heading", "caption", "footnote"} or _CAPTION.match(
                        nxt["text"]
                    ):
                        break
                    if after in table_cells and table_cells[after] != sid:
                        break
                    if nxt["kind"] == "axis" and re.fullmatch(
                        r"[1-9]\d?(?:\.\d{1,2}){2,}", nxt["text"]
                    ):
                        break
                    members.append(after)
                    chars += len(nxt["text"])
                    if (len(members) >= 9 or chars >= 1000) and re.search(
                        r"[.!?。！？]$", nxt["text"]
                    ):
                        break
                join(members)
            if pos:
                prev = spans[ids[pos - 1]]
                # Layout barriers and blank paragraphs must not create a false
                # adjacency. Short physical continuation lines travel together.
                same_column = not (prev.get("bbox") and s.get("bbox")) or (
                    abs(prev["bbox"][0] - s["bbox"][0]) < 30
                )
                if (
                    prev["kind"] == s["kind"] == "body"
                    and len(prev["text"]) < 300
                    and len(s["text"]) < 300
                    and not re.search(r"[.!?。！？]$", prev["text"])
                    and same_column
                    and (prev.get("continuesTo") == sid or prev["locationId"] != s["locationId"])
                    and not re.match(r"(?:[-+•▪]|\d+[.)])\s", s["text"])
                ):
                    join((ids[pos - 1], sid))
    # Explicit parser tables can continue onto the next physical page. Keep
    # inherited headers and all their rows together, including title-first PDFs.
    ordered = list(spans)
    for before, after in zip(ordered, ordered[1:]):
        a, b = spans[before], spans[after]
        if (
            a["sourceKey"] == b["sourceKey"]
            and a["kind"] in {"table", "table_header", "locator_only"}
            and b["kind"] in {"table", "table_header", "locator_only"}
            and (a["page"] == b["page"] or (a["page"] and b["page"] == a["page"] + 1))
        ):
            join((before, after))
    for members in labels.values():
        join(members)
    groups = {}
    for sid in spans:
        groups.setdefault(root(sid), []).append(sid)
    units = list(groups.values())
    directory = [
        dict(
            sourceKey=k[0],
            page=k[1],
            label=f"{k[2]} {k[3]}",
            title=spans[v[0]]["text"][:140],
            topics=evidence_topics(" ".join(spans[i]["text"] for i in groups[root(v[0])])),
            spanIds=groups[root(v[0])],
        )
        for k, v in labels.items()
    ]
    return units, directory
