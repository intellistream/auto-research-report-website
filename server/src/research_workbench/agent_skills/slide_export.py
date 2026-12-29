"""No filesystem output, no network, no images. Only the isolated child renders OOXML."""

import io
import os
import re
import subprocess
import sys
import threading
import unicodedata
import zipfile
from dataclasses import dataclass
from xml.sax.saxutils import escape

MAX_PAGES = 16
MAX_BYTES = 8 * 1024 * 1024
SLOTS = threading.BoundedSemaphore(2)
A = "http://schemas.openxmlformats.org/drawingml/2006/main"
P = "http://schemas.openxmlformats.org/presentationml/2006/main"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
NS = f'xmlns:p="{P}" xmlns:a="{A}" xmlns:r="{R}"'
FONT = "Microsoft YaHei" if os.name == "nt" else "Noto Sans CJK SC"
PENDING = "仅核对文字层，图像未视觉复核，请回原页查图。"


def generate(text):
    if not SLOTS.acquire(timeout=5):
        raise RuntimeError("export_busy")
    try:
        result = subprocess.run(
            [sys.executable, "-I", "-B", "-S", __file__],
            input=text.encode(),
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=20,
        )
        if result.returncode or not 0 < len(result.stdout) <= MAX_BYTES:
            raise ValueError("export_failed")
        return result.stdout
    except subprocess.TimeoutExpired:
        raise RuntimeError("export_timeout") from None
    finally:
        SLOTS.release()


PAGE_CELL_WIDTH = 32
BODY_WIDTH = 440  # Combined display width of up to four editable paragraphs.
# Only a material locator identifies a source. Bare page numbers may describe
# slides, a question or a reading task, including inside ordinary prose.
REFERENCE = re.compile(r"\[材料[:：]([^\]\n]+?)\s+p\.([1-9]\d*(?:[-–][1-9]\d*)?)\]")
# This renderer runs with -I -S, independently of nature_skill_prompts.
PAPER_PARTS = ("问题与动机", "现有工作的不足", "核心想法与设计", "实验与结果", "总结与边界")
SLIDE_PREFIX = re.compile(r"^第\s*\d+\s*页(?:\s*[｜|:：—-]\s*|$)")
HEADING_NUMBER = re.compile(
    r"^(?:[（(]\s*(?:\d+|[一二三四五六七八九十]+)\s*[)）]"
    r"|\d+(?:\.\d+)+(?=\s)|(?:\d+|[一二三四五六七八九十]+|[A-Za-z])[、.．)）:：])\s*"
)
HTML_NAMES = (
    "a|abbr|b|code|del|div|em|font|h[1-6]|i|ins|kbd|li|mark|ol|p|pre|q|s|small|"
    "span|strong|sub|sup|table|tbody|td|th|thead|tr|u|ul|var"
)
HTML_ATTRIBUTE = r"""\s+[a-zA-Z_:][a-zA-Z0-9_.:-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'=<>`]+)"""
HTML_TAG = re.compile(
    rf"<(?P<open>{HTML_NAMES})(?:{HTML_ATTRIBUTE})*\s*>"
    rf"|</(?P<close>{HTML_NAMES})\s*>|<(?:br|hr)\s*/?>|<img(?:{HTML_ATTRIBUTE})+\s*/?>",
    re.I | re.ASCII,
)


def clean_html(text):
    """Strip paired known elements and strict void tags; keep ambiguous text."""
    code = iter(re.finditer(r"`[^`\n]+`", text))
    protected = next(code, None)
    stack, removed = [], []
    for match in HTML_TAG.finditer(text):
        # Skip literal code without rewriting invalid attributes into valid tags.
        while protected and protected.end() <= match.start():
            protected = next(code, None)
        if protected and protected.start() <= match.start():
            continue
        if match["open"]:
            stack.append(match)
        elif match["close"]:
            if stack and stack[-1]["open"].lower() == match["close"].lower():
                removed.extend((stack.pop().span(), match.span()))
        else:
            removed.append(match.span())
    parts, end = [], 0
    for start, stop in sorted(removed):
        parts.append(text[end:start])
        end = stop
    return "".join(parts) + text[end:]


@dataclass(frozen=True)
class Citation:
    locator: str
    source: str = ""
    alias: int = 0

    @property
    def label(self):
        return f"材料{self.alias} {self.locator}" if self.source else self.locator


def clean(text):
    """Plain presentation text, never active Markdown/HTML or executable content."""
    text = re.sub(r"!?\[([^\]]*)\]\([^)]*\)", r"\1", text)
    text = re.sub(
        r"\[[^\S\r\n\v\f\x85\u2028\u2029]*(?:sid|[a-f0-9]{16}|待核对页码)[^\S\r\n\v\f\x85\u2028\u2029]*\]",
        "",
        text,
        flags=re.I,
    )

    def unmark(match):
        before = match.string[: match.start()].rstrip()[-1:]
        after = match.string[match.end() :].lstrip()[:1]
        return match[0] if before.isdigit() and after.isdigit() else match["value"]

    parts = []
    for part in re.split(r"(`[^`\n]+`)", clean_html(text)):
        if part.startswith("`") and part.endswith("`"):
            parts.append(part[1:-1])
            continue
        part = re.sub(
            r"(?<![a-zA-Z0-9_])(\*\*|__)(?P<value>\S(?:.*?\S)?)\1(?![a-zA-Z0-9_])", unmark, part
        )
        part = re.sub(
            r"(?<![a-zA-Z0-9_*])\*(?P<value>\S(?:[^*]*?\S)?)\*(?![a-zA-Z0-9_*])", unmark, part
        )
        parts.append(part)
    text = re.sub(r"^#{1,6}\s+|(?<!\S)(?:\*\*|__)$", "", "".join(parts))
    text = re.sub(r"^\s*(?:[-*+]\s+|\d+[.)、]\s+)", "", text)
    return re.sub(r"\s+", " ", text).strip(" |，；、")


def width(text):
    return sum(2 if unicodedata.east_asian_width(c) in "WF" else 1 for c in text)


def useful(text):
    """Labels and standalone links may accompany content, but do not merit a page."""
    if re.fullmatch(r"https?://\S+", text, re.I):
        return False
    return len(re.findall(r"[^\W_]", text)) >= 4 or bool(
        re.search(r"\S\s*(?:<=|>=|[<>=*])\s*\S", text)
    )


def excerpt(text, limit=176):
    """Keep complete sentences/clauses where possible; full text stays in notes."""
    if width(text) <= limit:
        return text
    result = ""
    for clause in re.split(r"(?<=[。！？；;，,])\s*|(?<=\.)\s+", text):
        if width(result + clause) > limit - 2:
            break
        result += clause
    if width(result) < limit // 3:
        result = ""
        for word in re.findall(r"[A-Za-z0-9_./×%+−–-]+|.", text):
            if width(result + word) > limit - 2:
                if width(result) < limit // 3:
                    for char in word:
                        if width(result + char) > limit - 2:
                            break
                        result += char
                break
            result += word
    return result.rstrip(" ，,；;") + "…"


def page_cell(refs):
    if not refs:
        return "页码待核对"
    labels = [ref.label for ref in refs]
    for count in range(len(labels), -1, -1):
        visible = " · ".join(labels[:count])
        remaining = len(labels) - count
        if remaining:
            visible += f" … 等 {remaining} 处见备注"
        if len(visible) <= PAGE_CELL_WIDTH:
            return visible.strip()


@dataclass(frozen=True)
class SlideSpec:
    title: str
    claim: str
    conditions: str | None
    bullets: list[str]
    citations: tuple[Citation, ...]
    notes: str
    figureRef: str | None = None

    def speaker_notes(self):
        sources = {ref.alias: ref.source for ref in self.citations if ref.source}
        return [
            *self.notes.splitlines(),
            *([] if self.citations else ["页码待核对"]),
            *(f"材料{alias} · {source}" for alias, source in sources.items()),
            *(f"原页 · {ref.label}" for ref in self.citations),
        ]


def paper_sections(parts, outline):
    """Keep the supplied order and split only where there is distinct content."""
    for group in parts:
        if not outline and len(group) == 1:
            label, entries = group[0]
            if len(entries) > 1 and all(useful(v) for v, _ in entries):
                mid = len(entries) // 2
                group[:] = [(label, entries[:mid]), (label + " · 续", entries[mid:])]

    # Keep a valid outline intact. Divide dense reading sections before
    # considering a merge, and never merge across a part boundary.
    count = sum(map(len, parts))
    while not outline and count < MAX_PAGES:
        candidates = [
            (len(entries), i, j)
            for i, group in enumerate(parts)
            for j, (_, entries) in enumerate(group)
            if len(entries) > (1 if count < 12 else 4) and all(useful(v) for v, _ in entries)
        ]
        if not candidates:
            break
        size, i, j = max(candidates)
        label, entries = parts[i][j]
        mid = size // 2
        continuation = label.removesuffix(" · 续") + " · 续"
        parts[i][j : j + 1] = [(label, entries[:mid]), (continuation, entries[mid:])]
        count += 1
    while count > MAX_PAGES:
        group = max(parts, key=len)
        j = min(range(len(group) - 1), key=lambda n: len(group[n][1]) + len(group[n + 1][1]))
        (a, first), (b, second) = group[j : j + 2]
        group[j : j + 2] = [(a + " / " + b, first + second)]
        count -= 1
    for part, group in zip(PAPER_PARTS, parts):
        for label, entries in group:
            if label != part and not label.startswith(part + " · "):
                label = f"{part} · {label}"
            yield label, entries, len(group) == 1


def plan(text):
    """Extractive, deterministic chapter planning. No model or third-party parser."""
    if len(text.encode()) > MAX_BYTES:
        raise ValueError("input_limit")
    text = re.sub(r"[\x00-\x08\x0b-\x1f\ufffe\uffff]", "", text.replace("\r\n", "\n"))
    sources = {}
    sections = []
    parts = {}
    outline = False
    part = None
    current = []
    heading, title = "研究概览", "研究简报"
    pending_refs = []
    header = None
    fenced = ""

    def content(line):
        refs = []
        for m in REFERENCE.finditer(line):
            alias = sources.setdefault(m[1], len(sources) + 1)
            refs.append(Citation(f"p.{m[2]}", m[1], alias))
        plain = clean(REFERENCE.sub("", line))
        if part and plain and line.endswith(("，", "；", "、")):
            plain += line[-1]
        plain = re.sub(r"(?:[；;]?\s*依据[：:]\s*)$", "", plain)
        plain = re.sub(r"[、](?:\s*[、])*\s*(?=[；;，,。]|$)", "", plain)
        return plain, refs

    def flush():
        nonlocal current
        if current:
            current = [(" ".join(fragments), refs) for fragments, refs in current]
            sections.append((heading, current))
            if part:
                parts[part].append((heading, current))
            current = []

    lines = text.splitlines()
    for i, line in enumerate(lines):
        line = line.strip()
        if fenced:
            if re.fullmatch(re.escape(fenced[0]) + "{" + str(len(fenced)) + r",}\s*", line):
                fenced = ""
            continue
        fence = re.match(r"^(`{3,}|~{3,})", line)
        if fence:
            # Ordinary examples resume at their closing fence. An unfinished
            # machine research appendix remains opaque through end of input.
            fenced = fence[1]
            continue
        if not line or re.fullmatch(r"[-*_\s]{3,}", line):
            continue
        # The five-part validator also accepts Setext level-two headings.
        if (
            i + 1 < len(lines)
            and re.fullmatch(r"-{2,}", lines[i + 1].strip())
            and HEADING_NUMBER.sub("", line) in PAPER_PARTS
        ):
            line = "## " + line
            lines[i + 1] = ""
        match = re.match(r"^(#{1,6})\s+(.+)", line)
        if match:
            flush()
            heading, refs = content(match[2])
            pending_refs.extend(refs)
            normalized = HEADING_NUMBER.sub("", heading).rstrip(" #")
            if normalized in PAPER_PARTS or SLIDE_PREFIX.match(normalized):
                heading = normalized
            if len(match[1]) == 3 and SLIDE_PREFIX.match(heading):
                outline = True
            if len(match[1]) <= 2:
                part = heading if len(match[1]) == 2 and heading in PAPER_PARTS else None
                if part:
                    parts.setdefault(part, [])
            heading = SLIDE_PREFIX.sub("", heading).strip(" ｜|") or part or "原文依据"
            if len(match[1]) == 1 and title == "研究简报":
                title = heading
            header = None
            continue
        cells = [cell.strip() for cell in line.strip("|").split("|")]
        if "|" in line and all(re.fullmatch(r":?-{3,}:?", c) for c in cells):
            continue
        if "|" in line and i + 1 < len(lines) and re.match(r"\s*\|?\s*:?-{3,}", lines[i + 1]):
            header = cells
            continue
        # A Markdown soft wrap continues the paragraph or list item. Table
        # rows, new list markers and blank lines delimit independent entries.
        continuation = (
            part
            and current
            and lines[i - 1].strip()
            and not header
            and not re.match(r"(?:[-*+]\s|\d+[.)、]\s)", line)
        )
        if "|" in line and header:
            # Each atomic row repeats its headers, so no orphaned table heading.
            line = "；".join(f"{h}：{v}" if h else v for h, v in zip(header, cells) if v)
        else:
            header = None
        plain, refs = content(line)
        if part and plain in {"视觉未核查。", "图表视觉未核查。"}:
            # The footer and speaker notes already carry this warning.
            plain = ""
        if re.search(r"[\w\u3400-\u9fff]", plain) and not re.fullmatch(r"\d+", plain):
            if continuation:
                current[-1][0].append(plain)
                current[-1][1].extend(refs)
            else:
                current.append(([plain], pending_refs + refs))
            pending_refs = []
        elif refs:
            if current:
                current[-1][1].extend(refs)
            else:
                pending_refs.extend(refs)
    flush()
    if not sections:
        raise ValueError("empty_slides")
    if pending_refs:
        sections[-1][1][-1][1].extend(pending_refs)

    # A recheck notice before the five parts uses the legacy layout. Keep
    # that notice without reverting to keyword extraction for the table.
    five_parts = tuple(parts) == PAPER_PARTS
    paper = five_parts and sum(map(len, parts.values())) == len(sections)

    def score(entry):
        value = entry[0]
        return 3 * bool(
            re.search(r"结论|发现|机制|因果|限制|局限|反证|条件|SLO|baseline", value, re.I)
        ) + 2 * bool(re.search(r"\d+(?:\.\d+)?[%×]|对照|实验|数据|结果", value))

    def page(label, entries, sparse=False):
        # Full evidence and omitted detail remain editable in speaker notes.
        selected = sorted(
            sorted(
                range(len(entries)),
                key=lambda n: (not useful(entries[n][0]), -score(entries[n]), n),
            )[:4]
        )
        # Use spare body space for complete entries. When even that is not
        # enough, direct the reader to the intact item rather than asserting
        # an unqualified fragment of it. Preserve previews of opaque tokens.
        points = [entries[n][0] for n in selected]
        if sum(map(width, points)) > BODY_WIDTH:
            for index in sorted(range(len(points)), key=lambda i: -width(points[i])):
                value = points[index]
                if re.fullmatch(r"[A-Za-z0-9_./×%+−–:-]+", value):
                    points[index] = excerpt(value, min(176, BODY_WIDTH // len(points)))
                else:
                    detail = "完整内容" if five_parts else "完整内容及条件"
                    points[index] = f"第 {selected[index] + 1} 条{detail}见演讲者备注"
                if sum(map(width, points)) <= BODY_WIDTH:
                    break
        refs = tuple(dict.fromkeys(ref for _, citations in entries for ref in citations))
        # Readable Markdown carries no revision-bound per-entry condition
        # field. Keep qualifications with their claims, even on a shared page.
        if five_parts:
            conditions = None
        else:
            conditions = next(
                (v for v, _ in entries if re.search(r"基线|对照|条件|负载|模型|baseline|SLO", v)),
                "比较条件待核对",
            )
            if width(conditions) > 86:
                conditions = "完整比较条件见演讲者备注"
        return SlideSpec(
            excerpt(label, 84),
            points[0],
            conditions,
            points[1:],
            refs,
            "\n".join(v for v, _ in entries)
            + ("\n本部分仅保留一页，未达到组会大纲每部分至少两页的要求。" if sparse else "")
            + "\n"
            + PENDING
            + f"\n章节：{label}",
        )

    if paper:
        return [page(*section) for section in paper_sections(list(parts.values()), outline)]

    packed = []
    for label, entries in sections:
        if packed and not any(useful(value) for value, _ in entries):
            packed[-1][1].append((label, entries))
        else:
            packed.append((label, [(label, entries)]))
    if len(packed) > 1 and not any(
        useful(value) for _, entries in packed[0][1] for value, _ in entries
    ):
        _, group = packed.pop(0)
        packed[0][1][:0] = group
    sections = [
        (
            primary,
            [
                (f"{label}：{value}" if label != primary else value, refs)
                for label, entries in group
                for value, refs in entries
            ],
        )
        for primary, group in packed
    ]

    all_entries = [entry for _, entries in sections for entry in entries]
    substantial = len(sections) >= 8 or sum(width(v) for v, _ in all_entries) >= 6000
    if len(all_entries) == 1 or not substantial:
        return [page(label, entries) for label, entries in sections][:MAX_PAGES]

    # At most 12 chapter cards, plus cover, agenda, data and conclusion.
    # Chapter boundaries, rather than physical line length, determine the plan.
    groups = [[section] for section in sections]
    while len(groups) > 12:
        n = min(
            range(len(groups) - 1), key=lambda n: sum(len(s[1]) for s in groups[n] + groups[n + 1])
        )
        groups[n : n + 2] = [groups[n] + groups[n + 1]]
    while len(groups) < 9:
        candidates = [
            n
            for n, group in enumerate(groups)
            if len(group) == 1
            and len(group[0][1]) >= 2
            and all(
                any(useful(v) for v, _ in half)
                for half in (
                    group[0][1][: len(group[0][1]) // 2],
                    group[0][1][len(group[0][1]) // 2 :],
                )
            )
        ]
        if not candidates:
            break
        n = max(candidates, key=lambda n: len(groups[n][0][1]))
        group = groups[n]
        label, entries = group[0]
        middle = len(entries) // 2
        groups[n : n + 1] = [[(label, entries[:middle])], [(label + " · 深入", entries[middle:])]]
    core = [
        page(
            " / ".join(label for label, _ in group),
            [entry for _, entries in group for entry in entries],
        )
        for group in groups
    ]
    agenda = [(label, []) for label in dict.fromkeys(label for label, _ in sections)]
    data = [
        entry
        for label, entries in sections
        if re.search(r"实验|关键结果|性能|消融|数据|评估", label)
        for entry in entries
    ]
    if not data:
        data = [
            entry
            for entry in all_entries
            if re.search(r"\d+(?:\.\d+)?[%×]|实验|对照|数据|基线", entry[0])
        ]
    quantitative = [
        entry for entry in all_entries if re.search(r"\d+\.\d+|[%×]|P(?:50|99)", entry[0])
    ]
    limits = [
        entry
        for label, entries in sections
        if re.search(r"限制|局限|反证|不足|撤回|边界|总结|结论", label)
        for entry in entries
    ]
    return [
        page(title, all_entries[:1] + [("章节提炼 · 完整细节与原页依据见演讲者备注", [])]),
        *([page("议程与核心发现", agenda)] if len(agenda) >= 2 else []),
        *core,
        page("关键数据与实验对照", quantitative or data or all_entries[:4]),
        page("总结与局限", limits or all_entries[-4:]),
    ]


def paragraph(value, size, color="173152"):
    return f'<a:p><a:pPr hangingPunct="0"><a:spcAft><a:spcPts val="650"/></a:spcAft></a:pPr><a:r><a:rPr lang="zh-CN" sz="{size}"><a:solidFill><a:srgbClr val="{color}"/></a:solidFill><a:latin typeface="{FONT}"/><a:ea typeface="{FONT}"/></a:rPr><a:t>{escape(value)}</a:t></a:r></a:p>'


def box(i, x, y, w, h, lines, size, color="173152", notes=False):
    ph = '<p:ph type="body" idx="1"/>' if notes else ""
    body = "".join(paragraph(t, size, color) for t in lines)
    return f'<p:sp><p:nvSpPr><p:cNvPr id="{i}" name="文本 {i}"/><p:cNvSpPr txBox="1"/><p:nvPr>{ph}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="{w}" cy="{h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr><a:normAutofit/></a:bodyPr><a:lstStyle/>{body}</p:txBody></p:sp>'


def table(page):
    cells = ""
    # Keep the source column at its original position when it stands alone.
    columns = [("原页", page_cell(page.citations), 3600000)]
    if page.conditions is not None:
        columns.insert(0, ("比较条件", page.conditions, 7300000))
    total = sum(size for _, _, size in columns)
    grid = "".join(f'<a:gridCol w="{size}"/>' for _, _, size in columns)
    for label, value, _ in columns:
        cells += (
            "<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>"
            + paragraph(label, 1200, "00786A")
            + paragraph(value, 1200)
            + '</a:txBody><a:tcPr><a:solidFill><a:srgbClr val="E9F4F2"/></a:solidFill></a:tcPr></a:tc>'
        )
    return f'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="证据核对"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="{11520000 - total}" y="4820000"/><a:ext cx="{total}" cy="1000000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid>{grid}</a:tblGrid><a:tr h="1000000">{cells}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'


def tree(shapes=""):
    return (
        '<p:cSld><p:spTree><p:nvGrpSpPr><p:cNvPr id="1" name=""/><p:cNvGrpSpPr/><p:nvPr/></p:nvGrpSpPr><p:grpSpPr/>'
        + shapes
        + "</p:spTree></p:cSld>"
    )


def theme():
    colors = "173152 FFFFFF 264365 F3F7FA 00786A 2354A0 A15323 82734A 537287 87235F 2354A0 623587".split()
    scheme = "".join(
        f'<a:{k}><a:srgbClr val="{v}"/></a:{k}>'
        for k, v in zip(
            "dk1 lt1 dk2 lt2 accent1 accent2 accent3 accent4 accent5 accent6 hlink folHlink".split(),
            colors,
        )
    )
    fonts = "".join(
        f'<a:{k}Font><a:latin typeface="{FONT}"/><a:ea typeface="{FONT}"/><a:cs typeface="Arial"/></a:{k}Font>'
        for k in ("major", "minor")
    )
    fill = '<a:solidFill><a:schemeClr val="phClr"/></a:solidFill>'
    line = '<a:ln w="12700">' + fill + "</a:ln>"
    fx = "<a:effectStyle><a:effectLst/></a:effectStyle>"
    return f'<a:theme {NS} name="Research"><a:themeElements><a:clrScheme name="Research">{scheme}</a:clrScheme><a:fontScheme name="Research">{fonts}</a:fontScheme><a:fmtScheme name="Research"><a:fillStyleLst>{fill * 3}</a:fillStyleLst><a:lnStyleLst>{line * 3}</a:lnStyleLst><a:effectStyleLst>{fx * 3}</a:effectStyleLst><a:bgFillStyleLst>{fill * 3}</a:bgFillStyleLst></a:fmtScheme></a:themeElements></a:theme>'


def render(pages):
    if not 1 <= len(pages) <= MAX_PAGES:
        raise ValueError("page_limit")
    stream = io.BytesIO()
    overrides = []
    with zipfile.ZipFile(stream, "w", zipfile.ZIP_DEFLATED) as z:

        def part(name, kind, xml):
            mime = (
                "application/vnd.openxmlformats-officedocument."
                + ("theme" if kind == "theme" else "presentationml." + kind)
                + "+xml"
            )
            overrides.append(f'<Override PartName="/ppt/{name}.xml" ContentType="{mime}"/>')
            z.writestr("ppt/" + name + ".xml", xml)

        def rels(path, *links):
            entries = "".join(
                f'<Relationship Id="rId{i}" Type="{R}/{kind}" Target="{target}.xml"/>'
                for i, (kind, target) in enumerate(links, 1)
            )
            z.writestr(
                path + ".rels",
                f'<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">{entries}</Relationships>',
            )

        rels("_rels/", ("officeDocument", "ppt/presentation"))
        ids = "".join(
            f'<p:sldId id="{255 + i}" r:id="rId{i + 2}"/>' for i in range(1, len(pages) + 1)
        )
        part(
            "presentation",
            "presentation.main",
            f'<p:presentation {NS}><p:sldMasterIdLst><p:sldMasterId id="2147483648" r:id="rId1"/></p:sldMasterIdLst><p:notesMasterIdLst><p:notesMasterId r:id="rId2"/></p:notesMasterIdLst><p:sldIdLst>{ids}</p:sldIdLst><p:sldSz cx="12192000" cy="6858000"/><p:notesSz cx="6858000" cy="9144000"/></p:presentation>',
        )
        rels(
            "ppt/_rels/presentation.xml",
            ("slideMaster", "slideMasters/slideMaster1"),
            ("notesMaster", "notesMasters/notesMaster1"),
            *(("slide", f"slides/slide{i}") for i in range(1, len(pages) + 1)),
        )
        part("theme/theme1", "theme", theme())
        cmap = '<p:clrMap bg1="lt1" tx1="dk1" bg2="lt2" tx2="dk2" accent1="accent1" accent2="accent2" accent3="accent3" accent4="accent4" accent5="accent5" accent6="accent6" hlink="hlink" folHlink="folHlink"/>'
        part(
            "slideMasters/slideMaster1",
            "slideMaster",
            f'<p:sldMaster {NS}>{tree()}{cmap}<p:sldLayoutIdLst><p:sldLayoutId id="2147483649" r:id="rId1"/></p:sldLayoutIdLst></p:sldMaster>',
        )
        part(
            "notesMasters/notesMaster1",
            "notesMaster",
            f"<p:notesMaster {NS}>{tree()}{cmap}</p:notesMaster>",
        )
        part(
            "slideLayouts/slideLayout1",
            "slideLayout",
            f'<p:sldLayout {NS} type="blank">{tree()}</p:sldLayout>',
        )
        layout = ("slideLayout", "../slideLayouts/slideLayout1")
        style = ("theme", "../theme/theme1")
        rels("ppt/slideMasters/_rels/slideMaster1.xml", layout, style)
        rels(
            "ppt/slideLayouts/_rels/slideLayout1.xml",
            ("slideMaster", "../slideMasters/slideMaster1"),
        )
        # PowerPoint needs separate theme parts for slide and notes masters.
        part("theme/theme2", "theme", theme())
        rels("ppt/notesMasters/_rels/notesMaster1.xml", ("theme", "../theme/theme2"))
        for i, page in enumerate(pages, 1):
            title = box(2, 540000, 350000, 11000000, 750000, [page.title], 2500, "00786A")
            body = box(3, 540000, 1360000, 11000000, 3300000, [page.claim, *page.bullets], 1800)
            footer = box(
                5,
                540000,
                6160000,
                11000000,
                480000,
                [f"{PENDING}                 {i} / {len(pages)}"],
                1300,
                "49637A",
            )
            notes = box(
                2, 400000, 1100000, 6000000, 7400000, page.speaker_notes(), 1400, notes=True
            )
            part(
                f"slides/slide{i}",
                "slide",
                f"<p:sld {NS}>{tree(title + body + table(page) + footer)}</p:sld>",
            )
            part(
                f"notesSlides/notesSlide{i}", "notesSlide", f"<p:notes {NS}>{tree(notes)}</p:notes>"
            )
            rels(
                f"ppt/slides/_rels/slide{i}.xml",
                layout,
                ("notesSlide", f"../notesSlides/notesSlide{i}"),
            )
            rels(
                f"ppt/notesSlides/_rels/notesSlide{i}.xml",
                ("notesMaster", "../notesMasters/notesMaster1"),
                ("slide", f"../slides/slide{i}"),
            )
        z.writestr(
            "[Content_Types].xml",
            '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/>'
            + "".join(overrides)
            + "</Types>",
        )
    if stream.tell() > MAX_BYTES:
        raise ValueError("size_limit")
    return stream.getvalue()


if __name__ == "__main__":
    source = sys.stdin.buffer.read(MAX_BYTES + 1)
    if len(source) > MAX_BYTES:
        raise ValueError("input_limit")
    sys.stdout.buffer.write(render(plan(source.decode())))
