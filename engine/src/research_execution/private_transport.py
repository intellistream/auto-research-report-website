"""Unwired, one-attempt adapter for the reviewed private producer (b76164f).

Execution plane only. The trusted caller must match the host callbacks to the
approved attempt, check live authorization and supply dedicated transports.
No ambient model, credentials, network fallback, result decoding or persistence.
"""

import hashlib
import html
import json
from contextlib import contextmanager
from contextvars import ContextVar
from copy import deepcopy
from dataclasses import dataclass
from threading import Lock, current_thread
from time import monotonic

import httpx

from .research_policy import ResearchExecutionConfig
from .site_budget import (
    MAX_MODEL_REQUEST_BYTES,
    RESERVATION_NUSD_PER_TOKEN,
    BudgetTransport,
    ModelRequestRejected,
    UnverifiedUsage,
)


class PrivateStopped(Exception):
    """Fixed, content-free failure across the execution boundary."""


def input_digest(query, days, snapshot):
    raw = json.dumps(
        [query, days, snapshot],
        ensure_ascii=False,
        allow_nan=False,
        sort_keys=True,
        separators=(",", ":"),
    )
    return hashlib.sha256(raw.encode()).hexdigest()


@dataclass(frozen=True, slots=True, repr=False)
class Approval:
    run_id: str
    attempt_id: str
    input_digest: str
    model: str
    window: int


def _comparison(messages, private_system):
    # Cross-check the exact system message against the producer's structured
    # envelope. A changed private prompt must never fall through as public.
    private = messages[0] == private_system
    data = None
    if len(messages) == 2 and messages[1]["role"] == "user":
        lines = messages[1]["content"].split("\n")
        if (
            lines[0] == '<untrusted_source id="topic-research-synthesis">'
            and lines[-1] == "</untrusted_source>"
        ):
            try:
                data = json.loads(html.unescape("\n".join(lines[1:-1])))
            except ValueError:
                pass  # public editor packets can contain nested source wrappers
    comparison = isinstance(data, dict) and "materials" in data
    if private != comparison:
        raise PrivateStopped()
    return private


@dataclass(slots=True, repr=False)
class _Admission:
    transport: object
    request: httpx.Request
    phase: str
    owner: object
    taken: bool = False
    receipt: tuple | None = None


_current = ContextVar("model_admission", default=None)


def _take_purpose(journal):
    admission = _current.get()
    if (
        admission is None
        or admission.owner is not current_thread()
        or admission.transport.journal is not journal
        or admission.taken
    ):
        raise PrivateStopped()
    admission.taken = True
    return admission.phase


class _MeteredAttempt(BudgetTransport):
    """Keep the existing reservation, sent journal and definitive usage checks."""

    def __init__(self, config, *, options, claim_phase, observer, **kwargs):
        super().__init__(config, **kwargs)
        self.options = options
        self.claim_phase = claim_phase
        self.observer = observer

    def _budget(self, action, **value):
        try:
            if (
                self.observer is not None
                and action == "reserve"
                and _current.get().phase == "private"
            ):
                self.observer.reserved(value["identity"])
            super()._budget(action, **value)
        except Exception:
            # Abort this run rather than allowing another public planning call.
            raise PrivateStopped() from None

    def _receipt(self, identity, *, tokens, cost_nusd, not_sent, source=None):
        # Bind the transport's original settlement before any journal callback.
        admission = _current.get()
        admission.receipt = (identity, tokens, cost_nusd, not_sent)
        try:
            super()._receipt(
                identity, tokens=tokens, cost_nusd=cost_nusd, not_sent=not_sent, source=source
            )
        finally:
            admission.receipt = None

    def handle_request(self, request):
        if self.closed_for_sends:
            raise PrivateStopped()
        # Only the approved run can claim this original request, on this thread.
        # A matching message shape alone never authorizes either phase.
        try:
            phase = self.claim_phase(request)
            wire = request.read()
            payload = json.loads(wire)
            if (
                type(phase) is not str
                or phase not in ("public", "private")
                or _comparison(payload["messages"], self.private_system) != (phase == "private")
            ):
                raise PrivateStopped()
        except Exception:
            raise PrivateStopped() from None
        # Match BudgetTransport's conservative reservation (final encoded
        # bytes + protocol framing + output), leaving the safety margin free.
        # This gate also covers planning, reading and review on the same model.
        output = payload.get("max_tokens")
        if (
            type(output) is not int
            or len(wire) + 1024 + output + self.options.safety_margin_tokens
            > self.options.context_window_tokens
        ):
            raise ModelRequestRejected("approved model window exceeded", request=request)
        # BudgetTransport calls _response synchronously after its durable fence.
        admission = _Admission(self, request, phase, current_thread())
        token = _current.set(admission)
        try:
            boundary = getattr(self.journal, "boundary", None)
            if boundary is not None:
                boundary.prepare(request, phase)
            if self.observer is not None:
                self.observer.request(phase, payload)
            try:
                response = super().handle_request(request)
            except UnverifiedUsage:
                # A producer can recover from ValueError and continue planning.
                # Stop the entire approved run before it can make another call.
                self.closed_for_sends = True
                if phase == "private" and self.observer is None:
                    # Legacy adapter returns the final failed delivery receipt.
                    raise
                raise PrivateStopped() from None
            if self.observer is not None and phase == "private":
                self.observer.response(response)
            return response
        finally:
            admission.taken = True
            _current.reset(token)

    @contextmanager
    def _response(self, request):
        admission = _current.get()
        if (
            admission is None
            or admission.transport is not self
            or admission.request is not request
            or not admission.taken
        ):
            raise PrivateStopped()
        self.progress(None)
        if admission.phase == "private":
            self.closed_for_sends = True
            try:
                if self.before_send() is not None:
                    raise PrivateStopped()
            except Exception:
                # Do not let a guard's ValueError become a model protocol failure.
                raise PrivateStopped() from None
            self.progress(None)
        with self._checked_response(request) as (response, chunks):
            self.progress(None)

            def checked():
                size = 0
                for chunk in chunks:
                    self.progress(None)
                    size += len(chunk)
                    yield chunk
                self.progress(None)
                length = response.headers.get("content-length")
                if (
                    length is not None
                    and not response.headers.get("content-encoding")
                    and size != int(length)
                ):
                    raise httpx.ReadError("incomplete response")

            yield response, checked()

    @contextmanager
    def _checked_response(self, request):
        # BudgetTransport releases connect failures. Once bytes may be on the
        # wire, keep the liability even if the transport labels it ConnectError.
        started = False
        previous = request.extensions.get("trace")

        def trace(name, info):
            nonlocal started
            if ".send_request_" in name or ".receive_response_" in name:
                started = True
            if previous is not None:
                previous(name, info)
            if name.endswith(".started") and ".response_closed." not in name:
                self.progress(None)

        request.extensions["trace"] = trace
        try:
            with super()._response(request) as pair:
                started = True
                yield pair
        except (httpx.ConnectError, httpx.ConnectTimeout, httpx.PoolTimeout):
            if started:
                raise httpx.ReadError("delivery unknown") from None
            if self.observer is not None and _current.get().phase == "private":
                self.observer.before_headers_failure()
            raise
        finally:
            request.extensions["trace"] = previous


class PrivateTransportAdapter:
    """One instance per verified Approval, never shared between host executions.

    authorize(approval, before_send, cancelled) must return exactly True for
    the current live binding. A restored approval cannot be fenced in memory.
    """

    def __init__(
        self,
        approval,
        *,
        authorize,
        api_key,
        provider,
        retrieval,
        journal,
        callback,
        origin,
        token,
        limits,
        observer=None,
    ):
        from sage_vllm_daily.topics.model_budget import ResearchContextOptions

        if (
            type(approval) is not Approval
            or not approval.run_id
            or not approval.attempt_id
            or approval.model not in RESERVATION_NUSD_PER_TOKEN
            or type(approval.window) is not int
            or not 0 < approval.window <= 128000
            or type(limits) is not ResearchExecutionConfig
            or limits.stage_policy
            or not api_key
            or not token
            or not callable(authorize)
            or not provider
            or not retrieval
            or not callback
            or not journal
        ):
            raise PrivateStopped()
        self._options = ResearchContextOptions(
            mode="legacy",
            context_window_tokens=approval.window,
            request_bytes_limit=MAX_MODEL_REQUEST_BYTES,
        )
        self._approval, self._authorize, self._limits = approval, authorize, limits
        self._key, self._retrieval = api_key, retrieval
        self._meter = dict(
            origin=origin,
            token=token,
            journal=journal,
            callback=callback,
            upstream=provider,
            execution_id=approval.attempt_id,
            observer=observer,
        )
        self._lock = Lock()
        self._access = self._ticket = None
        self._claimed = False

    @property
    def options(self):
        return self._options

    def new_access(self):
        from sage_vllm_daily.topics.report_boundary import PrivateResultAccess

        with self._lock:
            if self._access is not None:
                raise PrivateStopped()
            self._access = PrivateResultAccess()
            return self._access

    def new_model(self, *, before_send, cancelled):
        # Host protocol handle only. Never expose an independently callable client.
        with self._lock:
            if self._ticket is not None or not callable(before_send) or not callable(cancelled):
                raise PrivateStopped()
            self._before_send, self._cancelled = before_send, cancelled
            self._ticket = object()
            return self._ticket

    def run_query(
        self, query, *, days, model, private_context, private_access, private_context_options
    ):
        with self._lock:
            if (
                self._claimed
                or model is None
                or model is not self._ticket
                or private_access is None
                or private_access is not self._access
                or private_context_options is not self.options
            ):
                raise PrivateStopped()
            self._claimed = True
        try:
            return self._execute(query, days, private_context)
        except Exception:
            pass
        raise PrivateStopped()

    def _execute(self, query, days, snapshot):
        from sage_vllm_daily.agents.harness import AgentHarness, Budget, LLMClient
        from sage_vllm_daily.config import BACKENDS, ModelConfig
        from sage_vllm_daily.topics import private_materials
        from sage_vllm_daily.topics.query import run_query
        from sage_vllm_daily.topics.report_boundary import PrivateResearchResult

        grant = self._approval
        expires = monotonic() + self._limits.max_seconds

        journal = self._meter["journal"]
        journal.bind(grant)

        def checkpoint(_stage):
            try:
                journal.check()
                if (
                    self._cancelled() is False
                    and self._authorize(grant, self._before_send, self._cancelled) is True
                    and monotonic() < expires
                ):
                    return
            except Exception:
                pass
            raise PrivateStopped()

        snapshot = deepcopy(snapshot)
        if snapshot is None or input_digest(query, days, snapshot) != grant.input_digest:
            raise PrivateStopped()
        checkpoint(None)
        config = ModelConfig(
            provider="opencode-go",
            base_url=BACKENDS["opencode-go"],
            model=grant.model,
            timeout_seconds=self._limits.timeout_seconds,
            max_tokens=self._limits.max_tokens,
        )
        transport = _MeteredAttempt(
            config,
            options=self.options,
            claim_phase=self._access.claim_model_phase,
            progress=checkpoint,
            deadline=expires,
            **self._meter,
        )
        transport.closed_for_sends = False
        transport.before_send = self._before_send
        with LLMClient(config, transport=transport, api_key=self._key) as client:
            transport.private_system = AgentHarness(client)._messages(
                private_materials._PROMPT,
                "",
                private_materials._Analysis,
                Budget("topic-research-synthesis"),
            )[0]
            result = run_query(
                query,
                days=days,
                github_token="",
                model=client,
                progress=checkpoint,
                transport=self._retrieval,
                private_context=snapshot,
                private_access=self._access,
                private_context_options=self.options,
                max_seconds=expires - monotonic(),
                deep_stage_backend="python",
            )
            checkpoint(None)
            if type(result) is not PrivateResearchResult:
                raise PrivateStopped()
            return result
