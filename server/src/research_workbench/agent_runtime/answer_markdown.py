"""Ordinary Markdown with structural source validation, without semantic classification."""

import re

ANSWER_FORMAT = "markdown-citations-v1"
NO_SOURCE_NOTICE = "这部分回答没有附可核对的原文引用。"

MARKDOWN_INSTRUCTION = """直接输出自然 Markdown 正文，不要使用整篇 JSON、paragraphs、sources 数组或逐段类型协议。
根据问题使用普通文本、标题、列表、表格、公式或代码块，保留内容本来的结构。
逐条对照本轮原文核实材料结论、数值和页码。同段多项结论、列表各项、表格各行分别就近写 {{cite:S156}}，替换为 sourceCatalog 或 selectedFiles 段落的确切编号，可连写或重复引用。
只引用直接支持该说法的来源，不推算或编造编号、链接、页码和证据。区分事实、推断、建议和假设，缺证时说明具体缺口，继续回答可独立成立的建议。引用编号不代表事实已经核验。
仅上述标记建立可点击引用。裸 [S156] 不建立引用，目录外的 [S999] 或 {{cite:S999}} 会使所在段落、列表项或表格行替换为来源缺口。语法示例请用代码、公式、转义或有目标的 Markdown 链接。
selectedFiles 的范围、位置、表示方式和覆盖限制遵循下述数据说明。"""


def row_notice(raw, kind, gap=None):
    """Preserve structural markers and original line endings without reserializing Markdown."""
    content = raw.rstrip()
    tail = raw[len(content) :]
    if gap:
        if kind == "table":
            return "| " + gap + " |" + tail
        marker = re.match(r" *([-+*]|[0-9]+[.)])[ \t]+", raw)
        return (marker[0] if marker else "- ") + gap + tail
    notice = "（此项未附来源）"
    if kind == "list" and ("\n" in content or "\r" in content):
        # Never attach text to a closing fence or a reference definition.
        first_break = re.search(r"\r\n|\r|\n", content)[0]
        marker = re.match(r" *([-+*]|[0-9]+[.)])[ \t]+", content)
        if not marker:
            return raw
        return marker[0] + notice + first_break + " " * marker.end() + raw[marker.end() :]
    if kind == "table" and content.endswith("|"):
        return content[:-1].rstrip() + notice + " |" + tail
    return content + notice + tail


class MarkdownDecoder:
    """Release complete syntax-checked blocks; never journal an invented source."""

    def __init__(self, catalog, *, gap=None, require_sources=False, missing_notice=None):
        self.catalog = catalog
        self.gap = gap or "尚无法核实部分说法，本轮没有为这些说法提供可核对的直接引用。"
        self.require_sources = require_sources
        self.missing_notice = missing_notice or self.gap
        self.raw = ""
        self.cursor = 0
        self.bound = set()
        self.reported_gap = False

    def _value(self, text, sources=()):
        citations = []
        for identity in sources:
            if identity not in self.bound:
                self.bound.add(identity)
                citations.append(dict(self.catalog[identity], citationSourceId=identity))
        return dict(text=text, paragraphIndex=0, citations=citations, answerFormat=ANSWER_FORMAT)

    def feed(self, text, *, final=False, draft=False):
        from .answer_markdown_syntax import markdown_blocks

        self.raw += text
        values = []
        for start, end, sources, kind, cited in markdown_blocks(self.raw, final=final):
            if end <= self.cursor:
                continue
            prefix = self.raw[self.cursor : start]
            raw = self.raw[start:end]
            self.cursor = end
            if any(item["source"] not in self.catalog for item in sources):
                if kind:
                    replacement = row_notice(raw, kind, self.gap)
                else:
                    tail = re.search(r"[\r\n]*$", raw).group()
                    replacement = ("" if self.reported_gap else self.gap) + tail
                self.reported_gap = True
                if prefix or replacement:
                    values.append(self._value(prefix + replacement))
                continue
            if kind and cited and self.require_sources and not any(s["explicit"] for s in sources):
                raw = row_notice(raw, kind)
            raw = prefix + raw
            values.append(self._value(raw, [s["source"] for s in sources if s["explicit"]]))
        if final and self.cursor < len(self.raw):
            values.append(self._value(self.raw[self.cursor :]))
            self.cursor = len(self.raw)
        if (
            final
            and not draft
            and self.raw.strip()
            and self.require_sources
            and not self.bound
            and not self.reported_gap
        ):
            self.reported_gap = True
            values.append(self._value("\n\n" + self.missing_notice))
        return values
