"""Read-only labels for skill output. Keep the signed Markdown and block indexes intact."""

import re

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


def readable_markdown(text, names):
    """Use only identities from this artifact. Leave code and quoted passages literal."""

    def render(match):
        token, identity, page = match.group(), match[1], match[2]
        if identity:
            if identity not in names and not re.fullmatch(r"[\da-fA-F-]{24,}", identity):
                return token
            return "[材料:" + names.get(identity, "未命名") + (page or "") + "]"
        if token.startswith("local_file:"):
            return names.get(token, "本地文件")
        return FIELDS.get(token) or names.get(token) or names.get("local_file:" + token, token)

    lines = []
    fence = ""
    for line in text.splitlines(keepends=True):
        stripped = line.lstrip()
        marker = re.match(r"(\x60{3,}|~{3,})", stripped)
        if fence:
            if stripped.startswith(fence) and not stripped.rstrip().strip(fence[0]):
                fence = ""
        elif marker:
            fence = marker[0]
        elif not stripped.startswith(">"):
            parts = re.split(r"(\x60+[^\x60\n]*\x60+|“[^”\n]*”|https?://\S+)", line)
            line = "".join(_TOKEN.sub(render, p) if i % 2 == 0 else p for i, p in enumerate(parts))
        lines.append(line)
    return "".join(lines)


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
    return name.translate(str.maketrans("\\[]()<>|\x60*\r\n", "＼［］（）＜＞｜｀＊  "))
