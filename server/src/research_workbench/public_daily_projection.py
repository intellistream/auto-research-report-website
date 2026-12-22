"""Pure public daily coordinates, runnable without the storage/runtime layer."""

import re

from .daily_report_contract import v2_entry_rows, validate_daily_structure
from .public_reader_note_policy import is_internal_review as _internal_review

SPACE = "[\u0009-\u000d\u0020\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]*"

LABEL = re.compile(
    "^(问题|背景与问题|优化方法|核心方法|方法|效果与边界|实验与边界|效果|来源|参考来源)[：:]"
    + SPACE
)


def _reader_summary(total, papers, pending):
    suffix = "；部分条目仍待核对。" if pending else "。"
    return f"本期共 {total} 条更新，含 {papers} 篇论文{suffix}"


def _daily_intro(report):
    # Match publicDailyIntro in public-reader-notes.ts, including stable pointers.
    intro = {f"/intro/{i}": _parts(parts) for i, parts in enumerate(report["intro"])}
    if (
        intro
        and all(text.strip() and not _internal_review(text) for text in intro.values())
        and sum(len(text.encode("utf-16-le")) // 2 for text in intro.values()) <= 280
    ):
        return intro
    entries = [b for s in report["sections"] for b in s["blocks"] if b["kind"] == "entry"]
    # Numbers are reader labels, not required identity metadata in legacy sealed
    # sources. Counting a missing label must not block a valid body selection.
    papers = sum(
        isinstance(number, str) and number.startswith("P")
        for number in (block.get("number") for block in entries)
    )
    pending = report.get("pipelineStatus") == "complete_with_pending" or any(
        b.get("needsReview") for b in entries
    )
    return {"/intro/0": _reader_summary(len(entries), papers, pending)}


def _parts(parts, *, strip_label=False):
    texts = [part["text"] for part in parts]
    if strip_label and parts and not parts[0].get("url"):
        texts[0] = LABEL.sub("", texts[0], count=1)
    return "".join(texts)


def project_daily(report):
    validate_daily_structure(report)
    blocks = _daily_intro(report)
    for s, section in enumerate(report["sections"]):
        for b, block in enumerate(section["blocks"]):
            pointer = f"/sections/{s}/blocks/{b}"
            if block["kind"] == "paragraph":
                blocks[pointer + "/parts"] = _parts(block["parts"])
            elif block["kind"] == "entry":
                if report.get("schemaVersion") == 2:
                    for p, _, parts in v2_entry_rows(block):
                        blocks[f"{pointer}/paragraphs/{p}"] = _parts(parts)
                    continue

                # The daily reader moves source rows into the entry footer.
                def is_source(row):
                    parts = row[1]
                    return bool(
                        parts
                        and not parts[0].get("url")
                        and re.match(r"^(?:来源|参考来源)[：:]", parts[0]["text"])
                    )

                for p, parts in sorted(enumerate(block["paragraphs"]), key=is_source):
                    blocks[f"{pointer}/paragraphs/{p}"] = _parts(parts, strip_label=True)
    return blocks
