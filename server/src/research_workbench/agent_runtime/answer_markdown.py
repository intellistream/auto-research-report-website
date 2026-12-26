"""Ordinary Markdown with structural source validation, without semantic classification."""

import re

ANSWER_FORMAT = "markdown-citations-v1"
NO_SOURCE_NOTICE = "这部分回答没有附可核对的原文引用。"

MARKDOWN_INSTRUCTION = """直接输出自然 Markdown 正文，保留标题、列表、表格、公式和代码，不用整篇 JSON 或逐段类型协议。
引用写在说法原处，如 {{cite:S156}}。编号只取本轮 sourceCatalog 或 selectedFiles 的确切来源，可连续或重复引用。遵循下文的文件范围、位置和覆盖限制。
区分原文事实、推断和建议。只引用能直接支持结论的材料，缺证据时说明缺口，禁止编造编号、链接、页码和结果。
裸 [S156] 不建立引用。目录外的编号会使该块被替换。语法示例请用代码、公式、转义或有真实目标的 Markdown 链接。"""


class MarkdownDecoder:
    """Release complete syntax-checked blocks; never journal an invented source."""

    def __init__(
        self, catalog, *, gap=None, require_sources=False, missing_notice=None, verify_blocks=False
    ):
        self.catalog = catalog
        self.gap = gap or "尚无法核实部分说法，本轮没有为这些说法提供可核对的直接引用。"
        self.require_sources = require_sources
        self.verify_blocks = verify_blocks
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
        for start, end, sources, pending, last, unsupported in markdown_blocks(
            self.raw, final=final, verify=self.verify_blocks, evidence=self.require_sources
        ):
            if end <= self.cursor:
                continue
            if pending or (last and not final):
                break
            raw = self.raw[self.cursor : end]
            self.cursor = end
            invalid = any(item["source"] not in self.catalog for item in sources)
            # An interrupted last block may have lost its trailing citation.
            # Don't publish the claim or turn an interruption into an evidence verdict.
            if draft and last and unsupported and not invalid:
                continue
            if unsupported or invalid:
                tail = re.search(r"[\r\n]*$", raw).group()
                replacement = "" if self.reported_gap else self.gap
                self.reported_gap = True
                if replacement or tail:
                    values.append(self._value(replacement + tail))
                continue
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
