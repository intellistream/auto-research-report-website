"""Parse citation syntax in Markdown blocks without interpreting the prose."""

import re

from markdown_it import MarkdownIt
from markdown_it.rules_inline import text as ordinary_text

EXPLICIT = re.compile(r"\{\{cite:([A-Za-z0-9_-]+)\}\}")
SQUARE = re.compile(r"\[(S[0-9]+)\]")
START = re.compile(r"\{\{cite:|\$|\\[([]")


def escaped(text, offset):
    count = 0
    while offset and text[offset - 1] == "\\":
        count += 1
        offset -= 1
    return count % 2 == 1


def closing(text, delimiter, start):
    end = text.find(delimiter, start)
    while end >= 0 and escaped(text, end):
        end = text.find(delimiter, end + len(delimiter))
    return end


def source_token(state, silent, pattern, *, square=False):
    if state.linkLevel or not (match := pattern.match(state.src, state.pos)):
        return False
    if not silent:
        token = state.push("answer_source", "", 0)
        token.content = match.group()
        token.meta = dict(source=match[1], explicit=not square)
    state.pos = match.end()
    return True


def explicit_source(state, silent):
    return source_token(state, silent, EXPLICIT)


def square_source(state, silent):
    # Run after CommonMark's link rule. A real inline/reference link wins.
    return source_token(state, silent, SQUARE, square=True)


def source_text(state, silent):
    start, pending = state.pos, state.pending
    candidate = START.search(state.src, start, state.posMax)
    if candidate and candidate.start() == start:
        return False
    accepted = ordinary_text(state, silent)
    if accepted and candidate and candidate.start() < state.pos:
        state.pos = candidate.start()
        if not silent:
            state.pending = pending + state.src[start : state.pos]
    return accepted


def inline_math(state, silent):
    start = state.pos
    opener = next((s for s in ("\\(", "\\[", "$$", "$") if state.src.startswith(s, start)), None)
    if opener is None:
        return False
    closer = {"\\(": "\\)", "\\[": "\\]"}.get(opener, opener)
    end = closing(state.src, closer, start + len(opener))
    if end < 0 and state.env.get("answer_final"):
        return False
    if not silent:
        token = state.push("answer_math", "", 0)
        token.meta["pending"] = end < 0
    state.pos = state.posMax if end < 0 else end + len(closer)
    return True


def block_math(state, start_line, end_line, silent):
    first = state.src[
        state.bMarks[start_line] + state.tShift[start_line] : state.eMarks[start_line]
    ]
    opener = first.strip()
    if opener not in {"$$", "\\["}:
        return False
    closer = "$$" if opener == "$$" else "\\]"
    stop = start_line + 1
    while stop < end_line:
        row = state.src[state.bMarks[stop] + state.tShift[stop] : state.eMarks[stop]]
        if row.strip() == closer:
            break
        stop += 1
    pending = stop == end_line
    if pending and state.env.get("answer_final"):
        return False
    if silent:
        return True
    token = state.push("answer_math", "", 0)
    token.map = [start_line, end_line if pending else stop + 1]
    token.meta["pending"] = pending
    state.line = token.map[1]
    return True


def citation_parser():
    parser = MarkdownIt("commonmark").enable("table")
    parser.inline.ruler.at("text", source_text)
    parser.inline.ruler.before("text", "answer_explicit_source", explicit_source)
    parser.inline.ruler.after("link", "answer_square_source", square_source)
    parser.inline.ruler.before("escape", "answer_math", inline_math)
    parser.block.ruler.before("fence", "answer_math", block_math)
    return parser


PARSER = citation_parser()


INDEPENDENT = re.compile(r"^(通用建议|通用说明|待验证假设|按题设计算)[：:]\s*\S")
# Fallback routing has no positive classification. Preserve ordinary Markdown
# there, but never silently release an unmarked measurement as a finding.
MEASUREMENT = re.compile(
    r"\d\s*(?:[%％倍]|(?:ms|us|μs|ns|seconds?|tokens?/s|requests?/s|tps|qps)\b)", re.I
)


def unsupported_block(tokens, *, verify):
    """Apply the citation rule within a paragraph, list item or table row.
    Code and formula tokens are not prose. No interpretation of user prompts.
    """
    row = None
    header = False
    structural = tokens[0].type == "heading_open"
    for item in tokens:
        if item.type == "thead_open":
            header = True
        if item.type == "thead_close":
            header = False
        if header:
            continue
        if item.type == "tr_open":
            row = []
        elif item.type == "tr_close":
            if row and _unsupported(row, verify):
                return True
            row = None
        elif item.type == "inline":
            children = item.children or []
            if row is not None:
                row.extend(children)
            elif _unsupported(children, verify and not structural):
                return True
    return False


def _unsupported(children, verify):
    if any(t.type == "answer_source" and t.meta["explicit"] for t in children):
        return False
    text = "".join(t.content for t in children if t.type == "text").strip()
    if not text or INDEPENDENT.match(text):
        return False
    return verify or bool(MEASUREMENT.search(text))


def markdown_blocks(text, *, final=False, verify=False, evidence=False):
    """Yield raw top-level blocks, parsed source requests and incomplete syntax."""
    tokens = PARSER.parse(text, dict(answer_final=final))
    starts = [i for i, token in enumerate(tokens) if token.level == 0 and token.map]
    offsets = [0]
    offsets.extend(match.end() for match in re.finditer(r"\r\n|\r|\n", text))
    for position, index in enumerate(starts):
        token = tokens[index]
        next_index = starts[position + 1] if position + 1 < len(starts) else len(tokens)
        start = offsets[token.map[0]]
        end = offsets[tokens[next_index].map[0]] if next_index < len(tokens) else len(text)
        sources, pending = [], False
        stack = list(tokens[index:next_index])
        while stack:
            item = stack.pop(0)
            if item.type == "answer_source":
                sources.append(item.meta)
            if item.type == "answer_math" and item.meta.get("pending"):
                pending = True
            if item.children and item.type != "image":
                stack[0:0] = item.children
        # A later reference definition can turn an apparent source into a link
        # label. Keep that block until the complete document resolves it.
        deferred_link = bool(sources and "[" in text[start:end])
        yield (
            start,
            end,
            sources,
            pending or (deferred_link and not final),
            next_index == len(tokens),
            (evidence or verify) and unsupported_block(tokens[index:next_index], verify=verify),
        )
