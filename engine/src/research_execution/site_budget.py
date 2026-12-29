"""Meter every producer HTTP attempt without modifying the pinned producer.

Only content-free amounts reach the website. Provider traffic keeps its original
explicit proxy, redirects disabled and no implicit retries.
"""

import json
import math
import re
from contextlib import ExitStack, contextmanager
from decimal import Decimal, DecimalException
from time import monotonic

import httpx

from .budget_recovery import BudgetClient

# Reviewed paid-Go routes only. Keep the existing conservative $10/M-token
# reservation ceiling; actual cost always comes from the definitive Go receipt.
RESERVATION_NUSD_PER_TOKEN = {
    "deepseek-v4.1-flash": 10_000,
    "kimi-k2.5": 10_000,
    "kimi-k3.1-pro": 10_000,
}
# Research revisions carry the verified evidence plus the prior draft/review.
# Keep a finite envelope without clipping that context. Every encoded byte is
# still pre-reserved below at the same conservative rate before provider I/O.
MAX_MODEL_REQUEST_BYTES = 1024 * 1024


# The wallet accepts integer amounts in [0, 10**15]. Do not round the
# provider's JSON number through float or Decimal's ambient precision.
_MAX_AMOUNT = 10**15


class UnverifiedUsage(ValueError):
    """An attempted request whose response cannot support settlement."""


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise UnverifiedUsage()
    return result


def _invalid_constant(_):
    raise UnverifiedUsage()


def _cost_nusd(raw):
    if isinstance(raw, str):
        if not re.fullmatch(r"(?:0|[1-9][0-9]*)(?:[.][0-9]+)?(?:[Ee][+-]?[0-9]+)?", raw):
            raise UnverifiedUsage()
    elif type(raw) not in (int, Decimal):
        raise UnverifiedUsage()
    cost = Decimal(raw)
    if not cost.is_finite() or cost < 0:
        raise UnverifiedUsage()
    if cost.is_zero():
        return 0
    # Inspect the coefficient directly. Even a distant nonzero fractional
    # digit invalidates the fee, and extreme exponents never allocate powers.
    _, digits, exponent = cost.as_tuple()
    split = len(digits) + exponent + 9
    if not 1 <= split <= 16 or any(digits[split:]):
        raise UnverifiedUsage()
    amount = 0
    for digit in digits[:split]:
        amount = amount * 10 + digit
    amount *= 10 ** max(0, split - len(digits))
    if amount > _MAX_AMOUNT:
        raise UnverifiedUsage()
    return amount


class _Number(str):
    """Preserve the exact JSON numeric token, including any fractional tail."""


def _source(data):
    """Only retain the fee fields, after strict validation of the entire response."""
    try:
        body = json.loads(
            data.decode("utf-8"),
            parse_float=_Number,
            parse_constant=_invalid_constant,
            object_pairs_hook=_unique,
        )
        usage = body["usage"]
        return _usage_source(usage)
    except (DecimalException, ValueError, TypeError, KeyError, RecursionError):
        raise UnverifiedUsage("definitive model usage and cost required") from None


def _usage_source(usage):
    try:
        inp, out = usage["prompt_tokens"], usage["completion_tokens"]
        billing = usage["opencode"]
        raw = billing["list_cost"]
        token = str(raw) if type(raw) in (int, _Number) else json.dumps(raw)
        source = dict(
            parser="strict-json-nusd-v1",
            prompt_tokens=inp,
            completion_tokens=out,
            billing_source=billing["billing_source"],
            list_cost_token=token,
        )
        tokens, cost = verify_source(source)
        return tokens, cost, source
    except (DecimalException, ValueError, TypeError, KeyError, RecursionError):
        raise UnverifiedUsage("definitive model usage and cost required") from None


def verify_source(source):
    if (
        type(source) is not dict
        or set(source)
        != {"parser", "prompt_tokens", "completion_tokens", "billing_source", "list_cost_token"}
        or source["parser"] != "strict-json-nusd-v1"
        or source["billing_source"] not in ("go", "go-plus", "go-teams")
        or type(source["list_cost_token"]) is not str
    ):
        raise UnverifiedUsage()
    inp, out = source["prompt_tokens"], source["completion_tokens"]
    if any(type(n) is not int or n < 0 for n in (inp, out)) or inp + out > _MAX_AMOUNT:
        raise UnverifiedUsage()
    try:
        value = json.loads(
            source["list_cost_token"], parse_float=Decimal, parse_constant=_invalid_constant
        )
        return inp + out, _cost_nusd(value)
    except (DecimalException, ValueError, TypeError, RecursionError):
        raise UnverifiedUsage() from None


def _measured(data):
    return _source(data)[:2]


def _valid_json_usage(usage):
    """Keep fd30bc22's counter contract without importing the producer for JSON."""
    if not isinstance(usage, dict):
        return False

    def count(value, maximum=None):
        return type(value) is int and value >= 0 and (maximum is None or value <= maximum)

    if not all(
        count(usage.get(key)) for key in ("prompt_tokens", "completion_tokens", "total_tokens")
    ):
        return False
    prompt, completion, total = (
        usage[key] for key in ("prompt_tokens", "completion_tokens", "total_tokens")
    )
    if total <= 0 or prompt + completion != total:
        return False
    if "reasoning_tokens" in usage and not count(usage["reasoning_tokens"], completion):
        return False
    for key, maximum in (
        ("prompt_tokens_details", prompt),
        ("completion_tokens_details", completion),
    ):
        details = usage.get(key)
        if details is not None and (
            not isinstance(details, dict)
            or any(
                not count(value, completion if name == "reasoning_tokens" else maximum)
                for name, value in details.items()
                if name.endswith("_tokens")
            )
        ):
            return False
    opencode = usage.get("opencode")
    if isinstance(opencode, dict) and opencode.get("tokens") is not None:
        details = opencode["tokens"]
        if not isinstance(details, dict):
            return False
        for key, value in details.items():
            maximum = completion if key in {"reasoning", "reasoning_tokens", "output"} else prompt
            if not count(value, maximum):
                return False
    return True


class ModelRequestRejected(httpx.LocalProtocolError):
    """Admission failed before reserving or entering any provider transport."""

    def __init__(self, message, *, request):
        super().__init__(message, request=request)
        self.delivery_state = {"stage": "not_sent", "usage": "none", "retry_safe": False}


class BudgetTransport(httpx.BaseTransport):
    def __init__(
        self,
        config,
        *,
        origin,
        token,
        progress,
        journal,
        execution_id,
        upstream=None,
        callback=None,
        allowed_models=None,
        deadline=None,
    ):
        if config.provider != "opencode-go" or config.model not in RESERVATION_NUSD_PER_TOKEN:
            raise ValueError("unreviewed model budget")
        if config.base_url.rstrip("/") not in {
            "https://opencode.ai/inference/go/openai/v1",
            "https://opencode.ai/inference/go/v1",
        }:
            raise ValueError("unreviewed provider budget")
        models = {config.model} if allowed_models is None else allowed_models
        if (
            not isinstance(models, (set, frozenset))
            or not models
            or not models <= RESERVATION_NUSD_PER_TOKEN.keys()
            or config.model not in models
        ):
            raise ValueError("unreviewed model budget")
        self.allowed_models = frozenset(models)
        if deadline is not None and (
            type(deadline) not in (int, float) or not math.isfinite(deadline) or deadline <= 0
        ):
            raise ValueError("invalid research deadline")
        self.deadline = deadline
        self.config, self.progress = config, progress
        self.journal, self.execution_id = journal, execution_id
        self.upstream = upstream or httpx.HTTPTransport(
            proxy=config.proxy, trust_env=False, retries=0
        )
        self.http = httpx.Client(transport=self.upstream, trust_env=False, follow_redirects=False)
        self.callback = BudgetClient(origin, token, transport=callback)

    @property
    def exhausted(self):
        return self.callback.exhausted

    def close(self):
        self.http.close()
        self.callback.close()

    @contextmanager
    def _response(self, request):
        if self.deadline is not None:
            # The outer LLM client sees a wallet wrapper, not HTTPTransport. Apply
            # the producer's socket/DNS deadline to the actual paid transport too.
            from .http_deadline import stream_before

            with stream_before(self.http, request, self.deadline) as response:
                yield response
        else:
            response = self.upstream.handle_request(request)
            try:
                yield response, response.iter_bytes()
            finally:
                response.close()

    def _budget(self, action, **value):
        self.callback.send(action, **value)

    def _receipt(self, identity, *, tokens, cost_nusd, not_sent, source=None):
        # Save authoritative amounts before attempting an unreliable callback.
        self.journal.receipt(
            identity, tokens=tokens, cost_nusd=cost_nusd, not_sent=not_sent, source=source
        )
        self.callback.replay(self.journal, identity)

    def handle_request(self, request):
        if self.progress:
            self.progress("processing")
        encoded = request.read()
        payload = json.loads(encoded)
        output = payload.get("max_tokens")
        model = payload.get("model")
        streaming = (
            model == "kimi-k3.1-pro"
            and payload.get("stream") is True
            and payload.get("stream_options") == {"include_usage": True}
            and request.extensions.get("research_synthesis_stream") is True
            and not payload.get("tools")
        )
        if (
            request.method != "POST"
            or str(request.url) != self.config.base_url.rstrip("/") + "/chat/completions"
            or not isinstance(model, str)
            or model not in self.allowed_models
            or (payload.get("stream") is not False and not streaming)
            or len(encoded) > MAX_MODEL_REQUEST_BYTES
            or type(output) is not int
            or not 1 <= output <= 16384
        ):
            raise ModelRequestRejected("unbounded model request", request=request)
        # UTF-8 bytes plus framing bounds text tokens; no image/audio tools accepted.
        if any(not isinstance(m.get("content"), str) for m in payload.get("messages", [])):
            raise ModelRequestRejected("text-only model budget required", request=request)
        if streaming:
            try:
                from sage_vllm_daily.agents.harness import _chat_sse, _valid_usage
            except ImportError:
                # A valid producer-marked SSE request still cannot reserve or
                # send without the pinned parser. Never fall back to JSON.
                raise ModelRequestRejected(
                    "verified stream parser required", request=request
                ) from None
        tokens = len(encoded) + 1024 + output
        cost_nusd = tokens * RESERVATION_NUSD_PER_TOKEN[model]
        identity = self.journal.create(self.execution_id, tokens=tokens, cost_nusd=cost_nusd)
        try:
            self._budget("reserve", identity=identity, tokens=tokens, cost_nusd=cost_nusd)
            if self.progress:
                self.progress("processing")
            self._budget("sent", identity=identity)
            # Durable send fence, before entering the provider transport.
            self.journal.sent(identity)
            if self.progress:
                self.progress("processing")
        except BaseException:
            self._receipt(identity, tokens=0, cost_nusd=0, not_sent=True)
            raise
        with ExitStack() as stack:
            try:
                response, chunks = stack.enter_context(self._response(request))
            except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
                self._receipt(identity, tokens=0, cost_nusd=0, not_sent=True)
                raise
            data = bytearray()
            for chunk in chunks:
                data.extend(chunk)
                if len(data) > 2 * 1024 * 1024:
                    raise ValueError("model response too large")
            if response.status_code == 200:
                if streaming:
                    # Use the pinned producer's exact EOF/terminal/DONE and usage
                    # checks; preserve the original SSE bytes for its own reader.
                    usage = (
                        _chat_sse([bytes(data)], {}, monotonic(), parse_float=_Number).get("usage")
                        or {}
                    )
                    valid = _valid_usage(usage)
                else:
                    usage = json.loads(data).get("usage", {})
                    valid = _valid_json_usage(usage)
                if not valid:
                    raise UnverifiedUsage("definitive model usage required")
                tokens, cost, source = _usage_source(usage) if streaming else _source(bytes(data))
                self._receipt(
                    identity, tokens=tokens, cost_nusd=cost, not_sent=False, source=source
                )
            headers = {
                key: value
                for key, value in response.headers.items()
                if key.lower() not in {"content-encoding", "content-length"}
            }
            return httpx.Response(response.status_code, headers=headers, content=bytes(data))
