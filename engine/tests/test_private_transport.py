"""Offline execution-only tests against private producer b76164f, outside the live lock."""

import hashlib
import json
import logging
from types import SimpleNamespace

import httpx
import pytest
from research_execution.private_transport import (
    Approval,
    PrivateStopped,
    PrivateTransportAdapter,
    _MeteredAttempt,
    input_digest,
)
from research_execution.research_policy import ResearchExecutionConfig

pytest.importorskip("sage_vllm_daily.topics.private_materials", reason="requires private producer")
from sage_vllm_daily.topics import query
from sage_vllm_daily.topics.report_boundary import PrivateResultAccess

SECRET = "PRIVATE-SYNTHETIC-271"


class Journal:
    def __init__(self):
        self.rows = {}

    def bind(self, approval):
        pass

    def check(self):
        pass

    def create(self, execution_id, **amounts):
        from research_execution.private_transport import _take_purpose

        _take_purpose(self)
        assert execution_id == "attempt-1"
        identity = str(len(self.rows))
        self.rows[identity] = "preparing"
        return identity

    def sent(self, identity):
        self.rows[identity] = "sent_unknown"

    def receipt(self, identity, *, source=None, **amounts):
        self.rows[identity] = dict(identity=identity, **amounts)

    def pending(self, identity):
        return [self.rows[identity]]

    def acknowledge(self, identity):
        self.rows[identity] = "settled"


class Body(httpx.SyncByteStream):
    def __init__(self, state, content):
        self.state, self.content = state, content

    def __iter__(self):
        yield self.content[:12]
        self.state.cancelled = True
        yield self.content[12:]
        pytest.fail("continued reading after cancellation")

    def close(self):
        self.state.closed = True


def fixture(
    monkeypatch,
    *,
    failure=None,
    window=128000,
    topic="分析 KV cache",
    days=1,
    attempt_id="attempt-1",
    run_id="run-1",
    journal_factory=None,
    multiple=False,
):
    monkeypatch.setattr(query, "MINIMUM_INTERVAL_SECONDS", 0)
    state = SimpleNamespace(
        cancelled=False, closed=False, events=[], public=[], budget=[], journal=Journal()
    )
    state.topic = topic
    state.wires = []
    text = SECRET
    snapshot = {
        "manifestDigest": "b" * 64,
        "items": [
            dict(
                evidenceId="note-1",
                pinnedRevision="r1",
                contentDigest="a" * 64,
                textDigest=hashlib.sha256(text.encode()).hexdigest(),
                kind="project_note",
                locator="section-1",
                text=text,
                authorized=failure != "excluded",
            )
        ],
    }
    if multiple:
        note = snapshot["items"][0]
        snapshot["items"].extend(
            [
                dict(note, evidenceId="excluded", authorized=False, text=""),
                dict(note, evidenceId="note-2", pinnedRevision="r2"),
            ]
        )
    grant = Approval(
        run_id,
        attempt_id,
        input_digest(topic, days, snapshot),
        "deepseek-v4.1-flash",
        window,
    )

    def retrieve(request):
        state.public.append(str(request.url))
        if request.url.host == "api.github.com":
            return httpx.Response(
                200, json={"total_count": 0, "incomplete_results": False, "items": []}
            )
        return httpx.Response(200, text='<feed xmlns="http://www.w3.org/2005/Atom"/>')

    def before_send():
        state.events.append("gate")
        if failure == "gate":
            raise ValueError(SECRET)
        if failure == "cancel_gate":
            state.cancelled = True

    def cancelled():
        return state.cancelled

    def authorize(actual, before, check):
        if failure == "post_response" and "private" in state.events:
            return False
        if failure == "revoked" and "gate" in state.events:
            return False
        return (
            actual == grant and before is before_send and check is cancelled and failure != "deny"
        )

    def callback(request):
        action = request.url.path.rsplit("/", 1)[-1]
        state.events.append(action)
        state.budget.append(json.loads(request.content))
        return httpx.Response(429 if failure == "reserve" and action == "reserve" else 200, json={})

    def provider(request):
        state.wires.append(request.content)
        payload = json.loads(request.content)
        assert payload["model"] == grant.model
        private = SECRET in request.content.decode()
        if private:
            assert state.events[-1] == "gate"
            state.events.append("private")
            if failure == "headers":
                request.extensions["trace"]("http11.send_request_headers.started", {})
                raise httpx.ConnectError(SECRET)
            if failure == "timeout":
                raise httpx.ReadTimeout(SECRET)
            if failure == "reject":
                return httpx.Response(503)
        else:
            state.public.append(payload)
            state.events.append("public")
        output = (
            {"findings": [dict(evidenceId="note-1", analysis=SECRET, sourceIds=[])]}
            if private
            else {}
        )
        if private and multiple:
            output["findings"].append(dict(evidenceId="note-2", analysis=SECRET, sourceIds=[]))
        if private and failure == "wrong_id":
            output["findings"][0]["evidenceId"] = "other"
        data = {"choices": [{"message": {"content": json.dumps(output)}, "finish_reason": "stop"}]}
        if not (private and failure == "usage"):
            data["usage"] = {
                "prompt_tokens": 23,
                "completion_tokens": 5,
                "total_tokens": 28,
                "opencode": {"billing_source": "go", "list_cost": "0.00001"},
            }
        if private and failure == "truncated":
            return httpx.Response(200, json=data, headers={"content-length": "99999"})
        if private and failure == "cancel_body":
            return httpx.Response(200, stream=Body(state, json.dumps(data).encode()))
        return httpx.Response(200, json=data)

    if journal_factory:
        state.journal = journal_factory(grant)
    adapter = PrivateTransportAdapter(
        grant,
        authorize=authorize,
        api_key="fixture-7sVxA03_h7",
        provider=httpx.MockTransport(provider),
        retrieval=httpx.MockTransport(retrieve),
        callback=httpx.MockTransport(callback),
        journal=state.journal,
        origin="http://127.0.0.1:8767",
        token="fake-budget-token",
        limits=ResearchExecutionConfig(max_seconds=60),
    )
    state.adapter = adapter
    state.kw = dict(
        days=days,
        private_context=snapshot,
        private_access=adapter.new_access(),
        model=adapter.new_model(before_send=before_send, cancelled=cancelled),
        private_context_options=adapter.options,
    )
    return state


def execute(state):
    return state.adapter.run_query(state.topic, **state.kw)


def test_private_delivery(monkeypatch, caplog, tmp_path):
    monkeypatch.chdir(tmp_path)
    caplog.set_level(logging.DEBUG)
    state = fixture(monkeypatch)
    result = execute(state)
    assert state.events[-5:] == ["reserve", "sent", "gate", "private", "settle"]
    assert state.events.count("gate") == state.events.count("private") == 1
    assert "public" in state.events and state.events.index("public") < state.events.index("gate")
    with pytest.raises(ValueError):
        PrivateResultAccess().read_json(result)
    with pytest.raises(TypeError):
        json.dumps(result)
    private = json.loads(state.kw["private_access"].read_json(result))
    assert private["privateTrace"]
    report = private["privateReport"]
    assert report["privateSynthesis"]["findings"][0]["analysis"] == SECRET
    assert (
        report["materialReceipts"][0]["consumedDigest"]
        == hashlib.sha256(SECRET.encode()).hexdigest()
    )
    outside = str((state.budget, state.public, result, caplog.text))
    for marker in (
        SECRET,
        "note-1",
        "section-1",
        report["version"],
        report["manifestDigest"],
        report["materialReceipts"][0]["consumedDigest"],
        private["privateTrace"][-1]["request_hash"],
    ):
        assert marker not in outside
    assert not list(tmp_path.iterdir())
    with pytest.raises(PrivateStopped):
        execute(state)


@pytest.mark.parametrize("failure", ["timeout", "usage", "reject", "headers", "truncated"])
def test_unknown_or_rejected_never_replays(monkeypatch, failure):
    state = fixture(monkeypatch, failure=failure)
    result = execute(state)
    report = json.loads(state.kw["private_access"].read_json(result))["privateReport"]
    receipt = report["materialReceipts"][0]
    assert receipt["status"] == "failed" and receipt["consumedDigest"] is None
    assert receipt["reason"] == ("provider_rejected" if failure == "reject" else "delivery_unknown")
    with pytest.raises(PrivateStopped):
        execute(state)
    assert state.events.count("private") == state.events.count("gate") == 1
    assert list(state.journal.rows.values())[-1] == "sent_unknown"


@pytest.mark.parametrize(
    "failure",
    [
        "deny",
        "revoked",
        "reserve",
        "gate",
        "cancel_gate",
        "cancel_body",
        "mismatch",
        "access",
        "ticket",
    ],
)
def test_revoke_or_swap(monkeypatch, caplog, failure):
    state = fixture(monkeypatch, failure=failure)
    if failure == "mismatch":
        state.kw["private_context"]["items"][0]["text"] = "changed"
    if failure == "access":
        state.kw["private_access"] = PrivateResultAccess()
    if failure == "ticket":
        state.kw["model"] = object()
    with pytest.raises(PrivateStopped) as err:
        execute(state)
    assert SECRET not in str(err.value) + caplog.text
    if failure == "cancel_body":
        assert state.closed and state.events.count("private") == 1
    else:
        assert "private" not in state.events


def test_small_window(monkeypatch):
    state = fixture(monkeypatch, window=4096)
    result = execute(state)
    envelope = json.loads(state.kw["private_access"].read_json(result))
    assert [(r["card_id"], r["status"]) for r in envelope["privateTrace"]] == [
        ("topic-query-plan", "request_rejected")
    ]
    assert envelope["privateReport"]["materialReceipts"][0]["reason"] == "not_sent_context_limit"
    assert not state.wires and not state.events and not state.budget and not state.journal.rows


def test_excluded_has_no_private_send_or_reservation(monkeypatch):
    state = fixture(monkeypatch, failure="excluded")
    report = json.loads(state.kw["private_access"].read_json(execute(state)))["privateReport"]
    assert report["materialReceipts"][0]["status"] == "excluded"
    assert state.events == ["reserve", "sent", "public", "settle"]


def test_complete_but_invalid_response_only_settles_usage(monkeypatch):
    state = fixture(monkeypatch, failure="wrong_id")
    report = json.loads(state.kw["private_access"].read_json(execute(state)))["privateReport"]
    assert report["privateSynthesis"] is None
    assert report["materialReceipts"][0]["reason"] == "response_invalid"
    assert state.events.count("private") == 1 and state.events[-1] == "settle"


def test_revoked_after_send_cannot_release_or_repeat(monkeypatch):
    state = fixture(monkeypatch, failure="post_response")
    for _ in range(2):
        with pytest.raises(PrivateStopped):
            execute(state)
    assert state.events.count("gate") == state.events.count("private") == 1


@pytest.mark.parametrize("change", ["system", "wrapper", "extra_header"])
def test_changed_private_envelope_stops_before_reservation(monkeypatch, change):
    from sage_vllm_daily.agents.harness import AgentHarness

    original = AgentHarness._messages

    def changed(self, system, user, schema, budget):
        messages = original(self, system, user, schema, budget)
        if SECRET in user:
            if change == "system":
                messages[0]["content"] = "changed"
            elif change == "wrapper":
                messages[1]["content"] = user
            else:
                # Both legacy message checks now look public.
                messages.insert(0, {"role": "system", "content": "extra trusted header"})
        return messages

    monkeypatch.setattr(AgentHarness, "_messages", changed)
    state = fixture(monkeypatch)
    with pytest.raises(PrivateStopped):
        execute(state)
    assert state.events == ["reserve", "sent", "public", "settle"]
    assert len(state.journal.rows) == len(state.wires) == 1


@pytest.mark.parametrize("fault", ["missing", "wrong_access", "claimed", "invalid", "private"])
def test_unverified_planning_never_reserves(monkeypatch, fault):
    state = fixture(monkeypatch)
    handle = _MeteredAttempt.handle_request
    attempts = []

    def intercept(self, request):
        attempts.append(request)
        if fault == "missing":
            del self.claim_phase
        elif fault == "wrong_access":
            self.claim_phase = PrivateResultAccess().claim_model_phase
        elif fault == "claimed":
            assert self.claim_phase(request) == "public"
        else:
            self.claim_phase = lambda _: fault
        return handle(self, request)

    monkeypatch.setattr(_MeteredAttempt, "handle_request", intercept)
    with pytest.raises(PrivateStopped):
        execute(state)
    assert len(attempts) == 1
    assert not state.wires and not state.events and not state.budget and not state.journal.rows


def test_original_request_cannot_cross_attempts(monkeypatch):
    handle = _MeteredAttempt.handle_request
    captured = []

    def intercept(self, request):
        captured.append(request)
        return handle(self, captured[0])

    monkeypatch.setattr(_MeteredAttempt, "handle_request", intercept)
    # Stop the first attempt after its public request so the next run can
    # replay that same object against an otherwise identical public plan.
    first = fixture(monkeypatch, failure="excluded")
    execute(first)
    assert first.events == ["reserve", "sent", "public", "settle"]
    second = fixture(monkeypatch, failure="excluded", attempt_id="attempt-2")
    with pytest.raises(PrivateStopped):
        execute(second)
    original, current = captured
    assert original is not current and original.content == current.content
    assert not second.wires and not second.events and not second.budget and not second.journal.rows


def test_private_claim_cannot_be_downgraded(monkeypatch):
    state = fixture(monkeypatch)
    claim = PrivateResultAccess.claim_model_phase
    phases = []

    def downgrade(self, request):
        phases.append(claim(self, request))
        return "public"

    monkeypatch.setattr(PrivateResultAccess, "claim_model_phase", downgrade)
    with pytest.raises(PrivateStopped):
        execute(state)
    assert phases == ["public", "private"]
    assert state.events == ["reserve", "sent", "public", "settle"]
    assert len(state.journal.rows) == len(state.wires) == 1


def test_planning_window_exact_fit_and_escape_expansion(monkeypatch):
    plain = "分析 KV cache " + "x" * 40
    expanded = "分析 KV cache " + "&" * 40
    baseline = fixture(monkeypatch, topic=plain)
    execute(baseline)
    plan = baseline.wires[0]
    assert json.loads(plan)["max_tokens"] == 6000
    limit = len(plan) + 1024 + 6000 + baseline.adapter.options.safety_margin_tokens
    exact = fixture(monkeypatch, topic=plain, window=limit)
    execute(exact)
    assert exact.wires == [plan]
    assert exact.events == ["reserve", "sent", "public", "settle"]
    assert exact.budget[0]["tokens"] == len(plan) + 1024 + 6000
    escaped = fixture(monkeypatch, topic=expanded)
    execute(escaped)
    assert len(escaped.wires[0]) > len(plan)
    for topic, window in ((plain, limit - 1), (expanded, limit)):
        state = fixture(monkeypatch, topic=topic, window=window)
        execute(state)
        assert not state.wires and not state.events and not state.budget and not state.journal.rows


def test_private_wire_also_respects_final_wallet_bound(monkeypatch):
    baseline = fixture(monkeypatch)
    execute(baseline)
    plan, comparison = baseline.wires
    limit = (
        len(comparison)
        + 1024
        + json.loads(comparison)["max_tokens"]
        + baseline.adapter.options.safety_margin_tokens
    )
    for offset in (0, -1):
        state = fixture(monkeypatch, window=limit + offset)
        result = execute(state)
        report = json.loads(state.kw["private_access"].read_json(result))["privateReport"]
        if offset == 0:
            assert state.wires == [plan, comparison]
            assert report["materialReceipts"][0]["status"] == "consumed"
        else:
            assert state.wires == [plan]
            assert state.events == ["reserve", "sent", "public", "settle"]
            assert len(state.journal.rows) == 1
            assert report["materialReceipts"][0]["status"] == "not_sent"


def test_full_public_review_precedes_private_delivery(monkeypatch, tmp_path):
    from uuid import uuid4

    from frozen_research_http import FrozenResearchHTTP
    from research_execution.private_budget import PrivateBudgetJournal, reconcile
    from research_execution.storage import EngineStore

    frozen = FrozenResearchHTTP()
    store = EngineStore(tmp_path / "engine", clock=lambda: 100)
    run, attempt = str(uuid4()), str(uuid4())
    state = fixture(
        monkeypatch,
        topic="Prefill Decode KV cache",
        days=90,
        window=64000,
        run_id=run,
        attempt_id=attempt,
        journal_factory=lambda grant: PrivateBudgetJournal(
            store, grant, expires_at=200, cap_nusd=10**9
        ),
    )
    adapter = state.adapter
    claim = PrivateResultAccess.claim_model_phase
    claims = []

    def verify(self, request):
        assert self is state.kw["private_access"]
        assert len(claims) == len(reconcile(store, run, attempt)["calls"])
        claims.append((request, claim(self, request)))
        return claims[-1][1]

    monkeypatch.setattr(PrivateResultAccess, "claim_model_phase", verify)
    private_reply = adapter._meter["upstream"].handler
    calls = []

    def provider(request):
        assert claims[-1][0] is request
        assert not any("phase" in key for key in (*request.headers, *request.extensions))
        assert "phase" not in json.loads(request.content)
        if SECRET in request.content.decode():
            assert [name for name, _ in calls] == [
                "pr_write",
                "pr_review",
                "read",
                "synthesis",
                "research_review",
            ]
            return private_reply(request)
        assert "gate" not in state.events
        state.wires.append(request.content)
        state.events.append("public")
        body = json.loads(request.content)
        assert body["model"] == "deepseek-v4.1-flash"
        response = frozen.model(request)
        calls.append((frozen.model_calls[-1], body))
        return response

    def search(request):
        assert SECRET not in str(request.url)
        return frozen.source(request)

    adapter._meter["upstream"] = httpx.MockTransport(provider)
    adapter._retrieval = httpx.MockTransport(search)
    result = execute(state)
    report = json.loads(state.kw["private_access"].read_json(result))["privateReport"]
    assert [phase for _, phase in claims] == ["public"] * 5 + ["private"]
    state.journal.finish("complete")
    index = reconcile(store, run, attempt)
    assert [c["purpose"] for c in index["calls"]] == ["public"] * 5 + ["private"]
    assert [c["identity"] for c in index["calls"]] == [r["identity"] for r in state.budget[::3]]
    assert index["unresolved"] == 0 and index["settled_cost_nusd"] == 60000
    assert report["review"]["status"] == "approved"
    assert report["materialReceipts"][0]["status"] == "consumed"
    assert state.events == ["reserve", "sent", "public", "settle"] * 5 + [
        "reserve",
        "sent",
        "gate",
        "private",
        "settle",
    ]
    for wire, reserve in zip(state.wires, state.budget[::3], strict=True):
        assert reserve["tokens"] == len(wire) + 1024 + json.loads(wire)["max_tokens"]
        assert reserve["tokens"] + adapter.options.safety_margin_tokens <= 64000
