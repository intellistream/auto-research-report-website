"""Real stores and metered client; only supplier HTTP is synthetic."""

# ruff: noqa: F811
import asyncio
import json

import httpx
import pytest
import test_phase2b_fault_matrix_e2e as matrix
from test_agent_auto_retrieval import auto_data
from test_agent_feedback_lookup import feedback_world  # noqa: F401
from test_phase2b_fault_matrix_e2e import templates, worlds  # noqa: F401
from test_public_content_source import sealed  # noqa: F401

from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
)
from research_workbench.agent_runtime.auto_retrieval import model_queries, search_variants


def stream_response(text):
    chunks = [
        {"choices": [{"delta": {"content": text}}]},
        {"choices": [{"delta": {}, "finish_reason": "stop"}]},
        {
            "choices": [],
            "usage": {
                "prompt_tokens": 30,
                "completion_tokens": 20,
                "opencode": {"list_cost": "0.0001", "billing_source": "go-plus"},
            },
        },
    ]
    return httpx.Response(
        200,
        headers={"content-type": "text/event-stream"},
        content="".join("data: " + json.dumps(c) + "\n\n" for c in chunks) + "data: [DONE]\n\n",
    )


@pytest.mark.parametrize(
    "plan",
    [
        '{"queries":["KV cache","KV cache compression"]}',
        '{"queries":["KV cache"],"owner":"other"}',
        "not JSON",
        "unavailable",
        "empty_reconciled",
    ],
)
def test_expansion_uses_real_notes_and_metered_model(feedback_world, plan):
    world, _ = feedback_world
    source = world.seed_evidence("evidence")
    world.kb.upsert_highlight_note(
        matrix.OWNER,
        source_app="model-test",
        external_note_id="one",
        source_id=source,
        version=1,
        note_markdown="KV cache compression saves memory.",
    )
    # Expanded terms must not expose another project's matching note.
    foreign = "foreign-model-scope"
    world.kb.upsert_kb_source(
        matrix.OWNER,
        foreign,
        study_id="foreign-project",
        readable_until=world.clock() + 30 * 86400,
    )
    world.kb.upsert_highlight_note(
        matrix.OWNER,
        source_app="model-test",
        external_note_id="foreign",
        source_id=foreign,
        version=1,
        note_markdown="KV cache compression FOREIGN_PROJECT_SECRET",
    )
    calls = []

    def provider(request):
        assert "FOREIGN_PROJECT_SECRET" not in request.content.decode()
        payload = json.loads(request.content)
        calls.append(payload)
        if len(calls) == 1:
            assert len(payload["messages"]) == 2
            assert "rewrite keywords" in payload["messages"][0]["content"]
            assert "KV cache compression saves memory" not in request.content.decode()
            if plan == "unavailable":
                return httpx.Response(503, json={"error": {"message": "unavailable"}})
            if plan == "empty_reconciled":
                return stream_response("")
            return stream_response(plan)
        assert "rewrite keywords" not in payload["messages"][0]["content"]
        evidence = json.loads(payload["messages"][-1]["content"])["evidence"]
        if plan.startswith('{"queries":["KV cache","'):
            assert evidence["routingMode"] == "model_keywords_v1"
            assert len(evidence["sources"]) == 1
            notes = evidence["sources"][0]["data"]["notes"]
            assert len(notes) == 1
            assert notes[0]["note_markdown"] == "KV cache compression saves memory."
        return stream_response("BASED_ON_REAL_RETRIEVED_NOTES")

    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="synthetic-model-key"), transport=httpx.MockTransport(provider)
    )
    world.runtime.answer_generator = build_answer_generator(client)
    try:
        if plan == "unavailable":
            turn = world.reserve("查询我的笔记中关于显存优化的内容", tool="auto_retrieval")
            response = world.request("GET", turn["eventsUrl"])
            terminal = matrix.frames(response.content)[-1]["payload"]
            assert terminal["status"] == "failed" and terminal["settlementState"] == "pending"
            assert len(calls) == 1 and "BASED_ON_REAL_RETRIEVED_NOTES" not in response.text
            assert [
                row["state"]
                for row in world.rows(
                    "SELECT state FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],)
                )
            ] == ["sent_unknown"]
            return
        turn, response = world.run_turn("查询我的笔记中关于显存优化的内容", tool="auto_retrieval")
        assert matrix.frames(response.content)[-1]["payload"]["status"] == "completed"
        assert "FOREIGN_PROJECT_SECRET" not in response.text
        data = auto_data(response)
        assert {s["tool"] for s in data["sources"]} == {"note_lookup"}
        assert len(calls) == 2
        assert not data["modelAnswerBlocked"]
        assert "BASED_ON_REAL_RETRIEVED_NOTES" in response.text
        if plan == "empty_reconciled":
            assert data["modelPlanningFailed"]
        usage = [e for e in matrix.frames(response.content) if "usageId" in e["payload"]]
        assert len(usage) == 2
        assert data["routingMode"] == (
            "model_keywords_v1" if len(plan) > 0 and "compression" in plan else "rules_v1"
        )
        if "compression" in plan:
            inputs = world.private_rows(
                "SELECT input_json FROM agent_tool_calls WHERE turn_id=? AND tool_name='note_lookup'",
                (turn["turnId"],),
            )
            queries = [json.loads(row["input_json"])["query"] for row in inputs]
            assert "KV cache" in queries and "KV cache compression" in queries
            assert len(queries) == 3
    finally:
        world.client.portal.call(client.aclose)


def test_safely_unsent_planner_timeout_still_synthesizes(feedback_world):
    world, _ = feedback_world
    source = world.seed_evidence("safe planning failure")
    world.kb.upsert_highlight_note(
        matrix.OWNER,
        source_app="model-test",
        external_note_id="safe",
        source_id=source,
        version=1,
        note_markdown="KV cache saves repeated computation.",
    )
    requests = []

    def provider(request):
        requests.append(json.loads(request.content))
        return stream_response("DIRECT_CONCLUSION_WITH_EVIDENCE")

    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="synthetic-model-key"), transport=httpx.MockTransport(provider)
    )
    original = client.stream
    attempts = 0

    async def stream(*args, **kwargs):
        nonlocal attempts
        attempts += 1
        if attempts == 1:
            raise AnswerLLMError("timeout", delivery_state="not_sent", error_kind="timeout")
        async for chunk in original(*args, **kwargs):
            yield chunk

    client.stream = stream
    world.runtime.answer_generator = build_answer_generator(client)
    try:
        turn, response = world.run_turn("解释我的笔记中 KV cache 的机制", tool="auto_retrieval")
        data = auto_data(response)
        assert data["modelPlanningFailed"] and not data["modelAnswerBlocked"]
        assert attempts == 2 and len(requests) == 1
        assert "DIRECT_CONCLUSION_WITH_EVIDENCE" in response.text
        with world.control.connection() as db:
            states = [
                r[0]
                for r in db.execute(
                    "SELECT state FROM wb_agent_calls WHERE turn_id=? ORDER BY call_id",
                    (turn["turnId"],),
                )
            ]
        assert states == ["not_started", "completed"]
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize("fatal", [False, True])
def test_independent_sources_overlap_and_fatal_error_cancels_siblings(
    feedback_world, monkeypatch, fatal
):
    from research_workbench.agent_runtime import SkillContext, SkillOutput, SkillRuntime
    from research_workbench.agent_runtime.sse import AgentRuntimeError, fail

    world, _ = feedback_world
    turn = world.reserve("查询我的笔记和反馈关于 KV cache 的内容", tool="auto_retrieval")
    runtime = world.runtime

    async def scenario():
        state = await runtime.load_state(matrix.OWNER, turn["turnId"])
        state.allow_new_side_effects = True
        context = SkillContext(runtime.skills, state)
        active = peak = 0
        cancelled = asyncio.Event()
        both = asyncio.Event()

        async def source(self, state, name, arguments):
            nonlocal active, peak
            active += 1
            peak = max(peak, active)
            if active == 2:
                both.set()
            try:
                await asyncio.wait_for(both.wait(), 1)
                if fatal and name == "note_lookup":
                    raise fail("forbidden")
                if fatal:
                    await asyncio.Event().wait()
                await asyncio.sleep(0.03)
                return SkillOutput(dict(notes=[] if name == "note_lookup" else None, items=[]))
            except asyncio.CancelledError:
                cancelled.set()
                raise
            finally:
                active -= 1

        monkeypatch.setattr(SkillRuntime, "call", source)
        operation = runtime.skills.auto_retrieval(context, "查询我的笔记和反馈关于 KV cache 的内容")
        if fatal:
            with pytest.raises(AgentRuntimeError, match="forbidden"):
                await operation
            assert cancelled.is_set()
        else:
            result = await operation
            assert [s["tool"] for s in result.data["sources"]] == ["note_lookup", "feedback_lookup"]
        assert peak == 2 and active == 0

    world.client.portal.call(scenario)


@pytest.mark.parametrize(
    "raw",
    [
        "{}",
        '{"queries":[]}',
        '{"queries":[""]}',
        '{"queries":[1]}',
        '{"queries":["x"],"sql":"SELECT *"}',
        '{"queries":["x","y","z"]}',
        json.dumps({"queries": ["x" * 161]}),
        '```json\n{"queries":["x"]}\n```',
    ],
)
def test_plan_validation_rejects_untrusted_structure(raw):
    with pytest.raises(ValueError):
        model_queries(raw)


def test_search_variants_preserve_filter_and_literal():
    step = {
        "tool": "feedback_lookup",
        "arguments": {"query": "literal", "status": "pending", "limit": 3},
    }
    variants = search_variants(step, ["expanded", "literal"])
    assert [v["arguments"]["query"] for v in variants] == ["literal", "expanded"]
    assert all(v["arguments"]["status"] == "pending" for v in variants)


def test_mixed_language_plan_uses_contiguous_broad_alias():
    assert model_queries('{"queries":["键值缓存量化","KV cache 量化"]}') == [
        "键值缓存量化",
        "KV cache",
    ]
