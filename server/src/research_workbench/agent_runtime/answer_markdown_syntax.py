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


def validation_units(tokens, offsets, start, end):
    """Use top-level item/row boundaries only. Keep nested syntax within its parent."""
    is_table = tokens[0].type == "table_open"
    rows = [
        i
        for i, token in enumerate(tokens)
        if (is_table and token.type == "tr_open" and token.map[0] > tokens[0].map[0])
        or (token.type == "list_item_open" and token.level == 1)
    ]
    if not rows:
        yield start, end, tokens, None
        return
    if is_table:
        yield start, offsets[tokens[rows[0]].map[0]], tokens[: rows[0]], None
    for i, index in enumerate(rows):
        following = rows[i + 1] if i + 1 < len(rows) else len(tokens)
        stop = end if following == len(tokens) else offsets[tokens[following].map[0]]
        yield (
            offsets[tokens[index].map[0]],
            stop,
            tokens[index:following],
            "table" if is_table else "list",
        )


def markdown_blocks(text, *, final=False):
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
        units = []
        pending = False
        for left, right, items, kind in validation_units(
            tokens[index:next_index], offsets, start, end
        ):
            sources = []
            stack = list(reversed(items))
            while stack:
                item = stack.pop()
                if item.type == "answer_source":
                    sources.append(item.meta)
                if item.type == "answer_math" and item.meta.get("pending"):
                    pending = True
                if item.children and item.type != "image":
                    stack.extend(reversed(item.children))
            units.append((left, right, sources, kind))
        # Buffer the entire container until its structure and any link
        # definitions have settled, then validate siblings independently.
        cited = any(sources for _, _, sources, _ in units)
        deferred_link = cited and "[" in text[start:end] and not final
        if pending or deferred_link or (next_index == len(tokens) and not final):
            return
        for left, right, sources, kind in units:
            yield left, right, sources, kind, cited
