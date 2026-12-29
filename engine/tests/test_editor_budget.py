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
