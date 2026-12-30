"""One visible Markdown contract for v1, research-v2 and accepted edits.

Only structural completeness is checked. No threshold or assessment of the
merits of the proposed experiment is inferred from the narrative.
"""

import unicodedata

from markdown_it import MarkdownIt

from .nature_skill_prompts import _CITATION_WITH_LABEL, STAGE_PROMPTS

SECTIONS = STAGE_PROMPTS["route_card_drafting"].headings
EXPERIMENT = STAGE_PROMPTS["minimal_experiment_plan"].headings[2:6]
DECISION = "研究决定"
WITHDRAW = "已决定撤回，不继续设计方法。"
SUPPLEMENT = "研究决定为补充，暂不继续设计方法。"
PAUSED = {WITHDRAW: "withdraw", SUPPLEMENT: "supplement"}
LEGACY = "旧版问题卡未核对实验字段和研究决定，仅供查阅。"


def _visible(token):
    # MarkdownIt already decoded entities and separated markup, comments and
    # link destinations. Never rewrite the stored or exported Markdown.
    parts = []
    for child in token.children or ():
        if child.type in ("text", "code_inline"):
            parts.append(child.content)
        elif child.type in ("softbreak", "hardbreak"):
            parts.append("\n")
    return "".join(
        c
        for c in "".join(parts)
        if unicodedata.category(c) != "Cf"
        and c not in "\u034f\u115f\u1160\u3164\uffa0"
        and not "\ufe00" <= c <= "\ufe0f"
        and not "\U000e0100" <= c <= "\U000e01ef"
    ).strip()


def _has_value(text, label):
    content = "".join(c for c in text if c.isalnum())
    return bool(content) and content != label


def limitations(markdown):
    """Require explicit top-level sections and a flat, single-line field list."""
    sections = {}
    fields = {}
    heading = None
    tokens = MarkdownIt().parse(_CITATION_WITH_LABEL.sub("", markdown))
    quote_depth = 0
    for i, token in enumerate(tokens):
        if token.type in ("blockquote_open", "blockquote_close"):
            quote_depth += token.nesting
        if quote_depth:
            continue
        if token.type == "heading_open" and token.level == 0:
            heading = _visible(tokens[i + 1]) if token.tag == "h2" else None
            if heading in SECTIONS:
                if heading in sections:
                    return ["问题卡章节重复，请核对后再继续。"]
                sections[heading] = False
        if token.type != "inline" or tokens[i - 1].type not in ("paragraph_open", "heading_open"):
            continue
        paragraph = tokens[i - 1].type == "paragraph_open"
        item = paragraph and token.level >= 3 and tokens[i - 2].type == "list_item_open"
        # Only an exact field label at a line boundary can declare a decision.
        # A misplaced declaration vetoes publication but cannot supply a value.
        text = _visible(token)
        lines = text.replace("：", ":").splitlines()
        # A code-only example is not a declaration. Inline styling of just
        # the key or value, however, must not hide a second visible field.
        prose = any(c.type == "text" and c.content.strip() for c in token.children or ())
        if prose and any(line.partition(":")[0].strip() == DECISION for line in lines):
            _, sep, value = lines[0].partition(":")
            if not (
                item
                and token.level == 3
                and heading == SECTIONS[-1]
                and sep
                and len(lines) == 1
                and DECISION not in fields
            ):
                return [f"请仅在{SECTIONS[-1]}中填写唯一的单行{DECISION}。"]
            fields[DECISION] = value.strip()
            continue
        if not paragraph:
            continue
        if item and heading == SECTIONS[-1]:
            key, sep, value = text.replace("：", ":").partition(":")
            key = key.strip()
            if sep and key in EXPERIMENT:
                if token.level != 3 or key in fields or "\n" in text:
                    return [f"请将{key}填写为唯一的单行字段。"]
                fields[key] = value.strip()
                continue
        if heading in sections and _has_value(text, heading):
            sections[heading] = True

    missing = [name for name in SECTIONS if not sections.get(name)]
    missing.extend(
        name
        for name in EXPERIMENT
        if not _has_value(fields.get(name, ""), name) or fields[name] in ("未知", "待补充", "待查")
    )
    decision = fields.get(DECISION)
    notes = []
    if decision == "撤回":
        notes.append(WITHDRAW)
    elif decision == "补充":
        notes.append(SUPPLEMENT)
    elif decision != "继续":
        missing.append(DECISION)
    if missing:
        notes.append("问题卡待补充：" + "、".join(missing) + "。")
    return notes


def state(kind, aid, stored, checkpoint):
    if kind == "route_card" and stored == "ready" and checkpoint.get("readyRoute") != aid:
        return "partial"
    return stored


def project(artifact, checkpoint):
    if artifact.state != state(artifact.kind, artifact.id, artifact.state, checkpoint):
        artifact.state = "partial"
        artifact.readLimitations.insert(0, LEGACY)
