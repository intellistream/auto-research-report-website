import hashlib
from pathlib import Path

import httpx
import pytest

from benchmarks.personal_agent.materials import (
    MaterialError,
    SourceSnapshotter,
    github_blob_to_raw,
    prepare_l1_materials,
)

DATASET_ROOT = Path(__file__).resolve().parents[1] / "dataset"
PDF = b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF\n"


def _snapshotter(tmp_path, handler):
    snapshotter = SourceSnapshotter(
        DATASET_ROOT,
        tmp_path / "materials",
        transport=httpx.MockTransport(handler),
        timeout=5.0,
    )
    snapshotter.sources = {
        "test/paper": {
            "id": "test/paper",
            "type": "paper",
            "url": "https://example.org/paper.pdf",
            "title": "Example paper",
        },
        "test/doc": {
            "id": "test/doc",
            "type": "docs",
            "url": "https://example.org/docs/page",
            "title": "Example docs",
        },
        "test/code": {
            "id": "test/code",
            "type": "code",
            "url": "https://github.com/org/repo/blob/" + "a" * 40 + "/mod.py",
            "title": "Pinned code",
        },
    }
    return snapshotter


def test_github_blob_to_raw_only_accepts_pinned_blob():
    raw = github_blob_to_raw("https://github.com/org/repo/blob/" + "a" * 40 + "/mod.py")
    assert raw == "https://raw.githubusercontent.com/org/repo/" + "a" * 40 + "/mod.py"
    assert github_blob_to_raw("https://github.com/org/repo/blob/main/mod.py") is None
    assert github_blob_to_raw("https://example.org/blob/" + "a" * 40 + "/x.py") is None


def test_snapshotter_freezes_pdf_with_receipt_and_uses_cache(tmp_path):
    calls = {"n": 0}

    def handler(request: httpx.Request) -> httpx.Response:
        calls["n"] += 1
        return httpx.Response(200, content=PDF, headers={"content-type": "application/pdf"})

    snapshotter = _snapshotter(tmp_path, handler)
    material = snapshotter.resolve("test/paper")
    assert material.kind == "frozen_source"
    assert material.source_id == "test/paper"
    assert material.content == PDF
    assert material.mime == "application/pdf"
    receipt = material.receipt
    assert receipt["status"] == "ready"
    assert receipt["sha256"] == hashlib.sha256(PDF).hexdigest()
    assert receipt["bytes"] == len(PDF)
    assert receipt["final_url"] == "https://example.org/paper.pdf"
    assert receipt["observed_at"]
    receipt_path = tmp_path / "materials" / "sources" / "test_paper" / "receipt.json"
    assert receipt_path.is_file()

    cached = snapshotter.resolve("test/paper")
    assert cached.content == PDF
    assert calls["n"] == 1


def test_snapshotter_blocks_non_pdf_paper_and_persists_failure(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, text="<html><body>not a pdf</body></html>", headers={"content-type": "text/html"})

    snapshotter = _snapshotter(tmp_path, handler)
    with pytest.raises(MaterialError) as first:
        snapshotter.resolve("test/paper")
    assert first.value.code == "paper_not_pdf"
    receipt = tmp_path / "materials" / "sources" / "test_paper" / "receipt.json"
    assert receipt.is_file()
    assert '"status": "blocked"' in receipt.read_text(encoding="utf-8")
    with pytest.raises(MaterialError, match="paper_not_pdf"):
        snapshotter.resolve("test/paper")


def test_snapshotter_converts_html_docs_and_fetches_raw_code(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        if "raw.githubusercontent.com" in str(request.url):
            return httpx.Response(200, text="def f():\n    return 1\n", headers={"content-type": "text/plain"})
        return httpx.Response(
            200,
            text="<html><head><style>x{}</style></head><body><h1>Title</h1><p>Body text</p><script>bad()</script></body></html>",
            headers={"content-type": "text/html; charset=utf-8"},
        )

    snapshotter = _snapshotter(tmp_path, handler)
    doc = snapshotter.resolve("test/doc")
    assert doc.mime == "text/markdown"
    text = doc.content.decode("utf-8")
    assert "Title" in text and "Body text" in text
    assert "bad()" not in text and "x{}" not in text

    code = snapshotter.resolve("test/code")
    assert code.mime == "text/plain"
    assert "def f" in code.content.decode("utf-8")
    assert code.receipt["revision"] == "a" * 40


def test_snapshotter_prepare_turn_deduplicates_same_source(tmp_path):
    def handler(request: httpx.Request) -> httpx.Response:
        return httpx.Response(200, content=PDF, headers={"content-type": "application/pdf"})

    snapshotter = _snapshotter(tmp_path, handler)
    turn = {"attach_source_ids": ["test/paper"], "select_source_ids": ["test/paper"]}
    attached, selected = snapshotter.prepare_turn(DATASET_ROOT, turn, attached_sources=set())
    assert len(attached) == 1
    assert len(selected) == 1
    # Later select-only turn reuses the frozen source without attaching again.
    later_attached, later_selected = snapshotter.prepare_turn(
        DATASET_ROOT,
        {"select_source_ids": ["test/paper"]},
        attached_sources={"test/paper"},
    )
    assert later_attached == []
    assert len(later_selected) == 1


def test_snapshotter_rejects_private_and_loopback_urls(tmp_path):
    snapshotter = _snapshotter(tmp_path, lambda request: httpx.Response(200, text="secret"))
    snapshotter.sources["test/private"] = {
        "id": "test/private",
        "type": "docs",
        "url": "http://127.0.0.1:8767/internal",
        "title": "private",
    }
    with pytest.raises(MaterialError, match="private_url_rejected"):
        snapshotter.resolve("test/private")


def test_l1_materials_use_explicit_replay_stub_and_fixture(tmp_path):
    turn = {
        "attach_source_ids": ["decode/sd"],
        "select_source_ids": ["decode/sd"],
        "attach_fixture_paths": ["fixtures/decode-10.md"],
    }
    attached, selected = prepare_l1_materials(DATASET_ROOT, {"task_id": "t"}, turn)
    kinds = {m.kind for m in attached}
    assert kinds == {"replay_stub", "fixture"}
    stub = next(m for m in attached if m.kind == "replay_stub")
    assert b"NOT the original source" in stub.content
    assert b"must never be used for factual scoring" in stub.content
    assert stub.receipt["kind"] == "replay_stub_not_real_source"
    assert len(selected) == 2
