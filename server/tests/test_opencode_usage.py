"""Offline OpenCode usage and redaction contracts."""

import asyncio
import json
import logging

import httpx
import pytest

from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
)
from research_workbench.logging import MetadataOnlyFormatter

COUNTS = dict(prompt_tokens=10, completion_tokens=2)
GO = dict(
    **COUNTS, cost=0, opencode=dict(billing_source="go-plus", list_cost="0.000012", allowance=7)
)
BALANCE = dict(GO, opencode=dict(billing_source="balance", list_cost=0))
REQUEST_ID = "01a28804-0000-7e03-9ae6-f14367cfeca5"


def run(
    caplog,
    frames,
    *,
    single=False,
    done=True,
    before_finish=0,
    error=None,
    header="X-Request-ID",
    request_id=REQUEST_ID,
):
    caplog.set_level(logging.INFO, logger="research_workbench.agent_runtime.answer_llm")
    seen = []
    choices = [
        {("message" if single else "delta"): {"content": "private-answer"}, "finish_reason": "stop"}
    ]

    class Stream(httpx.AsyncByteStream):
        async def __aiter__(self):
            for index, frame in enumerate(frames):
                if index == before_finish:
                    yield b"data: " + json.dumps(dict(choices=choices)).encode() + b"\n\n"

                seen.append(frame)
                yield b"data: " + json.dumps(dict(usage=frame)).encode() + b"\n\n"
            if done:
                yield b"data: [DONE]\n\n"

    def upstream(request):
        payload = json.loads(request.content)
        assert payload["stream"] is True
        assert payload["stream_options"] == {"include_usage": True}
        if single:
            return httpx.Response(
                200, headers={header: request_id}, json=dict(choices=choices, usage=frames[0])
            )
        return httpx.Response(
            200, headers={header: request_id, "Content-Type": "text/event-stream"}, stream=Stream()
        )

    async def scenario():
        config = AnswerLLMConfig(api_key="test-placeholder", accept_json_completion=single)
        async with OpenAICompatibleAnswerLLMClient(
            config, transport=httpx.MockTransport(upstream)
        ) as client:
            messages = [{"role": "user", "content": "private-prompt"}]
            if error:
                with pytest.raises(AnswerLLMError) as caught:
                    await client.complete(messages)
                exc = caught.value
                assert exc.code == error and not exc.retryable
                assert exc.delivery_state == "sent_unknown" and not exc.provably_unsent
                assert exc.usage.input_tokens is None and exc.usage.cost_nusd is None
            else:
                result = await client.complete(messages)
                assert result.text == "private-answer" and result.cost_nusd == 12000
                assert (result.input_tokens, result.output_tokens) == (10, 2)

    asyncio.run(scenario())
    if not single:
        assert seen == frames
    (record,) = [r for r in caplog.records if r.msg == "answer_llm_request"]
    formatted = MetadataOnlyFormatter().format(record)
    assert "private-" not in formatted + repr(vars(record))
    metadata = json.loads(formatted.partition("answer_llm_request ")[2])
    assert metadata["usage_chunk_count"] == len(frames)
    assert metadata.get("error_code") == error
    if request_id == REQUEST_ID:
        assert metadata["request_id"] == REQUEST_ID
    return metadata


@pytest.mark.parametrize("done", [True, False])
@pytest.mark.parametrize("header", ["X-Request-ID", "ReQUest-iD", "OpenCode-Request-Id"])
def test_usage_only_decided_at_end(caplog, done, header):
    meta = run(caplog, [{}, COUNTS, GO, {}], done=done, header=header, before_finish=2)
    assert meta["billing_source"] == "go-plus"
    assert meta["usage_keys"] == sorted(GO)
    assert meta["opencode_keys"] == sorted(GO["opencode"])


@pytest.mark.parametrize("single", [True, False])
@pytest.mark.parametrize("frame", [{}, COUNTS, dict(**COUNTS, opencode={}), BALANCE])
def test_untrusted_usage_never_settles(caplog, single, frame):
    error = "non_go_billing_source" if frame == BALANCE else "missing_go_billing_metadata"
    meta = run(caplog, [frame], single=single, error=error)
    assert meta.get("billing_source") == ("balance" if frame == BALANCE else None)
    assert meta["usage_keys"] == sorted(frame)


@pytest.mark.parametrize("frames", [[BALANCE, GO], [GO, BALANCE, {}]])
def test_conflicting_source_never_settles(caplog, frames):
    assert run(caplog, frames, error="non_go_billing_source")["billing_source"] == "balance"


def test_untrusted_metadata_redacted_before_logging(caplog):
    frame = {
        "private-key": 1,
        "opencode": {"private-nested": 2, "billing_source": "private-source"},
    }
    meta = run(caplog, [frame], error="non_go_billing_source", request_id="private-id")
    assert meta["billing_source"] == "other" and "request_id" not in meta
    assert meta["usage_keys"] == ["opencode"] and meta["opencode_keys"] == ["billing_source"]


def test_new_token_snapshot_cannot_inherit_an_old_price_or_source(caplog):
    run(
        caplog,
        [GO, dict(prompt_tokens=12, completion_tokens=8)],
        error="missing_go_billing_metadata",
    )


def test_invalid_price_does_not_strand_the_consumer(caplog):
    malformed = dict(GO, opencode=dict(billing_source="go", list_cost="1e9999999"))
    run(caplog, [malformed], error="invalid_response")
