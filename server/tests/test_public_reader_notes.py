"""Old sealed artifacts keep safe frontend/backend selection coordinates."""

import json
from pathlib import Path
from urllib.parse import quote

import pytest
from research_workbench.public_content_source import (
    SourceResolutionError,
    project_daily,
    resolve_document,
)

ROOT = Path(__file__).resolve().parents[2]
VERSION = "0d2e3327157c7430a30f35b95fe0c2ed2ed22a829106be14a575df36c003fe95"
SUMMARY = "本期共 38 条更新，含 10 篇论文；部分条目仍待核对。"


def anchor(pointer, end):
    return f"pub-sel:v1?ptr={quote(pointer, safe='')}&s=0&e={end}"


def test_real_old_daily_summary_has_the_same_safe_selection_and_complete_body():
    report = json.loads(
        (ROOT / f"public/word-reports/2026-12-09/{VERSION}/report.json").read_bytes()
    )
    before = json.dumps(report)
    projected = project_daily(report)
    assert {k: v for k, v in projected.items() if k.startswith("/intro/")} == {"/intro/0": SUMMARY}
    identity = f"daily:2026-12-09@{VERSION}"
    assert (
        resolve_document(identity, anchor("/intro/0", len(SUMMARY)), report, SUMMARY)[
            "highlightText"
        ]
        == SUMMARY
    )
    with pytest.raises(SourceResolutionError, match="position_mismatch"):
        resolve_document(identity, anchor("/intro/1", 10), report)
    entries = [b for s in report["sections"] for b in s["blocks"] if b["kind"] == "entry"]
    assert len(entries) == 38
    assert sum(bool(b.get("needsReview")) for b in entries) == 20
    assert any("arxiv.org" in str(b) for b in entries)
    assert any("github.com" in str(b) for b in entries)
    assert json.dumps(report) == before


def test_real_old_frozen_summary_is_verifiable_and_queue_text_is_not_selectable():
    version = "86c6b70c66a8177dc6350c77f1e4e025a81761ee0a505b6bffa465bc7454e10f"
    doc = json.loads((ROOT / f"public/feedback-pages/documents/{version}.json").read_bytes())
    before = json.dumps(doc)
    identity = f"page:reports-2026-12-09@{version}"
    assert (
        resolve_document(identity, anchor("/blocks/4", len(SUMMARY)), doc, SUMMARY)["highlightText"]
        == SUMMARY
    )
    for pointer in ("/blocks/3", "/blocks/4"):
        with pytest.raises(SourceResolutionError):
            resolve_document(
                identity,
                anchor(pointer, len(doc["blocks"][int(pointer.rsplit("/", 1)[1])]["text"])),
                doc,
            )
    assert json.dumps(doc) == before


@pytest.mark.parametrize(
    "marker", ["待人工审稿：id", "待 人工\n审稿 : id", "needs_revision", "arxiv:2612.11762@v1"]
)
def test_wrapped_review_markers_and_untrusted_counts_use_the_actual_body(marker):
    report = {
        "intro": [[{"text": marker}]],
        "counts": {"upstream": 900, "papers": 900},
        "sections": [
            {"blocks": [{"kind": "entry", "number": "P1", "paragraphs": [], "needsReview": True}]}
        ],
    }
    assert project_daily(report)["/intro/0"] == "本期共 1 条更新，含 1 篇论文；部分条目仍待核对。"
