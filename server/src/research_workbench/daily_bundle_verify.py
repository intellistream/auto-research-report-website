"""Independent website gate for final engine bundles, before issuing review hashes."""

import copy
import hashlib
import io
import re
import xml.etree.ElementTree as ET
import zipfile
from datetime import date
from pathlib import Path

from .daily_report_contract import derived_paragraphs, exact, native_day, require, single_paragraph

ARTIFACTS = {"report.json", "report.md", "report.docx", "numbers.json", "flow.svg", "flow.png"}
MANIFEST_FIELDS = {
    "schema_version",
    "day",
    "date",
    "report_date",
    "synthetic",
    "status",
    "publication_ready",
    "human_signoff_required",
    "checks",
    "diagram_fonts",
    "diagram_rendering",
    "report_json_sha256",
    "artifacts",
    "artifact_bytes",
}
CHECKS = {
    "diagram_structure_positions_numbers": "passed",
    "markdown_word_text_sources_image": "passed",
    "word_font_settings": "passed",
    "word_figure_alignment": "passed",
    "page_layout": "not_checked_by_runtime",
}
SVG = "{http://www.w3.org/2000/svg}"
W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
SLOTS = {
    "startup": (1150, [142], 1600),
    "scheduling": (1150, [460], 1600),
    "prefill": (1150, [710, 765], 1600),
    "pd_transfer": (1665, [940], 620),
    "decode": (690, [1220, 1285], 700),
    "speculative": (1610, [1220, 1285], 700),
    "output_return": (1150, [1616], 1600),
    "resource_reclaim": (1150, [1930], 1600),
}


def digest(value, location):
    require(
        type(value) is str and re.fullmatch(r"[0-9a-f]{64}", value), location, "SHA-256 格式无效"
    )


def validate_manifest(manifest, report, artifacts):
    exact(manifest, MANIFEST_FIELDS, "manifest")
    require(
        manifest["schema_version"] == "daily-report-run/0.1"
        and type(manifest["schema_version"]) is str,
        "manifest",
        "版本无效",
    )
    for key in ("day", "date", "report_date"):
        native_day(manifest[key], "manifest." + key)
        require(manifest[key] == report["day"], "manifest." + key, "与 report 日期不一致")
    require(manifest["status"] == "completed_program_checks", "manifest.status", "不是终验完成状态")
    require(
        type(manifest["synthetic"]) is bool and manifest["synthetic"] is report["synthetic"],
        "manifest.synthetic",
        "须为一致的原生布尔值",
    )
    require(
        manifest["publication_ready"] is False and manifest["human_signoff_required"] is True,
        "manifest",
        "违反 review-only 审批状态组合",
    )
    exact(manifest["checks"], CHECKS, "manifest.checks")
    require(
        all(
            type(manifest["checks"][k]) is str and manifest["checks"][k] == v
            for k, v in CHECKS.items()
        ),
        "manifest.checks",
        "终验项目缺失或未通过",
    )
    for key in ("artifacts", "artifact_bytes"):
        exact(manifest[key], ARTIFACTS, "manifest." + key)
    digest(manifest["report_json_sha256"], "manifest.report_json_sha256")
    for name, raw in artifacts.items():
        digest(manifest["artifacts"][name], "manifest.artifacts." + name)
        require(
            manifest["artifacts"][name] == hashlib.sha256(raw).hexdigest(),
            name,
            "产物哈希与 manifest 不一致",
        )
        size = manifest["artifact_bytes"][name]
        require(
            type(size) is int and size > 0 and size == len(raw), name, "产物大小须为匹配的原生整数"
        )
    require(
        manifest["report_json_sha256"] == manifest["artifacts"]["report.json"],
        "manifest.report_json_sha256",
        "与冻结文件不一致",
    )
    rendering = manifest["diagram_rendering"]
    exact(
        rendering,
        (
            "schema_version",
            "renderer",
            "version",
            "canvas",
            "fonts",
            "sans_serif_family",
            "skip_system_fonts",
        ),
        "manifest.diagram_rendering",
    )
    for key, value in (
        ("schema_version", "daily-diagram-render/1"),
        ("renderer", "resvg-py"),
        ("version", "0.5.0"),
    ):
        require(
            type(rendering[key]) is str and rendering[key] == value,
            "manifest.diagram_rendering." + key,
            "不支持的渲染契约",
        )
    require(
        type(rendering["canvas"]) is list
        and len(rendering["canvas"]) == 2
        and all(type(x) is int for x in rendering["canvas"])
        and rendering["canvas"] == [2200, 2100],
        "manifest.diagram_rendering.canvas",
        "尺寸必须是原生整数 2200x2100",
    )
    require(
        rendering["skip_system_fonts"] is True,
        "manifest.diagram_rendering.skip_system_fonts",
        "须为原生 true",
    )
    single_paragraph(rendering["sans_serif_family"], "manifest.diagram_rendering.sans_serif_family")
    require(
        type(rendering["fonts"]) is list and bool(rendering["fonts"]),
        "manifest.diagram_rendering.fonts",
        "缺少固定字体",
    )
    names = []
    for font in rendering["fonts"]:
        exact(font, ("name", "sha256"), "diagram.font")
        single_paragraph(font["name"], "diagram.font.name")
        require(
            Path(font["name"]).name == font["name"] and "\\" not in font["name"],
            "diagram.font.name",
            "须为纯文件名",
        )
        digest(font["sha256"], "diagram.font.sha256")
        names.append(font["name"])
    require(
        type(manifest["diagram_fonts"]) is list
        and manifest["diagram_fonts"] == names
        and len(names) == len(set(names)),
        "manifest.diagram_fonts",
        "字体配置不一致",
    )


def diagram_rows(labels, slot):
    _, ys, width = SLOTS[slot]
    rows = [labels] if labels else []
    if len(ys) > 1 and len(labels) > 5:
        rows = [labels[: len(labels) // 2], labels[len(labels) // 2 :]]

    def fits(row):
        return sum(1 if ord(c) > 127 else 0.66 for c in "  ".join(row)) * 40 <= width

    if all(fits(row) for row in rows):
        return rows
    runs = []
    for label in labels:
        prefix, number = label[0], int(label[1:])
        if runs and runs[-1][0] == prefix and number == runs[-1][2] + 1:
            runs[-1][2] = number
        else:
            runs.append([prefix, number, number])
    compact = [f"{p}{a}" if a == b else f"{p}{a}–{p}{b}" for p, a, b in runs]
    rows = [[]]
    for token in compact:
        if not fits([*rows[-1], token]):
            rows.append([])
        rows[-1].append(token)
    require(len(rows) <= len(ys) and all(fits(row) for row in rows), "flow.svg", "编号超出固定槽")
    return rows


def xml(raw, location):
    require(
        b"<!DOCTYPE" not in raw.upper() and b"<!ENTITY" not in raw.upper(), location, "禁止外部实体"
    )
    try:
        return ET.fromstring(raw)
    except ET.ParseError as error:
        raise ValueError(f"{location}: 无效 XML") from error


def verify_svg(raw, numbers):
    actual = xml(raw, "flow.svg")
    reference = xml(Path(__file__).with_name("daily_flow_master.svg").read_bytes(), "flow master")
    expected = copy.deepcopy(reference)
    for slot, (x, ys, _) in SLOTS.items():
        node = expected.find(f".//*[@id='ids-{slot}']")
        for row, y in zip(diagram_rows(numbers[slot], slot), ys):
            child = ET.SubElement(node, SVG + "tspan", {"x": str(x), "y": str(y)})
            child.text = "  ".join(row)

    def structural(node):
        return (
            node.tag,
            sorted(node.attrib.items()),
            (node.text or "").strip(),
            [structural(child) for child in node],
            (node.tail or "").strip(),
        )

    require(
        structural(actual) == structural(expected),
        "flow.svg",
        "流程母版、编号或固定位置与审定稿不一致",
    )


def controlled_cards(report):
    for chapter in report["chapters"]:
        for group in chapter["groups"]:
            for entry in group["entries"]:
                content = entry["card"]["content"]
                lines = [entry["number"] + " " + content["title_zh"]]
                lines += [
                    "".join(part["text"] for part in row) for row in derived_paragraphs(content)
                ]
                yield entry["number"], lines, content["source_links"]


def check_text(rows, report, location, headings):
    day = date.fromisoformat(report["day"])
    require(f"{day.year} 年 {day.month} 月 {day.day} 日" in rows, location, "缺少审定日期")
    previous, positions = -1, {}
    for number, lines, _ in controlled_cards(report):
        matches = [index for index in headings if rows[index] == lines[0]]
        require(len(matches) == 1, location + "." + number, "编号/标题缺失或重复")
        start = matches[0]
        positions[number] = start
        require(
            start > previous and rows[start : start + len(lines)] == lines,
            location + "." + number,
            "三角色、资料、来源或顺序与审定稿不同",
        )
        previous = start + len(lines) - 1
    require(bool(rows) and "vLLM 与 vLLM Ascend 性能优化日报" in rows, location, "缺少报告主标题")
    return positions


def word_text(node):
    """Word stores tabs and breaks as elements instead of w:t characters."""
    return "".join(
        (child.text or "") if child.tag == W + "t" else "\t" if child.tag == W + "tab" else "\n"
        for child in node.iter()
        if child.tag in {W + "t", W + "tab", W + "br", W + "cr"}
    )


def verify_docx(raw, flow, report):
    try:
        with zipfile.ZipFile(io.BytesIO(raw)) as archive:
            required = {
                "[Content_Types].xml",
                "_rels/.rels",
                "word/document.xml",
                "word/styles.xml",
                "word/_rels/document.xml.rels",
            }
            require(
                len(archive.namelist()) == len(set(archive.namelist()))
                and required <= set(archive.namelist())
                and archive.testzip() is None,
                "report.docx",
                "重复/缺少 OOXML 核心成员或 CRC 损坏",
            )
            for name in archive.namelist():
                if name.endswith((".xml", ".rels")):
                    xml(archive.read(name), "report.docx." + name)
            require(
                xml(archive.read("word/styles.xml"), "docx styles").tag == W + "styles",
                "report.docx",
                "样式部件无效",
            )
            roots = xml(archive.read("_rels/.rels"), "docx package relationships")
            main = [node for node in roots if node.get("Type", "").endswith("/officeDocument")]
            require(
                len(main) == 1
                and main[0].get("Target") == "word/document.xml"
                and main[0].get("TargetMode") != "External",
                "report.docx",
                "主文档关系无效",
            )
            types = xml(archive.read("[Content_Types].xml"), "docx content types")
            main_types = [
                node.get("ContentType")
                for node in types
                if node.get("PartName") == "/word/document.xml"
            ]
            require(
                main_types
                == [
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
                ],
                "report.docx",
                "主文档类型无效",
            )
            document = xml(archive.read("word/document.xml"), "report.docx")
            require(
                document.tag == W + "document" and document.find(W + "body") is not None,
                "report.docx",
                "无效 OOXML 正文",
            )
            require(
                not any(
                    node.tag
                    in {W + key for key in ("vanish", "webHidden", "del", "moveFrom", "delText")}
                    for node in document.iter()
                ),
                "report.docx",
                "隐藏/删除正文不能作为终验内容",
            )
            paragraphs = list(document.iter(W + "p"))
            nonempty = [(word_text(node), node) for node in paragraphs if word_text(node)]
            rows = [text for text, _ in nonempty]
            headings = []
            for index, (_, node) in enumerate(nonempty):
                style = node.find(W + "pPr/" + W + "pStyle")
                if style is not None and style.get(W + "val") in ("Heading2", "Heading3"):
                    headings.append(index)
            positions = check_text(rows, report, "report.docx", headings)
            rels = {
                node.get("Id"): node
                for node in xml(archive.read("word/_rels/document.xml.rels"), "docx relationships")
            }
            require(
                len(rels)
                == len(xml(archive.read("word/_rels/document.xml.rels"), "docx relationships")),
                "report.docx",
                "重复关系身份",
            )
            for number, lines, links in controlled_cards(report):
                start = positions[number]
                paragraph = nonempty[start + len(lines) - 1][1]
                actual = []
                for link in paragraph.iter(W + "hyperlink"):
                    rel = rels.get(link.get(R + "id"))
                    require(
                        rel is not None
                        and rel.get("TargetMode") == "External"
                        and rel.get("Type", "").endswith("/hyperlink"),
                        "report.docx",
                        "来源不是外部链接",
                    )
                    actual.append(
                        {
                            "label": word_text(link),
                            "url": rel.get("Target"),
                        }
                    )
                require(actual == links, "report.docx." + number, "来源链接不同")
            images = list(
                document.iter("{http://schemas.openxmlformats.org/drawingml/2006/main}blip")
            )
            require(len(images) == 1, "report.docx", "须包含唯一流程图")
            rel = rels.get(images[0].get(R + "embed"))
            require(
                rel is not None and archive.read("word/" + rel.get("Target", "")) == flow,
                "report.docx",
                "内嵌流程图与 flow.png 不一致",
            )
    except (zipfile.BadZipFile, KeyError, RuntimeError) as error:
        raise ValueError("report.docx: 损坏或无效 OOXML") from error


def verify_markdown(raw, report):
    from markdown_it import MarkdownIt

    parser = MarkdownIt("commonmark")
    parser.normalizeLink = lambda link: link
    tokens = parser.parse(raw.decode("utf-8"))
    require(
        not any(
            token.type
            in {
                "html_block",
                "fence",
                "code_block",
                "blockquote_open",
                "bullet_list_open",
                "ordered_list_open",
            }
            for token in tokens
        ),
        "report.md",
        "不是受控 Markdown 段落",
    )
    rows, source_links, image_count, headings = [], [], 0, []
    for index, token in enumerate(tokens):
        if token.type != "inline":
            continue
        text, active, links = "", None, []
        for child in token.children or []:
            require(child.type != "html_inline", "report.md", "禁止原始 HTML")
            if child.type == "image":
                require(child.attrGet("src") == "flow.png", "report.md", "流程图引用错误")
                image_count += 1
            elif child.type == "link_open":
                active = {"label": "", "url": child.attrGet("href")}
            elif child.type == "link_close":
                links.append(active)
                active = None
            elif child.type in {"text", "code_inline", "softbreak", "hardbreak"}:
                value = child.content if child.type in {"text", "code_inline"} else "\n"
                text += value
                if active is not None:
                    active["label"] += value
        if text:
            if (
                index > 0
                and tokens[index - 1].type == "heading_open"
                and tokens[index - 1].tag in ("h3", "h4")
            ):
                headings.append(len(rows))
            rows.append(text)
            if links:
                source_links.append(links)
    check_text(rows, report, "report.md", headings)
    require(
        image_count == 1 and source_links == [links for _, _, links in controlled_cards(report)],
        "report.md",
        "来源或流程图不一致",
    )


def verify_bundle(artifacts, report, loads):
    from PIL import Image

    raw = artifacts["flow.png"]
    try:
        with Image.open(io.BytesIO(raw)) as image:
            require(
                image.format == "PNG" and image.size == (2200, 2100) and image.n_frames == 1,
                "flow.png",
                "须为 2200x2100 完整单帧 PNG",
            )
            image.verify()
        with Image.open(io.BytesIO(raw)) as image:
            image.load()
            require(len(image.convert("RGB").getcolors(2) or []) != 1, "flow.png", "空白流程图")
    except (OSError, SyntaxError, Image.DecompressionBombError) as error:
        raise ValueError("flow.png: 无效或截断 PNG") from error
    numbers = loads(artifacts["numbers.json"])
    exact(numbers, SLOTS, "numbers.json")
    require(numbers == report["diagram_numbers"], "numbers.json", "与审定编号索引不同")
    verify_svg(artifacts["flow.svg"], numbers)
    verify_docx(artifacts["report.docx"], raw, report)
    verify_markdown(artifacts["report.md"], report)
