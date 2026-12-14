"""No filesystem output, no network, no images. Only the isolated child renders OOXML."""

import io
import os
import re
import subprocess
import sys
import textwrap
import threading
import zipfile
from dataclasses import dataclass
from xml.sax.saxutils import escape

MAX_PAGES = 80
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


LINE_WIDTH = 32
PAGE_CELL_WIDTH = 32
REFERENCE = re.compile(r"\[材料:([^\]\s]+) p\.(\d+)\]|p\.\s*\d+(?:[-–]\d+)?|第\s*\d+\s*页")


@dataclass(frozen=True)
class Citation:
    locator: str
    source: str = ""
    alias: int = 0

    @property
    def label(self):
        return f"材料{self.alias} {self.locator}" if self.source else self.locator


def wrapped_lines(line, sources):
    """Carry citation objects with their line, even when a paragraph spans slides."""
    current = ""
    refs = []
    start = 0
    for match in REFERENCE.finditer(line):
        # Ordinary text may wrap, but the following reference must fit as a unit.
        plain = current + line[start : match.start()]
        offset = 0
        while len(plain) - offset > LINE_WIDTH:
            part = plain[offset : offset + LINE_WIDTH].rstrip()
            if part:
                yield part, refs
            refs = []
            offset += LINE_WIDTH
            while offset < len(plain) and plain[offset].isspace():
                offset += 1
        current = plain[offset:]
        if match[1]:
            alias = sources.setdefault(match[1], len(sources) + 1)
            ref = Citation(f"p.{match[2]}", match[1], alias)
            token = f"[{ref.label}]"
        else:
            ref = Citation(match[0])
            token = match[0]
        if len(token) > LINE_WIDTH:
            raise ValueError("citation_too_long")
        if current.strip() and len(current) + len(token) > LINE_WIDTH:
            yield current.rstrip(), refs
            current, refs = "", []
        current = current.lstrip() + token
        refs.append(ref)
        start = match.end()
    if not refs:
        for part in textwrap.wrap(line, LINE_WIDTH, break_on_hyphens=False):
            yield part, []
        return
    tail = line[start:]
    room = LINE_WIDTH - len(current)
    yield (current + tail[:room]).rstrip(), refs
    for part in textwrap.wrap(tail[room:].lstrip(), LINE_WIDTH, break_on_hyphens=False):
        yield part, []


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
    conditions: str
    bullets: list[str]
    citations: tuple[Citation, ...]
    notes: str
    figureRef: str | None = None

    def speaker_notes(self):
        sources = {ref.alias: ref.source for ref in self.citations if ref.source}
        return [
            *self.notes.splitlines(),
            *(f"材料{alias} · {source}" for alias, source in sources.items()),
            *(f"原页 · {ref.label}" for ref in self.citations),
        ]


def plan(text):
    text = re.sub(r"[\x00-\x08\x0b-\x1f\ufffe\uffff]", "", text.replace("\r\n", "\n"))
    pages = []
    title = "研究简报"
    lines = []
    sources = {}
    citations = []

    def flush():
        if not lines:
            return
        if len(pages) >= MAX_PAGES:
            raise ValueError("page_limit")
        body = "\n".join(lines)
        conditions = next(
            (v for v in lines if re.search(r"基线|对照|条件|负载|模型|baseline|SLO", v)),
            "比较条件待核对",
        )
        pages.append(
            SlideSpec(
                title,
                lines[0],
                conditions,
                lines[1:],
                tuple(dict.fromkeys(citations)),
                body + "\n" + PENDING,
            )
        )
        lines.clear()
        citations.clear()

    for line in text.splitlines():
        line = line.strip()
        if not line:
            continue
        if re.match(r"^#{1,3}\s", line):
            flush()
            label = line.lstrip("# ").strip()
            # A heading containing a reference belongs in the wrapped body, too.
            if REFERENCE.search(label):
                title = "研究简报"
            else:
                title = label[:26]
                if len(label) <= 26:
                    continue
            line = label
        parts = list(wrapped_lines(line, sources))
        if len(lines) + len(parts) > 7:
            flush()
        for part, refs in parts:
            if len(lines) == 7:
                flush()
            lines.append(part)
            citations.extend(refs)
    flush()
    if not pages:
        raise ValueError("empty_slides")
    return pages


def paragraph(value, size, color="173152"):
    return f'<a:p><a:r><a:rPr lang="zh-CN" sz="{size}"><a:solidFill><a:srgbClr val="{color}"/></a:solidFill><a:latin typeface="{FONT}"/><a:ea typeface="{FONT}"/></a:rPr><a:t>{escape(value)}</a:t></a:r></a:p>'


def box(i, x, y, w, h, lines, size, color="173152", notes=False):
    ph = '<p:ph type="body" idx="1"/>' if notes else ""
    body = "".join(paragraph(t, size, color) for t in lines)
    return f'<p:sp><p:nvSpPr><p:cNvPr id="{i}" name="文本 {i}"/><p:cNvSpPr txBox="1"/><p:nvPr>{ph}</p:nvPr></p:nvSpPr><p:spPr><a:xfrm><a:off x="{x}" y="{y}"/><a:ext cx="{w}" cy="{h}"/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></p:spPr><p:txBody><a:bodyPr><a:normAutofit/></a:bodyPr><a:lstStyle/>{body}</p:txBody></p:sp>'


def table(page):
    cells = ""
    for label, value in [("比较条件", page.conditions), ("原页", page_cell(page.citations))]:
        cells += (
            "<a:tc><a:txBody><a:bodyPr/><a:lstStyle/>"
            + paragraph(label, 1200, "00786A")
            + paragraph(value, 1200)
            + '</a:txBody><a:tcPr><a:solidFill><a:srgbClr val="E9F4F2"/></a:solidFill></a:tcPr></a:tc>'
        )
    return f'<p:graphicFrame><p:nvGraphicFramePr><p:cNvPr id="4" name="证据核对"/><p:cNvGraphicFramePr/><p:nvPr/></p:nvGraphicFramePr><p:xfrm><a:off x="620000" y="4820000"/><a:ext cx="10900000" cy="1000000"/></p:xfrm><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/table"><a:tbl><a:tblPr/><a:tblGrid><a:gridCol w="7300000"/><a:gridCol w="3600000"/></a:tblGrid><a:tr h="1000000">{cells}</a:tr></a:tbl></a:graphicData></a:graphic></p:graphicFrame>'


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
            title = box(2, 540000, 350000, 11000000, 750000, [page.title], 2800, "00786A")
            body = box(3, 540000, 1360000, 11000000, 3300000, [page.claim, *page.bullets], 2000)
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
