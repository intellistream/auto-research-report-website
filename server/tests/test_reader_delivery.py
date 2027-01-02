"""The page, catalog, search results and citations must agree on one publication."""

import gzip
import hashlib
import json
from contextlib import closing
from types import SimpleNamespace

import pytest
from fastapi.testclient import TestClient
from test_static_cache_and_live_reports import (
    DAY,
    ORIGIN,
    VERSION,
    activate,
    snapshot_build,
    v2_snapshot_build,
    web_build,
)

from research_workbench.app import _BoundaryFastAPI
from research_workbench.daily_report_contract import derived_paragraphs
from research_workbench.public_content_search import PublicationIndex
from research_workbench.reader_delivery import (
    BOOTSTRAP,
    END,
    MOUNT,
    ROUTES,
    START,
    DocumentPrefix,
    ReaderPublication,
    inline_style,
    reader_router,
    route_assets,
)
from research_workbench.reader_index import PAGES, REPORTS, UPSTREAM, ReaderIndex, encode
from research_workbench.report_release import LiveReportsManager, ReleaseValidationError
from research_workbench.security import StaticCacheToken
from research_workbench.web import WorkbenchStaticFiles, negotiate_encoding


def entry(day, stage, num, title):
    return dict(
        day=day,
        stage=stage,
        number=f"V{num}",
        title=title,
        workId=f"{UPSTREAM}#{num}",
        version=VERSION,
    )


def fixture():
    other = "2026-11-01"
    days = [DAY, other]
    entries = [
        entry(DAY, "decode", 1, "</script><script>unexpected()</script>"),
        entry(other, "prefill", 1, "KV Cache"),
        *[entry(other, "decode", i, "Alias") for i in range(2, 130)],
    ]
    return {
        REPORTS[0]: encode(
            dict(
                schemaVersion=1,
                days={
                    date: dict(
                        current=VERSION,
                        versions=[
                            dict(
                                counts=dict(upstream=1, ascend=0, papers=1),
                                path=f"{date}/{VERSION}/report.json",
                                sha256=VERSION,
                            )
                        ],
                    )
                    for date in days
                },
            )
        ),
        REPORTS[1]: encode(dict(schemaVersion=1, entries=entries)),
        REPORTS[2]: encode(dict(schemaVersion=2, topics=[])),
        PAGES: encode({"/": VERSION}),
    }


@pytest.fixture
def reader(tmp_path):
    root = tmp_path / "web"
    files = fixture()
    config = dict(
        labels={"decode": "D", "prefill": "P"},
        related=[],
        terms={
            "directory": {"a": "bidkv reference 抢占", "b": "bidkv"},
            "pr": {"card:p4/pr": "proof #77241"},
            "topic": {"acl:graph": "proof background"},
            "mod": {"mod:v": "proof #77241"},
        },
    )
    seed = ReaderIndex(files.__getitem__, **config).seed
    files["index.html"] = b"<html>" + START + encode(seed) + END + b"</html>"
    files["reader/config.json"] = encode(config)
    web_build(root, files, compressed=("index.html",))
    token = StaticCacheToken()
    static = WorkbenchStaticFiles(root, cache_token=token)
    reports = tmp_path / "reports"
    reports.mkdir()
    manager = LiveReportsManager(reports, prepare_reader=static.reader.prepare)
    static.live_reports = manager
    app = _BoundaryFastAPI(
        boundary_config=SimpleNamespace(origin=ORIGIN, host="workbench.example"), static_token=token
    )
    app.include_router(reader_router(static.publication, negotiate_encoding))
    app.mount("/", static)
    try:
        with TestClient(app, base_url=ORIGIN, headers={"Origin": ORIGIN}) as client:
            yield client, seed, manager, reports
    finally:
        manager.close()


@pytest.mark.parametrize("overlay", [False, True])
def test_startup_prepares_only_the_served_edition(tmp_path, monkeypatch, overlay):
    reports = tmp_path / "reports"
    _, sealed = v2_snapshot_build(reports, text="First edition")
    files = {
        path.relative_to(sealed).as_posix(): path.read_bytes()
        for folder in ("word-reports", "feedback-pages")
        for path in (sealed / folder).rglob("*")
        if path.is_file()
    }
    config = dict(labels={}, related=[])
    seed = ReaderIndex(files.__getitem__, **config).seed
    files["index.html"] = b"<html>" + START + encode(seed) + END + b"</html>"
    files["reader/config.json"] = encode(config)
    web = tmp_path / "web"
    web_build(web, files)
    if overlay:
        active, _ = v2_snapshot_build(reports, text="New edition")
        activate(reports, active)
    built = []
    build = PublicationIndex.build

    def track(*args, **kwargs):
        built.append(build(*args, **kwargs))
        return built[-1]

    monkeypatch.setattr(PublicationIndex, "build", track)
    settings = SimpleNamespace(web_dir=web, reports_dir=reports)
    static = WorkbenchStaticFiles.for_server(settings)
    with closing(LiveReportsManager(reports, prepare_reader=static.reader.prepare)) as manager:
        manager.initialize()
        static.live_reports = manager
        publication = static.publication()
        assert len(built) == 1 and publication.search is built[0]
        assert (publication.index.key != seed["key"]) is overlay
        activate(reports, "c" * 64)
        manager.reload_if_changed()
        assert manager.summary()["degraded"] and static.publication() is publication

    # A valid overlay never waives the independent binding of HTML to sealed data.
    files["index.html"] = files["index.html"].replace(seed["key"].encode(), b"e" * 64)
    web_build(web, files)
    with pytest.raises(ReleaseValidationError, match="reader_batch"):
        WorkbenchStaticFiles.for_server(settings)


@pytest.mark.parametrize(
    ("route", "assets"),
    [
        ("/research?session=xyz", ["assets/public-x.js"]),
        ("/group-mods?researchMod=a&redirect=1", ["assets/public-x.js"]),
        ("/group-mods?researchMod=a", ["assets/missing.js"]),
        ("/topics/aclgraph?view=analysis", ["assets/public-x.js", "reader/render.cjs"]),
        ("/topics/aclgraph?view=analysis", ["assets/invalid-quote'file.js"]),
    ],
)
def test_private_links_and_unsealed_or_unsafe_variants_never_become_module_hints(route, assets):
    files = {"assets/public-x.js": {}, "reader/render.cjs": {}, "assets/invalid-quote'file.js": {}}
    with pytest.raises(ReleaseValidationError, match="reader_variant"):
        route_assets(None, files, {}, {route: assets})


def test_only_exact_public_links_can_select_a_rendered_variant():
    route = "/group-mods"
    section = "researchMod=bidkv&section=compare"
    shell, directory, detail, private = object(), object(), object(), object()
    pages = {route: directory, route + "?" + section: detail, "/research": private}
    publication = ReaderPublication(None, shell, pages, None)
    assert publication.entry(route, None) is directory
    assert publication.entry(route, section.encode()) is detail
    assert publication.entry("/research", b"session=abc") is private
    for query in (
        b"researchMod=bidkv&section=compare&version=other",
        b"researchMod=bidkv&section=compare&section=compare",
        b"section=compare&researchMod=bidkv",
        b"researchMod=%62idkv&section=compare",
        b"researchMod=unknown",
        b"q=" + b"x" * 256,
        bytes([255]),
    ):
        assert publication.entry(route, query) is shell


def test_inline_styles_must_be_sealed_and_cannot_end_the_html_element():
    path = "assets/reader-aa.css"
    css = b"article { display:block }"
    root = SimpleNamespace(read=lambda *args, **kwargs: css)
    files = {path: {"sha256": hashlib.sha256(css).hexdigest(), "size": len(css)}}
    assert css in inline_style(root, files, path)
    css = b"/* </STYLE ><script> */"
    with pytest.raises(ReleaseValidationError, match="reader_hash"):
        inline_style(root, files, path)
    files[path] = {"sha256": hashlib.sha256(css).hexdigest(), "size": len(css)}
    with pytest.raises(ReleaseValidationError, match="reader_style"):
        inline_style(root, files, path)


def test_shared_headers_keep_independent_bytes_and_validators():
    # Make the prefix larger than the compressor window and exercise both
    # a repetitive and an incompressible region before the documents diverge.
    header = b"common" * 6000 + hashlib.shake_128(b"seed").digest(64000)
    template = DocumentPrefix(header)
    a = template.finish(b"first")
    b = template.finish(b"second")
    for document, content in ((a, b"first"), (b, b"second")):
        expected = header + content
        assert document.identity.body == gzip.decompress(document.compressed.body) == expected
        for variant in (document.identity, document.compressed):
            assert variant.size == len(variant.body)
            assert variant.etag == '"sha256-' + hashlib.sha256(variant.body).hexdigest() + '"'
    assert template.finish(b"first") == a


def test_initial_response_is_public_escaped_and_revalidates(reader):
    client, seed, _, _ = reader
    html = client.get("/")
    assert b"unexpected()" in html.content and html.content.count(b"<script") == 1
    assert b"workId" not in html.content and b"Alias" not in html.content
    assert html.headers["content-encoding"] == "gzip"
    assert "public" in html.headers["cache-control"]
    assert json.loads(html.content.split(START)[1].split(END)[0]) == dict(seed, server=True)
    assert client.get("/", headers={"if-none-match": html.headers["etag"]}).status_code == 304
    assert client.head("/").content == b""
    fresh = client.get("/api/reader/snapshot")
    cached = client.get(
        "/api/reader/snapshot",
        headers={"If-None-Match": fresh.headers["etag"], "Accept-Encoding": "identity"},
    )
    assert cached.status_code == 304 and cached.content == b""
    assert cached.headers["etag"] == fresh.headers["etag"]
    segment = client.get("/", headers={"Range": "bytes=4-7", "Accept-Encoding": "identity"})
    assert segment.status_code == 206 and segment.content == html.content[4:8]


def test_command_uses_scoped_ids_keeps_evidence_server_side_and_preserves_multiword_search(reader):
    client, seed, _, _ = reader

    def command(category, query):
        response = client.post(
            "/api/reader/query",
            json=dict(kind="command", category=category, key=seed["key"], query=query),
        )
        assert response.status_code == 200 and "reference" not in response.text
        return response.json()

    assert command("directory", "抢占 ＢＩＤＫＶ") == dict(matches=["a"], entries=[])
    assert command("topic", "PROOF") == dict(matches=["acl:graph", "card:p4/pr"], entries=[])
    assert command("mod", "#77241") == dict(matches=["mod:v"], entries=[])
    assert command("pr", "#77241") == dict(matches=["card:p4/pr"], entries=[])
    assert command("topic", "bidkv") == dict(matches=[], entries=[])
    assert "terms" not in seed


def test_bounded_reads_keep_aliases_and_select_current_observation(reader):
    client, seed, _, _ = reader

    def read(kind, **params):
        response = client.post("/api/reader/query", json=dict(key=seed["key"], kind=kind, **params))
        assert response.status_code == 200, response.text
        assert response.headers["cache-control"] == "no-store"
        return response.json()

    (match,) = read("command", query="KV 缓存")["entries"]
    assert match["day"] == DAY and match["stage"] == "classification_conflict"
    assert "searchText" not in match
    assert read("page", route="/") == {"version": VERSION}
    assert read("page", route="/unknown") == {"version": None}
    rows = read("evidence", day=DAY, limit=8)
    assert rows["total"] == 1 and rows["entries"][0]["stage"] == "decode"
    a = read("archive", query="Alias", offset=0, limit=80)
    assert a["total"] == 128 and a["totals"] == {"2026-11-01": 128}
    assert a["days"] == ["2026-11-01"] and a["offset"] == 0
    assert len(a["entries"]) == 128
    assert len({e["workId"] for e in a["entries"]}) == 128
    assert read("archive", query="Alias", offset=80, limit=80) == a
    beyond = read("archive", query="Alias", offset=128, limit=80)
    assert beyond["entries"] == [] and beyond["days"] == [] and beyond["total"] == 128
    for params in (dict(limit=1000), dict(offset=-1), dict(query="x" * 513), dict(owner="x")):
        assert (
            client.post(
                "/api/reader/query", json=dict(key=seed["key"], kind="archive", **params)
            ).status_code
            == 422
        )


def test_archive_pages_keep_dates_whole_and_match_issue_totals():
    days = ["2026-12-05", "2026-12-04", "2026-12-03", "2026-12-02", "2026-12-01"]
    entries = [
        entry(day, "decode", day_index * 100 + n, "KV match")
        for day_index, day in enumerate(days)
        for n in range(1, 22)
    ]
    files = {
        REPORTS[0]: encode(
            dict(
                schemaVersion=1,
                days={
                    day: dict(
                        current=VERSION,
                        versions=[
                            dict(
                                counts=dict(upstream=21, ascend=0, papers=0),
                                path=f"{day}/{VERSION}/report.json",
                                sha256=VERSION,
                            )
                        ],
                    )
                    for day in days
                },
            )
        ),
        REPORTS[1]: encode(dict(schemaVersion=1, entries=entries)),
        REPORTS[2]: encode(dict(schemaVersion=2, topics=[])),
        PAGES: encode({"/": VERSION}),
    }
    index = ReaderIndex(files.__getitem__, labels={"decode": "D"}, related=[])

    def page(offset):
        return index.archive(month="", repo="", stage="", query="KV", offset=offset, limit=80)

    first = page(0)
    assert first["total"] == 105 and first["totals"] == {day: 21 for day in days}
    # A page may not split a date: three dates use 63 entries and the fourth would exceed 80.
    assert first["days"] == days[:3] and first["offset"] == 0
    assert len(first["entries"]) == 63
    assert {row["day"] for row in first["entries"]} == set(first["days"])
    second = page(first["offset"] + len(first["entries"]))
    assert second["offset"] == 63 and second["days"] == days[3:]
    assert len(second["entries"]) == 42
    assert not set(first["days"]) & set(second["days"])
    assert set(first["days"] + second["days"]) == set(first["totals"])
    assert len({row["workId"] for row in first["entries"] + second["entries"]}) == 105
    assert page(second["offset"] + len(second["entries"]))["entries"] == []


def test_catalog_and_lookup_switch_together_and_bad_updates_keep_last_good(reader):
    client, seed, manager, reports = reader
    old = client.get("/")
    expected = entry(DAY, "decode", 1, "实时缓存更新")

    def with_entry(data, _manifest):
        # The shared snapshot is a valid empty v2 report. This scenario needs
        # one real entry, with matching prose, catalog counts and flow index.
        block = dict(
            kind="entry",
            number=expected["number"],
            title=expected["title"],
            workId=expected["workId"],
            structured=dict(
                problem="重复读取缓存增加开销。",
                method="复用已经加载的缓存。",
                effect_and_boundary="合成样例仅验证发布切换。",
            ),
            supplements=[],
            source_links=[dict(label="原文", url="https://github.com/vllm-project/vllm/pull/1")],
        )
        block["paragraphs"] = derived_paragraphs(block)
        path = f"word-reports/{DAY}/{VERSION}/report.json"
        report = json.loads(data[path])
        report["counts"] = dict(upstream=1, ascend=0, papers=0)
        report["sections"] = [dict(key="decode", title="解码", blocks=[block])]
        data[path] = encode(report)
        catalog = json.loads(data[REPORTS[0]])
        catalog["days"][DAY]["versions"][0]["counts"] = report["counts"]
        data[REPORTS[0]] = encode(catalog)
        data[REPORTS[1]] = encode(dict(schemaVersion=1, entries=[expected]))

    identity, _ = snapshot_build(reports, mutate=with_entry)
    activate(reports, identity)
    manager.reload_if_changed()
    assert manager.summary()["activeSnapshotId"] == identity
    new = client.get("/", headers={"If-None-Match": old.headers["etag"]})
    assert new.status_code == 200 and new.headers["etag"] != old.headers["etag"]
    active = client.get("/api/reader/snapshot").json()
    assert active["key"] != seed["key"]
    assert (
        client.post("/api/reader/query", json=dict(kind="command", key=seed["key"])).status_code
        == 409
    )
    rows = client.post("/api/reader/query", json=dict(kind="command", key=active["key"])).json()[
        "entries"
    ]
    assert rows == [expected]
    activate(reports, "c" * 64)
    manager.reload_if_changed()
    assert manager.summary()["degraded"]
    assert client.get("/").content == new.content


@pytest.fixture
def recovery_reader(tmp_path):
    root = tmp_path / "web"
    files = fixture()
    files[REPORTS[0]] = encode(dict(schemaVersion=1, days={}))
    files[REPORTS[1]] = encode(dict(schemaVersion=1, entries=[]))
    config = dict(labels={}, related=[])
    seed = ReaderIndex(files.__getitem__, **config).seed
    files["reader/config.json"] = encode(config)
    files["reader/render.cjs"] = b""
    files["assets/site-AbCd1234.css"] = b"body{}"
    files["index.html"] = b"".join(
        (
            b"<html lang='zh' data-reader>",
            BOOTSTRAP,
            b"void 0",
            END,
            ROUTES,
            encode({"/": ["assets/site-AbCd1234.css"]}),
            END,
            b'<link rel="stylesheet" data-site-style crossorigin href="/assets/site-AbCd1234.css">',
            START,
            encode(seed),
            END,
            MOUNT,
            b"</html>",
        )
    )
    web_build(root, files)
    token = StaticCacheToken()
    static = WorkbenchStaticFiles(root, cache_token=token)
    app = _BoundaryFastAPI(
        boundary_config=SimpleNamespace(origin=ORIGIN, host="workbench.example"),
        static_token=token,
    )
    app.include_router(reader_router(static.publication, negotiate_encoding))
    app.mount("/", static)
    with TestClient(app, base_url=ORIGIN) as client:
        yield client


def test_unknown_public_paths_get_the_site_404_recovery_document(recovery_reader):
    client = recovery_reader
    known = client.get("/reports")
    assert known.status_code == 200
    assert known.headers["content-type"].startswith("text/html")
    for path in ("/no-such-page", "/no-such-page/", "/reports/not-a-date", "/no-such-page?ref=old"):
        result = client.get(path)
        assert result.status_code == 404
        assert result.headers["content-type"].startswith("text/html")
        assert result.headers["cache-control"] == "no-store"
        assert result.headers["x-content-type-options"] == "nosniff"
        assert result.headers["x-frame-options"] == "SAMEORIGIN"
        assert "sha256-" in result.headers["content-security-policy"]
        assert b'<div id="root"></div>' in result.content
        assert b'"detail"' not in result.content
        assert b"not_found" not in result.content
    head = client.head("/no-such-page")
    assert head.status_code == 404 and head.content == b""
    assert head.headers["content-type"].startswith("text/html")
    for path in (
        "/api/unknown",
        "/auth/unknown",
        "/research/unknown",
        "/assets/missing.js",
        "/assets/missing",
        "/card-evidence/missing",
        "/word-reports/missing.json",
        "/word-reports/missing",
        "/reader/missing.json",
    ):
        missing = client.get(path)
        assert missing.status_code == 404
        assert not missing.headers["content-type"].startswith("text/html")


@pytest.mark.parametrize("method", ["get", "head"])
@pytest.mark.parametrize("etag", ["*", "known"])
def test_unknown_page_conditional_requests_still_return_404(recovery_reader, method, etag):
    client = recovery_reader
    validator = client.get("/reports").headers["etag"] if etag == "known" else etag
    result = getattr(client, method)("/no-such-page", headers={"If-None-Match": validator})
    assert result.status_code == 404
    assert result.headers["content-type"].startswith("text/html")
    assert result.headers["cache-control"] == "no-store"
    assert result.content == b"" if method == "head" else b'<div id="root"></div>' in result.content


@pytest.mark.parametrize("method", ["get", "head"])
def test_missing_card_evidence_is_not_a_recovery_page_or_304(recovery_reader, method):
    result = getattr(recovery_reader, method)(
        "/card-evidence/missing", headers={"If-None-Match": "*"}
    )
    assert result.status_code == 404
    assert not result.headers["content-type"].startswith("text/html")


def test_research_entry_serves_a_private_shell_in_one_request(tmp_path, monkeypatch):
    import sqlite3

    from fastapi import APIRouter

    from research_workbench import app as host
    from research_workbench.auth import AuthConfig
    from research_workbench.config import WorkbenchConfig
    from research_workbench.reader_delivery import BOOTSTRAP, MOUNT, ROUTES

    web = tmp_path / "web"
    files = fixture()
    files[REPORTS[0]] = encode(dict(schemaVersion=1, days={}))
    files[REPORTS[1]] = encode(dict(schemaVersion=1, entries=[]))
    config = dict(labels={}, related=[])
    seed = ReaderIndex(files.__getitem__, **config).seed
    files["reader/config.json"] = encode(config)
    files["reader/render.cjs"] = b""
    files["index.html"] = b"".join(
        (
            b"<html lang='zh'>",
            BOOTSTRAP,
            b"void 0",
            END,
            ROUTES,
            encode({"/research": []}),
            END,
            START,
            encode(seed),
            END,
            MOUNT,
            b"</html>",
        )
    )
    web_build(web, files)
    data = tmp_path / "private"
    data.mkdir(mode=0o700)
    cfg = WorkbenchConfig(ORIGIN, data, web_dir=web, minimum_free_bytes=0)
    with closing(sqlite3.connect(cfg.database)) as db:
        db.execute("CREATE TABLE wb_runtime_meta(key TEXT, value TEXT)")
    worker = SimpleNamespace(start=lambda: None, stop=lambda: None, ready=lambda: True)
    service = SimpleNamespace(router=APIRouter(), site_budget=object())
    monkeypatch.setattr(host, "_prepare_directory", lambda _: None)
    monkeypatch.setattr(host, "_services", lambda *_: (service, service, worker, service))
    monkeypatch.setattr(host, "_maintenance", lambda *_: None)
    app = host.create_app(
        config=cfg, auth_config=AuthConfig(ORIGIN, "test", "test", bootstrap_github_id=1)
    )
    with TestClient(app, base_url=ORIGIN, follow_redirects=False) as client:
        for path in ("/research", "/research?session=private"):
            result = client.get(path)
            assert result.status_code == 200
            assert result.headers["cache-control"] == "no-store"
            assert result.headers["content-type"].startswith("text/html")
            assert "session=private" not in result.text
        assert client.get("/research/unknown").status_code == 404
