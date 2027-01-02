"""Wire-budget regressions with real serialization and explicit ACL test gates."""

import json
from types import SimpleNamespace

import pytest
import test_answer_context_plan as plan_harness
import test_fulltext_paragraph_answers as full
import test_local_files as h

from research_workbench.agent_runtime.answer_context import encode_request, request_messages
from research_workbench.agent_runtime.answer_policy import GROUNDED, AnswerPolicy

client, runtime = plan_harness.client, plan_harness.runtime
files, env, no_network = h.files, h.env, h.no_network


def document(identity="a", count=80, *, pages=True, size=120):
    segments = [
        dict(
            resourceId=f"{identity}:n{i}",
            locationId=f"{identity}:l{i}",
            fileId=identity,
            parseVersion="v1",
            text=f"Original {identity} {i} " + 'é😀"\\' * size,
            location=dict(kind="pdf", page=i // 4 + 1, bbox=[1, 2, 3, 4], charStart=0, charEnd=30)
            if pages
            else dict(
                kind="text",
                lineStart=i * 2 + 1,
                lineEnd=i * 2 + 2,
                heading="Section",
                charStart=0,
                charEnd=30,
            ),
            representation="native",
            aiReviewed=False,
        )
        for i in range(count)
    ]
    return dict(
        fileId=identity,
        parseVersion="v1",
        filename=identity + ".pdf",
        segments=segments,
        contextStats=dict(
            totalSegments=count, textBytes=sum(len(s["text"].encode()) for s in segments)
        ),
    )


def activate(runtime, docs):
    runtime.activate()
    runtime.state.full_file_context = docs
    runtime.state.references = [
        dict(kind="local_file", fileId=d["fileId"], parseVersion="v1") for d in docs
    ]
    runtime.state.material_scope = dict(
        references=runtime.state.references, excluded=[], metadata=[], skip_history=False
    )
    runtime.state.answer_policy = AnswerPolicy(GROUNDED)
    return SimpleNamespace(data={}, citations=())


def sent(messages, registry):
    return {
        registry[row[0]]["resourceId"]: row[-1]
        for f in json.loads(messages[-1]["content"])["evidence"]["selectedFiles"]
        for row in f["segments"]
    }


@pytest.mark.parametrize("mode", ["legacy", "planned", "compact"])
def test_exact_history_bytes_release_unused_reserve(runtime, monkeypatch, mode):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    runtime.add("short follow-up context", "small original answer")
    evidence = activate(runtime, [document(count=22, size=15)])
    model = client(max_request_bytes=20000)
    before = request_messages(model, runtime.context, "question", evidence, preflight=True)
    messages, registry, wire = request_messages(model, runtime.context, "question", evidence)
    assert len(sent(messages, registry)) == 22
    assert [m["content"] for m in messages[1:-1]] == [
        "short follow-up context",
        "small original answer",
    ]
    actual = len(wire) - len(encode_request(model, [messages[0], messages[-1]]))
    assert runtime.meta["answerContext"]["historyReservedBytes"] == actual < 200
    assert len(wire) <= 20000
    assert before[0] == messages


@pytest.mark.parametrize("mode", ["legacy", "planned", "compact"])
def test_unchanged_full_file_trial_is_local_to_one_request(runtime, monkeypatch, mode):
    from research_workbench.agent_runtime import answer_context

    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    doc = document(count=80, size=30)
    evidence = activate(runtime, [doc])
    runtime.state.required_answer_data = dict(selectedMaterials=dict(hits=[], mode="selected"))
    model = client(max_request_bytes=10000)
    catalog = answer_context.catalogued_evidence
    complete = []
    validations = []

    def record(service, state, data, candidates, *, provisional=False):
        if not provisional:
            validations.append(data["selectedFiles"])
        if data.get("selectedFiles") == [doc]:
            complete.append(provisional)
        return catalog(service, state, data, candidates, provisional=provisional)

    monkeypatch.setattr(answer_context, "catalogued_evidence", record)
    first = request_messages(model, runtime.context, "unmatched", evidence, preflight=True)
    assert 0 < len(sent(*first[:2])) < 80
    assert complete == [True]
    assert not validations
    second = request_messages(model, runtime.context, "unmatched", evidence)
    assert complete == [True, True]
    assert len(validations) == 1
    assert len(validations[0][0]["segments"]) == len(sent(*second[:2]))
    assert first == second


@pytest.mark.parametrize("mode", ["legacy", "planned", "compact"])
def test_preflight_cannot_lock_a_prefix_or_omit_later_index_hit(runtime, monkeypatch, mode):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    doc = document(count=80, size=30)
    evidence = activate(runtime, [doc])
    snapshot = json.dumps(doc)
    model = client(max_request_bytes=10000)
    pre = request_messages(model, runtime.context, "unmatched", evidence, preflight=True)
    omitted = set(s["resourceId"] for s in doc["segments"]) - set(
        pre[1][row[0]]["resourceId"]
        for f in json.loads(pre[0][-1]["content"])["evidence"]["selectedFiles"]
        for row in f["segments"]
    )
    target = next(s for s in reversed(doc["segments"]) if s["resourceId"] in omitted)
    evidence = SimpleNamespace(
        data=dict(hits=[dict(target, sourceType="local_file")]),
        citations=[dict(resourceId=target["resourceId"])],
    )
    messages, registry, wire = request_messages(model, runtime.context, "unmatched", evidence)
    actual = sent(messages, registry)
    assert target["resourceId"] in actual
    assert target["text"] == actual[target["resourceId"]]
    assert json.dumps(doc) == snapshot
    assert runtime.meta["answerContext"]["locationCount"] == len(actual)
    assert len(runtime.meta["selectedFileVersions"][0]["locationIds"]) == len(actual)
    assert set(registry) == set(
        row[0]
        for f in json.loads(messages[-1]["content"])["evidence"]["selectedFiles"]
        for row in f["segments"]
    )
    assert len(wire) <= 10000


def test_no_match_covers_later_pages_and_multiple_selected_files(runtime):
    evidence = activate(runtime, [document("a", 80, size=20), document("b", 8, size=2)])
    messages, registry, wire = request_messages(
        client(max_request_bytes=12000), runtime.context, "unmatchedterm", evidence
    )
    actual = sent(messages, registry)
    assert any(node.startswith("b:") for node in actual)
    assert any(int(node.split("n")[-1]) > 60 for node in actual if node.startswith("a:"))
    packed = json.loads(messages[-1]["content"])["evidence"]["selectedFiles"]
    assert len(packed) == 2 and packed[0]["selection"]["mode"] == "representative"
    assert len(wire) <= 12000


@pytest.mark.parametrize("mode", ["legacy", "planned"])
def test_revoked_history_after_preflight_is_not_cached(runtime, monkeypatch, mode):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    runtime.add("old question", "PRIVATE_CANARY " * 100, refs=("report:history",))
    evidence = activate(runtime, [document(count=30, size=10)])
    model = client(max_request_bytes=14000)
    request_messages(model, runtime.context, "current", evidence, preflight=True)
    assert not runtime.state.source_ids
    runtime.blocked.add("report:history")
    messages, registry, wire = request_messages(model, runtime.context, "current", evidence)
    assert b"PRIVATE_CANARY" not in wire
    assert messages[1:-1] == (
        [dict(role="user", content="old question")] if mode == "legacy" else []
    )
    expected = len(wire) - len(encode_request(model, [messages[0], messages[-1]]))
    assert runtime.meta["answerContext"]["historyReservedBytes"] == expected


def test_other_retrieved_source_survives_overflow_without_dropping_whole_lane(runtime):
    evidence = activate(runtime, [document(count=100, size=30)])
    hit = dict(
        resourceId="b:hit", text="independent authorized original B", sourceType="report", title="B"
    )
    evidence = SimpleNamespace(
        data=dict(
            sources=[
                dict(
                    tool="kb_decision_search",
                    status="completed",
                    matchCount=1,
                    data=dict(hits=[hit]),
                )
            ]
        ),
        citations=[dict(resourceId="b:hit")],
    )
    messages, registry, wire = request_messages(
        client(max_request_bytes=10000), runtime.context, "unmatchedterm", evidence
    )
    data = json.loads(messages[-1]["content"])
    assert "independent authorized original B" in wire.decode()
    assert any(c.get("resourceId") == "b:hit" for c in registry.values())
    assert data["evidence"]["sources"][0]["status"] == "completed"
    assert len(wire) <= 10000


@pytest.mark.parametrize("mode", ["legacy", "unified"])
@pytest.mark.parametrize("expansion", ["available", "invalid"])
def test_overflow_retrieves_outside_sent_prefix_and_other_file(files, monkeypatch, mode, expansion):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    from research_workbench.agent_runtime import answer_policy

    async def classify(context, query):
        return AnswerPolicy(GROUNDED)

    monkeypatch.setattr(answer_policy, "classify", classify)
    text = "\n\n".join(
        ("originalterm anchored ORIGINAL_LATE" if i == 90 else f"Segment {i} neutral prose")
        + " x" * 130
        for i in range(120)
    )
    a = h.ready(files, text=text, filename="A.md")
    b = h.ready(files, text="OtherNeedle permitted OTHER_B marker.", filename="B.md")
    seen = []
    stages = []

    def provider(request):
        body = json.loads(request.content)
        messages = body["messages"]
        if "rewrite keywords" in messages[0]["content"]:
            stages.append("expansion")
            return full.response(
                '{"queries":["OtherNeedle"]}' if expansion == "available" else '{"queries":false}'
            )
        stages.append("answer")
        wire = request.content.decode()
        data = json.loads(messages[-1]["content"])
        assert len(request.content) <= 10000
        assert "ORIGINAL_LATE" in wire
        assert ("OTHER_B" in wire) == (expansion == "available")
        state = next(
            s for s in files[3].states.values() if getattr(s, "answer_source_catalog", None)
        )
        with files[1].kb.connection(h.OWNER) as db:
            located = {
                source: db.execute(
                    "SELECT file_id,text FROM local_file_locations_read WHERE node_id=?",
                    (citation["resourceId"],),
                ).fetchone()
                for source, citation in state.answer_source_catalog.items()
                if citation.get("resourceId")
            }
        eligible = [
            source
            for source, row in located.items()
            if row and row["file_id"] == a["fileId"] and "ORIGINAL_LATE" in row["text"]
        ]
        assert eligible
        assert any(row and row["file_id"] == b["fileId"] for row in located.values()) == (
            expansion == "available"
        )
        seen.append(data)
        return full.response(
            full.markdown_fixture(
                dict(paragraphs=[dict(text="Offline original evidence.", sources=[eligible[0]])])
            )
        )

    client = full.model(files, provider, max_request_bytes=10000)
    try:
        events, status, messages = full.ask(files, [a], "originalterm")
        assert status["state"] == "completed", events.text
        assert stages == ["expansion", "answer"]
        assert len(seen) == 1
        assert messages[0]["answerFormat"] == "markdown-citations-v1"
        assert messages[0]["paragraphs"][0]["citations"][0]["fileId"] == a["fileId"]
    finally:
        files[0].portal.call(client.aclose)


def test_compact_retrieved_identity_and_final_catalog_have_the_same_wire_cost(runtime):
    from research_workbench.agent_runtime.answer_context import catalogued_evidence

    activate(runtime, [document(count=1, size=1)])
    hit = dict(
        resourceId="PRIVATE_B_NODE",
        fileId="PRIVATE_B_FILE",
        parseVersion="v3",
        locationId="PRIVATE_B_LOCATION",
        filename="B.pdf",
        text="Exact retrieved B original.",
        location=dict(kind="pdf", page=7, bbox=[1, 2, 3, 4], charStart=20, charEnd=40),
        representation="ocr",
        aiReviewed=False,
    )
    raw = dict(hits=[hit, dict(hit)])
    candidates = [dict(resourceId=hit["resourceId"])]
    runtime.service.validate_citations.side_effect = lambda state, citations, **kw: [
        (
            dict(
                c,
                **{
                    k: hit[k]
                    for k in (
                        "fileId",
                        "parseVersion",
                        "locationId",
                        "location",
                        "representation",
                        "aiReviewed",
                    )
                },
            ),
            (),
        )
        for c in citations
    ]
    preview = catalogued_evidence(runtime.service, runtime.state, raw, candidates, provisional=True)
    final = catalogued_evidence(runtime.service, runtime.state, raw, candidates)
    assert preview == final
    numbered, descriptions, registry = final
    assert len(numbered["hits"]) == 1
    assert numbered["hits"][0]["text"] == hit["text"]
    assert numbered["hits"][0]["position"] == [7]
    assert registry["S1"] == candidates[0]
    wire = json.dumps(dict(evidence=numbered, sourceCatalog=descriptions))
    assert "PRIVATE_" not in wire and "bbox" not in wire and "charStart" not in wire
    assert hit["location"]["bbox"] == [1, 2, 3, 4]


@pytest.mark.parametrize("mode", ["legacy", "unified"])
def test_authorized_b_is_not_hidden_by_many_matching_a_leaves(files, monkeypatch, mode):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    from research_workbench.agent_runtime import answer_policy

    async def classify(context, query):
        return AnswerPolicy(GROUNDED)

    monkeypatch.setattr(answer_policy, "classify", classify)
    a = h.ready(
        files,
        text="\n\n".join((("sharedkey " * 20) + f" A_LEAF_{i}") for i in range(100)),
        filename="A.md",
    )
    b = h.ready(files, text="sharedkey B_PARTICIPATES " + ("unrelated " * 500), filename="B.md")
    seen = []

    def provider(request):
        data = json.loads(json.loads(request.content)["messages"][-1]["content"])
        seen.append(request.content.decode())
        state = next(
            s for s in files[3].states.values() if getattr(s, "answer_source_catalog", None)
        )
        with files[1].kb.connection(h.OWNER) as db:
            supplied_files = {
                row[0]
                for citation in state.answer_source_catalog.values()
                for row in db.execute(
                    "SELECT file_id FROM local_file_locations_read WHERE node_id=?",
                    (citation.get("resourceId"),),
                )
            }
        assert b["fileId"] in supplied_files
        return full.response(
            full.markdown_fixture(
                dict(
                    paragraphs=[dict(text="Offline A citation.", sources=[full.first_source(data)])]
                )
            )
        )

    client = full.model(files, provider)
    try:
        events, status, _ = full.ask(files, [a], "sharedkey")
        assert status["state"] == "completed", events.text
        assert len(seen) == 1
        assert "B_PARTICIPATES" in seen[0]
    finally:
        files[0].portal.call(client.aclose)
