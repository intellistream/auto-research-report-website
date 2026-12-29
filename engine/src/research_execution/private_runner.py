"""Unregistered execution-side factory. Only a trusted local host constructs a runner."""

import hashlib
import html
import json
from copy import deepcopy
from dataclasses import dataclass, replace
from decimal import Decimal
from threading import Lock
from time import monotonic
from weakref import WeakSet

import httpx

from .private_budget import PrivateBudgetJournal, reconcile
from .private_transport import Approval, PrivateStopped, PrivateTransportAdapter, input_digest
from .research_policy import ResearchExecutionConfig


@dataclass(frozen=True, slots=True, repr=False)
class Policy:
    version: str
    provider: str
    model: str
    window: int
    max_cost_nusd: int
    ttl_seconds: int


@dataclass(frozen=True, slots=True, repr=False)
class Binding:
    run_id: str
    attempt_id: str
    authorization: str
    confirmation_hash: str
    manifest_id: str
    revision: int
    manifest_digest: str
    input_digest: str
    expires_at: int | float
    policy: Policy
    slots: int
    purpose: str


@dataclass(frozen=True, slots=True, repr=False)
class Claim:
    binding: Binding
    query: str
    days: int
    snapshot: dict


@dataclass(frozen=True, slots=True, repr=False)
class PrivateCall:
    run_id: str
    attempt_id: str
    identity: str
    sequence: int
    purpose: str
    phase: str
    reserved_tokens: int
    reserved_cost_nusd: int
    bound_nusd: int
    tokens: int | None
    cost_nusd: int | None
    not_sent: bool | None


@dataclass(frozen=True, slots=True, repr=False)
class Evidence:
    result_digest: str
    excluded: tuple[str, ...]
    outcome: str
    request_digest: str | None
    synthesis_digest: str | None
    identity: str | None
    fee_state: str
    before_headers_failure: bool
    call: PrivateCall | None


def _require(ok):
    if not ok:
        raise PrivateStopped()


def _digest(value):
    data = json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    )
    return hashlib.sha256(data.encode()).hexdigest()


def _unique(pairs):
    result = dict(pairs)
    _require(len(result) == len(pairs))
    return result


class _Observer:
    """Collect independent transport evidence before the producer builds its report."""

    def __init__(self, claim, key, limits):
        from sage_vllm_daily.topics import private_materials
        from sage_vllm_daily.topics.github_search_policy import KnownSecretGuard

        self.remaining = limits.max_attempts
        self.measured = None
        self.query = claim.query
        self.selected = []
        self.excluded = []
        guard = KnownSecretGuard([key])
        remaining = 24000
        for item in private_materials.snapshot(claim.snapshot).items:
            reason = private_materials._exclusion(item, guard, remaining)
            if reason == "credential_detected":
                self.excluded.append(item.evidenceId)
            else:
                _require(reason is None)
                self.selected.append(item.model_dump(exclude={"authorized"}))
                remaining -= len(item.text.encode())
        self.request_digest = self.synthesis_digest = self.identity = None
        self.outcome = None if self.selected else "all_excluded"

    def request(self, phase, payload):
        _require(self.remaining > 0 and self.request_digest is None)
        self.remaining -= 1
        if phase == "public":
            return
        lines = payload["messages"][1]["content"].split("\n")
        body = json.loads(html.unescape("\n".join(lines[1:-1])), object_pairs_hook=_unique)
        public = body["public"]
        _require(
            set(body) == {"public", "materials"}
            and set(public) == {"query", "abstract", "sections", "references"}
        )
        _require(
            public["query"] == self.query
            and self.selected
            and _digest(body["materials"]) == _digest(self.selected)
        )
        self.sources = {ref["id"] for ref in public["references"]}
        self.request_digest = _digest(body)

    def reserved(self, identity):
        _require(self.request_digest and self.identity is None)
        self.identity = identity

    def before_headers_failure(self):
        _require(self.identity and self.outcome == "delivery_unknown")
        self.outcome = "request_not_sent"

    def response(self, response):
        from sage_vllm_daily.agents.harness import _valid_usage
        from sage_vllm_daily.topics.private_materials import _Analysis

        _require(self.identity is not None and self.outcome == "delivery_unknown")
        if response.status_code != 200:
            self.outcome = "provider_rejected"
            return
        # Independently bind the complete provider response to this attempt.
        # The engine's total_tokens/adoption decision is separate from billing.
        data = json.loads(response.content, object_pairs_hook=_unique, parse_float=Decimal)
        usage = data["usage"]
        inp, out = usage["prompt_tokens"], usage["completion_tokens"]
        billing = usage["opencode"]
        _require(type(inp) is int and type(out) is int and min(inp, out) >= 0)
        _require(billing["billing_source"] in {"go", "go-plus", "go-teams"})
        cost = Decimal(str(billing["list_cost"]))
        _require(cost.is_finite() and cost >= 0)
        numerator, denominator = cost.as_integer_ratio()
        amount, fraction = divmod(numerator * 1_000_000_000, denominator)
        _require(not fraction)
        self.measured = dict(
            identity=self.identity, tokens=inp + out, cost_nusd=amount, not_sent=False
        )
        self.outcome = "response_invalid"
        try:
            (choice,) = data["choices"]
            if choice["finish_reason"] != "stop":
                return
            parsed = json.loads(choice["message"]["content"], object_pairs_hook=_unique)
            findings = _Analysis.model_validate(parsed).findings
        except (KeyError, TypeError, ValueError):
            return
        if not _valid_usage(usage):
            self.outcome = "usage_unknown"
            return
        if [r.evidenceId for r in findings] != [i["evidenceId"] for i in self.selected]:
            return
        if any(
            len(set(r.sourceIds)) != len(r.sourceIds) or not set(r.sourceIds) <= self.sources
            for r in findings
        ):
            return
        self.synthesis_digest = _digest(parsed)
        self.outcome = "consumed"

    def evidence(self, raw, calls, binding, journal):
        _require(self.outcome and len(raw) <= 8 * 1024 * 1024)
        fee = "no_call"
        fact = None
        unsent = self.outcome == "request_not_sent"
        if self.identity is not None:
            (call,) = calls
            _require(
                call["identity"] == self.identity
                and call["phase"] in {"pending", "settled", "sent_unknown"}
                and call["purpose"] == "private"
            )
            fact = PrivateCall(binding.run_id, binding.attempt_id, **call)
            fee = "pending"
            expected = (
                dict(identity=self.identity, tokens=0, cost_nusd=0, not_sent=True)
                if unsent
                else self.measured
            )
            if expected is None:
                _require(
                    self.outcome in ("delivery_unknown", "provider_rejected")
                    and fact.phase == "sent_unknown"
                )
            else:
                if fact.phase == "settled":
                    actual = dict(
                        identity=fact.identity,
                        tokens=fact.tokens,
                        cost_nusd=fact.cost_nusd,
                        not_sent=fact.not_sent,
                    )
                    fee = "void" if unsent else "settled"
                else:
                    _require(fact.phase == "pending")
                    (actual,) = journal.pending(self.identity)
                _require(
                    type(actual["tokens"]) is int
                    and type(actual["cost_nusd"]) is int
                    and actual["not_sent"] is expected["not_sent"]
                    and actual == expected
                )
        else:
            _require(not calls and self.outcome == "all_excluded")
        # The envelope can veto a transport finding, never establish one.
        report = json.loads(raw, object_pairs_hook=_unique)["privateReport"]
        if self.synthesis_digest:
            _require(self.synthesis_digest == _digest(report["privateSynthesis"]))
        else:
            _require(report["privateSynthesis"] is None)
        expected = {i["evidenceId"]: self.outcome for i in self.selected}
        expected.update(dict.fromkeys(self.excluded, "credential_detected"))
        for row in report["materialReceipts"]:
            _require(expected.pop(row["evidenceId"]) == (row["reason"] or row["status"]))
        _require(not expected)
        return Evidence(
            hashlib.sha256(raw).hexdigest(),
            tuple(self.excluded),
            self.outcome,
            self.request_digest,
            self.synthesis_digest,
            self.identity,
            fee,
            unsent,
            fact,
        )


_port_lock = Lock()
_bound = WeakSet()


class PrivateRunner:
    """One local duplex session and dedicated channels. run() returns no private data."""

    def __init__(
        self,
        store,
        policy,
        control,
        *,
        provider,
        retrieval,
        callback,
        api_key,
        token,
        limits,
        boundary=None,
    ):
        channels = (provider, retrieval, callback)
        with _port_lock:
            _require(
                len(set(channels)) == 3
                and all(isinstance(c, httpx.BaseTransport) and c not in _bound for c in channels)
            )
            _bound.update(channels)
        self._limits = limits
        self._boundary = boundary
        self.store, self.policy = store, policy
        self._claim, self._check = control.claim, control.check
        self._admit, self._seal = control.admit, control.seal
        self._ports = dict(
            provider=provider,
            retrieval=retrieval,
            callback=callback,
            api_key=api_key,
            token=token,
            origin="http://127.0.0.1:8767",
        )
        self._once = Lock()

    def run(self):
        _require(self._once.acquire(blocking=False))
        try:
            self._run()
            return
        except Exception:
            pass
        raise PrivateStopped()

    def _run(self):
        claim = deepcopy(self._claim())
        _require(type(claim) is Claim and type(claim.binding) is Binding)
        b = claim.binding
        p = self.policy
        _require(
            type(p) is Policy
            and type(b.policy) is Policy
            and b.policy == p
            and p.provider == "opencode-go"
            and all(
                type(n) is int
                for n in (
                    b.policy.window,
                    b.policy.max_cost_nusd,
                    b.policy.ttl_seconds,
                )
            )
            and b.purpose == "public_research_and_one_private_comparison_v1"
            and type(b.expires_at) in (float, int)
            and 4096 <= p.window <= 128000
            and 0 < p.ttl_seconds <= 900
            and 0 < b.expires_at - self.store.clock() <= p.ttl_seconds
            and type(self._limits) is ResearchExecutionConfig
            and type(b.confirmation_hash) is str
            and len(b.confirmation_hash) == 64
            and all(c in "0123456789abcdef" for c in b.confirmation_hash)
            and type(p.version) is str
            and p.version.strip()
            and type(b.slots) is int
            and b.slots == 1
        )
        _require(
            type(b.revision) is int
            and b.revision > 0
            and all(type(s) is str and s.strip() for s in (b.manifest_id, b.authorization))
        )
        _require(type(claim.query) is str and type(claim.days) is int and 1 <= claim.days <= 365)
        _require(
            claim.snapshot["manifestDigest"] == b.manifest_digest
            and input_digest(claim.query, claim.days, claim.snapshot) == b.input_digest
        )
        grant = Approval(b.run_id, b.attempt_id, b.input_digest, p.model, p.window)
        journal = PrivateBudgetJournal(
            self.store, grant, expires_at=int(b.expires_at), cap_nusd=p.max_cost_nusd
        )
        if self._boundary is not None:
            journal.boundary = self._boundary
            self._boundary.bind(claim, journal)
        status = "failed"
        try:
            seconds = min(self._limits.max_seconds, int(b.expires_at - self.store.clock()))
            _require(seconds > 0)
            end = monotonic() + seconds
            observer = _Observer(claim, self._ports["api_key"], self._limits)

            def cancelled():
                nonlocal status
                try:
                    if (
                        status != "cancelled"
                        and monotonic() < end
                        and self._check(b) is True
                        and monotonic() < end
                        and self.store.clock() < b.expires_at
                    ):
                        return False
                except Exception:
                    pass
                status = "cancelled"
                return True

            _require(not cancelled())

            def authorize(actual, before, check):
                return (
                    actual is grant and before is admit and check is cancelled and not cancelled()
                )

            def running_index():
                index = reconcile(self.store, b.run_id, b.attempt_id)
                _require(
                    index["status"] == "running"
                    and index["run_id"] == b.run_id
                    and index["attempt_id"] == b.attempt_id
                )
                _require(all(c["phase"] != "conflict" for c in index["calls"]))
                return index

            def admit():
                _require(not cancelled() and observer.request_digest and observer.outcome is None)
                (call,) = (c for c in running_index()["calls"] if c["purpose"] == "private")
                _require(call["phase"] == "sent_unknown")
                _require(observer.identity == call["identity"])
                observer.outcome = "delivery_unknown"
                _require(self._admit(b, observer.identity, observer.request_digest) is True)

            adapter = PrivateTransportAdapter(
                grant,
                authorize=authorize,
                journal=journal,
                limits=replace(self._limits, max_seconds=seconds),
                observer=observer,
                **self._ports,
            )
            access = adapter.new_access()
            model = adapter.new_model(before_send=admit, cancelled=cancelled)
            result = adapter.run_query(
                claim.query,
                days=claim.days,
                model=model,
                private_context=claim.snapshot,
                private_access=access,
                private_context_options=adapter.options,
            )
            _require(not cancelled())
            journal.check()
            raw = access.read_json(result)
            _require(not cancelled())
            journal.check()
            index = running_index()
            calls = [c for c in index["calls"] if c["purpose"] == "private"]
            proof = observer.evidence(raw, calls, b, journal)
            _require(not cancelled())
            status = "complete"
        finally:
            journal.finish(status)

        # Completion closes execution, not delivery. finish may preserve an
        # earlier terminal state or record expiry. Re-read every charge after
        # commit, with no store transaction spanning either control callback.
        _require(not cancelled())
        terminal = reconcile(self.store, b.run_id, b.attempt_id)
        _require(_digest(terminal) == _digest(dict(index, status="complete")))
        _require(self._seal(b, raw, proof) is True)
