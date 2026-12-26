"""Independent complete export projection and controlled Word appearance.

No producer imports, fonts, desktop application or system commands are needed.
"""

from datetime import date

from .daily_report_contract import derived_paragraphs, require

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def expected_document(report, *, markdown=False):
    rows = []

    def add(text, style="Normal", links=()):
        if markdown and style in ("Subtitle", "Caption"):
            style = "Normal"
        rows.append((text, style, list(links)))

    day = date.fromisoformat(report["day"])
    add("vLLM 与 vLLM Ascend 性能优化日报", "Title")
    add(f"{day.year} 年 {day.month} 月 {day.day} 日", "Subtitle")
    add(
        "本报告按推理流程整理 vLLM 与 vLLM Ascend 的性能优化，重点说明已有开销、改动位置，以及实验能支持的收益和适用边界。"
    )
    notices = list(
        dict.fromkeys(
            ([report["coverage_notice"]] if report["coverage_notice"] else [])
            + report["reader_notes"]
        )
    )
    for notice in notices:
        add(notice)
    add("一 本日归纳", "Heading1")
    for text in report["summary"].split("\n\n") if report["summary"] else ["本日无收录条目。"]:
        if text:
            add(text)
    add("二 推理流程与优化位置", "Heading1")
    add("", "Image")
    add("图 1 单个请求的推理主线与优化位置", "Caption")
    add("推测解码：准备候选草稿 → 主模型批量验证 → 接受或拒绝候选并输出。")
    add("常规生成与推测解码是可选分支。图中 A、V 对应正文工程条目，每项只标一次。P 对应论文。")
    for chapter in report["chapters"]:
        add(chapter["title"], "Heading1")
        if chapter["intro"]:
            add(chapter["intro"])
        if not chapter["groups"]:
            add(
                "本次交付范围内未收录该章条目；来源范围见报告开头说明。"
                if notices
                else "本日未收录新的相关论文。"
                if chapter["key"] == "papers"
                else "本日未收录该环节的新优化。"
            )
        for index, group in enumerate(chapter["groups"], 1):
            grouped = chapter["key"] != "papers"
            if grouped:
                digits = "零一二三四五六七八九"
                numeral = (
                    digits[index]
                    if index < 10
                    else (digits[index // 10] if index >= 20 else "")
                    + "十"
                    + (digits[index % 10] if index % 10 else "")
                    if index < 100
                    else str(index)
                )
                add(f"（{numeral}）{group['title']}", "Heading2")
            for entry in group["entries"]:
                content = entry["card"]["content"]
                add(
                    entry["number"] + " " + content["title_zh"],
                    "Heading3" if grouped else "Heading2",
                )
                paragraphs = derived_paragraphs(content)
                for index, parts in enumerate(paragraphs):
                    add(
                        "".join(p["text"] for p in parts),
                        links=content["source_links"] if index == len(paragraphs) - 1 else (),
                    )
    return rows


def check_document(actual, report, location, *, markdown=False):
    expected = expected_document(report, markdown=markdown)
    for index in range(max(len(actual), len(expected))):
        require(
            index < len(expected) and index < len(actual) and actual[index] == expected[index],
            f"{location}.paragraph[{index}]",
            "完整标题、摘要、正文、样式、来源或段落边界与审定稿不一致",
        )


def visible_word(document, styles):
    """Resolve every used style chain under a black/blue-on-white palette.

    A controlled palette avoids guessing Office theme/opacity/contrast behavior.
    Stock unused styles do not affect controlled text; all used/default styles do.
    """
    hidden = {
        W + key for key in ("vanish", "webHidden", "specVanish", "del", "delText", "moveFrom")
    }
    effects = {
        "textFill",
        "textOutline",
        "glow",
        "shadow",
        "reflection",
        "alpha",
        "alphaMod",
        "alphaOff",
        "solidFill",
        "noFill",
    }

    def properties(node, hyperlink=False):
        if node is None:
            return
        for child in node.iter():
            require(child.tag not in hidden, "report.docx", "隐藏/删除正文或继承样式")
            name = child.tag.rsplit("}", 1)[-1]
            require(name not in effects, "report.docx", "禁止文字填充/透明效果")
            if child.tag == W + "color":
                require(
                    set(child.attrib) == {W + "val"}
                    and child.get(W + "val", "").upper()
                    in ({"000000", "0563C1"} if hyperlink else {"000000"}),
                    "report.docx",
                    "前景色或主题覆盖不在受控调色板",
                )
            if child.tag == W + "shd":
                require(
                    child.attrib
                    in (
                        {W + "val": "nil"},
                        {W + "val": "clear", W + "color": "auto", W + "fill": "FFFFFF"},
                    ),
                    "report.docx",
                    "底纹必须为白色",
                )
            if child.tag == W + "highlight":
                require(child.attrib == {W + "val": "none"}, "report.docx", "禁止背景高亮")
            if child.tag in {W + "sz", W + "szCs", W + "w"}:
                value = child.get(W + "val", "")
                lower, upper = (80, 150) if child.tag == W + "w" else (14, 72)
                require(
                    value.isascii() and value.isdigit() and lower <= int(value) <= upper,
                    "report.docx",
                    f"字号/字宽须在受控可读范围 {lower}..{upper}",
                )

    style_map = {node.get(W + "styleId"): node for node in styles.findall(W + "style")}
    require(len(style_map) == len(styles.findall(W + "style")), "report.docx", "重复样式身份")
    for name, node in style_map.items():
        kind = {"Normal": "paragraph", "DefaultParagraphFont": "character"}.get(name)
        require(
            (node.get(W + "type") == kind and node.get(W + "default") == "1")
            if kind
            else node.get(W + "type") in {"table", "numbering"} or node.get(W + "default") is None,
            "report.docx",
            "受控默认样式被替换",
        )

    def inherited(name, hyperlink=False, visited=()):
        require(name in style_map and name not in visited, "report.docx", "缺失或循环样式")
        node = style_map[name]
        properties(node, hyperlink)
        for key in ("basedOn", "link"):
            ref = node.find(W + key)
            if ref is not None:
                target = ref.get(W + "val")
                if key == "link" and target in visited:
                    continue
                inherited(target, hyperlink, (*visited, name))

    properties(styles.find(W + "docDefaults"))
    background = document.find(W + "background")
    require(
        background is None or background.attrib == {W + "color": "FFFFFF"},
        "report.docx",
        "页面背景必须为白色",
    )
    parents = {child: node for node in document.iter() for child in node}
    require(not any(node.tag in hidden for node in document.iter()), "report.docx", "隐藏/删除正文")
    for paragraph in document.iter(W + "p"):
        ancestor = parents.get(paragraph)
        while ancestor is not None:
            for child in ancestor:
                if child.tag in {W + "tblPr", W + "trPr", W + "tcPr"}:
                    properties(child)
            ancestor = parents.get(ancestor)
        properties(paragraph.find(W + "pPr"))
        inherited("Normal")
        inherited("DefaultParagraphFont")
        for ref in paragraph.findall(W + "pPr/" + W + "pStyle"):
            inherited(ref.get(W + "val"))
        for run in paragraph.iter(W + "r"):
            ancestor, link = parents.get(run), False
            while ancestor is not None and ancestor is not paragraph:
                link |= ancestor.tag == W + "hyperlink"
                ancestor = parents.get(ancestor)
            properties(run.find(W + "rPr"), link)
            for ref in run.findall(W + "rPr/" + W + "rStyle"):
                inherited(ref.get(W + "val"), link)
