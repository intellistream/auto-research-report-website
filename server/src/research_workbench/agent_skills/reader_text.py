"""Read-only labels for skill output. Keep the signed Markdown and block indexes intact."""

import re

from markdown_it import MarkdownIt
from markdown_it.rules_inline import text as text_rule

# Also emitted into the workbench client by export_research_contracts.py.
FIELDS = {
    "evidenceCoverage": "证据覆盖范围",
    "scannedPagesBySource": "各来源已扫描页码",
    "directoryTruncated": "目录已截断",
    "figuresAndTables": "图表目录",
    "tableFragments": "表格片段",
    "sourceGaps": "来源缺口",
    "omittedFigures": "未列出的图表数",
    "omittedSections": "未列出的章节数",
    "omittedGaps": "未列出的缺口数",
    "scannedSourceCount": "已扫描来源数",
    "sourceKey": "来源",
    "evidenceId": "材料编号",
    "local_file": "本地文件",
}

_TOKEN = re.compile(
    r"\[材料[:：]([\w.-]+)( p\.\d+)?\]"
    r"|(?<![a-zA-Z0-9_])(?:[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|local_file:[a-zA-Z0-9_-]+|"
    + "|".join(FIELDS)
    + r")(?![a-zA-Z0-9_])"
)


def _record_text(state, silent):
    # MarkdownIt parses link destinations, escapes and code via other rules.
    # Keep the original offsets, including punctuation inside our own IDs.
    start = state.pos
    consumed = text_rule(state, silent)
    if consumed and not silent and not state.linkLevel and state.src is state.env["source"]:
        state.env["prose"][start : state.pos] = b"\1" * (state.pos - start)
    return consumed


_PARSER = MarkdownIt("commonmark").enable("table")
_PARSER.core.ruler.disable(["inline", "text_join"])
_PARSER.inline.ruler.at("text", _record_text)
_SKIP = re.compile(r"“[^”\n]*”|https?://\S+")


def _visible_matches(text):
    """Parse for eligibility, splice into the original bytes without reserializing Markdown."""
    lines = text.splitlines(keepends=True)
    starts = [0]
    for line in lines:
        starts.append(starts[-1] + len(line))
    env = {}
    cursor = quote = 0
    for block in _PARSER.parse(text, env):
        if block.type in ("blockquote_open", "blockquote_close"):
            quote += block.nesting
        if quote or block.type != "inline" or not block.map:
            continue
        # Tables can put several inline nodes on one line. Match in source
        # order and skip any range whose spelling the block parser normalized.
        content = block.content
        positions = []
        for i, part in enumerate(content.split("\n"), block.map[0]):
            if i >= min(block.map[1], len(lines)):
                break
            pos = text.find(part, max(cursor, starts[i]), starts[i + 1])
            if pos < 0:
                break
            cursor = pos + len(part)
            positions.extend(range(pos, cursor + 1))
        if len(positions) <= len(content) or not _TOKEN.search(content):
            continue
        prose = bytearray(len(content))
        _PARSER.inline.parse(content, _PARSER, dict(env, source=content, prose=prose), [])
        for skip in _SKIP.finditer(content):
            prose[skip.start() : skip.end()] = bytes(len(skip[0]))
        for match in _TOKEN.finditer(content):
            start = positions[match.start()]
            if prose[match.start() + int(bool(match[1]))] and text.startswith(match[0], start):
                yield start, match


def readable_markdown(text, names):
    if not _TOKEN.search(text):
        return text

    def render(match):
        token, identity, page = match.group(), match[1], match[2]
        if identity:
            if identity not in names and not re.fullmatch(r"[\da-fA-F-]{24,}", identity):
                return token
            return "[材料:" + names.get(identity, "未命名") + (page or "") + "]"
        if token.startswith("local_file:"):
            return names.get(token, "本地文件")
        return FIELDS.get(token) or names.get(token) or names.get("local_file:" + token, token)

    result = []
    cursor = 0
    for pos, match in _visible_matches(text):
        result.extend([text[cursor:pos], render(match)])
        cursor = pos + len(match[0])
    return "".join([*result, text[cursor:]])


def export_names(db, manifest, artifact):
    """Called under ArtifactStore.access after the manifest and live bindings were verified."""
    names = {}
    selected = {m.evidenceId: m for m in manifest.materials if m.selected}
    for index, identity in enumerate(artifact.evidenceIds, 1):
        item = selected.get(identity)
        if not item:
            continue
        label = f"材料 {index}"
        if item.sourceKey.startswith("local_file:"):
            row = db.execute(
                "SELECT f.filename FROM local_files f JOIN local_file_versions v ON f.file_id=v.file_id "
                "JOIN kb_sources s ON s.source_id=f.file_id AND s.source_type='local_file' "
                "WHERE s.source_key=? AND v.parse_version=? AND f.deleted_at IS NULL",
                (item.sourceKey, item.pinnedRevision),
            ).fetchone()
            if row and row[0]:
                label = markdown_name(row[0])
            names[item.sourceKey] = label
        names[identity] = label
    return names


def markdown_name(name):
    # A filename is data, never Markdown structure, a link target or a table separator.
    safe = name.strip().translate(
        str.maketrans("\\[]()<>|\x60*#~\r\n\t", "＼［］（）＜＞｜｀＊＃～   ")
    )
    safe = re.sub(r"(?<!\w)_+|_+(?!\w)", lambda m: "＿" * len(m[0]), safe)
    safe = re.sub(r"^(?:[-=]\s*)+$", lambda m: m[0].replace("-", "－").replace("=", "＝"), safe)
    safe = re.sub(r"^([-+=])(?=\s|$)", lambda m: {"-": "－", "+": "＋", "=": "＝"}[m[0]], safe)
    return re.sub(r"^([0-9]{1,9})\.(?=\s|$)", r"\1．", safe)
