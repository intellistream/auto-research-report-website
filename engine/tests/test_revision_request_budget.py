"""Synthetic evidence only: real producer + wallet + both deadline wrappers."""

import json
from copy import deepcopy
from time import monotonic

import httpx
import pytest
import test_site_budget as wallet_fixture
from editor_http import sse_response
from research_execution.site_budget import MAX_MODEL_REQUEST_BYTES, ModelRequestRejected
from sage_vllm_daily.agents.harness import Budget, LLMClient, ModelRequestError
from sage_vllm_daily.config import ModelConfig, ResearchStagePolicy
from sage_vllm_daily.topics.model_budget import CountedModel, ResearchContextOptions
from sage_vllm_daily.topics.query import _safe_model_metadata
from sage_vllm_daily.topics.query_plan import build_query_plan
from sage_vllm_daily.topics.research_synthesis import (
    EditorPacket,
    build_editor_packet,
    edit_research,
    report_references,
    synthesize_research,
)
from sage_vllm_daily.topics.verification import Deadline

budget_context = wallet_fixture.budget_context
transport = wallet_fixture.transport


def paid_response(body):
    return httpx.Response(
        200,
        json={
            "choices": [{"message": {"content": json.dumps(body)}, "finish_reason": "stop"}],
            "usage": {
                "prompt_tokens": 100,
                "completion_tokens": 100,
                "total_tokens": 200,
                "opencode": {"billing_source": "go", "list_cost": "0.00001"},
            },
        },
    )


@pytest.mark.parametrize("size", [128 * 1024, 192 * 1024])
def test_large_request_reserves_every_byte_and_keeps_original_payload(budget_context, size):
    seen = []

    def provider(request):
        seen.append(request.content)
        return paid_response({})

    adapter, callbacks = transport(provider, budget_context)
    payload = {
        "model": adapter.config.model,
        "stream": False,
        "max_tokens": 16384,
        "messages": [{"role": "user", "content": "证据" * (size // 6)}],
    }
    with httpx.Client(transport=adapter) as client:
        request = client.build_request(
            "POST", adapter.config.base_url + "/chat/completions", json=payload
        )
        encoded = request.content
        assert len(encoded) > 128 * 1024
        assert client.send(request).status_code == 200
    assert seen == [encoded]
    assert [action for action, _ in callbacks] == ["reserve", "sent", "settle"]
    assert callbacks[0][1]["tokens"] == len(encoded) + 1024 + 16384
    assert callbacks[0][1]["cost_nusd"] == callbacks[0][1]["tokens"] * 10000


@pytest.mark.parametrize("over", [0, 1])
def test_finite_request_boundary_rejects_before_any_reservation(budget_context, over):
    seen = []
    adapter, callbacks = transport(
        lambda request: (seen.append(request.content) or paid_response({})), budget_context
    )
    payload = {
        "model": adapter.config.model,
        "stream": False,
        "max_tokens": 16384,
        "messages": [{"role": "user", "content": ""}],
    }
    with httpx.Client(transport=adapter) as client:
        empty = client.build_request(
            "POST", adapter.config.base_url + "/chat/completions", json=payload
        )
        payload["messages"][0]["content"] = "x" * (
            MAX_MODEL_REQUEST_BYTES - len(empty.content) + over
        )
        request = client.build_request("POST", empty.url, json=payload)
        assert len(request.content) == MAX_MODEL_REQUEST_BYTES + over
        if over:
            with pytest.raises(ModelRequestRejected) as caught:
                client.send(request)
            assert caught.value.delivery_state == {
                "stage": "not_sent",
                "usage": "none",
                "retry_safe": False,
            }
        else:
            assert client.send(request).status_code == 200
    assert len(seen) == (0 if over else 1)
    assert [action for action, _ in callbacks] == ([] if over else ["reserve", "sent", "settle"])
    assert budget_context[0].pending() == []


@pytest.mark.parametrize(
    "change",
    [
        {"stream": True},
        {"max_tokens": 0},
        {"max_tokens": 16385},
        {"max_tokens": True},
        {"model": "unreviewed"},
        {"messages": [{"role": "user", "content": [{"image_url": "untrusted"}]}]},
    ],
)
def test_request_bounds_still_reject_before_callback_or_upstream(budget_context, change):
    adapter, callbacks = transport(lambda _: pytest.fail("must not send"), budget_context)
    with httpx.Client(transport=adapter) as client, pytest.raises(ModelRequestRejected):
        client.post(
            adapter.config.base_url + "/chat/completions",
            json={
                "model": adapter.config.model,
                "stream": False,
                "max_tokens": 16384,
                "messages": [{"role": "user", "content": "fixture"}],
                **change,
            },
        )
    assert callbacks == [] and budget_context[0].pending() == []


@pytest.mark.parametrize("stage", ["topic-research-revision", "topic-research-local-repair"])
def test_actual_wallet_rejection_has_unsent_receipt(budget_context, stage):
    adapter, callbacks = transport(lambda _: pytest.fail("must not send"), budget_context)
    with LLMClient(
        ModelConfig.for_report("opencode-go"), api_key="offline-fixture", transport=adapter
    ) as client:
        model = CountedModel(client, Deadline(30))
        with pytest.raises(ModelRequestError) as caught:
            model.complete(
                "research", [{"role": "user", "content": "x" * (1024 * 1024)}], Budget(stage)
            )
        record = client.trace.records[-1]
        assert caught.value.delivery_state == {
            "stage": "not_sent",
            "usage": "none",
            "retry_safe": False,
        }
        assert record["status"] == "request_rejected" and record["tokens"] == 0
        assert not record.get("usage_unknown")
        assert (
            _safe_model_metadata(record)["errorContext"]["exception_type"] == "ModelRequestRejected"
        )
        assert len(model.attempts) == 1
    assert callbacks == [] and budget_context[0].pending() == []


def document():
    plan = build_query_plan("KV cache").model_dump()
    text = "KV cache retains the decode state. No paired benchmark is supplied."
    paper = {"id": "p", "summary": text, "url": "https://arxiv.org/abs/2403.02310"}
    reading = {
        "sourceId": "p",
        "readDepth": "abstract_only",
        "relevance": "direct",
        "readStatus": "read",
        "limitations": ["仅限摘要，未复现。"],
        "excerpts": [{"field": "summary", "start": 0, "end": len(text), "text": text}],
    }
    body = {
        "abstract": "缓存保留生成状态；现有摘要不足以判定性能收益。",
        "abstractSourceIds": ["p"],
        "researchQuestions": [q["text"] for q in plan["questions"]],
        "sections": [
            {
                "title": "机制和边界",
                "paragraphs": ["缓存保留生成状态，缺少配对基准。"],
                "sourceIds": ["p"],
            },
            {
                "title": "验证计划",
                "paragraphs": [
                    "待执行验证计划：固定模型和并发，对照缓存设置，记录时延；若输出不同则否定兼容性。"
                ],
                "sourceIds": ["p"],
            },
        ],
        "taxonomy": [],
        "gaps": [],
    }
    return plan, paper, reading, body


@pytest.mark.parametrize("mode", ["unchanged", "corrected", "incomplete_stream"])
def test_draft_editor_preserves_large_exact_packet_and_meters_every_frame(budget_context, mode):
    plan, paper, reading, body = document()
    body.update(
        title="KV cache evidence boundary",
        limitations=["No paired benchmark."],
        gaps=[
            {
                "title": "Validation",
                "observation": "No paired benchmark.",
                "question": "Does latency change?",
                "validation": "待执行验证计划：固定模型与负载，对照开关，测量延迟；无差异则否定收益。",
                "sourceIds": ["p"],
            }
        ],
        comparisonTables=[
            {
                "title": "Boundary",
                "rows": [
                    {
                        "method": "KV cache",
                        "mechanism": "Retains decode state.",
                        "implementation": "Author description.",
                        "platform": "Unknown",
                        "evidenceLevel": "abstract_only",
                        "sourceIds": ["p"],
                    }
                ],
            }
        ],
    )
    packet = build_editor_packet("KV cache", plan, [reading], [paper], [], {})
    # Host-only synthetic public context proves the adapter preserves frames
    # exceeding its former 128 KiB ceiling, rather than clipping them.
    data = packet.data()
    data["syntheticContext"] = "Public fixture context. " * 5600
    packet = EditorPacket(json.dumps(data, ensure_ascii=False))
    seen, wires = [], []

    def provider(request):
        wires.append(request.content)
        wire = json.loads(request.content)
        import html

        text = html.unescape(wire["messages"][1]["content"])
        value = json.JSONDecoder().raw_decode(text[text.index("{") :])[0]
        seen.append(value)
        assert value["evidencePacket"] == packet.serialized
        assert wire["stream"] is True and wire["stream_options"] == {"include_usage": True}
        assert not wire.get("tools")
        if "draft" not in value:
            result = deepcopy(body)
        else:
            result = deepcopy(value["draft"])
            if mode == "corrected":
                result["abstract"] = (
                    "The editor retained the mechanism and clarified the missing benchmark."
                )
            assessment = {
                "verdict": "supported",
                "reason": "Exact evidence scope.",
                "sourceIds": ["p"],
                "sectionIndexes": [0],
            }
            result = {
                "report": result,
                "editorReview": {
                    "approved": True,
                    "questionAssessments": [
                        {**assessment, "questionId": q["id"]} for q in plan["questions"]
                    ],
                    "requirementAssessments": [
                        {**assessment, "requirementId": key} for key in plan["requestedOutputs"]
                    ],
                    "issues": [],
                    "corrections": [],
                    "openQuestions": [],
                },
            }
        return sse_response(
            paid_response(result), complete=not (mode == "incomplete_stream" and "draft" in value)
        )

    adapter, callbacks = transport(provider, budget_context)
    adapter.allowed_models = frozenset({"deepseek-v4.1-flash", "kimi-k3.1-pro"})
    adapter.deadline = monotonic() + 30
    with LLMClient(
        ModelConfig.for_report("opencode-go"),
        api_key="offline-fixture",
        transport=adapter,
        research_stage_policy=ResearchStagePolicy(),
    ) as client:
        deadline = Deadline(1800)
        model = CountedModel(client, deadline)
        context = ResearchContextOptions(context_window_tokens=224000)
        draft = synthesize_research(packet, model, deadline, context_options=context)
        assert draft.model_dump() == body and report_references(draft, packet)
        if mode == "incomplete_stream":
            from sage_vllm_daily.agents.harness import HarnessError

            with pytest.raises(HarnessError):
                edit_research(packet, draft, model, deadline, context_options=context)
        else:
            final = edit_research(packet, draft, model, deadline, context_options=context)
            assert final.editorReview.approved is True
            assert final.report.sections == draft.sections
            assert (final.report.abstract != draft.abstract) is (mode == "corrected")
        assert draft.model_dump() == body
        assert len(model.attempts) == 2
        assert [r["stage"] for r in model.attempts] == [
            "topic-research-synthesis",
            "topic-research-review",
        ]
    assert len(seen) == 2 and seen[1]["draft"] == body
    assert all(len(wire) > 128 * 1024 for wire in wires)
    reserves = [value for action, value in callbacks if action == "reserve"]
    assert [r["tokens"] for r in reserves] == [
        len(w) + 1024 + json.loads(w)["max_tokens"] for w in wires
    ]
    assert len({r["identity"] for r in reserves}) == 2
    assert [action for action, _ in callbacks] == [
        "reserve",
        "sent",
        "settle",
        "reserve",
        "sent",
    ] + ([] if mode == "incomplete_stream" else ["settle"])
    assert bool(budget_context[0].pending()) is False
    if mode == "incomplete_stream":
        with budget_context[0].store.connection() as db:
            assert budget_context[0]._read(db, reserves[-1]["identity"])["phase"] == "sent_unknown"
