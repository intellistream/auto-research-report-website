"""Public reader notes only; internal review queues stay in the source bundle."""

import re

# Ignore layout whitespace so a wrapped label/code cannot evade the boundary.
INTERNAL_REVIEW = re.compile(
    r"待人工审稿(?:签字|[:：])|upstream_alert_unresolved|claim_not_supported|"
    r"reader_receipt_missing|needs_revision|github:pull:|"
    r"arxiv:(?:\d{4}\.\d{4,5}|[a-z.-]+/\d{7})@v",
    re.IGNORECASE,
)


def is_internal_review(value):
    return bool(INTERNAL_REVIEW.search(re.sub(r"\s+", "", value)))


def clean_reader_notes(value):
    """Discard a contaminated note in full, never truncate IDs into public text."""
    notes = [value] if isinstance(value, str) else value or []
    return [
        re.sub(r"\s+", " ", note).strip()
        for note in notes
        if note.strip() and not is_internal_review(note)
    ]


def reader_summary(counts, pending):
    total = sum(counts.values())
    suffix = "；部分条目仍待核对。" if pending else "。"
    return f"本期共 {total} 条更新，含 {counts['papers']} 篇论文{suffix}"
