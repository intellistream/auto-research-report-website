"""Actual sealed publication search and Agent citations, without network/models."""

import hashlib
import importlib
import json
from concurrent.futures import ThreadPoolExecutor
from threading import Event
from types import MappingProxyType, SimpleNamespace

import pytest
import test_phase2b_fault_matrix_e2e as matrix
import test_public_content_source as public

from research_workbench.public_content_search import PublicationIndex, search_publications
from research_workbench.public_content_source import PublicSourceResolver, SourceResolutionError

templates, worlds = matrix.templates, matrix.worlds


def write_publication(publication, path, document):
    raw = json.dumps(document, ensure_ascii=False).encode()
    destination = publication.directory / path
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(raw)
    publication.files[path] = {"sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw)}
    return hashlib.sha256(raw).hexdigest()


def add_topic_page(publication, *, route="/topics/sample?view=analysis", text="独有专题检索词 😀"):
    document = {
        "page": "topics-sample",
        "route": route,
        "title": "专题剖析",
        "blocks": [
            {"text": text, "context": "机制"},
            {"text": "图像专属内容", "context": "图", "imageUrl": "https://example.org/image"},
        ],
    }
    version = hashlib.sha256(json.dumps(document, ensure_ascii=False).encode()).hexdigest()
    path = f"feedback-pages/documents/{version}.json"
    write_publication(publication, path, document)
    write_publication(publication, "feedback-pages/index.json", {route: version})
    return document, version, path


@pytest.fixture
def publication(tmp_path):
    files = {}
    documents = {
        "word-reports/catalog.json": {
            "days": {public.GOLDEN["daily"]["day"]: {"current": public.GOLDEN["daily"]["sha256"]}}
        },
        "word-reports/topics.json": {
            "topics": [
                {
                    "id": "sample",
                    "title": "测试专题",
                    "report": {"version": public.GOLDEN["topic"]["version"]},
                }
            ]
        },
        f"word-reports/{public.GOLDEN['daily']['day']}/{public.GOLDEN['daily']['sha256']}/report.json": public.GOLDEN[
            "daily"
        ],
        f"word-reports/topic-reports/sample/{public.GOLDEN['topic']['version']}/report.json": public.GOLDEN[
            "topic"
        ],
    }
    for path, document in documents.items():
        raw = json.dumps(document, ensure_ascii=False).encode()
        destination = tmp_path / path
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(raw)
        files[path] = {"sha256": hashlib.sha256(raw).hexdigest(), "size": len(raw)}
    return SimpleNamespace(directory=tmp_path, files=files)


def test_daily_and_topic_matches_have_replayable_exact_coordinates(publication):
    resolver = PublicSourceResolver(publication)
    result = search_publications(resolver, "重复")
    assert result["scannedDocuments"] == 2
    assert {row["target"]["dailyReportId"].split(":")[0] for row in result["results"]} == {
        "daily",
        "topic",
    }
    for row in result["results"]:
        assert resolver.resolve(row["target"])["highlightText"] == row["text"]
    assert not result["truncated"]


def _frozen_files(files):
    return MappingProxyType({key: MappingProxyType(dict(value)) for key, value in files.items()})


def test_prepared_search_accepts_frozen_live_snapshot_metadata(publication):
    add_topic_page(publication)
    publication.files = _frozen_files(publication.files)
    resolver = prepare(publication)
    result = search_publications(resolver, "重复")
    assert result["results"]
    assert result["scannedDocuments"] == result["totalDocuments"]


def test_unavailable_corrupt_and_empty_are_distinct(publication):
    with pytest.raises(SourceResolutionError):
        search_publications(PublicSourceResolver(), "重复")
    assert (
        search_publications(PublicSourceResolver(publication), "no-matching-technical-token")[
            "results"
        ]
        == []
    )
    (publication.directory / "word-reports/catalog.json").write_text("{}")
    with pytest.raises(SourceResolutionError, match="artifact_mismatch|source_unavailable"):
        search_publications(PublicSourceResolver(publication), "重复")


def test_scanning_limit_is_reported_instead_of_false_global_zero(publication, monkeypatch):
    module = importlib.import_module("research_workbench.public_content_search")
    monkeypatch.setattr(module, "MAX_DOCUMENTS", 1)
    result = search_publications(PublicSourceResolver(publication), "普通段落")
    assert result["results"] == [] and result["truncated"]
    assert result["scannedDocuments"] == 1 and result["totalDocuments"] == 2


def prepare(publication):
    resolver = PublicSourceResolver(publication)
    with resolver.snapshot() as (root, files):
        index = PublicationIndex.build(
            files, lambda path: resolver.read_document(root, files, path)
        )
    publication.reader = SimpleNamespace(fallback=SimpleNamespace(search=index))
    return resolver


def test_prepared_search_covers_the_tail_and_replays_concurrent_results(publication):
    versions = {}
    for i in range(80):
        document = dict(
            page=f"topics-test-{i}",
            route=f"/topics/test-{i:03}",
            title=f"Article {i}",
            blocks=[
                dict(text=f"Article 内容 {i} code{i} ＧＰＵ", context="section") for _ in range(4)
            ],
        )
        version = hashlib.sha256(json.dumps(document, ensure_ascii=False).encode()).hexdigest()
        write_publication(publication, f"feedback-pages/documents/{version}.json", document)
        versions[document["route"]] = version
    write_publication(publication, "feedback-pages/index.json", versions)
    resolver = prepare(publication)
    with ThreadPoolExecutor(max_workers=8) as pool:
        outputs = list(pool.map(lambda q: search_publications(resolver, q), ["code79", "GPU"] * 8))
    for last, common in zip(outputs[::2], outputs[1::2], strict=True):
        assert last["scannedDocuments"] == last["totalDocuments"] == 82
        # Repeating the same block four times cannot occupy four result slots.
        assert not last["truncated"] and len(last["results"]) == 1
        assert common["truncated"] and len(common["results"]) == 20
        assert len({r["target"]["dailyReportId"] for r in common["results"]}) == 20
        for hit in last["results"]:
            assert "code79" in hit["text"]
            assert resolver.resolve(hit["target"])["highlightText"] == hit["text"]
            assert resolver.verified_text(hit["target"]) == hit["text"]


def test_prepared_search_rejects_changed_sources_cancellation_and_stale_pages(publication):
    _, _, path = add_topic_page(publication, text="firstedition")
    resolver = prepare(publication)
    cancel = Event()
    cancel.set()
    with pytest.raises(TimeoutError):
        search_publications(resolver, "firstedition", cancelled=cancel)
    target = search_publications(resolver, "firstedition")["results"][0]["target"]
    assert resolver.verified_text(target) == "firstedition"
    with pytest.raises(SourceResolutionError, match="quote_mismatch"):
        resolver.verified_text(target, "wrong quote")
    (publication.directory / path).write_text("changed")
    with pytest.raises(SourceResolutionError):
        resolver.verified_text(target)
    with pytest.raises(SourceResolutionError):
        search_publications(resolver, "firstedition")
    add_topic_page(publication, text="secondedition")
    prepare(publication)
    assert not search_publications(resolver, "firstedition")["results"]
    assert search_publications(resolver, "secondedition")["results"]
    (publication.directory / "feedback-pages/index.json").write_text("{}")
    with pytest.raises(SourceResolutionError):
        search_publications(resolver, "firstedition")


def test_explicit_pr_search_preserves_repo_day_and_exact_reader_order(publication):
    add_topic_page(publication, text="unrelated PR with a similar date")
    day = public.GOLDEN["daily"]["day"]
    version = public.GOLDEN["daily"]["sha256"]
    path = f"word-reports/{day}/{version}/report.json"
    daily = json.loads((publication.directory / path).read_bytes())
    entry = next(
        b for section in daily["sections"] for b in section["blocks"] if b["kind"] == "entry"
    )
    entry["workId"] = "github:vllm-project/vllm#4567"
    write_publication(publication, path, daily)
    resolver = prepare(publication)
    for query in (
        "ＰＲ ＃４５６７",
        f"{day} vllm-project/vllm#4567",
        "https://github.com/vllm-project/vllm/pull/4567",
    ):
        (row,) = search_publications(resolver, query)["results"]
        assert row["target"]["dailyReportId"] == f"daily:{day}@{version}"
        assert resolver.resolve(row["target"])["highlightText"] == row["text"]
        assert resolver.verified_text(row["target"]) == row["text"]
        assert "\n" in row["text"]
    for query in ("vllm-project/vllm-ascend#4567", "2025-12-01 PR #4567", "PR #45678"):
        assert not search_publications(resolver, query, expansions=["PR"])["results"]


def test_phrase_outranks_scattered_cjk_bigrams_and_keeps_its_original_anchor(publication):
    split = "推理" + "中间材料" * 30 + "理优" + "独立" * 60 + "优化"
    document, _, _ = add_topic_page(publication, text=split)
    document["blocks"].append(dict(text="推理" + "无关" * 500 + "推理优化", context="section"))
    version = hashlib.sha256(json.dumps(document, ensure_ascii=False).encode()).hexdigest()
    write_publication(publication, f"feedback-pages/documents/{version}.json", document)
    write_publication(publication, "feedback-pages/index.json", {document["route"]: version})
    resolver = prepare(publication)
    first = search_publications(resolver, "推理优化")["results"][0]
    assert "推理优化" in first["text"]
    assert resolver.resolve(first["target"])["highlightText"] == first["text"]


def configure(worlds, publication, monkeypatch):
    module = importlib.import_module("research_workbench.public_content_source")
    monkeypatch.setattr(
        module,
        "PublicSourceResolver",
        lambda _static, *, live_manager: PublicSourceResolver(
            publication, live_manager=live_manager
        ),
    )
    return worlds()


def test_real_agent_returns_verified_public_citations(worlds, publication, monkeypatch):
    world = configure(worlds, publication, monkeypatch)
    _, response = world.run_turn("@检索公开资料 重复")
    events = matrix.frames(response.content)
    citations = [event["payload"] for event in events if "citationId" in event["payload"]]
    assert len(citations) == 2
    assert all(
        citation["publicTarget"]["anchor"].startswith("pub-sel:v1?") for citation in citations
    )
    assert "未调用回答模型" in response.text


def test_publication_changed_during_generation_cannot_stream_old_answer(
    worlds, publication, monkeypatch
):
    world = configure(worlds, publication, monkeypatch)

    def answer(**kwargs):
        result = kwargs["evidence"].data["results"][0]
        source = result["target"]["dailyReportId"]
        kind, key, version = public.parse_source_identity(source)
        folder = key if kind == "daily" else f"topic-reports/{key}"
        (publication.directory / f"word-reports/{folder}/{version}/report.json").write_text(
            "changed"
        )
        return "STALE_PUBLIC_SEARCH_MUST_NOT_STREAM"

    world.runtime.answer_generator = answer
    turn = world.reserve("重复", tool="public_daily_search")
    response = world.request("GET", turn["eventsUrl"])
    assert "STALE_PUBLIC_SEARCH_MUST_NOT_STREAM" not in response.text
    assert (
        world.private_rows("SELECT state FROM agent_turns WHERE turn_id=?", (turn["turnId"],))[0][
            "state"
        ]
        == "failed"
    )


def test_completed_public_answer_is_redacted_when_its_source_becomes_unavailable(
    worlds, publication, monkeypatch
):
    world = configure(worlds, publication, monkeypatch)
    turn, _ = world.run_turn("@检索公开资料 重复")
    path = f"/api/agent/sessions/{turn['sessionId']}"
    before = world.request("GET", path).json()
    assert any(m["role"] == "assistant" and m["body"] for m in before["messages"])
    source_path = (
        publication.directory
        / f"word-reports/topic-reports/sample/{public.GOLDEN['topic']['version']}/report.json"
    )
    source_path.write_text("changed")
    after = world.request("GET", path).json()
    answers = [m for m in after["messages"] if m["role"] == "assistant"]
    assert answers and all(m["sourceRedacted"] and not m["body"] for m in answers)
    world.runtime.states.clear()  # Recreate turn state as on a different worker.
    replay = world.request("GET", turn["eventsUrl"])
    assert replay.status_code == 409
    assert replay.json()["detail"]["code"] == "stream_resume_unavailable"


def test_public_provenance_respects_settings_without_retaining_another_text_copy(
    worlds, publication, monkeypatch
):
    world = configure(worlds, publication, monkeypatch)
    turn, _ = world.run_turn("@检索公开资料 重复")
    sources = world.private_rows("SELECT * FROM kb_sources WHERE source_key LIKE 'sealed-public:%'")
    assert sources
    assert all(set(json.loads(row["source_id"])) == {"dailyReportId", "anchor"} for row in sources)
    settings = world.request(
        "PATCH",
        f"/api/agent/projects/{world.study['id']}/settings",
        json={"use_public_daily": False},
    )
    assert settings.status_code == 200 and settings.json()["use_public_daily"] is False
    after = world.request("GET", f"/api/agent/sessions/{turn['sessionId']}").json()
    answers = [m for m in after["messages"] if m["role"] == "assistant"]
    assert answers and all(m["sourceRedacted"] and not m["body"] for m in answers)


def test_archived_topic_text_is_searchable_replayable_and_not_an_image(publication):
    _, version, _ = add_topic_page(publication)
    resolver = PublicSourceResolver(publication)
    page = search_publications(resolver, "独有专题检索词")
    assert page["scannedDocuments"] == page["totalDocuments"] == 3
    assert len(page["results"]) == 1
    item = page["results"][0]
    assert item["target"]["dailyReportId"] == f"page:topics-sample@{version}"
    assert resolver.resolve(item["target"])["highlightText"] == item["text"]
    assert not search_publications(resolver, "图像专属内容")["results"]


def test_only_current_topic_snapshots_are_discovered(publication):
    _, _, old_path = add_topic_page(publication, text="olduniquetoken")
    add_topic_page(publication, text="currentuniquetoken")
    assert (publication.directory / old_path).exists()
    resolver = PublicSourceResolver(publication)
    assert not search_publications(resolver, "olduniquetoken")["results"]
    assert search_publications(resolver, "currentuniquetoken")["results"]
    add_topic_page(publication, route="/research/private", text="privatetoken")
    assert not search_publications(resolver, "privatetoken")["results"]


def test_missing_or_changed_topic_archive_is_not_reported_as_no_matches(publication):
    _, _, path = add_topic_page(publication)
    (publication.directory / path).write_text("broken")
    with pytest.raises(SourceResolutionError):
        search_publications(PublicSourceResolver(publication), "独有专题检索词")


def test_registered_topic_aliases_share_one_canonical_snapshot(publication):
    document, version, _ = add_topic_page(publication)
    alias = "/topics/sample?view=aaa-alias"
    write_publication(
        publication, "feedback-pages/index.json", {alias: version, document["route"]: version}
    )
    page = search_publications(PublicSourceResolver(publication), "独有专题检索词")
    assert page["totalDocuments"] == 3 and len(page["results"]) == 1
    # An unregistered canonical destination cannot be silently trusted.
    write_publication(publication, "feedback-pages/index.json", {alias: version})
    with pytest.raises(SourceResolutionError, match="version_mismatch"):
        search_publications(PublicSourceResolver(publication), "独有专题检索词")


def test_topic_scan_shares_limits_and_is_not_starved_by_reports(publication, monkeypatch):
    add_topic_page(publication)
    module = importlib.import_module("research_workbench.public_content_search")
    monkeypatch.setattr(module, "MAX_DOCUMENTS", 2)
    page = search_publications(PublicSourceResolver(publication), "独有专题检索词")
    assert page["results"] and page["truncated"]
    assert page["scannedDocuments"] == 2 and page["totalDocuments"] == 3


def test_real_agent_topic_selection_and_search_revalidate_archived_evidence(
    worlds, publication, monkeypatch
):
    _, _, path = add_topic_page(publication)
    resolver = PublicSourceResolver(publication)
    item = search_publications(resolver, "独有专题检索词")["results"][0]
    world = configure(worlds, publication, monkeypatch)
    chip = dict(id="topic-page", kind="public_selection", label="专题选文", **item["target"])
    turn, response = world.run_turn("@检索公开资料 独有专题检索词", references=[chip])
    assert "独有专题检索词" in response.text and "未调用回答模型" in response.text
    citations = [
        e["payload"] for e in matrix.frames(response.content) if "citationId" in e["payload"]
    ]
    assert any(c["publicTarget"] == item["target"] for c in citations)
    (publication.directory / path).write_text("changed")
    history = world.request("GET", f"/api/agent/sessions/{turn['sessionId']}").json()
    answers = [m for m in history["messages"] if m["role"] == "assistant"]
    assert answers and all(m["sourceRedacted"] and not m["body"] for m in answers)


@pytest.mark.parametrize(
    "query",
    [
        "如何优化前缀缓存 Orion Vega",
        "Explain Orion and Vega for shared prefix caching",
        "前缀缓存 Orion Orion Orion Vega",
    ],
)
def test_selective_terms_survive_common_matches_and_keep_exact_windows(publication, query):
    # More matching common tokens than either rare block, enough to fill the page.
    common = "如何优化前缀缓存 Explain and for shared prefix caching"
    doc, _, _ = add_topic_page(publication)
    doc["blocks"] = [dict(text=f"{common} {i}", context="section") for i in range(30)] + [
        dict(text="前缀缓存 shared " + "字" * 700 + " Ｏｒｉｏｎ", context="section"),
        dict(text="Vega alone", context="section"),
        dict(text="Orion and Vega in one passage", context="section"),
    ]
    version = hashlib.sha256(json.dumps(doc, ensure_ascii=False).encode()).hexdigest()
    write_publication(publication, f"feedback-pages/documents/{version}.json", doc)
    write_publication(publication, "feedback-pages/index.json", {doc["route"]: version})
    resolver = prepare(publication)
    page = search_publications(resolver, query)
    rows = page["results"]
    assert len(rows) == 20 and page["truncated"]
    assert rows[0]["text"] == "Orion and Vega in one passage"
    assert any("Ｏｒｉｏｎ" in row["text"] for row in rows)
    assert any(row["text"] == "Vega alone" for row in rows)
    for row in rows:
        assert len(row["text"]) <= 600
        assert resolver.resolve(row["target"])["highlightText"] == row["text"]
    # Single-topic and missing-name controls must not require a comparison.
    assert any(
        "Ｏｒｉｏｎ" in h["text"]
        for h in search_publications(resolver, common + " Orion")["results"]
    )
    assert not search_publications(resolver, "MissingIdentifier")["results"]
    day = public.GOLDEN["daily"]["day"]
    assert not search_publications(resolver, day + " Orion", expansions=["Vega"])["results"]


@pytest.mark.parametrize("constraint", ["2026-01-01", "PR #987654"])
def test_scoped_public_lane_cannot_reopen_unscoped_alias(
    worlds, publication, monkeypatch, constraint
):
    from unittest.mock import AsyncMock, Mock

    from test_agent_auto_retrieval import auto_data
    from test_turn_loop_unified import run_turn, terminal

    add_topic_page(publication, text="OtherTopic outside selected date or PR")
    world = configure(worlds, publication, monkeypatch)
    answer = Mock(return_value="没有对应记录。")
    answer.plan_query = AsyncMock(return_value='{"queries":["OtherTopic"]}')
    world.runtime.answer_generator = answer
    query = constraint + " MissingIdentifier"
    _, response = run_turn(
        world, query, tool="auto_retrieval", arguments=dict(query=query, automatic=True)
    )
    assert terminal(response) == "completed"
    answer.plan_query.assert_awaited_once()
    source = next(s for s in auto_data(response)["sources"] if s["tool"] == "public_daily_search")
    assert source["status"] == "completed" and source["matchCount"] == 0
    assert "outside selected date" not in response.text
