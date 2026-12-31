"""No-model deterministic answers for report tools: readable, bounded and free of internal IDs."""

from types import SimpleNamespace

import pytest
from test_phase2b_fault_matrix_e2e import templates, worlds  # noqa: F401

from research_workbench.agent_runtime.answer_llm import deterministic_answer

REPORT_A = "8b2f4c6e-6a1f-4a4e-9f0a-1234567890ab"
REPORT_B = "2f38b98f-f5fb-4740-9482-1f074b8f639e"
NODE_A = "3c9a1f2e-0d4b-4a77-8a55-abcdef012345"
NODE_B = "5ee17305-5e3a-6039-2fc1-148b19f8f8a0"
EVIDENCE = "dcaab58c-f048-4dba-8daf-66e9d49bc267"
MARKER = f"[材料:{EVIDENCE} p.3]"
POINTER = "/sections/0/body"


def answer(data, tool, *, citations=(), source_refs=()):
    evidence = SimpleNamespace(
        data=data, citations=tuple(citations), source_refs=tuple(source_refs)
    )
    return deterministic_answer(evidence, tool)


def assert_no_internal_ids(text):
    for leaked in (REPORT_A, REPORT_B, NODE_A, NODE_B, EVIDENCE, "kb:", "[材料:", POINTER):
        assert leaked not in text


def test_report_section_reader_returns_section_text_without_model():
    result = answer(
        {
            "sections": [
                {
                    "resourceId": NODE_A,
                    "text": f"报告正文内容一 {MARKER}",
                    "retentionClass": "source_excerpt",
                    "sourceArchived": False,
                },
                {
                    "resourceId": NODE_B,
                    "text": "报告正文内容二",
                    "retentionClass": "source_excerpt",
                    "sourceArchived": False,
                },
            ],
            "sourceArchived": False,
            "returnedSections": 2,
            "totalSections": 2,
            "truncated": False,
        },
        "report_section_reader",
        citations=({"resourceId": NODE_A},),
    )
    text = result["text"]
    assert "未调用回答模型" in text
    assert "报告正文内容一" in text and "报告正文内容二" in text
    assert "No matching evidence" not in text
    assert_no_internal_ids(text)
    assert result["answerKind"] == "retrieval_only"
    assert result["citations"] == [{"resourceId": NODE_A}]


def test_report_section_reader_reports_archive_and_truncation_truthfully():
    result = answer(
        {
            "sections": [
                {
                    "resourceId": NODE_A,
                    "text": "已归档摘要内容",
                    "retentionClass": "user_summary",
                    "sourceArchived": True,
                }
            ],
            "sourceArchived": True,
            "returnedSections": 1,
            "totalSections": 3,
            "truncated": True,
            "omittedSections": 2,
            "nextOffset": 1,
        },
        "report_section_reader",
    )
    text = result["text"]
    assert "已归档摘要内容" in text
    assert "归档" in text
    assert "下一页" in text or "继续" in text
    assert "No matching evidence" not in text
    assert result["answerKind"] == "retrieval_only"


def test_report_section_reader_empty_page_does_not_claim_no_evidence():
    result = answer({}, "report_section_reader")
    text = result["text"]
    assert "No matching evidence" not in text
    assert "未调用回答模型" in text


def test_decompose_report_outputs_readable_summary_without_internal_markers():
    result = answer(
        {
            "reportId": REPORT_A,
            "title": "精读报告",
            "sections": [
                {
                    "nodeId": NODE_A,
                    "level": 2,
                    "kind": "section",
                    "title": "核心发现",
                    "jsonPointer": "/sections/0",
                    "excerpt": f"相同负载下吞吐提升 3.7× {MARKER}。",
                    "reportId": REPORT_A,
                }
            ],
            "returnedSections": 1,
            "totalSections": 1,
            "truncated": False,
            "nextOffset": None,
            "hasMore": False,
        },
        "decompose_report",
        citations=({"resourceId": NODE_A},),
    )
    text = result["text"]
    assert "未调用回答模型" in text
    assert "精读报告" in text and "核心发现" in text and "吞吐提升 3.7×" in text
    assert "材料" in text and "p.3" in text
    assert_no_internal_ids(text)
    assert result["answerKind"] == "retrieval_only"
    assert result["citations"] == [{"resourceId": NODE_A}]


def test_decompose_report_sanitizes_uuid_titles_and_json_metadata():
    result = answer(
        {
            "reportId": REPORT_A,
            "title": REPORT_A,
            "sections": [
                {
                    "nodeId": NODE_A,
                    "level": 3,
                    "kind": "source_atom",
                    "title": REPORT_A,
                    "jsonPointer": POINTER,
                    "excerpt": f"Report evidence. {MARKER}",
                    "reportId": REPORT_A,
                }
            ],
            "returnedSections": 1,
            "totalSections": 1,
            "truncated": False,
            "nextOffset": None,
        },
        "decompose_report",
    )
    text = result["text"]
    assert "Report evidence." in text
    assert "未命名" in text
    assert_no_internal_ids(text)
    assert result["answerKind"] == "retrieval_only"


def test_compare_reports_keeps_report_names_sections_and_themes():
    result = answer(
        {
            "comparisons": [
                {
                    "nodeId": NODE_A,
                    "level": 2,
                    "kind": "section",
                    "title": "核心发现",
                    "jsonPointer": POINTER,
                    "excerpt": f"报告 A 结论 {MARKER}",
                    "reportId": REPORT_A,
                },
                {
                    "nodeId": NODE_B,
                    "level": 2,
                    "kind": "section",
                    "title": "核心发现",
                    "jsonPointer": POINTER,
                    "excerpt": "报告 B 结论",
                    "reportId": REPORT_B,
                },
            ],
            "reports": [
                {"reportId": REPORT_A, "title": "精读报告 A", "reportVersion": "v1"},
                {"reportId": REPORT_B, "title": REPORT_B, "reportVersion": "v2"},
            ],
            "sharedThemes": ["核心发现"],
            "uniqueThemes": [
                {"reportId": REPORT_A, "themes": ["A 特有"]},
                {"reportId": REPORT_B, "themes": [REPORT_B]},
            ],
            "focus": "",
            "returnedSections": 2,
            "totalSections": 2,
            "truncated": False,
            "nextOffset": None,
            "hasMore": False,
        },
        "compare_reports",
        citations=({"resourceId": NODE_A},),
    )
    text = result["text"]
    assert "未调用回答模型" in text
    assert "精读报告 A" in text and "核心发现" in text
    assert "报告 A 结论" in text and "报告 B 结论" in text
    assert "A 特有" in text
    assert "共同主题" in text or "共享" in text
    assert_no_internal_ids(text)
    assert result["answerKind"] == "retrieval_only"
    assert result["citations"] == [{"resourceId": NODE_A}]


@pytest.mark.parametrize(
    "tool,data_key",
    [
        ("decompose_report", "sections"),
        ("compare_reports", "comparisons"),
        ("report_section_reader", "sections"),
    ],
)
def test_report_tools_keep_citation_sources_and_never_emit_raw_payloads(tool, data_key):
    item = {
        "nodeId": NODE_A,
        "resourceId": NODE_A,
        "reportId": REPORT_A,
        "title": "章节",
        "jsonPointer": POINTER,
        "excerpt": f"条目内容 {MARKER}",
        "text": f"条目内容 {MARKER}",
    }
    data = {
        data_key: [item],
        "reportId": REPORT_A,
        "title": "报告",
        "reports": [{"reportId": REPORT_A, "title": "报告"}],
        "truncated": False,
        "hasMore": False,
    }
    result = answer(data, tool, citations=({"resourceId": NODE_A},), source_refs=(REPORT_A,))
    assert "条目内容" in result["text"]
    assert_no_internal_ids(result["text"])
    assert '"' not in result["text"]
    assert result["answerKind"] == "retrieval_only"
    assert result["citations"] == [{"resourceId": NODE_A}]


def _assistant(env, turn):
    history = env.request("GET", "/api/agent/sessions/" + env.session).json()
    return next(
        message
        for message in history["messages"]
        if message["turnId"] == turn["turnId"] and message["role"] == "assistant"
    )


def test_report_tools_without_answer_model_keep_sources_and_hide_raw_ids(worlds):  # noqa: F811
    import test_phase2b_fault_matrix_e2e as matrix

    world = worlds()
    marker = f"[材料:{EVIDENCE} p.3]"
    identities = []
    for index in range(2):
        document = matrix.report_data(
            sections=[dict(title=f"Method {index}", body=f"Report evidence {index}. {marker}")]
        )
        identity = world.publish(report=document).job["id"]
        assert world.outbox.run_once()["acked"] == 1
        identities.append(identity)

    with world.kb.connection(matrix.OWNER) as db:
        source_key = db.execute(
            "SELECT source_key FROM kb_sources WHERE source_type='report' AND source_id=?",
            (identities[0],),
        ).fetchone()["source_key"]

    cases = [
        ("decompose_report", dict(reportId=identities[0])),
        ("compare_reports", dict(reportIds=identities)),
        (
            "report_section_reader",
            dict(resourceId=source_key),
        ),
    ]
    for tool, arguments in cases:
        turn, _ = world.run_turn("Explain these reports", tool=tool, arguments=arguments)
        message = _assistant(world, turn)
        body = message.get("body") or ""
        assert "No matching evidence" not in body
        assert "未调用回答模型" in body
        for leaked in (*identities, EVIDENCE, "kb:", "[材料:", POINTER):
            assert leaked not in body
        assert "Report evidence" in body
        assert message.get("answerKind") == "retrieval_only"
        assert message["sourceRefs"]
