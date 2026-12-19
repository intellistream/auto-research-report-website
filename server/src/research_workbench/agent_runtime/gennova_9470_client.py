"""Bounded, single-send self-hosted Responses adapter with sanitized evidence."""

import asyncio
import html
import json
import re
import threading
import time
from contextlib import aclosing, asynccontextmanager
from html.parser import HTMLParser
from urllib.parse import unquote

import httpx

from ..retrieval.systemone_client import _install_log_guard
from ..retrieval.transport_security import no_cookie_jar
from .answer_llm import _PublicTransport
from .model_provider_policy import (
    GENNOVA_BASE_URL,
    GENNOVA_CANONICAL_ID,
    GENNOVA_MODEL,
    GENNOVA_PRICE_VERSION,
    GENNOVA_PROVIDER,
    GENNOVA_PROXY,
    ProviderCredential,
    validate_gennova_pair,
)
from .provider_metering import DeliveryEvidence, ProviderChunk, ProviderFailure, ProviderReceipt

_PROCESS_SLOTS = threading.BoundedSemaphore(2)
_CF_CODES = {502, 503, 504, 520, 521, 522, 523, 524, 525, 526, 527, 530}
_CF_TITLES = {
    502: "bad gateway",
    503: "service unavailable",
    504: "gateway time-out",
    520: "web server is returning an unknown error",
    521: "web server is down",
    522: "connection timed out",
    523: "origin is unreachable",
    524: "a timeout occurred",
    525: "ssl handshake failed",
    526: "invalid ssl certificate",
    527: "railgun error",
    530: "origin dns error",
}
_MODEL_MARKERS = re.compile(
    r"\b(?:usage|choices|output|function_call|tool_calls|prompt_tokens|completion_tokens|"
    r"input_tokens|output_tokens|delta|reasoning_content)\b|"
    r"(?:^|[\r\n])\s*(?:data|event)\s*:|response\.",
    re.I,
)
_ESCAPES = re.compile(r"\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})")
_REMAINING_ESCAPE = re.compile(r"%[0-9a-fA-F]{2}|\\[uUxX]|&#?\w+;")
_CF_TAG_ATTRIBUTES = {
    "html": {"lang": {"en", "en-US"}},
    "div": {
        "id": {
            "cf-wrapper",
            "cf-error-details",
            "cf-error-overview",
            "cf-error-header",
            "cf-error-footer",
            "cf-browser-status",
            "cf-cloudflare-status",
            "cf-host-status",
        },
        "class": {
            "cf-error-details",
            "cf-error-overview",
            "cf-error-header",
            "cf-error-footer",
            *(f"cf-error-details cf-error-{code}" for code in _CF_CODES),
        },
    },
    "span": {"class": {"cf-ray-id", "cf-error-code"}},
    "h1": {"class": {"cf-error-title"}},
    "footer": {"class": {"cf-error-footer"}},
    "a": {
        "href": {
            "https://www.cloudflare.com/",
            "https://www.cloudflare.com/5xx-error-landing",
        }
    },
}
_CF_VOID_TEMPLATES = {
    "meta": {
        (("charset", "utf-8"),),
        (("charset", "UTF-8"),),
        (("content", "width=device-width,initial-scale=1"), ("name", "viewport")),
        (("content", "width=device-width, initial-scale=1"), ("name", "viewport")),
        (("content", "noindex, nofollow"), ("name", "robots")),
    },
    "link": {
        tuple(sorted(attributes))
        for href in ("/cdn-cgi/styles/main.css", "/cdn-cgi/styles/cf.errors.css")
        for attributes in (
            (("href", href), ("rel", "stylesheet")),
            (("href", href), ("rel", "stylesheet"), ("type", "text/css")),
        )
    },
}


class _GatewayPage(HTMLParser):
    """A deliberately narrow, reviewed subset of English CF error templates.

    Text and every attribute value must match a closed template for its tag.
    Branding, an error number or an allowed attribute name is never sufficient.
    """

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.ids, self.text, self.tags, self.stack = set(), [], [], []
        self.invalid = False

    def handle_starttag(self, tag, attrs):
        if tag not in {
            "html",
            "head",
            "title",
            "meta",
            "link",
            "body",
            "div",
            "span",
            "p",
            "h1",
            "h2",
            "h3",
            "footer",
            "a",
            "br",
            "hr",
            "strong",
        }:
            self.invalid = True
        self.tags.append(tag)
        if tag not in {"meta", "link", "br", "hr"}:
            self.stack.append(tag)
        attributes = dict(attrs)
        if len(attributes) != len(attrs) or any(value is None for value in attributes.values()):
            self.invalid = True
        elif tag in _CF_VOID_TEMPLATES:
            # Validate complete purposes, not independent name/content values.
            if tuple(sorted(attrs)) not in _CF_VOID_TEMPLATES[tag]:
                self.invalid = True
        else:
            allowed = _CF_TAG_ATTRIBUTES.get(tag, {})
            if any(value not in allowed.get(name, ()) for name, value in attrs):
                self.invalid = True
        if "id" in attributes:
            self.ids.add(attributes["id"])

    def handle_endtag(self, tag):
        if not self.stack or self.stack.pop() != tag:
            self.invalid = True

    def handle_data(self, data):
        self.text.append(data)

    def handle_comment(self, _):
        self.invalid = True


def cloudflare_gateway_html(status, headers, body):
    """Return a closed decision only after bounded, complete body collection."""
    if (
        status not in _CF_CODES
        or not isinstance(body, bytes)
        or len(body) > 32768
        or headers.get("server", "").lower() != "cloudflare"
        or headers.get("content-type", "").split(";")[0].strip().lower() != "text/html"
    ):
        return False
    try:
        value = body.decode("utf-8", errors="strict")
        for _ in range(5):
            if len(value) > 32768 or _MODEL_MARKERS.search(value):
                return False
            decoded = html.unescape(unquote(value, errors="strict"))
            decoded = _ESCAPES.sub(lambda m: chr(int(m[1] or m[2], 16)), decoded)
            decoded = decoded.replace(r"\/", "/").replace(r"\n", "\n").replace(r"\r", "\r")
            if decoded == value:
                break
            value = decoded
        else:
            return False
        if _REMAINING_ESCAPE.search(value) or _MODEL_MARKERS.search(value):
            return False
        if not re.match(r"\s*(?:<!doctype html>\s*)?<html(?:\s|>)", value, re.I):
            return False
        if not value.rstrip().lower().endswith("</html>"):
            return False
        page = _GatewayPage()
        page.feed(value)
        page.close()
        if page.invalid or page.stack or not {"cf-wrapper", "cf-error-details"} <= page.ids:
            return False
        title = re.search(r"<title[^>]*>([^<]+)</title>", value, re.I)
        if not title or str(status) not in title[1] or _CF_TITLES[status] not in title[1].lower():
            return False
        text = " ".join(" ".join(page.text).lower().split())
        if "cloudflare" not in text:
            return False
        # No arbitrary model prose, hidden text, script or payload can piggyback
        # on the reviewed page. New/localized templates require separate review.
        phrases = [
            "coder-9470.sage.org.ai",
            "cloudflare ray id",
            "performance & security by cloudflare",
            "please try again in a few minutes",
            "the web server reported a bad gateway error",
            "what happened",
            "what can i do",
            "error code",
            "your ip",
            "click to reveal",
            "cloudflare",
            "browser",
            "working",
            "host",
            "error",
            "you",
            *_CF_TITLES.values(),
        ]
        for phrase in sorted(phrases, key=len, reverse=True):
            text = text.replace(phrase, " ")
        text = re.sub(r"\b[0-9a-f]{12,32}\b", " ", text)
        return re.fullmatch(r"[\s\d:.,|()?!/\-–—]*", text) is not None
    except (ValueError, UnicodeError, TypeError):
        return False


def _unique_object(pairs):
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError("duplicate_field")
        result[key] = value
    return result


def _decode(value):
    return json.loads(
        value,
        object_pairs_hook=_unique_object,
        parse_constant=lambda _: (_ for _ in ()).throw(ValueError("invalid_number")),
    )


def classify_rejection(status, headers, body):
    if cloudflare_gateway_html(status, headers, body):
        return DeliveryEvidence(
            "cloudflare_gateway_html", "cloudflare_gateway_html", "response", status
        )
    # An empty/malformed body or a generic 429/5xx is NOT a zero-usage receipt.
    if headers.get("content-type", "").split(";")[0].strip().lower() == "application/json":
        try:
            value = _decode(body)
            code = {
                429: ("concurrency_limit", "concurrency_limit"),
                401: ("invalid_api_key", "auth_rejected"),
                403: ("access_denied", "auth_rejected"),
                404: ("model_not_found", "route_rejected"),
            }.get(status)
            # Exact machine rejection envelope; not arbitrary JSON with a code.
            if code and value == {"error": {"code": code[0]}}:
                return DeliveryEvidence("confirmed_rejection", code[1], "response", status)
        except (ValueError, UnicodeError, TypeError):
            pass
    return DeliveryEvidence("sent_unknown", "transport_unknown", "response", status)


class _Trace:
    def __init__(self, *, trusted, proxy):
        self.trusted, self.proxy, self.phase = trusted, proxy, "unknown"

    async def __call__(self, name, _info):
        if name == "connection.connect_tcp.started":
            self.phase = "connecting"
        elif name == "connection.connect_tcp.failed" and self.phase == "connecting":
            self.phase = "connect_failed"
        elif name == "connection.start_tls.started":
            self.phase = "tls"
        elif name == "connection.start_tls.complete":
            self.phase = "tls_ready"
        elif name.endswith("send_request_headers.started"):
            self.phase = (
                "connect_tunnel" if self.proxy and self.phase == "connecting" else "request"
            )

    def failure(self, error):
        if (
            self.trusted
            and self.phase == "connect_failed"
            and isinstance(error, (httpx.ConnectError, httpx.ConnectTimeout))
        ):
            return DeliveryEvidence("provably_unsent", "connect_failed", "connect_failed")
        if (
            self.trusted
            and self.proxy
            and self.phase == "connect_tunnel"
            and isinstance(error, httpx.ProxyError)
        ):
            return DeliveryEvidence("provably_unsent", "connect_tunnel_failed", "connect_tunnel")
        return DeliveryEvidence("sent_unknown", "transport_unknown", self.phase)


async def _body(response, cancel_event):
    iterator = response.aiter_bytes() if response.is_stream_consumed else response.aiter_raw()
    cancellation = asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
    pending = None
    try:
        while True:
            if cancellation is not None and cancellation.done():
                raise asyncio.CancelledError
            pending = asyncio.create_task(anext(iterator))
            if cancellation is not None:
                await asyncio.wait((pending, cancellation), return_when=asyncio.FIRST_COMPLETED)
                if cancellation.done():
                    raise asyncio.CancelledError
            try:
                yield await pending
            except StopAsyncIteration:
                return
    finally:
        tasks = [task for task in (pending, cancellation) if task is not None]
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


@asynccontextmanager
async def _response(client, request, cancel_event):
    """Cancel a delayed response-header wait without abandoning its connection."""
    send = asyncio.create_task(client.send(request, stream=True))
    cancellation = asyncio.create_task(cancel_event.wait()) if cancel_event is not None else None
    response = None
    try:
        if cancellation is not None:
            await asyncio.wait((send, cancellation), return_when=asyncio.FIRST_COMPLETED)
            if cancellation.done():
                raise asyncio.CancelledError
        response = await send
        yield response
    finally:

        async def cleanup():
            send.cancel()
            if cancellation is not None:
                cancellation.cancel()
            await asyncio.gather(
                send, *([cancellation] if cancellation is not None else []), return_exceptions=True
            )
            late = response
            if late is None and send.done() and not send.cancelled() and send.exception() is None:
                late = send.result()
            if late is not None:
                await late.aclose()

        closing = asyncio.create_task(cleanup())
        try:
            await asyncio.shield(closing)
        except asyncio.CancelledError:
            await closing
            raise


def _receipt(response):
    if not isinstance(response, dict) or response.get("status") != "completed":
        raise ValueError("incomplete_response")
    if response.get("model", GENNOVA_MODEL) != GENNOVA_MODEL:
        raise ValueError("invalid_model")
    usage = response.get("usage")
    if not isinstance(usage, dict):
        raise ValueError("missing_usage")
    details = usage.get("input_tokens_details", {})
    if not isinstance(details, dict):
        raise ValueError("invalid_usage")
    receipt = ProviderReceipt(
        usage.get("input_tokens"), usage.get("output_tokens"), details.get("cached_tokens", 0), 0
    )
    if receipt.input_tokens + receipt.output_tokens > 131072 or receipt.output_tokens > 8192:
        raise ValueError("invalid_usage")
    for item in response.get("output", []):
        if not isinstance(item, dict) or item.get("type") != "message":
            raise ValueError("unexpected_tool")
        if any(part.get("type") != "output_text" for part in item.get("content", [])):
            raise ValueError("unexpected_output")
    return receipt


class Gennova9470Client:
    provider_identity = (
        GENNOVA_PROVIDER,
        GENNOVA_MODEL,
        GENNOVA_CANONICAL_ID,
        GENNOVA_PRICE_VERSION,
    )

    def __init__(
        self,
        credential,
        *,
        proxy=GENNOVA_PROXY,
        transport=None,
        base_url=GENNOVA_BASE_URL,
        model=GENNOVA_MODEL,
    ):
        if not isinstance(credential, ProviderCredential):
            raise ValueError("invalid_gennova_credential")
        validate_gennova_pair(base_url, model, credential.provider)
        if proxy not in {None, GENNOVA_PROXY}:
            raise ValueError("invalid_gennova_proxy")
        self._credential = credential
        self._proxy = proxy
        self._trusted = transport is None
        _install_log_guard()
        adapter = transport or _PublicTransport(proxy=proxy, trust_env=False, retries=0)
        self._http = httpx.AsyncClient(
            transport=adapter,
            trust_env=False,
            follow_redirects=False,
            cookies=no_cookie_jar(),
            timeout=45.0,
        )

    def __repr__(self):
        return "Gennova9470Client(provider=gennova-9470)"

    async def aclose(self):
        await self._http.aclose()

    def payload(self, messages, *, max_output_tokens, json_mode=False):
        if type(max_output_tokens) is not int or not 1 <= max_output_tokens <= 8192:
            raise ValueError("invalid_gennova_budget")
        if not isinstance(messages, (list, tuple)) or not messages:
            raise ValueError("invalid_gennova_input")
        inputs = []
        for message in messages:
            if (
                not isinstance(message, dict)
                or set(message) != {"role", "content"}
                or message["role"] not in {"system", "developer", "user", "assistant"}
                or not isinstance(message["content"], str)
            ):
                raise ValueError("invalid_gennova_input")
            inputs.append({"role": message["role"], "content": message["content"]})
        if json_mode:
            inputs.insert(
                0,
                {
                    "role": "system",
                    "content": "Return only valid JSON matching the requested schema.",
                },
            )
        value = dict(
            model=GENNOVA_MODEL,
            input=inputs,
            stream=True,
            store=False,
            max_output_tokens=max_output_tokens,
        )
        if len(json.dumps(value, ensure_ascii=False).encode()) > 128 * 1024:
            raise ValueError("invalid_gennova_input")
        return value

    async def stream(
        self,
        messages,
        *,
        max_output_tokens=2048,
        before_send=None,
        deadline=None,
        cancel_event=None,
        json_mode=False,
    ):
        deadline = time.monotonic() + 45 if deadline is None else deadline
        if type(deadline) not in {int, float} or not 0 < deadline < float("inf"):
            raise ValueError("invalid_gennova_deadline")
        payload = self.payload(messages, max_output_tokens=max_output_tokens, json_mode=json_mode)
        acquired, failure, receipt = False, None, None
        trace = _Trace(trusted=self._trusted, proxy=self._proxy is not None)
        wait_until = min(deadline, time.monotonic() + 0.25)
        try:
            while not acquired:
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError
                if time.monotonic() >= deadline:
                    raise ProviderFailure(DeliveryEvidence("provably_unsent", "deadline", "local"))
                acquired = _PROCESS_SLOTS.acquire(blocking=False)
                if not acquired:
                    if time.monotonic() >= wait_until:
                        raise ProviderFailure(
                            DeliveryEvidence("provably_unsent", "concurrency_limit", "local")
                        )
                    await asyncio.sleep(min(0.01, max(0, wait_until - time.monotonic())))
            async with asyncio.timeout_at(deadline):
                if before_send is not None:
                    try:
                        await before_send()
                    except asyncio.CancelledError:
                        raise
                    except Exception:
                        raise ProviderFailure(
                            DeliveryEvidence("provably_unsent", "admission_denied", "local")
                        ) from None
                if cancel_event is not None and cancel_event.is_set():
                    raise asyncio.CancelledError
                headers = {
                    "Authorization": "Bearer " + self._credential.secret.value,
                    "User-Agent": "ResearchWorkbench/9470-v1",
                    "Accept": "text/event-stream",
                    "Accept-Encoding": "identity",
                }
                request = self._http.build_request(
                    "POST",
                    GENNOVA_BASE_URL + "/responses",
                    json=payload,
                    headers=headers,
                    extensions={"trace": trace},
                )
                async with _response(self._http, request, cancel_event) as response:
                    trace.phase = "response"
                    if response.headers.get("content-encoding", "identity").lower() not in {
                        "",
                        "identity",
                    }:
                        raise ProviderFailure()
                    if response.status_code != 200:
                        body = bytearray()
                        async with aclosing(_body(response, cancel_event)) as parts:
                            async for part in parts:
                                body.extend(part)
                                if len(body) > 32768:
                                    raise ProviderFailure()
                        raise ProviderFailure(
                            classify_rejection(response.status_code, response.headers, bytes(body))
                        )
                    if (
                        response.headers.get("content-type", "").split(";")[0].strip().lower()
                        != "text/event-stream"
                    ):
                        raise ProviderFailure()
                    trace.phase = "stream"
                    # Explicit close is required when completed ends before EOF.
                    parts = _body(response, cancel_event)
                    try:
                        async for chunk in self._events(parts):
                            if chunk.done:
                                receipt = chunk.receipt
                                if receipt.output_tokens > max_output_tokens:
                                    raise ProviderFailure()
                                break
                            yield chunk
                    finally:
                        await parts.aclose()
                    if receipt is None:
                        raise ProviderFailure(
                            DeliveryEvidence(reason="missing_usage", phase="stream")
                        )
        except ProviderFailure as exc:
            failure = exc.evidence
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            failure = trace.failure(exc)
        finally:
            # The response context has closed before the cross-client slot frees.
            if acquired:
                _PROCESS_SLOTS.release()
        if failure is not None:
            raise ProviderFailure(failure) from None
        yield ProviderChunk(receipt=receipt, done=True)

    async def _events(self, parts):
        buffer, data, total = bytearray(), [], 0
        event_name = None
        async for part in parts:
            total += len(part)
            if total > 2 * 1024 * 1024 or len(part) > 256 * 1024:
                raise ProviderFailure()
            buffer.extend(part)
            while b"\n" in buffer:
                line, _, rest = buffer.partition(b"\n")
                buffer = bytearray(rest)
                if len(line) > 65536:
                    raise ProviderFailure()
                line = line.rstrip(b"\r")
                if line.startswith(b"data:"):
                    data.append(line[5:].lstrip(b" "))
                    if sum(map(len, data)) > 65536:
                        raise ProviderFailure()
                elif line.startswith(b"event:"):
                    event_name = line[6:].strip().decode("ascii")
                elif not line and data:
                    event = _decode(b"\n".join(data))
                    data = []
                    kind = event.get("type") if isinstance(event, dict) else None
                    if event_name is not None and event_name != kind:
                        raise ProviderFailure()
                    event_name = None
                    if kind == "response.output_text.delta":
                        if not isinstance(event.get("delta"), str):
                            raise ProviderFailure()
                        yield ProviderChunk(text=event["delta"])
                    elif kind == "response.completed":
                        yield ProviderChunk(receipt=_receipt(event.get("response")), done=True)
                        return
                    elif kind not in {
                        "response.created",
                        "response.in_progress",
                        "response.output_item.added",
                        "response.output_item.done",
                        "response.content_part.added",
                        "response.content_part.done",
                        "response.output_text.done",
                    } or ("item" in event and event["item"].get("type") != "message"):
                        raise ProviderFailure()
                elif line and not line.startswith((b":", b"id:", b"retry:")):
                    raise ProviderFailure()
            if len(buffer) > 65536:
                raise ProviderFailure()
