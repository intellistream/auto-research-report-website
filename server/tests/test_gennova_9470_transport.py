"""Offline protocol, privacy, cancellation and metering tests; synthetic keys only."""

import asyncio
import json
import logging
import time
from dataclasses import replace
from types import SimpleNamespace
from urllib.parse import quote

import httpx
import pytest

from research_workbench import runner
from research_workbench.agent_runtime import model_provider_policy as policy
from research_workbench.agent_runtime.flash_failover import metered_flash_stream, route_client
from research_workbench.agent_runtime.gennova_9470_client import (
    _CF_CODES,
    _CF_TITLES,
    Gennova9470Client,
    _Trace,
    classify_rejection,
    cloudflare_gateway_html,
)
from research_workbench.agent_runtime.provider_metering import (
    AttemptSpec,
    DeliveryEvidence,
    ProviderChunk,
    ProviderFailure,
    ProviderReceipt,
)
from research_workbench.config import WorkbenchConfig
from research_workbench.logging import MetadataOnlyFormatter
from research_workbench.retrieval.transport_security import SecretValue

MESSAGES = [{"role": "user", "content": "controlled private test material"}]
CF_HEADERS = httpx.Headers({"server": "cloudflare", "content-type": "text/html; charset=UTF-8"})


def credential():
    return policy.ProviderCredential(policy.GENNOVA_PROVIDER, SecretValue("synthetic-9470-only"))


def settings():
    return policy.Gennova9470Settings(mode="primary", credential=credential())


def page(code=502):
    return (
        f"<!doctype html><html><head><title>{code}: {_CF_TITLES[code]}</title></head>"
        f'<body><div id="cf-wrapper"><div id="cf-error-details">'
        f"<h1>{code}: {_CF_TITLES[code]}</h1><p>Cloudflare Ray ID: abcdef1234567890</p>"
        "</div></div></body></html>"
    ).encode()


@pytest.mark.parametrize(
    "element",
    [
        '<meta charset="utf-8">',
        '<meta charset="UTF-8">',
        '<meta name="viewport" content="width=device-width,initial-scale=1">',
        '<meta content="width=device-width, initial-scale=1" name="viewport">',
        '<meta name="robots" content="noindex, nofollow">',
        '<link rel="stylesheet" href="/cdn-cgi/styles/main.css">',
        '<link href="/cdn-cgi/styles/cf.errors.css" type="text/css" rel="stylesheet">',
        '<a href="https://www.cloudflare.com/5xx-error-landing">Cloudflare</a>',
        '<a href="https://www.cloudflare.com/">Cloudflare</a>',
        '<div class="cf-error-details cf-error-502"></div>',
        '<span class="cf-ray-id">abcdef1234567890</span>',
        '<h1 class="cf-error-title">Bad gateway</h1>',
        '<footer class="cf-error-footer">Cloudflare</footer>',
    ],
)
def test_closed_cloudflare_attribute_templates_remain_eligible(element):
    body = page().replace(b"</body>", element.encode() + b"</body>")
    assert cloudflare_gateway_html(502, CF_HEADERS, body)


@pytest.mark.parametrize(
    "element",
    [
        '<meta name="description" content="synthetic model answer paragraph">',
        '<meta name="viewport" content="synthetic model answer paragraph">',
        '<meta name="robots" content="width=device-width,initial-scale=1">',
        '<meta content="width=device-width,initial-scale=1">',
        '<meta charset="synthetic model answer paragraph">',
        '<meta charset="utf-8" content="synthetic model answer paragraph">',
        '<meta name="viewport" name="viewport" content="width=device-width,initial-scale=1">',
        '<meta charset="utf-8" charset="UTF-8">',
        "<meta charset>",
        "<meta>",
        '<a href="https://example.test/synthetic-answer">Cloudflare</a>',
        '<a href="https://www.cloudflare.com/5xx-error-landing?answer=ordinary-prose">Cloudflare</a>',
        '<a href="https://www.cloudflare.com/#ordinary-prose">Cloudflare</a>',
        '<link rel="stylesheet" href="/cdn-cgi/styles/synthetic-answer.css">',
        '<link rel="synthetic model answer paragraph" href="/cdn-cgi/styles/main.css">',
        '<link rel="stylesheet" href="/cdn-cgi/styles/main.css" type="synthetic answer">',
        '<div class="cf-error-details synthetic-answer"></div>',
        '<div class="synthetic model answer paragraph"></div>',
        '<div id="synthetic model answer paragraph"></div>',
        '<div content="synthetic model answer paragraph"></div>',
        '<div lang="en"></div>',
        '<div charset="utf-8"></div>',
        '<div href="https://www.cloudflare.com/"></div>',
        '<span id="cf-wrapper"></span>',
        '<p class="cf-ray-id">Cloudflare</p>',
        '<html lang="synthetic model answer paragraph"></html>',
        '<a href="https://example.test/%2573ynthetic-answer">Cloudflare</a>',
    ],
)
def test_unknown_or_misplaced_cloudflare_attributes_fail_closed(element):
    body = page().replace(b"</body>", element.encode() + b"</body>")
    assert not cloudflare_gateway_html(502, CF_HEADERS, body)
    proof = classify_rejection(502, CF_HEADERS, body)
    assert proof.kind == "sent_unknown" and not proof.permits_fallback


def sse(*events):
    return b"".join(
        ("event: " + event["type"] + "\ndata: " + json.dumps(event) + "\n\n").encode()
        for event in events
    )


def completed(usage=None):
    return {
        "type": "response.completed",
        "response": {
            "status": "completed",
            "model": policy.GENNOVA_MODEL,
            "usage": usage
            if usage is not None
            else {
                "input_tokens": 9,
                "output_tokens": 2,
                "input_tokens_details": {"cached_tokens": 1},
            },
        },
    }


async def collect(client, **kwargs):
    return [chunk async for chunk in client.stream(MESSAGES, **kwargs)]


def test_policy_off_never_opens_key_and_preserves_original_object(monkeypatch, tmp_path):
    def forbidden(*_):
        pytest.fail("off mode opened key")

    monkeypatch.setattr(policy, "read_gennova_9470_key", forbidden)
    off = policy.Gennova9470Settings.from_env(
        {
            "WORKBENCH_GENNOVA_9470_MODE": "off",
            "WORKBENCH_GENNOVA_9470_API_KEY_FILE": "/does/not/exist",
        }
    )
    original = object()
    logical = SimpleNamespace(
        base_url=next(iter(policy.OPENCODE_BASE_URLS)), model=policy.FLASH_MODEL, max_tokens=2048
    )
    assert route_client(off, logical, original, forbidden) is original
    config = WorkbenchConfig.from_env(
        {
            "WORKBENCH_ORIGIN": "https://workbench.example.test",
            "WORKBENCH_DATA_DIR": str(tmp_path),
        }
    )
    assert config.gennova_9470.mode == "off"
    assert config.answer_llm.model == policy.FLASH_MODEL


@pytest.mark.parametrize("model", ["kimi-k2.5", "glm-5.3", "jev-1.14", "deepseek-v4.1-FLASH"])
def test_nonmatching_models_keep_original_route(model):
    route = policy.choose_route(
        settings(),
        base_url=next(iter(policy.OPENCODE_BASE_URLS)),
        model=model,
        max_output_tokens=2048,
    )
    assert not route.use_primary and route.skip_reason == "original_route"


@pytest.mark.parametrize(
    "url",
    [
        "http://coder-9470.sage.org.ai/gennova-token/v1",
        policy.GENNOVA_BASE_URL + "/",
        policy.GENNOVA_BASE_URL + "?a=b",
        policy.GENNOVA_BASE_URL + "#fragment",
        "https://x.coder-9470.sage.org.ai/gennova-token/v1",
        "https://coder-9470.sage.org.ai.evil.test/gennova-token/v1",
        "https://user@coder-9470.sage.org.ai/gennova-token/v1",
        "https://coder-9470.sage.org.ai:444/gennova-token/v1",
        "https://coder-9470.sage.org.ai/v1",
    ],
)
def test_provider_pairs_are_exact(url):
    with pytest.raises(ValueError, match="invalid_gennova_provider_pair"):
        policy.validate_gennova_pair(url, policy.GENNOVA_MODEL)
    assert not policy.choose_route(
        settings(), base_url=url, model=policy.FLASH_MODEL, max_output_tokens=100
    ).use_primary


def test_limits_are_pre_route_not_silent_truncation():
    args = dict(base_url=next(iter(policy.OPENCODE_BASE_URLS)), model=policy.FLASH_MODEL)
    assert policy.choose_route(settings(), **args, max_output_tokens=8192).use_primary
    assert (
        policy.choose_route(settings(), **args, max_output_tokens=12288).skip_reason
        == "output_limit"
    )
    assert (
        policy.choose_route(
            settings(), **args, max_output_tokens=8192, input_tokens=131072
        ).skip_reason
        == "context_limit"
    )
    with pytest.raises(ValueError):
        policy.ProviderCredential("opencode", SecretValue("synthetic-opencode-only"))
    with pytest.raises(ValueError):
        Gennova9470Client("synthetic-key")
    with pytest.raises(ValueError):
        Gennova9470Client(credential(), model=policy.FLASH_MODEL)


@pytest.mark.parametrize(
    "unsafe", ["mode", "permissions", "symlink", "hardlink", "empty", "newline"]
)
def test_key_file_and_runner_validation_are_offline_and_fail_closed(tmp_path, unsafe):
    key = tmp_path / "synthetic.key"
    key.write_text("controlled-test-key\n")
    key.chmod(0o600)
    env = {
        "WORKBENCH_GENNOVA_9470_MODE": "primary",
        "WORKBENCH_GENNOVA_9470_API_KEY_FILE": str(key.resolve()),
    }
    if unsafe == "mode":
        env["WORKBENCH_GENNOVA_9470_MODE"] = "on"
    elif unsafe == "permissions":
        key.chmod(0o644)
    elif unsafe == "symlink":
        link = tmp_path / "link.key"
        link.symlink_to(key)
        env["WORKBENCH_GENNOVA_9470_API_KEY_FILE"] = str(link)
    elif unsafe == "hardlink":
        (tmp_path / "other.key").hardlink_to(key)
    elif unsafe == "empty":
        key.write_text("")
    else:
        key.write_text("one\ntwo")
    config = tmp_path / "synthetic-site.json"
    config.write_text(json.dumps({"WORKBENCH_WEB_DIR": "/controlled/web", **env}))
    config.chmod(0o600)
    with pytest.raises(ValueError):
        policy.Gennova9470Settings.from_env(env)
    with pytest.raises(ValueError):
        runner.load_configuration(config.resolve())


def test_safe_key_loading_and_disabled_runner_do_not_depend_on_live_secrets(tmp_path):
    key = tmp_path / "synthetic.key"
    key.write_text("controlled-test-key\n")
    key.chmod(0o600)
    env = {
        "WORKBENCH_GENNOVA_9470_MODE": "primary",
        "WORKBENCH_GENNOVA_9470_API_KEY_FILE": str(key.resolve()),
    }
    loaded = policy.Gennova9470Settings.from_env(env)
    assert loaded.credential.secret.value == "controlled-test-key"
    assert "controlled-test-key" not in repr(loaded)
    config = tmp_path / "synthetic-site.json"
    config.write_text(json.dumps({"WORKBENCH_WEB_DIR": "/controlled/web", **env}))
    config.chmod(0o600)
    assert runner.load_configuration(config.resolve())["WORKBENCH_GENNOVA_9470_MODE"] == "primary"
    config.write_text(
        json.dumps(
            {
                "WORKBENCH_WEB_DIR": "/controlled/web",
                "WORKBENCH_GENNOVA_9470_MODE": "off",
                "WORKBENCH_GENNOVA_9470_API_KEY_FILE": "/missing/key",
            }
        )
    )
    assert runner.load_configuration(config.resolve())["WORKBENCH_GENNOVA_9470_MODE"] == "off"


def test_responses_wire_and_usage_no_go_claim_no_cookie_no_redirect():
    async def scenario():
        requests = []

        def handler(request):
            requests.append(request)
            payload = json.loads(request.content)
            assert request.url == policy.GENNOVA_BASE_URL + "/responses"
            assert request.method == "POST"
            assert request.headers["user-agent"] == "ResearchWorkbench/9470-v1"
            assert request.headers["authorization"] == "Bearer synthetic-9470-only"
            assert "cookie" not in request.headers and "x-opencode-session" not in request.headers
            assert payload["store"] is False and payload["model"] == policy.GENNOVA_MODEL
            assert payload["max_output_tokens"] == 8192
            assert (
                not {
                    "top_p",
                    "response_format",
                    "text",
                    "tool_choice",
                    "reasoning_effort",
                    "previous_response_id",
                }
                & payload.keys()
            )
            return httpx.Response(
                200,
                content=sse({"type": "response.output_text.delta", "delta": "hello"}, completed()),
                headers={"content-type": "text/event-stream", "set-cookie": "private=blocked"},
            )

        client = Gennova9470Client(credential(), transport=httpx.MockTransport(handler))
        try:
            chunks = await collect(client, max_output_tokens=8192, json_mode=True)
            assert chunks[0].text == "hello"
            assert chunks[-1].receipt == ProviderReceipt(9, 2, 1, 0)
            assert chunks[-1].done
            await collect(client, max_output_tokens=8192)
            assert len(requests) == 2
        finally:
            await client.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "bad_usage",
    [
        {},
        {"input_tokens": True, "output_tokens": 1},
        {"input_tokens": 1.0, "output_tokens": 1},
        {"input_tokens": -1, "output_tokens": 1},
        {"input_tokens": 2**31, "output_tokens": 1},
        {"input_tokens": 1, "output_tokens": 8193},
        {"input_tokens": 1, "output_tokens": 1, "input_tokens_details": {"cached_tokens": 2}},
    ],
)
def test_missing_or_invalid_usage_never_becomes_zero_receipt(bad_usage):
    async def scenario():
        client = Gennova9470Client(
            credential(),
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    200,
                    content=sse(completed(bad_usage)),
                    headers={"content-type": "text/event-stream"},
                )
            ),
        )
        try:
            with pytest.raises(ProviderFailure) as error:
                await collect(client)
            assert error.value.evidence.kind == "sent_unknown"
            assert error.value.__context__ is None
        finally:
            await client.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("status", sorted(_CF_CODES))
def test_reviewed_cloudflare_gateway_template(status):
    assert cloudflare_gateway_html(status, CF_HEADERS, page(status))
    proof = classify_rejection(status, CF_HEADERS, page(status))
    assert proof.kind == "cloudflare_gateway_html" and proof.permits_fallback


@pytest.mark.parametrize(
    "body",
    [
        page()[:-7],
        page().replace(b"</div>", b"", 1),
        page().replace(b"</body>", b'<p>{"usage":{}}</p></body>'),
        page().replace(b"</body>", b'<p>data: {"choices": []}</p></body>'),
        page().replace(b"</body>", b"<p>private model answer</p></body>"),
        page().replace(b"</body>", b"<p>\\u0075sage</p></body>"),
        page().replace(b"</body>", b"<p>%25257573616765 usage</p></body>"),
        page().replace(b"</body>", b"<p>%2575sage</p></body>"),
        page().replace(b"</body>", b"<p>&amp;#117;sage</p></body>"),
        page().replace(b"</body>", b"<script>secret answer</script></body>"),
        page().replace(b"</body>", b"<!-- secret answer --></body>"),
        b"Cloudflare 502 Bad gateway",
        b"<html>Cloudflare 502 Bad gateway</html>",
        b"x" * 32769,
    ],
)
def test_cloudflare_ambiguous_or_encoded_model_data_never_qualifies(body):
    assert not cloudflare_gateway_html(502, CF_HEADERS, body)


def test_cloudflare_bad_headers_status_and_unbounded_decoding_are_rejected():
    for headers in (
        {},
        {"server": "fake-cloudflare", "content-type": "text/html"},
        {"server": "cloudflare", "content-type": "application/json"},
    ):
        assert not cloudflare_gateway_html(502, headers, page())
    assert not cloudflare_gateway_html(500, CF_HEADERS, page())
    encoded = page().decode()
    for _ in range(7):
        encoded = quote(encoded, safe="")
    assert not cloudflare_gateway_html(502, CF_HEADERS, encoded.encode())


@pytest.mark.parametrize(
    ("status", "code"),
    [
        (429, "concurrency_limit"),
        (401, "invalid_api_key"),
        (403, "access_denied"),
        (404, "model_not_found"),
    ],
)
def test_only_exact_nonconsuming_machine_rejections_qualify(status, code):
    headers = httpx.Headers({"content-type": "application/json"})
    proof = classify_rejection(status, headers, json.dumps({"error": {"code": code}}).encode())
    assert proof.kind == "confirmed_rejection"
    for value in (
        {"error": {"code": code}, "usage": {}},
        {"error": {"code": code, "message": "model prose"}},
    ):
        assert (
            classify_rejection(status, headers, json.dumps(value).encode()).kind == "sent_unknown"
        )


def test_connect_proof_depends_on_trusted_stage_not_exception_text():
    async def scenario():
        trace = _Trace(trusted=True, proxy=True)
        assert trace.failure(httpx.ProxyError("429 concurrency_limit")).kind == "sent_unknown"
        await trace("connection.connect_tcp.started", {})
        await trace("http11.send_request_headers.started", {})
        assert trace.failure(httpx.ProxyError("any string")).kind == "provably_unsent"
        await trace("connection.start_tls.complete", {})
        await trace("http11.send_request_headers.started", {})
        assert trace.failure(httpx.ProxyError("429")).kind == "sent_unknown"
        trace.phase = "connect_failed"
        assert trace.failure(httpx.ConnectError("refused")).kind == "provably_unsent"
        trace.trusted = False
        assert trace.failure(httpx.ConnectError("refused")).kind == "sent_unknown"

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "failure_mode", ["read_timeout", "redirect", "sse_started", "generic_500", "proxy_string"]
)
def test_client_does_not_retry_uncertain_delivery(failure_mode):
    async def scenario():
        calls = []

        def handler(request):
            calls.append(request)
            if failure_mode == "read_timeout":
                raise httpx.ReadTimeout("PRIVATE REQUEST BODY")
            if failure_mode == "proxy_string":
                raise httpx.ProxyError("429 concurrency_limit PRIVATE KEY")
            if failure_mode == "redirect":
                return httpx.Response(307, headers={"location": "https://unapproved.example.test"})
            if failure_mode == "generic_500":
                return httpx.Response(500, json={"error": "unknown"})
            return httpx.Response(
                200,
                content=b'data: {"type":"response.created"}\n\n',
                headers={"content-type": "text/event-stream"},
            )

        client = Gennova9470Client(credential(), transport=httpx.MockTransport(handler))
        try:
            with pytest.raises(ProviderFailure) as error:
                await collect(client)
            assert len(calls) == 1 and error.value.evidence.kind == "sent_unknown"
            assert "PRIVATE" not in str(error.value)
        finally:
            await client.aclose()

    asyncio.run(scenario())


class BlockingBody(httpx.AsyncByteStream):
    def __init__(self):
        self.started, self.closed = asyncio.Event(), asyncio.Event()

    async def __aiter__(self):
        self.started.set()
        await asyncio.Event().wait()
        yield b""

    async def aclose(self):
        await asyncio.sleep(0)
        self.closed.set()


def test_cross_client_two_slots_third_rejected_cancel_closes_before_reuse():
    async def scenario():
        bodies = [BlockingBody(), BlockingBody()]
        calls = []

        def handler(request):
            calls.append(request)
            return httpx.Response(
                200, stream=bodies[len(calls) - 1], headers={"content-type": "text/event-stream"}
            )

        clients = [
            Gennova9470Client(credential(), transport=httpx.MockTransport(handler))
            for _ in range(3)
        ]
        tasks = [asyncio.create_task(collect(client)) for client in clients[:2]]
        try:
            await asyncio.gather(*(body.started.wait() for body in bodies))
            with pytest.raises(ProviderFailure) as error:
                await collect(clients[2])
            assert error.value.evidence.kind == "provably_unsent"
            assert error.value.evidence.reason == "concurrency_limit" and len(calls) == 2
        finally:
            for task in tasks:
                task.cancel()
            await asyncio.gather(*tasks, return_exceptions=True)
            assert all(body.closed.is_set() for body in bodies)
            for client in clients:
                await client.aclose()
        fresh = Gennova9470Client(
            credential(),
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    200, content=sse(completed()), headers={"content-type": "text/event-stream"}
                )
            ),
        )
        try:
            assert (await collect(fresh))[-1].done
        finally:
            await fresh.aclose()

    asyncio.run(scenario())


def test_cancel_token_interrupts_waiting_for_headers_and_releases_slot():
    async def scenario():
        entered, stopped, cancel = asyncio.Event(), asyncio.Event(), asyncio.Event()

        async def handler(_):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                stopped.set()

        client = Gennova9470Client(credential(), transport=httpx.MockTransport(handler))
        task = asyncio.create_task(collect(client, cancel_event=cancel))
        try:
            await entered.wait()
            cancel.set()
            with pytest.raises(asyncio.CancelledError):
                await asyncio.wait_for(task, 1)
            assert stopped.is_set()
        finally:
            await client.aclose()

    asyncio.run(scenario())


class Hooks:
    def __init__(self, fail_second=False, barrier_error=False):
        self.events, self.fail_second, self.barrier_error = [], fail_second, barrier_error

    async def prepare(self, attempt):
        self.events.append(("prepare", attempt.sequence, attempt.deadline))
        if attempt.sequence == 2 and self.fail_second:
            raise ValueError("budget_denied")
        return attempt.sequence

    async def send_barrier(self, attempt, handle):
        self.events.append(("barrier", handle))
        if self.barrier_error:
            raise ValueError("source_revoked")

    async def settle(self, attempt, handle, receipt):
        self.events.append(("settle", handle, receipt.cost_nusd))

    async def record_confirmed_rejection(self, attempt, handle, evidence):
        self.events.append(("rejection", handle, evidence.kind))

    async def record_provably_unsent(self, attempt, handle, evidence):
        self.events.append(("unsent", handle, evidence.kind))

    async def record_unknown(self, attempt, handle, evidence):
        self.events.append(("unknown", handle, evidence.kind))


class FakeClient:
    def __init__(self, failure=None, text="", receipt=None, *, opencode=False):
        self.provider_identity = (
            (
                "opencode",
                policy.FLASH_MODEL,
                "opencode/" + policy.FLASH_MODEL,
                "opencode-go-list-cost-v1",
            )
            if opencode
            else Gennova9470Client.provider_identity
        )
        self.failure, self.text, self.receipt = (
            failure,
            text,
            receipt or ProviderReceipt(1, 1, 0, 7),
        )
        self.calls, self.closed = 0, 0

    async def stream(self, messages, *, before_send, **_):
        self.calls += 1
        try:
            await before_send()
            if self.text:
                yield ProviderChunk(text=self.text)
            if self.failure:
                raise ProviderFailure(self.failure)
            yield ProviderChunk(receipt=self.receipt, done=True)
        finally:
            self.closed += 1


async def orchestrate(primary, fallback, hooks, deadline=None):
    return [
        chunk
        async for chunk in metered_flash_stream(
            logical_id="controlled-call",
            deadline=deadline or time.monotonic() + 1,
            primary=primary,
            fallback=fallback,
            hooks=hooks,
            messages=MESSAGES,
            max_output_tokens=2048,
        )
    ]


@pytest.mark.parametrize(
    "kind", ["provably_unsent", "confirmed_rejection", "cloudflare_gateway_html", "sent_unknown"]
)
def test_metering_callbacks_preserve_primary_identity_and_unknown_debt(kind):
    async def scenario():
        reason = {
            "provably_unsent": "connect_failed",
            "confirmed_rejection": "concurrency_limit",
            "cloudflare_gateway_html": "cloudflare_gateway_html",
            "sent_unknown": "transport_unknown",
        }[kind]
        phase, status = {
            "provably_unsent": ("connect_failed", None),
            "confirmed_rejection": ("response", 429),
            "cloudflare_gateway_html": ("response", 502),
            "sent_unknown": ("unknown", None),
        }[kind]
        primary, fallback, hooks = (
            FakeClient(DeliveryEvidence(kind, reason, phase, status)),
            FakeClient(opencode=True),
            Hooks(),
        )
        if kind == "sent_unknown":
            with pytest.raises(ProviderFailure):
                await orchestrate(primary, fallback, hooks)
            assert fallback.calls == 0
        else:
            assert (await orchestrate(primary, fallback, hooks))[-1].done
            assert fallback.calls == 1
            preparations = [event for event in hooks.events if event[0] == "prepare"]
            assert preparations[0][2] == preparations[1][2]
        assert primary.closed == 1
        primary_events = [event[0] for event in hooks.events if event[1] == 1]
        assert primary_events == [
            "prepare",
            "barrier",
            {"provably_unsent": "unsent", "confirmed_rejection": "rejection"}.get(kind, "unknown"),
        ]
        assert not any(event[0] == "settle" and event[1] == 1 for event in hooks.events)

    asyncio.run(scenario())


@pytest.mark.parametrize("mode", ["budget", "deadline", "barrier", "partial", "fallback_failure"])
def test_failover_never_adds_unfunded_third_or_uncertain_attempt(mode):
    async def scenario():
        proof = DeliveryEvidence("confirmed_rejection", "concurrency_limit", "response", 429)
        primary = FakeClient(proof, text="already emitted" if mode == "partial" else "")
        fallback = FakeClient(
            DeliveryEvidence() if mode == "fallback_failure" else None, opencode=True
        )
        hooks = Hooks(fail_second=mode == "budget", barrier_error=mode == "barrier")
        with pytest.raises((ProviderFailure, ValueError)):
            await orchestrate(
                primary, fallback, hooks, time.monotonic() - 1 if mode == "deadline" else None
            )
        assert primary.calls <= 1 and fallback.calls <= 1
        if mode in {"budget", "barrier", "partial", "deadline"}:
            assert fallback.calls == 0

    asyncio.run(scenario())


def test_metered_consumer_close_records_unknown_after_transport_closes():
    async def scenario():
        primary, fallback, hooks = FakeClient(text="partial"), FakeClient(opencode=True), Hooks()
        stream = metered_flash_stream(
            logical_id="controlled-close",
            deadline=time.monotonic() + 1,
            primary=primary,
            fallback=fallback,
            hooks=hooks,
            messages=MESSAGES,
            max_output_tokens=2048,
        )
        assert (await anext(stream)).text == "partial"
        await stream.aclose()
        assert primary.closed == 1 and fallback.calls == 0
        assert hooks.events[-1][0] == "unknown"

    asyncio.run(scenario())


def test_attempt_identity_and_safe_logging_do_not_accept_content():
    first = AttemptSpec(
        "call",
        1,
        policy.GENNOVA_PROVIDER,
        policy.GENNOVA_MODEL,
        policy.GENNOVA_CANONICAL_ID,
        policy.GENNOVA_PRICE_VERSION,
        time.monotonic() + 1,
    )
    with pytest.raises(ValueError):
        replace(first, provider="opencode")
    record = logging.LogRecord("test", logging.ERROR, "", 1, "answer_llm_request", (), None)
    record.model, record.provider, record.provider_outcome = (
        policy.GENNOVA_MODEL,
        policy.GENNOVA_PROVIDER,
        "sent_unknown",
    )
    record.body, record.Authorization, record.html = "PRIVATE BODY", "PRIVATE KEY", "PRIVATE HTML"
    value = MetadataOnlyFormatter().format(record)
    assert policy.GENNOVA_MODEL in value and "PRIVATE" not in value


def test_evidence_without_appropriate_transport_phase_cannot_authorize_fallback():
    assert not DeliveryEvidence("provably_unsent", "connect_failed", "stream").permits_fallback
    assert not DeliveryEvidence("confirmed_rejection", "concurrency_limit").permits_fallback
    assert not DeliveryEvidence(
        "cloudflare_gateway_html", "cloudflare_gateway_html", "response", 500
    ).permits_fallback


def test_primary_cannot_settle_a_nonzero_cash_receipt_or_switch_after_receipt():
    async def scenario():
        primary, fallback, hooks = FakeClient(), FakeClient(opencode=True), Hooks()
        with pytest.raises(ProviderFailure):
            await orchestrate(primary, fallback, hooks)
        assert fallback.calls == 0
        assert hooks.events[-1][0] == "unknown"
        assert not any(event[0] == "settle" for event in hooks.events)

    asyncio.run(scenario())


def test_cross_provider_client_pair_rejected_before_prepare_or_send():
    async def scenario():
        primary, fallback, hooks = FakeClient(opencode=True), FakeClient(opencode=True), Hooks()
        with pytest.raises(ValueError, match="invalid_attempt_client_pair"):
            await orchestrate(primary, fallback, hooks)
        assert not hooks.events and primary.calls == fallback.calls == 0

    asyncio.run(scenario())


def test_local_unsent_limit_can_use_fallback_without_primary_send_barrier():
    class LocalLimit(FakeClient):
        async def stream(self, messages, **kwargs):
            self.calls += 1
            raise ProviderFailure(DeliveryEvidence("provably_unsent", "concurrency_limit", "local"))
            yield  # This is a stream, including its local refusal branch.

    async def scenario():
        primary, fallback, hooks = LocalLimit(), FakeClient(opencode=True), Hooks()
        assert (await orchestrate(primary, fallback, hooks))[-1].done
        assert [event[0] for event in hooks.events if event[1] == 1] == ["prepare", "unsent"]
        assert fallback.calls == 1

    asyncio.run(scenario())


def test_shared_deadline_expires_without_starting_fallback():
    class SlowPrimary(FakeClient):
        async def stream(self, messages, *, before_send, **kwargs):
            self.calls += 1
            await before_send()
            await asyncio.sleep(0.05)
            raise ProviderFailure(
                DeliveryEvidence("confirmed_rejection", "concurrency_limit", "response", 429)
            )
            yield

    async def scenario():
        primary, fallback, hooks = SlowPrimary(), FakeClient(opencode=True), Hooks()
        with pytest.raises(ProviderFailure):
            await orchestrate(primary, fallback, hooks, time.monotonic() + 0.01)
        assert primary.calls == 1 and fallback.calls == 0
        assert hooks.events[-1][0] == "unknown"

    asyncio.run(scenario())


def test_cancel_during_durable_prepare_releases_only_provably_unsent_intent():
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()

        class Preparing(Hooks):
            async def prepare(self, attempt):
                entered.set()
                await release.wait()
                return await super().prepare(attempt)

        primary, fallback, hooks = FakeClient(), FakeClient(opencode=True), Preparing()
        task = asyncio.create_task(orchestrate(primary, fallback, hooks))
        await entered.wait()
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert primary.calls == fallback.calls == 0
        assert [event[0] for event in hooks.events] == ["prepare", "unsent"]

    asyncio.run(scenario())


def test_settlement_is_durable_after_stream_close_despite_consumer_cancel():
    async def scenario():
        entered, release = asyncio.Event(), asyncio.Event()
        primary, fallback = (
            FakeClient(receipt=ProviderReceipt(1, 1, 0, 0)),
            FakeClient(opencode=True),
        )

        class Settling(Hooks):
            async def settle(self, attempt, handle, receipt):
                assert primary.closed == 1
                entered.set()
                await release.wait()
                await super().settle(attempt, handle, receipt)

        hooks = Settling()
        task = asyncio.create_task(orchestrate(primary, fallback, hooks))
        await entered.wait()
        task.cancel()
        release.set()
        with pytest.raises(asyncio.CancelledError):
            await task
        assert [event[0] for event in hooks.events] == ["prepare", "barrier", "settle"]
        assert fallback.calls == 0

    asyncio.run(scenario())


def test_cancellation_during_response_close_keeps_slot_until_closed():
    async def scenario():
        started, release, closed = asyncio.Event(), asyncio.Event(), asyncio.Event()

        class ClosingBody(httpx.AsyncByteStream):
            async def __aiter__(self):
                yield sse(completed())

            async def aclose(self):
                started.set()
                await release.wait()
                closed.set()

        client = Gennova9470Client(
            credential(),
            transport=httpx.MockTransport(
                lambda _: httpx.Response(
                    200, stream=ClosingBody(), headers={"content-type": "text/event-stream"}
                )
            ),
        )
        task = asyncio.create_task(collect(client))
        try:
            await started.wait()
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done() and not closed.is_set()
            release.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert closed.is_set()
        finally:
            release.set()
            await client.aclose()

    asyncio.run(scenario())
