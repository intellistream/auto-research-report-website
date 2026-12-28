"""Answer-only selection must keep the publication reader's original evidence."""

import json
from copy import deepcopy

import pytest
import test_agent_public_search as public
from test_agent_model_retrieval import stream_response
from test_turn_loop_unified import install_model, run_turn, terminal

from research_workbench.agent_runtime.auto_retrieval import merge_search_results
from research_workbench.public_content_search import search_publications
from research_workbench.public_content_source import PublicSourceResolver

publication, templates, worlds = public.publication, public.templates, public.worlds


def page(*texts):
    return dict(
        mode="sealed_keyword",
        results=[
            dict(
                resourceId=text,
                title="Orion Vega",
                text=text,
                target=dict(dailyReportId="one", anchor=str(i)),
            )
            for i, text in enumerate(texts)
        ],
    )


@pytest.mark.parametrize("aliases", [(), ("store",), ("Vega", "Orion")])
def test_body_coverage_before_clipping_and_without_card_changes(aliases):
    original = page("store one", "store two", "store three", "store four")
    supplement = page("OrionX", "ORION detail", "orion DETAIL", "Vega detail")
    pages = (
        [original, supplement]
        if aliases
        else [page(*(r["text"] for p in (original, supplement) for r in p["results"]))]
    )
    before = deepcopy(pages)
    result = merge_search_results(pages, public_queries=("Orion 与 Vega store", *aliases))
    assert result["returnedForAnswer"] == 3 and result["truncated"]
    assert {r["text"] for r in result["results"]} == {"store one", "ORION detail", "Vega detail"}
    assert pages == before


def test_short_literal_and_document_diversity():
    data = page("other store", "store", "store again", "store elsewhere")
    data["results"][-1]["target"]["dailyReportId"] = "two"
    result = merge_search_results([data], public_queries=("store", "other store"))
    assert result["results"] == [data["results"][0], data["results"][3], data["results"][1]]
    empty = page()
    assert not merge_search_results([empty], public_queries=("missing",))["results"]


@pytest.mark.parametrize("pinned", [False, True])
def test_supplement_reaches_answer_and_preserves_pinned_range(
    worlds, publication, monkeypatch, pinned
):
    public.add_topic_page(publication, text="😀 Orion " + "空" * 700 + " Vega")
    resolver = PublicSourceResolver(publication)
    world = public.configure(worlds, publication, monkeypatch)

    target = search_publications(resolver, "Orion")["results"][0]["target"]
    chip = dict(id="chosen", kind="public_selection", label="选区", **target)
    chip["anchor"] = chip["anchor"].split("&s=")[0] + "&s=0&e=1"
    requests = []

    def provider(request):
        messages = json.loads(request.content)["messages"]
        if "rewrite keywords" in messages[0]["content"]:
            return stream_response('{"queries":["Orion","Vega"]}')
        data = json.loads(messages[-1]["content"])
        requests.append(data)
        return stream_response("依据原文。{{cite:" + data["sourceCatalog"][0]["sourceId"] + "}}")

    client = install_model(world, provider)
    try:
        query = "重复"
        _, response = run_turn(
            world,
            query,
            references=[chip] if pinned else [],
            tool="auto_retrieval",
            arguments=dict(query=query, automatic=True),
        )
        assert terminal(response) == "completed"
    finally:
        world.client.portal.call(client.aclose)
    (data,) = requests
    by_id = {item["sourceId"]: item for item in data["sourceCatalog"]}
    source = next(s for s in data["evidence"]["sources"] if s["tool"] == "public_daily_search")
    rows = source["data"]["results"]
    for row in rows:
        item = by_id[row["citationSourceId"]]
        assert item["publicTarget"] == row["target"]
        assert resolver.resolve(item["publicTarget"])["highlightText"] == row["text"]
    body = " ".join(row["text"] for row in rows)
    assert "重复" in body
    if pinned:
        assert "Orion" not in body and "Vega" not in body
        assert data["evidence"]["selectedContent"]["items"][0]["excerpt"] == "😀"
    else:
        assert "Orion" in body and "Vega" in body


def test_short_original_precedes_expansions_and_no_evidence_is_invented():
    primary = page("noise", "unrelated", "unrelated again", "固态电池的寿命")
    aliases = page("battery life", "cell aging")
    result = merge_search_results(
        [primary, aliases], public_queries=("固态电池", "battery life", "cell aging")
    )
    assert result["results"] == [primary["results"][-1], *aliases["results"]]
    # The title mentions both terms, the body mentions neither.
    result = merge_search_results([page("noise", "NOISE")], public_queries=("Orion", "Vega"))
    assert result["results"] == page("noise")["results"]
    assert result["truncated"]


def test_broad_alias_does_not_hide_shared_original_identifiers():
    original = page("AlphaEngine with DeltaEngine", "AlphaEngine detail", "DeltaEngine detail")
    broad = page("file store unrelated", "file store again", "file store more")
    result = merge_search_results(
        [original, broad], public_queries=("AlphaEngine DeltaEngine 的 file store", "file store")
    )
    assert result["results"][0] == original["results"][0]
    assert any("file store" in h["text"] for h in result["results"])
