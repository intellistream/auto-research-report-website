"""Feedback to production answer adapter; synthetic HTTP provider, no network."""

# ruff: noqa: F811 -- shared application fixtures
import asyncio
import json
import sqlite3

import httpx
import pytest
import test_phase2b_fault_matrix_e2e as matrix
from test_agent_feedback_lookup import feedback_world  # noqa: F401
from test_phase2b_fault_matrix_e2e import templates, worlds  # noqa: F401
from test_public_content_source import sealed  # noqa: F401

from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
)
from research_workbench.agent_runtime.sse import EventJournal


@pytest.mark.parametrize("mode", ["legacy", "unified"])
@pytest.mark.parametrize("withdraw_on_send", [False, True])
@pytest.mark.parametrize("tool", ["feedback_lookup", "auto_retrieval"])
def test_feedback_uses_answer_adapter_and_rechecks_sources(
    feedback_world, withdraw_on_send, tool, mode, monkeypatch
):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    world, create = feedback_world
    disconnected = asyncio.Event()
    original_disconnect = world.runtime.streams._disconnect

    async def observe_disconnect(state, connection_id, fence):
        await original_disconnect(state, connection_id, fence)
        disconnected.set()

    monkeypatch.setattr(world.runtime.streams, "_disconnect", observe_disconnect)
    fid = create("OWNER_FEEDBACK_EVIDENCE")
    create("FOREIGN_FEEDBACK_MUST_NOT_SEND", owner=matrix.OTHER)
    world.runtime.feedback_store.assess(
        matrix.ADMIN, fid, 1, "accepted", "已采纳但尚未发布", "REVIEWER_SECRET", 0
    )
    if tool == "auto_retrieval":
        source = world.seed_evidence("report evidence")
        world.kb.upsert_highlight_note(
            matrix.OWNER,
            source_app="auto-model",
            external_note_id="one",
            source_id=source,
            version=1,
            note_markdown="OWNER_NOTE_EVIDENCE",
        )
    requests = []

    async def provider(request):
        requests.append(request)
        payload = json.loads(request.content)
        assert payload["model"] == "deepseek-v4.1-flash"
        assert payload["stream"] and payload["stream_options"]["include_usage"]
        assert request.url.path == "/inference/go/openai/v1/chat/completions"
        assert request.headers["x-opencode-session"] != world.session
        serialized = request.content.decode()
        assert "FOREIGN_FEEDBACK_MUST_NOT_SEND" not in serialized
        assert "REVIEWER_SECRET" not in serialized
        assert "decisionVersion" not in serialized and "internalNote" not in serialized
        assert "Accepted feedback does not mean published" in payload["messages"][0]["content"]
        evidence = json.loads(payload["messages"][-1]["content"])["evidence"]
        if tool == "auto_retrieval":
            assert evidence["mode"] == "auto_retrieval"
            assert (
                next(s for s in evidence["sources"] if s["tool"] == "note_lookup")["data"]["notes"][
                    0
                ]["note_markdown"]
                == "OWNER_NOTE_EVIDENCE"
            )
            evidence = next(s for s in evidence["sources"] if s["tool"] == "feedback_lookup")[
                "data"
            ]
        assert len(evidence["items"]) == 1
        item = evidence["items"][0]
        assert item["id"] == fid and item["note"] == "OWNER_FEEDBACK_EVIDENCE"
        assert item["assessment"] == "accepted" and item["state"] == "active"
        assert item["highlightText"] == "😀" and item["target"]["anchor"]
        assert item["historicalCorrection"] is None and item["generationChange"] is None
        if withdraw_on_send:
            world.runtime.feedback_store.change(matrix.OWNER, fid, 1, "withdraw")
            # Let source revocation close and release the real SSE lease before
            # generation observes the revoked source. No timing-dependent sleep.
            await asyncio.wait_for(disconnected.wait(), 5)
        chunks = [
            {"choices": [{"delta": {"content": "SYNTHETIC_MODEL_FEEDBACK_ANSWER"}}]},
            {"choices": [{"delta": {}, "finish_reason": "stop"}]},
            {
                "choices": [],
                "usage": {
                    "prompt_tokens": 10,
                    "completion_tokens": 2,
                    "prompt_tokens_details": {"cached_tokens": 3},
                    "opencode": {"list_cost": "0.000012", "billing_source": "go"},
                },
            },
        ]
        body = "".join("data: " + json.dumps(chunk) + "\n\n" for chunk in chunks)
        return httpx.Response(
            200,
            content=body + "data: [DONE]\n\n",
            headers={"content-type": "text/event-stream"},
        )

    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="synthetic-feedback-test-key"),
        transport=httpx.MockTransport(provider),
    )
    world.runtime.answer_generator = build_answer_generator(client)
    try:
        turn = world.reserve(
            "这条反馈是否已发布",
            tool=tool,
            arguments={"query": "查询我的笔记和反馈"} if tool == "auto_retrieval" else {},
        )
        response = world.request("GET", turn["eventsUrl"])
        assert len(requests) == 1
        if withdraw_on_send:
            assert "SYNTHETIC_MODEL_FEEDBACK_ANSWER" not in response.text

            # A revoked stream must close immediately, even while the producer
            # is draining the usage receipt and persisting its failure.
            async def wait_for_producer():
                task = world.runtime.states[turn["turnId"]].task
                await asyncio.wait_for(asyncio.shield(task), 3)

            world.client.portal.call(wait_for_producer)
            state = world.private_rows(
                "SELECT state FROM agent_turns WHERE turn_id=?", (turn["turnId"],)
            )[0]["state"]
            assert state == "failed"
            assert "费用待核对" not in response.text
            calls = world.rows("SELECT * FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],))
            assert len(calls) == 1 and calls[0]["state"] == "sent_unknown"
            status_url = f"/api/agent/turns/{turn['turnId']}"
            status = world.request("GET", status_url)
            assert status.status_code == 200
            assert status.json()["state"] == "failed"
            assert status.json()["settlementState"] == "pending"
            replay = world.request("GET", turn["eventsUrl"])
            assert replay.status_code == 409
            assert "SYNTHETIC_MODEL_FEEDBACK_ANSWER" not in replay.text
            # An authoritative late receipt remains idempotent after revocation.
            for _ in range(2):
                settled = world.ledger.reconcile_call_usage(
                    calls[0]["call_id"],
                    input_tokens=10,
                    output_tokens=2,
                    cached_tokens=3,
                    cost_nusd=12000,
                )
                assert settled["settlement_state"] == "settled"
            assert world.ledger.turn(turn["turnId"])["actual_cost_nusd"] == 12000
            assert world.request("GET", status_url).json()["settlementState"] == "settled"
            assert len(requests) == 1
        else:
            events = matrix.frames(response.content)
            assert events[-1]["payload"]["status"] == "completed"
            assert "SYNTHETIC_MODEL_FEEDBACK_ANSWER" in response.text
            usage = [e["payload"] for e in events if "usageId" in e["payload"]]
            assert len(usage) == 1 and usage[0]["costNusd"] == 12000
            assert usage[0]["state"] == "settled"
            assert "未调用回答模型" not in response.text
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize("mode", ["legacy", "unified"])
def test_failure_notice_write_error_does_not_block_settlement(feedback_world, monkeypatch, mode):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    world, create = feedback_world
    create("OWNER_FEEDBACK_EVIDENCE")
    requests, failed_notices = [], []
    original_append = EventJournal._append_event

    def fail_notice(self, db, owner, turn_id, event_type, payload, **kwargs):
        result = original_append(self, db, owner, turn_id, event_type, payload, **kwargs)
        if event_type == "message.delta" and "费用待核对" in payload.get("text", ""):
            failed_notices.append(turn_id)
            # Fail after the optional INSERT. Its own transaction must roll back
            # without rolling back the subsequent required failure/ledger writes.
            raise sqlite3.OperationalError("synthetic optional notice failure")
        return result

    monkeypatch.setattr(EventJournal, "_append_event", fail_notice)

    def provider(request):
        requests.append(request)
        raise httpx.ReadTimeout("synthetic sent request without a usage receipt")

    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="synthetic-feedback-test-key"),
        transport=httpx.MockTransport(provider),
    )
    world.runtime.answer_generator = build_answer_generator(client, allow_fallback=False)
    try:
        turn = world.reserve(
            "这条反馈是否已发布", tool="auto_retrieval", arguments={"query": "查询我的笔记和反馈"}
        )
        response = world.request("GET", turn["eventsUrl"])
        assert len(requests) == 1 and failed_notices == [turn["turnId"]]
        assert "费用待核对" not in response.text
        events = matrix.frames(response.content)
        assert events[-1]["payload"] == dict(status="failed", settlementState="pending")
        assert response.text.count("event: turn.completed\n") == 1
        status = world.request("GET", f"/api/agent/turns/{turn['turnId']}")
        assert status.status_code == 200 and status.json()["state"] == "failed"
        assert status.json()["settlementState"] == "pending"
        calls = world.rows("SELECT state FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],))
        assert [call["state"] for call in calls] == ["sent_unknown"]
    finally:
        world.client.portal.call(client.aclose)
