"""Offline ordinary-answer protocol through the real HTTP/SSE, stores and ledger."""

import json

import pytest
import test_fulltext_paragraph_answers as full
import test_local_files as local

from research_workbench.agent_runtime.answer_context import answer_system
from research_workbench.agent_runtime.answer_markdown import (
    ANSWER_FORMAT,
    NO_SOURCE_NOTICE,
    MarkdownDecoder,
)
from research_workbench.agent_runtime.answer_policy import GENERAL, GROUNDED, HYBRID, AnswerPolicy

env, files, no_network = local.env, local.files, local.no_network


def frames(content):
    result = []
    for frame in content.decode().split("\n\n"):
        event = next((line[7:] for line in frame.splitlines() if line.startswith("event: ")), None)
        data = next((line[6:] for line in frame.splitlines() if line.startswith("data: ")), None)
        if event and data:
            result.append(dict(json.loads(data), event=event))
    return result


@pytest.fixture(params=["legacy", "unified"])
def mode(monkeypatch, request):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", request.param)
    return request.param


@pytest.mark.parametrize("kind", [GENERAL, GROUNDED, HYBRID])
def test_actual_ordinary_prompt_has_only_markdown_body_protocol(kind):
    prompt = answer_system(AnswerPolicy(kind))
    assert "{{cite:S156}}" in prompt
    assert "Return one JSON object" not in prompt
    assert "Each paragraph has zero or more" not in prompt
    assert "sources 固定" not in prompt
    assert "事实段必须" not in prompt
    assert "sources 附上" not in prompt
    # Other entrances keep their existing structured protocol.
    assert "Return one JSON object" in answer_system()


@pytest.mark.parametrize("size", [1, 2, 3, 7, 12, 128])
def test_transport_checks_complete_blocks_before_releasing_split_references(size):
    raw = "# 标题 😀\n\nA {{cite:S156}}{{cite:S2}} and {{cite:S156}}\n\nUNSUPPORTED {{cite:missing}}\n\n`{{cite:S999}}` [S156] $x$\n"
    decoder = MarkdownDecoder(
        {"S156": {"resourceId": "a"}, "S2": {"resourceId": "b"}}, gap="来源缺口"
    )
    chunks, shown = [], ""
    for i in range(0, len(raw), size):
        for item in decoder.feed(raw[i : i + size]):
            chunks.append(item)
            shown += item["text"]
            assert "UNSUPPORTED" not in shown and "missing" not in shown
    chunks += decoder.feed("", final=True)
    expected = raw.replace("UNSUPPORTED {{cite:missing}}", "来源缺口")
    assert "".join(x["text"] for x in chunks) == expected
    assert [c["citationSourceId"] for x in chunks for c in x["citations"]] == ["S156", "S2"]


@pytest.mark.parametrize("size", [1, 2, 7, 128])
@pytest.mark.parametrize("reference", ["{{cite:S999}}", "[S999]"])
def test_unknown_source_block_never_leaks_even_before_its_marker_arrives(size, reference):
    raw = "Supported {{cite:S1}}\n\nUNSUPPORTED_RESULT " + reference + "\n\nNext {{cite:S1}}"
    decoder = MarkdownDecoder({"S1": {"resourceId": "a"}})
    chunks = []
    for index in range(0, len(raw), size):
        chunks += decoder.feed(raw[index : index + size])
        assert "UNSUPPORTED_RESULT" not in "".join(c["text"] for c in chunks)
    chunks += decoder.feed("", final=True)
    body = "".join(c["text"] for c in chunks)
    assert reference not in body and "UNSUPPORTED_RESULT" not in body
    assert body.count("尚无法核实") == 1
    assert "Supported" in body and "Next" in body
    assert [c["citationSourceId"] for item in chunks for c in item["citations"]] == ["S1"]


@pytest.mark.parametrize(
    "protected",
    [
        "`[S999] {{cite:S999}}`",
        "`` [S999] {{cite:S999}} ``",
        "```md\n[S999] {{cite:S999}}\n```",
        "    [S999] {{cite:S999}}",
        "- item\n\n  ```md\n  [S999] {{cite:S999}}\n  ```",
        "> ```md\n> [S999] {{cite:S999}}\n> ```",
        "$x_[S999] + {{cite:S999}}$",
        "$$x_[S999] + {{cite:S999}}$$",
        "\\(x_[S999] + {{cite:S999}}\\)",
        "\\[x_[S999] + {{cite:S999}}\\]",
        "$$\n\n[S999] {{cite:S999}}\n\n$$",
        "[S999](https://example.org/paper)",
        "[{{cite:S999}}](https://example.org/paper)",
        "[S999][ref]\n\n[ref]: https://example.org/paper",
        "[{{cite:S999}}][ref]\n\n[ref]: https://example.org/paper",
        "![{{cite:S999}}](https://example.org/a.png)",
        "\\[S999] \\{{cite:S999}}",
        "&#91;S999] &#123;&#123;cite:S999}}",
    ],
)
@pytest.mark.parametrize("size", [1, 7, 128])
def test_code_math_links_and_escaped_examples_keep_exact_original_bytes(protected, size):
    raw = protected + "\n\nValid {{cite:S1}}"
    decoder = MarkdownDecoder({"S1": {"resourceId": "a"}})
    chunks = []
    for index in range(0, len(raw), size):
        chunks += decoder.feed(raw[index : index + size])
    chunks += decoder.feed("", final=True)
    assert "".join(c["text"] for c in chunks) == raw
    assert [c["citationSourceId"] for item in chunks for c in item["citations"]] == ["S1"]


def test_missing_active_sources_adds_one_explicit_gap_without_semantic_guesses():
    decoder = MarkdownDecoder({}, require_sources=True, gap="尚无法核实：来源暂不可用。")
    chunks = decoder.feed("通用建议：复核同一输入。") + decoder.feed("", final=True)
    assert (
        "".join(c["text"] for c in chunks)
        == "通用建议：复核同一输入。\n\n尚无法核实：来源暂不可用。"
    )


@pytest.mark.parametrize("tail", ["{", "{{", "{{ci", "{{cite:S156", "{{cite:S156}"])
def test_incomplete_final_text_is_literal(tail):
    decoder = MarkdownDecoder({})
    chunks = decoder.feed("prefix " + tail) + decoder.feed("", final=True)
    assert "".join(x["text"] for x in chunks) == "prefix " + tail


@pytest.mark.parametrize(
    "raw",
    [
        "普通文本，不带引用。\n下一行。",
        "# Markdown 标题\n\n| 条件 | 结果 |\n|---|---|\n| A | 36 K |\n\n**正常正文**与 $x^2$。",
        '```json\n{"paragraphs":[{"text":"历史 JSON 示例","sources":["S1"]}]}\n```',
    ],
)
def test_plain_markdown_and_json_examples_are_delivered_exactly(files, mode, raw):
    selected = local.ready(files, text="AUTHORIZED TEXT")
    requests = []

    def provider(request):
        payload = json.loads(request.content)
        requests.append(payload)
        assert "response_format" not in payload
        return full.response(raw)

    full.model(files, provider)
    events, status, messages = full.ask(files, [selected])
    assert status["state"] == "completed", (status, events.text)
    assert len(requests) == 1
    expected = raw + "\n\n" + NO_SOURCE_NOTICE
    assert messages[0]["body"] == expected
    assert messages[0]["answerFormat"] == ANSWER_FORMAT
    assert messages[0]["citations"] == []
    assert (
        "".join(
            x["payload"]["text"] for x in frames(events.content) if x["event"] == "message.delta"
        )
        == expected
    )
    again = files[0].get("/api/agent/sessions/" + files[4]).json()["messages"]
    restored = next(row for row in again if row["messageId"] == messages[0]["messageId"])
    assert restored["body"] == expected and restored["answerFormat"] == ANSWER_FORMAT


def test_real_stream_binding_precedes_body_and_is_answer_local(files, mode):
    selected = local.ready(files, text="FIRST ORIGINAL\n\nSECOND ORIGINAL")
    captured = []

    def provider(request):
        payload = json.loads(request.content)
        data = json.loads(payload["messages"][-1]["content"])
        captured.append(data)
        segments = data["evidence"]["selectedFiles"][0]["segments"]
        a, b = segments[0][0], segments[1][0]
        return full.response(f"First {{{{cite:{b}}}}}{{{{cite:{a}}}}}, again {{{{cite:{b}}}}}.")

    full.model(files, provider)
    response, status, messages = full.ask(files, [selected])
    assert status["state"] == "completed", (status, response.text)
    message = messages[0]
    citations = message["citations"]
    assert len(citations) == 2
    segments = captured[0]["evidence"]["selectedFiles"][0]["segments"]
    assert [c["citationSourceId"] for c in citations] == [segments[1][0], segments[0][0]]
    assert {c["fileId"] for c in citations} == {selected["fileId"]}
    events = frames(response.content)
    delta = next(
        i
        for i, x in enumerate(events)
        if x["event"] == "message.delta" and "{{cite:" in x["payload"]["text"]
    )
    assert any(x["event"] == "citation.attached" for x in events[:delta])
    assert all(
        x["payload"].get("answerFormat") == ANSWER_FORMAT
        for x in events
        if x["event"] == "message.delta"
    )
    detail = files[0].get("/api/agent/sessions/" + files[4]).json()
    restored = next(row for row in detail["messages"] if row["messageId"] == message["messageId"])
    assert restored["citations"] == citations
    assert restored["body"] == message["body"]
    # An independent second turn may reuse S1, but cannot change the first turn's mapping.
    other = local.ready(files, text="NEW ORIGINAL", filename="other.md")

    def second_provider(request):
        data = json.loads(json.loads(request.content)["messages"][-1]["content"])
        identity = data["evidence"]["selectedFiles"][0]["segments"][0][0]
        return full.response(f"New {{{{cite:{identity}}}}}")

    full.model(files, second_provider)
    _, second_status, second_messages = full.ask(files, [other])
    assert second_status["state"] == "completed"
    assert second_messages[0]["citations"][0]["fileId"] == other["fileId"]
    restored = files[0].get("/api/agent/sessions/" + files[4]).json()
    first = next(x for x in restored["messages"] if x["messageId"] == message["messageId"])
    assert first["body"] == message["body"] and first["citations"] == citations


@pytest.mark.parametrize("reference", ["{{cite:invented}}", "[S999]"])
def test_unknown_source_is_replaced_before_stream_storage_and_replay(files, mode, reference):
    selected = local.ready(files, text="ORIGINAL")

    def provider(request):
        data = json.loads(json.loads(request.content)["messages"][-1]["content"])
        identity = full.first_source(data)
        return full.response(
            f"Before {{{{cite:{identity}}}}}\n\nUNSUPPORTED {reference}\n\nAfter {{{{cite:{identity}}}}}"
        )

    full.model(files, provider)
    events, status, messages = full.ask(files, [selected])
    assert status["state"] == "completed"
    message = messages[0]
    assert message["body"].startswith("Before {{cite:") and "After {{cite:" in message["body"]
    assert message["body"].count("尚无法核实") == 1
    assert (
        len(message["citations"]) == 1 and message["citations"][0]["fileId"] == selected["fileId"]
    )
    replay = files[0].get(
        status["eventsUrl"]
        if "eventsUrl" in status
        else "/api/agent/turns/" + status["turnId"] + "/events"
    )
    detail = files[0].get("/api/agent/sessions/" + files[4]).json()
    restored = next(m for m in detail["messages"] if m["messageId"] == message["messageId"])
    assert restored["body"] == message["body"] and restored["citations"] == message["citations"]
    for body in (events.text, replay.text, json.dumps(restored)):
        assert "UNSUPPORTED" not in body and reference not in body


def test_truncated_markdown_keeps_checked_draft_without_publishing_bad_source(files, mode):
    import httpx

    selected = local.ready(files, text="ORIGINAL")

    def provider(request):
        data = json.loads(json.loads(request.content)["messages"][-1]["content"])
        identity = full.first_source(data)
        response = full.response(
            f"Checked {{{{cite:{identity}}}}}\n\nUNSUPPORTED [S999]\n\nLast partial"
        )
        return httpx.Response(
            200, headers=response.headers, content=response.content.replace(b'"stop"', b'"length"')
        )

    full.model(files, provider)
    events, status, messages = full.ask(files, [selected])
    assert status["state"] == "failed" and status["settlementState"] == "settled"
    assert "UNSUPPORTED" not in events.text and "[S999]" not in events.text
    assert "Checked" in events.text and "Last partial" in events.text
    assert len(messages) == 1
    assert messages[0]["body"].startswith("未完成草稿")
    assert "Checked" in messages[0]["body"] and "Last partial" in messages[0]["body"]
    assert "UNSUPPORTED" not in str(messages) and "[S999]" not in str(messages)


@pytest.mark.parametrize(
    "container",
    [
        "- VALID {{cite:S1}}\n- UNSUPPORTED [S999]",
        "> VALID {{cite:S1}}\n> UNSUPPORTED {{cite:S999}}",
        "| A | B |\n|---|---|\n| VALID {{cite:S1}} | UNSUPPORTED [S999] |",
    ],
)
def test_invalid_unit_is_atomic_and_other_units_keep_repeated_sources(container):
    raw = "First {{cite:S1}}\n\n" + container + "\n\nLast {{cite:S1}}"
    decoder = MarkdownDecoder({"S1": {"resourceId": "a"}})
    chunks = []
    for char in raw:
        chunks += decoder.feed(char)
        assert "UNSUPPORTED" not in "".join(x["text"] for x in chunks)
    chunks += decoder.feed("", final=True)
    body = "".join(x["text"] for x in chunks)
    assert "First {{cite:S1}}" in body and "Last {{cite:S1}}" in body
    assert "UNSUPPORTED" not in body
    assert ("VALID" in body) == container.startswith("-")
    assert body.count("尚无法核实") == 1
    assert [c["citationSourceId"] for x in chunks for c in x["citations"]] == ["S1"]


def test_dollar_in_code_does_not_hide_a_later_invalid_source():
    raw = "`price $`\n\nUNSUPPORTED {{cite:S999}}\n\nSupported {{cite:S1}}"
    decoder = MarkdownDecoder({"S1": {"resourceId": "a"}})
    chunks = decoder.feed(raw) + decoder.feed("", final=True)
    body = "".join(x["text"] for x in chunks)
    assert "`price $`" in body and "UNSUPPORTED" not in body and "Supported {{cite:S1}}" in body


def test_complete_first_block_streams_before_final_and_source_is_reused_across_blocks():
    decoder = MarkdownDecoder({"S1": {"resourceId": "a"}})
    first = decoder.feed("First {{cite:S1}}\n\nSecond")
    assert "".join(x["text"] for x in first) == "First {{cite:S1}}\n\n"
    assert [c["citationSourceId"] for x in first for c in x["citations"]] == ["S1"]
    second = decoder.feed(" {{cite:S1}}\n\nLast")
    assert "".join(x["text"] for x in second) == "Second {{cite:S1}}\n\n"
    assert not any(x["citations"] for x in second)
    final = decoder.feed("", final=True)
    assert "".join(x["text"] for x in final) == "Last"


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
def test_commonmark_line_offsets_preserve_original_whitespace(newline):
    raw = newline.join(["First {{cite:S1}}", "", "UNSUPPORTED [S999]", "", "Last {{cite:S1}}"])
    decoder = MarkdownDecoder({"S1": {"resourceId": "a"}})
    chunks = decoder.feed(raw) + decoder.feed("", final=True)
    body = "".join(x["text"] for x in chunks)
    assert "First {{cite:S1}}" + newline * 2 in body
    assert "Last {{cite:S1}}" in body and "UNSUPPORTED" not in body


def test_failed_draft_does_not_receive_a_completed_answer_missing_source_notice():
    decoder = MarkdownDecoder({}, require_sources=True, missing_notice=NO_SOURCE_NOTICE)
    chunks = decoder.feed("Interrupted partial") + decoder.feed("", final=True, draft=True)
    assert "".join(x["text"] for x in chunks) == "Interrupted partial"

    decoder = MarkdownDecoder({}, require_sources=True, missing_notice=NO_SOURCE_NOTICE)
    chunks = decoder.feed("UNSUPPORTED [S999]") + decoder.feed("", final=True, draft=True)
    body = "".join(x["text"] for x in chunks)
    assert "UNSUPPORTED" not in body and "[S999]" not in body
    assert body.count("尚无法核实") == 1 and NO_SOURCE_NOTICE not in body


@pytest.mark.parametrize("size", [1, 7, 128])
@pytest.mark.parametrize("draft", [False, True])
@pytest.mark.parametrize("table", [False, True])
def test_cited_rows_keep_their_binding_beside_missing_and_invalid_rows(size, draft, table):
    header = "|结果|条件|\r\n|---|---|\r\n" if table else ""

    def row(text):
        return ("|" + text + "|A|" if table else "1. " + text) + "\r\n"

    good = row("实测下降 {{cite:S1}}")
    bad = row("BAD [S999]") + row("BAD {{cite:S999}}")
    raw = header + good + row("论文提速 37%") + bad + row("节约 4 GiB [S1]") + good
    decoder = MarkdownDecoder({"S1": {}}, require_sources=True)
    chunks = []
    for start in range(0, len(raw), size):
        chunks.extend(decoder.feed(raw[start : start + size]))
    chunks.extend(decoder.feed("", final=True, draft=draft))
    body = "".join(c["text"] for c in chunks)
    assert body.startswith(header + good) and body.endswith(good)
    assert body.count("此项未附来源") == 2 and body.count("尚无法核实") == 2
    assert "BAD" not in body and "S999" not in body
    assert [c["citationSourceId"] for part in chunks for c in part["citations"]] == ["S1"]


@pytest.mark.parametrize(
    "raw",
    [
        "建议先固定基线。",
        "Check the baseline first.",
        "通用说明：论文实测提速 37%。",
        "论文声称节约 4 GiB。",
    ],
)
def test_missing_citation_notice_does_not_classify_content(raw):
    decoder = MarkdownDecoder({}, require_sources=True, missing_notice=NO_SOURCE_NOTICE)
    parts = decoder.feed(raw, final=True)
    assert "".join(p["text"] for p in parts) == raw + "\n\n" + NO_SOURCE_NOTICE


def test_missing_row_does_not_open_a_literal_code_fence():
    raw = "- A {{cite:S1}}\n- example\n\n  ```md\n  [S999]\n  ```\n- B {{cite:S2}}"
    parts = MarkdownDecoder({"S1": {}, "S2": {}}, require_sources=True).feed(raw, final=True)
    body = "".join(p["text"] for p in parts)
    assert "  ```md\n  [S999]\n  ```\n- B {{cite:S2}}" in body
    assert [c["citationSourceId"] for p in parts for c in p["citations"]] == ["S1", "S2"]
