"""Archive layout shared by the Word and pipeline report importers."""

import json
import sys
from pathlib import Path
from tempfile import NamedTemporaryFile


sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server" / "src"))
from research_workbench.daily_archive_projection import (
    entry_search_text, load_search_titles, report_flow_projection, reusable_intro,
)


CHAPTERS = (
    "summary", "flow", "startup", "scheduling", "prefill", "pd_transfer",
    "decode", "speculative", "output_return", "resource_reclaim", "papers",
)


def write_bytes(path, content):
    if path.exists() and path.read_bytes() == content:
        return
    with NamedTemporaryFile(dir=path.parent, delete=False) as stream:
        temporary = Path(stream.name)
        stream.write(content)
    try:
        temporary.replace(path)
    finally:
        temporary.unlink(missing_ok=True)


def write_json(path, data, *, compact=False):
    options = {"separators": (",", ":")} if compact else {"indent": 2}
    content = json.dumps(data, ensure_ascii=False, **options) + "\n"
    write_bytes(path, content.encode("utf-8"))


def project_opening_intro(section):
    """Only one plain opening paragraph, before any group or entry, is an intro."""
    if section["key"] not in CHAPTERS[2:] or not any(
        block["kind"] == "entry" for block in section["blocks"]
    ):
        return
    opening = []
    for block in section["blocks"]:
        if block["kind"] != "paragraph":
            break
        opening.append(block)
    if len(opening) != 1 or any("url" in part for part in opening[0]["parts"]):
        return
    value = reusable_intro("".join(part["text"] for part in opening[0]["parts"]))
    if value is not None:
        section["intro"] = value
        # Reader presents this same paragraph as one link, not twice.
        opening[0]["chapterIntro"] = True


def flow_index(root, catalog, incoming=None):
    # Use the same wheel-contained semantic gate as the live publisher.
    import sys
    sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "server" / "src"))
    from research_workbench.daily_report_contract import validate_daily_structure

    search_titles = load_search_titles()
    rows = []
    chapters = []
    for day, record in sorted(catalog["days"].items(), reverse=True):
        version = record["current"]
        if incoming is not None and (day, version) == (incoming["day"], incoming["sha256"]):
            report = incoming
        else:
            report_path = root / day / version / "report.json"
            report = json.loads(report_path.read_text(encoding="utf-8"))
        if (report["day"], report["sha256"]) != (day, version):
            raise ValueError("日报日期或版本与目录不一致")
        validate_daily_structure(report)
        report_rows, report_chapters = report_flow_projection(report, search_titles)
        rows.extend(report_rows)
        chapters.extend(report_chapters)
    return {"schemaVersion": 1, "entries": rows, "chapters": chapters}


def write_flow_index(root, catalog):
    write_json(root / "flow-index.json", flow_index(root, catalog), compact=True)
