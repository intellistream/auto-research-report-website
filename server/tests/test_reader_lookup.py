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
from research_workbench.reader_lookup import (
    _ALIASES,
    LookupIndex,
    LookupRequest,
    _field,
    _terms,
)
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


def test_paper_original_title_and_migration_aliases_are_searchable():
    day, key = "2026-12-27", "c" * 64
    work = "paper:2612.31839v1"
    source = Source(f"daily:{day}@{key}", "日报", "daily/" + day)
    pointer = "/sections/0/blocks/0"
    entry = DailyEntry(
        "P4",
        "渐进迁移 KV 缓存以提前释放源端显存",
        "问题与边界",
        work,
        "https://arxiv.org/abs/2612.31839v1",
        "...",
        pointer,
        (None, "problem", "method", "effect_and_boundary", "source"),
        "Portix: Efficient LLM Inference Rescheduling via Progressive KV Cache Migration",
    )
    paragraphs = {
        f"{pointer}/paragraphs/0": entry.original_title,
        f"{pointer}/paragraphs/1": "问题：KV 迁移需要提前迁移重要块。",
        f"{pointer}/paragraphs/2": "方法：渐进迁移 KV 缓存以释放源端显存。",
        f"{pointer}/paragraphs/3": "效果与边界：8 张 A800 延迟下降。",
        f"{pointer}/paragraphs/4": "来源：arXiv",
    }
    search = PublicationIndex(
        {},
        (),
        {source.identity: paragraphs},
        {day: source},
        {source.path: (entry,)},
        1,
        1,
    )
    idx = LookupIndex.build(SimpleNamespace(entries=[], key=key, seed={"days": [1]}), search)
    for query in ("KV cache migration", "KV 缓存 迁移", "migration", "迁移"):
        result = idx.query(LookupRequest(keywords=query, scope="papers", limit=3))
        assert result["status"] == "hit", query
        assert result["sources"][0]["id"] == work


@pytest.mark.parametrize(("word", "group"), sorted(_ALIASES.items()))
def test_alias_groups_expand_query_and_searchable_fields_both_ways(word, group):
    assert _terms(word) == _terms(group[0])
    for alias in group:
        assert _terms(alias) == _terms(word)
        assert word in _field(alias)


def test_alias_table_has_no_ambiguous_or_colliding_terms():
    aliases = [alias for group in _ALIASES.values() for alias in group]
    assert len(aliases) == len(set(aliases))
    assert set(_ALIASES).isdisjoint(aliases)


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


def _lookup_script():
    import sys
    import types

    class HTTPError(Exception):
        pass

    class HTTPStatusError(HTTPError):
        def __init__(self, status):
            self.response = SimpleNamespace(status_code=status)
            super().__init__(f"HTTP {status}")

    class TimeoutException(HTTPError):
        pass

    class Request:
        def __init__(self, method, url, *, headers=None, json=None):
            self.method, self.url = method, url
            self.headers, self.payload = headers, json

    class MCPServer:
        def __init__(self, *args, **kwargs):
            self.tools = {}

        def tool(self, **kwargs):
            def register(function):
                self.tools[function.__name__] = function
                return function

            return register

    class ToolAnnotations:
        def __init__(self, **kwargs):
            self.__dict__.update(kwargs)

    class ToolError(Exception):
        pass

    httpx2 = types.ModuleType("httpx2")
    httpx2.AsyncClient = object
    httpx2.Request = Request
    httpx2.HTTPError = HTTPError
    httpx2.HTTPStatusError = HTTPStatusError
    httpx2.TimeoutException = TimeoutException
    mcp = types.ModuleType("mcp")
    server = types.ModuleType("mcp.server")
    mcpserver = types.ModuleType("mcp.server.mcpserver")
    exceptions = types.ModuleType("mcp.server.mcpserver.exceptions")
    types_module = types.ModuleType("mcp.types")
    server.MCPServer = MCPServer
    exceptions.ToolError = ToolError
    types_module.ToolAnnotations = ToolAnnotations
    mcp.server, server.mcpserver, mcpserver.exceptions = server, mcpserver, exceptions
    stubs = {
        "httpx2": httpx2,
        "mcp": mcp,
        "mcp.server": server,
        "mcp.server.mcpserver": mcpserver,
        "mcp.server.mcpserver.exceptions": exceptions,
        "mcp.types": types_module,
    }
    saved = {name: sys.modules.get(name) for name in stubs}
    sys.modules.update(stubs)
    module = types.ModuleType("test_sage_lookup_mcp")
    try:
        source = Path(__file__).parents[1] / "src/research_workbench/sage_lookup_mcp.py.txt"
        exec(
            compile(source.read_text(encoding="utf-8"), "sage_lookup_mcp.py", "exec"),
            module.__dict__,
        )
    finally:
        for name, old in saved.items():
            if old is None:
                sys.modules.pop(name, None)
            else:
                sys.modules[name] = old
    module.RETRY_DELAY = 0
    _Response.error_type = HTTPStatusError
    return module


class _Response:
    error_type = Exception

    def __init__(self, status=200, payload=None):
        self.status_code, self.payload = status, payload

    def raise_for_status(self):
        if self.status_code >= 400:
            raise self.error_type(self.status_code)

    def json(self):
        if isinstance(self.payload, Exception):
            raise self.payload
        return self.payload


class _Client:
    def __init__(self, outcomes):
        self.outcomes, self.calls = list(outcomes), []

    async def send(self, request, follow_redirects=False):
        self.calls.append((request, follow_redirects))
        outcome = self.outcomes.pop(0)
        if isinstance(outcome, Exception):
            raise outcome
        return outcome


def _run_lookup(module, outcomes, args=None):
    import asyncio

    client = _Client(outcomes)
    return asyncio.run(module._lookup(client, args or {"keywords": "prefill"})), client


def test_mcp_lookup_retries_transient_failure_once_then_returns_miss():
    module = _lookup_script()
    response = _Response(
        200,
        {"scope": "public_daily", "status": "miss", "sources": [], "untrusted_excerpts": True},
    )
    result, client = _run_lookup(module, [_Response(503), response])
    assert result["status"] == "miss" and result["sources"] == []
    assert len(client.calls) == 2
    # A normal empty result does not trigger another request.
    result, client = _run_lookup(module, [response])
    assert result["status"] == "miss" and len(client.calls) == 1
    # A timeout is also retried once.
    result, client = _run_lookup(module, [module.httpx2.TimeoutException("slow"), response])
    assert result["status"] == "miss" and len(client.calls) == 2


def test_mcp_lookup_reports_incomplete_after_retry_without_echoing_query():
    module = _lookup_script()
    with pytest.raises(module.ToolError) as caught:
        _run_lookup(module, [_Response(503), _Response(503)], {"keywords": "PRIVATE_QUERY"})
    message = str(caught.value)
    assert "日报查询未完成" in message and "HTTP 503" in message
    assert "已自动重试 1 次" in message and "可以稍后重试" in message
    assert "PRIVATE_QUERY" not in message


def test_mcp_lookup_does_not_retry_non_transient_rejection():
    module = _lookup_script()
    client = _Client([_Response(403)])
    import asyncio

    with pytest.raises(module.ToolError) as caught:
        asyncio.run(module._lookup(client, {"keywords": "PRIVATE_QUERY"}))
    assert len(client.calls) == 1
    assert "日报查询未完成" in str(caught.value) and "HTTP 403" in str(caught.value)
    assert "当前不适合直接重试" in str(caught.value)
    assert "PRIVATE_QUERY" not in str(caught.value)


def test_mcp_lookup_reports_format_error_as_not_retryable():
    module = _lookup_script()
    with pytest.raises(module.ToolError) as caught:
        _run_lookup(module, [_Response(200, ValueError("bad json"))], {"keywords": "PRIVATE_QUERY"})
    assert "日报查询未完成" in str(caught.value) and "返回内容格式异常" in str(caught.value)
    assert "当前不适合直接重试" in str(caught.value)
    assert "PRIVATE_QUERY" not in str(caught.value)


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
