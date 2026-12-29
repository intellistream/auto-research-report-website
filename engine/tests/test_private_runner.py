"""Offline duplex contract. All data, transports and wallet callbacks are synthetic."""

import hashlib
import html
import json
from dataclasses import replace
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from research_execution.private_budget import reconcile
from research_execution.private_runner import Binding, Claim, Policy, PrivateRunner
from research_execution.private_transport import PrivateStopped, input_digest
from research_execution.research_policy import ResearchExecutionConfig
from research_execution.storage import EngineStore

pytest.importorskip("sage_vllm_daily.topics.private_materials")
from test_private_transport import SECRET, fixture


def digest(value):
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode()
    ).hexdigest()


def setup(tmp_path, monkeypatch, case=""):
    if case == "full":
        from frozen_research_http import FrozenResearchHTTP

        frozen = FrozenResearchHTTP()
        topic = "Prefill Decode KV cache"
    else:
        topic = "分析 KV cache"
    s = fixture(monkeypatch, topic=topic, days=90, failure=case)
    s.clock = 100
    s.live = True
    s.gates = []
    s.sealed = []
    s.calls = []
    s.store = EngineStore(tmp_path / "engine", clock=lambda: s.clock)
    p = Policy(
        "p1",
        "opencode-go",
        "deepseek-v4.1-flash",
        4096 if case == "small" else 64000,
        150000000 if case == "cap" else 10**9,
        300,
    )
    snapshot = s.kw["private_context"]
    if case == "excluded":
        item = snapshot["items"][0]
        item.update(
            authorized=True,
            text=s.adapter._key,
            textDigest=hashlib.sha256(s.adapter._key.encode()).hexdigest(),
        )
    b = Binding(
        str(uuid4()),
        str(uuid4()),
        "authorization-ref",
        "a" * 64,
        "manifest-id",
        1,
        snapshot["manifestDigest"],
        input_digest(topic, 90, snapshot),
        200.75,
        p,
        1,
        "public_research_and_one_private_comparison_v1",
    )
    s.claim = Claim(b, topic, 90, snapshot)
    s.index = lambda: reconcile(s.store, b.run_id, b.attempt_id)
    meter = s.adapter._meter

    def check(actual):
        assert actual == s.claim.binding
        return s.live

    def admit(actual, identity, request_digest):
        assert check(actual) and not s.gates
        assert s.index()["calls"][-1]["phase"] == "sent_unknown"
        s.gates.append((identity, request_digest))
        s.events.append("gate")
        if case == "lost":
            raise ConnectionError(SECRET)
        if case == "revoked":
            s.live = False
        if case == "expired":
            s.clock = 200
        return True

    def seal(actual, raw, proof):
        assert check(actual)
        assert s.index()["status"] == "complete"
        s.sealed.append((raw, proof))
        if case == "seal_failure":
            raise RuntimeError(SECRET)
        return True

    def provider(request):
        body = json.loads(request.content)
        if s.gates:
            data = json.loads(
                html.unescape("\n".join(body["messages"][1]["content"].split("\n")[1:-1]))
            )
            assert data["materials"][0]["text"] == SECRET
            assert s.gates[0][1] == digest(data)
            if case in {"connect", "connect_pending"}:
                raise httpx.ConnectError(SECRET)
            if case == "late_revoke":
                s.live = False
        else:
            assert SECRET not in str(body)
            if case == "full":
                s.events.append("public")
                response = frozen.model(request)
                s.calls.append((frozen.model_calls[-1], body))
                return response
        response = meter["upstream"].handler(request)
        if s.gates and response.status_code == 200:
            data = response.json()
            s.answer = json.loads(data["choices"][0]["message"]["content"])
            if case == "bad_total":
                data["usage"]["total_tokens"] = 29
                return httpx.Response(200, json=data)
        return response

    def search(request):
        assert SECRET not in str(request.url)
        if case == "full":
            return frozen.source(request)
        return s.adapter._retrieval.handler(request)

    def callback(request):
        result = meter["callback"].handler(request)
        if case in {"pending", "connect_pending"} and s.gates and s.events[-1] == "settle":
            return httpx.Response(503)
        return result

    s.control = SimpleNamespace(claim=lambda: s.claim, check=check, admit=admit, seal=seal)
    s.new = lambda: PrivateRunner(
        s.store,
        p,
        s.control,
        provider=httpx.MockTransport(provider),
        retrieval=httpx.MockTransport(search),
        callback=httpx.MockTransport(callback),
        api_key=s.adapter._key,
        token=meter["token"],
        limits=ResearchExecutionConfig(max_seconds=60),
    )
    s.runner = s.new()
    return s


def test_full(tmp_path, monkeypatch, caplog):
    s = setup(tmp_path, monkeypatch, "full")
    assert s.runner.run() is None
    assert [name for name, _ in s.calls] == [
        "pr_write",
        "pr_review",
        "read",
        "synthesis",
        "research_review",
    ]
    assert s.events == ["reserve", "sent", "public", "settle"] * 5 + [
        "reserve",
        "sent",
        "gate",
        "private",
        "settle",
    ]
    raw, proof = s.sealed[0]
    assert proof.result_digest == hashlib.sha256(raw).hexdigest()
    assert proof.synthesis_digest == digest(s.answer)
    assert (proof.identity, proof.request_digest) == s.gates[0]
    assert proof.outcome == "consumed" and proof.fee_state == "settled"
    assert s.index()["status"] == "complete" and s.index()["total_cost_nusd"] == 60000
    with s.store.connection() as db:
        assert not db.execute("SELECT * FROM executions").fetchall()
        rows = str([tuple(r) for r in db.execute("SELECT * FROM engine_meta")])
    for secret in (
        SECRET,
        "section-1",
        s.adapter._key,
        s.adapter._meter["token"],
        s.claim.binding.input_digest,
        proof.synthesis_digest,
        proof.request_digest,
    ):
        assert secret not in rows + str(s.public) + str(s.budget) + caplog.text + repr(proof)
    assert all(set(item) <= {"identity", "tokens", "cost_nusd", "not_sent"} for item in s.budget)


@pytest.mark.parametrize(
    "case,outcome,fee",
    [
        ("wrong_id", "response_invalid", "settled"),
        ("reject", "provider_rejected", "pending"),
        ("timeout", "delivery_unknown", "pending"),
        ("pending", "consumed", "pending"),
        ("excluded", "all_excluded", "no_call"),
    ],
)
def test_boundaries(tmp_path, monkeypatch, case, outcome, fee):
    s = setup(tmp_path, monkeypatch, case)
    s.runner.run()
    raw, proof = s.sealed[0]
    assert proof.outcome == outcome and proof.fee_state == fee
    assert len(s.gates) == int(case != "excluded")
    if case == "excluded":
        assert proof.excluded == ("note-1",) and proof.identity is proof.request_digest is None
    elif fee == "pending":
        assert s.index()["total_cost_nusd"] is None
    else:
        assert s.index()["total_cost_nusd"] == 20000
    assert (proof.synthesis_digest is not None) == (outcome == "consumed")


def test_bad_total_freezes_without_seal_refund_or_retry(tmp_path, monkeypatch):
    s = setup(tmp_path, monkeypatch, "bad_total")
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.sealed
    assert s.events.count("private") == 1
    assert s.index()["calls"][-1]["phase"] == "sent_unknown"
    assert s.index()["total_cost_nusd"] is None


@pytest.mark.parametrize(
    "case", ["lost", "revoked", "expired", "late_revoke", "seal_failure", "small", "cap"]
)
def test_stop_and_restart(tmp_path, monkeypatch, case):
    s = setup(tmp_path, monkeypatch, case)
    with pytest.raises(PrivateStopped) as stopped:
        s.runner.run()
    assert stopped.value.__context__ is None
    if case == "seal_failure":
        assert s.index()["status"] == "complete"
    else:
        assert s.index()["status"] in {"failed", "cancelled", "expired"}
    assert len(s.sealed) == int(case == "seal_failure")
    assert s.events.count("private") == int(case in {"late_revoke", "seal_failure"})
    if case == "small":
        assert not s.events
    if case == "cap":
        assert s.events == ["reserve", "sent", "public", "settle"]
    if case in {"lost", "revoked", "expired", "late_revoke"}:
        assert s.index()["unresolved"] == 1
    original = s.events.copy()
    s.store.recover_interrupted()
    for runner in (s.runner, s.new()):
        with pytest.raises(PrivateStopped):
            runner.run()
    assert s.events == original


@pytest.mark.parametrize(
    "bad",
    [
        dict(purpose="legacy"),
        dict(slots=2),
        dict(slots=True),
        dict(expires_at=99),
        dict(input_digest="a" * 64),
        dict(manifest_digest="a" * 64),
        dict(authorization=""),
        dict(policy=None),
    ],
)
def test_no_authority(tmp_path, monkeypatch, bad):
    s = setup(tmp_path, monkeypatch)
    s.claim = replace(s.claim, binding=replace(s.claim.binding, **bad))
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.events and not s.public


@pytest.mark.parametrize("case", ["connect", "connect_pending", "headers"])
def test_admitted_transport_evidence(tmp_path, monkeypatch, case):
    s = setup(tmp_path, monkeypatch, case)
    s.runner.run()
    raw, proof = s.sealed[0]
    public, private = s.index()["calls"]
    assert proof.identity == proof.call.identity == private["identity"] != public["identity"]
    assert (
        proof.call.run_id == s.claim.binding.run_id
        and proof.call.attempt_id == s.claim.binding.attempt_id
    )
    assert proof.call.purpose == "private" and proof.call.sequence == 2
    assert s.gates == [(proof.identity, proof.request_digest)]
    assert proof.before_headers_failure == (case != "headers")
    assert proof.outcome == ("delivery_unknown" if case == "headers" else "request_not_sent")
    assert proof.fee_state == ("void" if case == "connect" else "pending")
    assert (
        private["phase"]
        == {"headers": "sent_unknown", "connect": "settled", "connect_pending": "pending"}[case]
    )
    assert json.loads(raw)["privateReport"]["materialReceipts"][0]["reason"] == proof.outcome
    with pytest.raises(PrivateStopped):
        s.new().run()
    assert len(s.gates) == 1


def test_public_identity_cannot_replace_private(tmp_path, monkeypatch):
    from research_execution import private_runner

    s = setup(tmp_path, monkeypatch)

    def swapped(*args):
        index = reconcile(*args)
        if len(index["calls"]) == 2:
            index["calls"][1]["identity"] = index["calls"][0]["identity"]
        return index

    monkeypatch.setattr(private_runner, "reconcile", swapped)
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.gates and not s.sealed and s.index()["unresolved"] == 1


def test_channel_reuse_and_disconnect_before_first_call(tmp_path, monkeypatch):
    s = setup(tmp_path, monkeypatch)
    ports = s.runner._ports
    with pytest.raises(PrivateStopped):
        PrivateRunner(
            s.store,
            s.claim.binding.policy,
            s.control,
            provider=ports["provider"],
            retrieval=httpx.MockTransport(lambda r: None),
            callback=httpx.MockTransport(lambda r: None),
            api_key="unused",
            token="unused",
            limits=ResearchExecutionConfig(),
        )
    s.live = False
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert s.index()["status"] == "cancelled"
    s.live = True
    with pytest.raises(PrivateStopped):
        s.new().run()
    assert not s.events and not s.public


@pytest.mark.parametrize(
    "change", ["model", "window", "max_cost_nusd", "version", "provider", "ttl_seconds"]
)
def test_policy_swap(tmp_path, monkeypatch, change):
    s = setup(tmp_path, monkeypatch)
    p = s.claim.binding.policy
    val = getattr(p, change)
    other = replace(p, **{change: val + 1 if type(val) is int else val + "x"})
    s.claim = replace(s.claim, binding=replace(s.claim.binding, policy=other))
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.events and not s.public


@pytest.mark.parametrize("index", [0, 1, 2])
def test_closure_swap_before_first_use(tmp_path, monkeypatch, index):
    from research_execution.private_transport import PrivateTransportAdapter

    s = setup(tmp_path, monkeypatch)
    original = PrivateTransportAdapter._execute

    def swapped(self, *args):
        args2 = [self._approval, self._before_send, self._cancelled]
        args2[index] = replace(self._approval) if index == 0 else lambda: False
        authorize = self._authorize
        self._authorize = lambda *unused: authorize(*args2)
        return original(self, *args)

    monkeypatch.setattr(PrivateTransportAdapter, "_execute", swapped)
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.events and not s.public and s.index()["status"] == "failed"


def test_report_cannot_issue_its_own_evidence(tmp_path, monkeypatch):
    from sage_vllm_daily.topics.report_boundary import PrivateResultAccess

    s = setup(tmp_path, monkeypatch)
    read = PrivateResultAccess.read_json

    def forged(self, result):
        data = json.loads(read(self, result))
        data["privateReport"]["privateSynthesis"]["findings"][0]["analysis"] = "forged"
        return json.dumps(data).encode()

    monkeypatch.setattr(PrivateResultAccess, "read_json", forged)
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.sealed and s.index()["total_cost_nusd"] == 20000


def test_recovery_replays_only_original_pending_settlement(tmp_path, monkeypatch):
    from research_execution.budget_recovery import BudgetClient, BudgetJournal

    s = setup(tmp_path, monkeypatch, "connect_pending")
    s.runner.run()
    reopened = EngineStore(s.store.directory, clock=lambda: 100)
    reopened.recover_interrupted()
    journal = BudgetJournal(reopened)
    journal.recover_interrupted()
    seen = []

    def settle(request):
        assert request.url.path.endswith("/settle")
        seen.append(json.loads(request.content))
        return httpx.Response(200)

    client = BudgetClient(
        "http://127.0.0.1:8767", "synthetic", transport=httpx.MockTransport(settle)
    )
    try:
        client.replay(journal)
        client.replay(journal)
    finally:
        client.close()
    assert seen == [dict(identity=s.gates[0][0], tokens=0, cost_nusd=0, not_sent=True)]
    assert s.index()["calls"][-1]["not_sent"] is True and len(s.gates) == 1


@pytest.mark.parametrize("fault", ["expired", "interrupted", "lost_commit", "revoked", "public"])
def test_seal_requires_verified_terminal_snapshot(tmp_path, monkeypatch, fault):
    from research_execution import private_runner as runner

    s = setup(tmp_path, monkeypatch)
    finish = runner.PrivateBudgetJournal.finish
    commits = []

    def close(journal, status):
        commits.append(status)
        if fault == "expired":
            s.clock = 200
        if fault == "interrupted":
            s.store.recover_interrupted()
        finish(journal, status)
        if fault == "lost_commit":
            raise ConnectionError()
        if fault == "revoked":
            s.live = False

    def read(*args):
        index = reconcile(*args)
        if fault == "public" and index["status"] == "complete":
            index["calls"][0]["identity"] = str(uuid4())
        return index

    monkeypatch.setattr(runner.PrivateBudgetJournal, "finish", close)
    monkeypatch.setattr(runner, "reconcile", read)
    for attempt in (s.runner, s.runner, s.new()):
        with pytest.raises(PrivateStopped):
            attempt.run()
    assert commits == ["complete"]
    assert not s.sealed and s.events.count("private") == 1
    assert s.index()["status"] == (fault if fault in {"expired", "interrupted"} else "complete")
