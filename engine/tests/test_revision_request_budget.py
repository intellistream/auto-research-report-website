"""Synthetic evidence only: real producer + wallet + both deadline wrappers."""

import json
from copy import deepcopy
from time import monotonic

import httpx
import pytest
import test_site_budget as wallet_fixture
from research_execution.site_budget import MAX_MODEL_REQUEST_BYTES, ModelRequestRejected
from sage_vllm_daily.agents import harness
from sage_vllm_daily.agents.harness import Budget, HarnessError, LLMClient
from sage_vllm_daily.config import ModelConfig, ResearchStagePolicy
from sage_vllm_daily.topics.model_budget import CountedModel
from sage_vllm_daily.topics.query import _safe_model_metadata
from sage_vllm_daily.topics.query_plan import build_query_plan
from sage_vllm_daily.topics.research_synthesis import (
    review_research,
    synthesize_research,
    validate_research_bindings,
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
        with pytest.raises(HarnessError) as caught:
            model.complete(
                "research", [{"role": "user", "content": "x" * (1024 * 1024)}], Budget(stage)
            )
        record = client.trace.records[-1]
        if hasattr(harness, "ModelRequestError"):
            assert caught.value.delivery_state["usage"] == "none"
            assert record["status"] == "request_rejected" and record["tokens"] == 0
            assert not record.get("usage_unknown")
            assert (
                _safe_model_metadata(record)["errorContext"]["exception_type"]
                == "ModelRequestRejected"
            )
        else:
            # P2.9 predates local admission receipts. Its lock is upgraded in a
            # separate producer release; meanwhile it must never resend this.
            assert record["status"] == "transport_error" and record["usage_unknown"] is True
            assert record["tokens"] is None
        assert len(model.attempts) == 1
    assert callbacks == [] and budget_context[0].pending() == []


def document():
    plan = build_query_plan("KV cache").model_dump()
    text = "KV cache retains the decode state. No paired benchmark is supplied."
    paper = {"id": "p", "summary": text}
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


@pytest.mark.parametrize("mode", ["revision", "local_repair", "local_repair_failure"])
def test_synthesis_review_revision_closes_with_large_context(budget_context, mode):
    plan, paper, reading, clean = document()
    calls, sizes = [], []
    # Existing PR review receipts are context, never extra source evidence.
    # Their size is deliberately large but bounded and contains no private text.
    analysis = {"prReview": {"notice": "Synthetic context. " * 6200}}
    for section in clean["sections"]:
        section["paragraphs"][0] += (
            "现有摘录仅说明缓存保留生成状态，尚无配对基准，适用条件需要独立验证。" * 40
        )

    def provider(request):
        sizes.append(len(request.content))
        payload = json.loads(request.content)
        system = payload["messages"][0]["content"]
        if "本次只修复 bindingWarnings" in system:
            calls.append("local_repair")
            if mode == "local_repair_failure":
                raise httpx.ReadTimeout("offline local patch failure", request=request)
            return paid_response({"repairs": [{"path": "abstract", "text": clean["abstract"]}]})
        if "独立研究审阅" in system:
            calls.append("review")
            approved = calls.count("review") == 2
            assessment = {
                "verdict": "supported",
                "reason": "证据范围内。",
                "sourceIds": ["p"],
                "sectionIndexes": [0],
            }
            return paid_response(
                {
                    "approved": approved,
                    "questionAssessments": [{**assessment, "questionId": "q1"}],
                    "requirementAssessments": [
                        {**assessment, "requirementId": key} for key in plan["requestedOutputs"]
                    ],
                    "issues": []
                    if approved
                    else [
                        {
                            "kind": "scope_mismatch",
                            "claim": "适用条件",
                            "reason": "进一步收窄。",
                            "sourceIds": ["p"],
                        }
                    ],
                }
            )
        calls.append("revision" if "revision" in calls or "review" in calls else "synthesis")
        result = deepcopy(clean)
        if calls[-1] == "synthesis" and mode != "revision":
            result["abstract"] += "实测吞吐提升 999%。"
        return paid_response(result)

    adapter, callbacks = transport(provider, budget_context)
    adapter.allowed_models = frozenset({"deepseek-v4.1-flash", "kimi-k3.1-pro"})
    adapter.deadline = monotonic() + 30
    with LLMClient(
        ModelConfig.for_report("opencode-go"),
        api_key="offline-fixture",
        transport=adapter,
        research_stage_policy=ResearchStagePolicy(),
    ) as client:
        deadline = Deadline(30)
        counted = CountedModel(client, deadline)
        draft = synthesize_research(plan, [reading], [paper], [], analysis, counted, deadline)
        assert "999" not in draft["abstract"]
        assert draft["sections"] == clean["sections"]
        assert validate_research_bindings(draft, [reading], [paper], allow_local=True)
        review = review_research(plan, draft, [reading], [paper], [], counted, deadline)
        assert review["approved"] is False
        revised = synthesize_research(
            plan, [reading], [paper], [], analysis, counted, deadline, previous=draft, review=review
        )
        final = review_research(plan, revised, [reading], [paper], [], counted, deadline)
        assert final["status"] == "approved" and final["approved"] is True
        expected = ["topic-research-synthesis"]
        if mode != "revision":
            expected.append("topic-research-local-repair")
        expected += ["topic-research-review", "topic-research-revision", "topic-research-review"]
        assert counted.max_attempts == 64 and len(counted.attempts) == len(expected)
        assert [r["stage"] for r in counted.attempts] == expected
    assert calls == ["synthesis"] + ([] if mode == "revision" else ["local_repair"]) + [
        "review",
        "revision",
        "review",
    ]
    assert sizes[0] < 128 * 1024
    assert sizes[calls.index("revision")] > 128 * 1024
    if mode != "revision":
        assert sizes[calls.index("local_repair")] > 128 * 1024
    actions = [a for a, _ in callbacks]
    assert actions.count("reserve") == actions.count("sent") == len(expected)
    assert actions.count("settle") == len(expected) - (mode == "local_repair_failure")
