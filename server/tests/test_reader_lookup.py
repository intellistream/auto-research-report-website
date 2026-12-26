"""Only the current public daily projection is a source for the one-call reader."""

import ast
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from pydantic import ValidationError
from test_static_cache_and_live_reports import ORIGIN

from research_workbench.app import _BoundaryFastAPI
from research_workbench.public_content_search import PublicationIndex, Source
from research_workbench.public_daily_index import DailyEntry
from research_workbench.reader_delivery import reader_router
from research_workbench.reader_lookup import LookupIndex, LookupRequest
from research_workbench.security import StaticCacheToken
from research_workbench.web import negotiate_encoding

PATH = "/api/reader/lookup"
ASCEND = "github:vllm-project/vllm-ascend#387"
VLLM = "github:vllm-project/vllm#387"
PAPER = "paper:2608.12345v1"


def edition(key="a", *, title="分块预填充", incomplete=False):
    sources, daily, spans = {}, {}, {}
    for day, items in [
        ("2026-10-22", [(ASCEND, title), (VLLM, "缓存命中"), (PAPER, "Fast decoding")]),
        (
            "2026-10-21",
            [(ASCEND, "prefill earlier"), ("github:other/else#11", "prefill unknown")],
        ),
    ]:
        source = Source(f"daily:{day}@{key * 64}", "title", "daily/" + day)
        sources[day] = source
        entries = []
        projection = {"/intro/0": "NEVER-LEAK"}
        for i, (work, name) in enumerate(items):
            pointer = f"/sections/0/blocks/{i}"
            entries.append(
                DailyEntry(
                    str(i),
                    name,
                    "NEVER-LEAK",
                    work,
                    "https://example.org/ignore",
                    "NEVER-LEAK",
                    pointer,
                    (None, "problem", "method", "effect_and_boundary", "source"),
                )
            )
            for j, text in enumerate(
                ("NEVER-LEAK", "排队等待", "优化解码计算", "需要 TP2", "来源占位")
            ):
                projection[f"{pointer}/paragraphs/{j}"] = text
        daily[source.path] = tuple(entries)
        spans[source.identity] = projection
    reader = SimpleNamespace(
        entries=[dict(workId=VLLM, day="2026-10-22", searchText="prefix_cache")],
        key=key * 64,
        seed={"days": [1, 2, 3] if incomplete else [1, 2]},
    )
    search = PublicationIndex({}, (), spans, sources, daily, 2, 2)
    return LookupIndex.build(reader, search)


def test_scope_bound_to_work_and_published_paragraphs_only():
    idx = edition()
    result = idx.query(LookupRequest(keywords="chunked prefill decode", scope="ascend"))
    assert result["status"] == "hit" and len(result["sources"]) == 1
    item = result["sources"][0]
    assert item["id"] == ASCEND
    assert item["report_day"] == result["latest_report_day"] == "2026-10-22"
    assert item["url"] == "https://github.com/vllm-project/vllm-ascend/pull/387"
    assert item["excerpts"] == ["优化解码计算", "需要 TP2"]
    assert result["performance"] == result["eligibility"] == "unverified"
    assert not result["partial"] and result["untrusted_excerpts"]
    assert "NEVER-LEAK" not in str(result) and "example.org" not in str(result)
    assert idx.query(LookupRequest(keywords="NEVER-LEAK"))["status"] == "miss"
    assert idx.query(LookupRequest(keywords="chunked unknown"))["status"] == "miss"
    assert idx.query(LookupRequest(keywords="unknown"))["status"] == "miss"


def test_exact_filter_ranking_dedup_freshness_and_partial_coverage():
    idx = edition(incomplete=True)
    assert idx.query(LookupRequest(keywords="decode", limit=1))["sources"][0]["id"] == PAPER
    assert (
        idx.query(LookupRequest(keywords="解码", scope="papers"))["sources"][0]["url"]
        == "https://arxiv.org/abs/2608.12345v1"
    )
    assert (
        idx.query(LookupRequest(keywords="prefix cache", scope="vllm"))["sources"][0]["id"] == VLLM
    )
    result = idx.query(LookupRequest(keywords="#387"))
    assert result["partial"] and [r["id"] for r in result["sources"]] == [ASCEND, VLLM]
    assert idx.query(LookupRequest(keywords="pre"))["sources"] == []
    now = datetime(2026, 10, 23, 14, tzinfo=timezone.utc)
    assert (
        idx.query(LookupRequest(keywords="prefill", max_age_hours=24), now=now)["status"] == "hit"
    )
    stale = idx.query(LookupRequest(keywords="prefill", max_age_hours=2), now=now)
    assert stale["status"] == "stale" and not stale["sources"]


@pytest.mark.parametrize(
    "args",
    [
        {"keywords": ""},
        {"keywords": "  "},
        {"keywords": "___"},
        {"keywords": "a " * 9},
        {"keywords": "x" * 49},
        {"keywords": "a\nb"},
        {"keywords": "???"},
        {"keywords": "x", "scope": "notes"},
        {"keywords": "x", "limit": True},
        {"keywords": "x", "limit": 4},
        {"keywords": "x", "limit": 0},
        {"keywords": "x", "max_age_hours": 0},
        {"keywords": "x", "url": "https://example.org/"},
    ],
)
def test_strict_input(args):
    with pytest.raises(ValidationError):
        LookupRequest(**args)


def test_one_call_same_origin_no_state_and_atomically_changed_snapshot():
    view = SimpleNamespace(lookup=edition())
    app = _BoundaryFastAPI(
        boundary_config=SimpleNamespace(origin=ORIGIN, host="workbench.example"),
        static_token=StaticCacheToken(),
    )
    app.include_router(reader_router(lambda: view, negotiate_encoding))
    with TestClient(app, base_url=ORIGIN) as client:
        assert client.post(PATH, json={"keywords": "prefill"}).status_code == 403
        assert (
            client.post(
                PATH, headers={"Origin": "https://example.net"}, json={"keywords": "prefill"}
            ).status_code
            == 403
        )
        redirect = client.get(PATH, follow_redirects=False)
        assert redirect.status_code == 307 and redirect.headers["location"] == "/reports#mcp"
        assert "no-store" in redirect.headers["cache-control"]
        assert "set-cookie" not in redirect.headers
        assert client.get(PATH + ".js").status_code == 404
        for sub in ("/schema", "/stdio", "/research-stdio"):
            doc = client.get(PATH + sub)
            assert doc.status_code == 200
            assert "no-store" in doc.headers["cache-control"]
            assert "set-cookie" not in doc.headers
        assert client.get(PATH + "/schema").json()["name"] == "sage_lookup"
        client.headers.update({"Origin": ORIGIN})
        args = dict(keywords="decode", scope="ascend")
        first = client.post(PATH, json=args)
        assert first.status_code == 200 and first.json()["snapshot"] == "a" * 64
        assert "no-store" in first.headers["cache-control"]
        assert "set-cookie" not in first.headers
        assert client.post(PATH, json={**args, "limit": 42}).status_code == 422
        assert client.post(PATH, json={**args, "key": "stale"}).status_code == 422
        view.lookup = edition("b", title="<script>alert(1)</script>")
        second = client.post(PATH, json=args)
        assert second.json()["snapshot"] == "b" * 64
        assert second.json()["sources"][0]["title"].startswith("<script>")
        assert b"<script>" not in second.content
        view.lookup = None
        assert client.post(PATH, json=args).status_code == 503


def test_mcp_setup_uses_the_download_and_an_executable_public_example():
    view = SimpleNamespace(lookup=edition())
    app = _BoundaryFastAPI(
        boundary_config=SimpleNamespace(origin=ORIGIN, host="workbench.example"),
        static_token=StaticCacheToken(),
    )
    app.include_router(reader_router(lambda: view, negotiate_encoding))
    with TestClient(app, base_url=ORIGIN) as client:
        download = client.get(PATH + "/stdio")
        assert download.headers["content-type"].startswith("text/plain")
        assert (
            download.headers["content-disposition"] == 'attachment; filename="sage_lookup_mcp.py"'
        )
        source = Path(__file__).parents[1] / "src/research_workbench/sage_lookup_mcp.py.txt"
        assert download.content == source.read_bytes()
        tools = [
            node.name
            for node in ast.walk(ast.parse(download.text))
            if isinstance(node, ast.AsyncFunctionDef)
            and any(
                isinstance(d, ast.Call)
                and isinstance(d.func, ast.Attribute)
                and d.func.attr == "tool"
                for d in node.decorator_list
            )
        ]

        assert tools == ["sage_lookup"] == [client.get(PATH + "/schema").json()["name"]]
        response = client.post(
            PATH,
            headers={"Origin": ORIGIN},
            json={"keywords": "chunked prefill", "scope": "ascend", "limit": 1},
        )
        assert response.status_code == 200 and response.json()["scope"] == "public_daily"
        assert client.get(PATH + "/stdio/unknown").status_code == 404

        deep = client.get(PATH + "/research-stdio")
        assert deep.headers["content-type"].startswith("text/plain")
        assert deep.headers["content-disposition"] == 'attachment; filename="sage_research_mcp.py"'
        assert deep.content == source.with_name("sage_research_mcp.py.txt").read_bytes()
        root = ast.parse(deep.text)
        assert sorted(
            n.name
            for n in ast.walk(root)
            if isinstance(n, ast.AsyncFunctionDef) and n.name.startswith("sage_")
        ) == [
            "sage_download_hypotheses",
            "sage_download_markdown",
            "sage_get_status",
            "sage_submit_research",
        ]
        assert "SAGE_RESEARCH_BASE_URL" in deep.text
        assert "/api/agent/research/jobs" not in deep.text
        # No machine service or write route is installed on the reader.
        client.headers.update({"Origin": ORIGIN})
        assert client.post(PATH + "/research-stdio", json={}).status_code == 405
        assert client.post("/api/agent/research/jobs", json={}).status_code == 404
