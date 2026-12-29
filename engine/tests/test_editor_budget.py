"""The pinned editor's SSE can settle only complete, measured responses."""

import json

import httpx
import pytest
import test_site_budget as wallet_fixture
from editor_http import sse_response
from test_site_budget import transport

budget_context = wallet_fixture.budget_context


@pytest.mark.parametrize(
    "fault", [None, "missing_total", "conflicting_total", "missing_done", "duplicate_usage"]
)
def test_sse_preserves_bytes_and_freezes_ambiguous_usage(budget_context, fault):
    body = {
        "choices": [{"message": {"content": "synthetic editor result"}, "finish_reason": "stop"}],
        "usage": {
            "prompt_tokens": 10,
            "completion_tokens": 20,
            "total_tokens": 30,
            "opencode": {"billing_source": "go", "list_cost": "0.00001"},
        },
    }
    if fault == "missing_total":
        del body["usage"]["total_tokens"]
    if fault == "conflicting_total":
        body["usage"]["total_tokens"] = 31
    response = sse_response(body, complete=fault != "missing_done")
    encoded = response.content
    if fault == "duplicate_usage":
        encoded = encoded.replace(
            b"data: [DONE]",
            (
                "data: " + json.dumps({"choices": [], "usage": body["usage"]}) + "\n\ndata: [DONE]"
            ).encode(),
        )
    adapter, callbacks = transport(lambda _: httpx.Response(200, content=encoded), budget_context)
    adapter.allowed_models = frozenset({"deepseek-v4.1-flash", "kimi-k3.1-pro"})
    with httpx.Client(transport=adapter) as client:
        request = client.build_request(
            "POST",
            adapter.config.base_url + "/chat/completions",
            json={
                "model": "kimi-k3.1-pro",
                "stream": True,
                "stream_options": {"include_usage": True},
                "messages": [{"role": "user", "content": "public fixture"}],
                "max_tokens": 100,
            },
        )
        request.extensions["research_synthesis_stream"] = True
        if fault:
            with pytest.raises((ValueError, httpx.RemoteProtocolError)):
                client.send(request)
        else:
            assert client.send(request).content == encoded
    assert [action for action, _ in callbacks] == ["reserve", "sent"] + (
        [] if fault else ["settle"]
    )
    if not fault:
        assert callbacks[-1][1] == {
            "identity": callbacks[0][1]["identity"],
            "tokens": 30,
            "cost_nusd": 10000,
            "not_sent": False,
        }


def test_stream_without_trusted_producer_marker_is_rejected_before_reservation(budget_context):
    adapter, callbacks = transport(lambda _: pytest.fail("must not send"), budget_context)
    adapter.allowed_models = frozenset({"deepseek-v4.1-flash", "kimi-k3.1-pro"})
    with httpx.Client(transport=adapter) as client, pytest.raises(httpx.LocalProtocolError):
        client.post(
            adapter.config.base_url + "/chat/completions",
            json={
                "model": "kimi-k3.1-pro",
                "stream": True,
                "stream_options": {"include_usage": True},
                "max_tokens": 100,
                "messages": [],
            },
        )
    assert callbacks == []


def test_json_counter_gate_matches_pinned_producer():
    from copy import deepcopy

    from research_execution.site_budget import _valid_json_usage
    from sage_vllm_daily.agents.harness import _valid_usage

    base = dict(prompt_tokens=10, completion_tokens=20, total_tokens=30)
    patches = [
        {},
        {"reasoning_tokens": 21},
        {"reasoning_tokens": True},
        {"prompt_tokens_details": None},
        {"prompt_tokens_details": []},
        {"prompt_tokens_details": {"cached_tokens": 11}},
        {"completion_tokens_details": {"reasoning_tokens": 21}},
        {"completion_tokens_details": {"reasoning_tokens": 20}},
        {"opencode": {"tokens": {"input": 11}}},
        {"opencode": {"tokens": {"reasoning": 20, "output": 20}}},
        {"opencode": {"tokens": {"output": 21}}},
        {"opencode": {"tokens": []}},
    ]
    for prompt in (None, True, -1, 0, 10, 10.0):
        for completion in (None, True, -1, 0, 20, 20.0):
            for total in (None, True, -1, 0, 29, 30, 30.0):
                patches.append(
                    dict(prompt_tokens=prompt, completion_tokens=completion, total_tokens=total)
                )
    for usage in [
        None,
        [],
        {},
        {k: v for k, v in base.items() if k != "total_tokens"},
        *(base | patch for patch in patches),
    ]:
        before = deepcopy(usage)
        assert _valid_json_usage(usage) is _valid_usage(usage)
        assert usage == before
