"""Temporary engine SQLite and frozen HTTP only. No site database or wallet."""

import json
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from unittest.mock import patch
from uuid import uuid4

import pytest
from research_execution.budget_recovery import BudgetJournal
from research_execution.private_budget import AttemptDenied, PrivateBudgetJournal, reconcile
from research_execution.private_transport import Approval, PrivateStopped
from research_execution.protocol import GENERATION_CONFIG, request_digest
from research_execution.storage import EngineError, EngineStore


@pytest.fixture
def store(tmp_path):
    return EngineStore(tmp_path / "engine", clock=lambda: 100)


@pytest.fixture
def grant():
    return Approval(str(uuid4()), str(uuid4()), "b" * 64, "deepseek-v4.1-flash", 128000)


def claim(store, grant, cap=100):
    return PrivateBudgetJournal(store, grant, expires_at=200, cap_nusd=cap)


def synthetic_source(wire):
    from research_execution.site_budget import _source

    return _source(wire)[2]


def synthetic_intent(journal, attempt, purpose, tokens, cost):
    # Storage-only failure injection. The integration cases below use the real verifier.
    with patch("research_execution.private_transport._take_purpose", return_value=purpose):
        return journal.create(attempt, tokens=tokens, cost_nusd=cost)


def view(store, grant):
    return reconcile(store, grant.run_id, grant.attempt_id)


def public(store, identity):
    body = dict(
        protocolVersion=1,
        query="public test",
        days=7,
        generationConfig=GENERATION_CONFIG,
        expiresAt=300,
    )
    store.accept(identity, dict(body, requestDigest=request_digest(body)))


def test_exclusive_names_and_no_public_fallback(store, grant):
    with pytest.raises(AttemptDenied):
        view(store, grant)

    def try_claim(_):
        try:
            return claim(store, grant)
        except AttemptDenied:
            return None

    with ThreadPoolExecutor(4) as pool:
        winners = [x for x in pool.map(try_claim, range(4)) if x]
    (journal,) = winners
    for duplicate in (
        replace(grant, run_id=str(uuid4())),
        replace(grant, attempt_id=str(uuid4())),
        replace(grant, attempt_id=grant.run_id, run_id=grant.attempt_id),
    ):
        with pytest.raises(AttemptDenied):
            claim(store, duplicate)
    for key in (grant.run_id, grant.attempt_id):
        with pytest.raises(EngineError):
            public(store, key)
        with pytest.raises(EngineError):
            store.get(key)
    assert store.claim_next() is None
    with pytest.raises(AttemptDenied):
        journal.bind(replace(grant))
    journal.bind(grant)
    with pytest.raises(AttemptDenied):
        journal.bind(grant)
    with pytest.raises(PrivateStopped):
        journal.create(grant.attempt_id, tokens=1, cost_nusd=1)
    with pytest.raises(EngineError):
        BudgetJournal(store).create(grant.attempt_id, tokens=1, cost_nusd=1)
    other = replace(grant, run_id=str(uuid4()), attempt_id=str(uuid4()))
    public(store, other.attempt_id)
    store.claim_next()
    with pytest.raises(AttemptDenied):
        claim(store, other)
    with pytest.raises(AttemptDenied):
        synthetic_intent(journal, other.attempt_id, "public", 1, 1)
    assert not view(store, grant)["calls"]


def test_count_settled_plus_every_outstanding_upper_bound(store, grant):
    j = claim(store, grant)
    j.bind(grant)

    def reserve(n, purpose="public"):
        return synthetic_intent(j, grant.attempt_id, purpose, 5, n)

    a = reserve(60)
    j.sent(a)
    j.receipt(
        a,
        tokens=2,
        cost_nusd=10,
        not_sent=False,
        source=synthetic_source(
            b'{"usage":{"prompt_tokens":1,"completion_tokens":1,"opencode":{"billing_source":"go","list_cost":"0.00000001"}}}'
        ),
    )
    b = reserve(40)
    j.sent(b)
    with pytest.raises(AttemptDenied):
        reserve(1)
    j.acknowledge(a)
    j.acknowledge(a)
    reserve(20)
    with pytest.raises(AttemptDenied):
        reserve(31, "private")
    reserve(30, "private")
    summary = view(store, grant)
    assert (
        summary["settled_cost_nusd"],
        summary["settled_tokens"],
        summary["unresolved"],
        summary["bound_nusd"],
    ) == (10, 2, 3, 100)
    assert summary["total_cost_nusd"] is None and summary["total_tokens"] is None
    assert [c["reserved_cost_nusd"] for c in summary["calls"]] == [60, 40, 20, 30]
    assert [c["cost_nusd"] for c in summary["calls"]] == [10, None, None, None]
    assert [c["sequence"] for c in summary["calls"]] == [1, 2, 3, 4]
    assert [c["phase"] for c in summary["calls"]] == [
        "settled",
        "sent_unknown",
        "preparing",
        "preparing",
    ]


@pytest.mark.parametrize("terminal", ["cancelled", "failed", "complete", "expired", "interrupted"])
def test_terminal_only_reconciliation(store, grant, terminal):
    j = claim(store, grant)
    j.bind(grant)
    unknown, pending, preparing = [
        synthetic_intent(j, grant.attempt_id, "public", 1, 10) for _ in range(3)
    ]
    j.sent(unknown)
    j.sent(pending)
    j.receipt(
        pending,
        tokens=1,
        cost_nusd=2,
        not_sent=False,
        source=synthetic_source(
            b'{"usage":{"prompt_tokens":1,"completion_tokens":0,"opencode":{"billing_source":"go","list_cost":2e-9}}}'
        ),
    )
    if terminal == "expired":
        store.clock = lambda: 200
    elif terminal == "interrupted":
        store.recover_interrupted()
    else:
        j.finish(terminal)
    with pytest.raises(AttemptDenied):
        j.sent(preparing)
    with pytest.raises(AttemptDenied):
        synthetic_intent(j, grant.attempt_id, "private", 1, 1)
    with pytest.raises(ValueError):
        BudgetJournal(store).sent(preparing)
    j.finish("complete")
    with pytest.raises(AttemptDenied):
        j.recover_interrupted()
    reopened = EngineStore(store.directory, clock=store.clock)
    reopened.recover_interrupted()
    outbox = BudgetJournal(reopened)
    outbox.recover_interrupted()
    outbox.recover_interrupted()
    assert not outbox.pending(unknown)
    assert outbox.pending(preparing)[0]["not_sent"]
    assert outbox.pending(pending)[0]["cost_nusd"] == 2
    for key in (preparing, pending):
        outbox.acknowledge(key)
    summary = view(reopened, grant)
    assert summary["status"] == terminal
    assert summary["unresolved"] == 1 and summary["bound_nusd"] == 12
    with pytest.raises(AttemptDenied):
        claim(reopened, grant)
    with pytest.raises(AttemptDenied):
        reconcile(store, str(uuid4()), grant.attempt_id)


def test_one_comparison_and_no_foreign_receipt(store, grant):
    j = claim(store, grant)
    j.bind(grant)
    identity = synthetic_intent(j, grant.attempt_id, "private", 1, 10)
    j.sent(identity)
    other = replace(grant, run_id=str(uuid4()), attempt_id=str(uuid4()))
    foreign = claim(store, other)
    with pytest.raises(AttemptDenied):
        foreign.receipt(identity, tokens=1, cost_nusd=1, not_sent=False)
    for purpose in ("public", "private"):
        with pytest.raises(AttemptDenied):
            synthetic_intent(j, grant.attempt_id, purpose, 1, 1)
    assert view(store, grant)["calls"][0]["cost_nusd"] is None


@pytest.mark.parametrize(
    "failure", [None, "gate", "timeout", "wrong_id", "small", "cap", "excluded", "cancel_body"]
)
def test_real_admission_and_outbox(monkeypatch, store, grant, failure):
    pytest.importorskip("sage_vllm_daily.topics.private_materials")
    from test_private_transport import SECRET, execute, fixture

    state = fixture(
        monkeypatch,
        run_id=grant.run_id,
        attempt_id=grant.attempt_id,
        window=4096 if failure == "small" else 128000,
        failure=failure,
        journal_factory=lambda g: claim(store, g, 150_000_000 if failure == "cap" else 10**9),
    )
    if failure in ("gate", "cap", "cancel_body"):
        with pytest.raises(PrivateStopped):
            execute(state)
    else:
        result = execute(state)
        report = json.loads(state.kw["private_access"].read_json(result))["privateReport"]
        if failure == "wrong_id":
            assert report["materialReceipts"][0]["reason"] == "response_invalid"
    summary = view(store, grant)
    calls = summary["calls"]
    if failure == "small":
        assert not calls and not state.events
    elif failure in ("cap", "excluded"):
        assert [c["purpose"] for c in calls] == ["public"]
        assert state.events == ["reserve", "sent", "public", "settle"]
    else:
        assert [c["purpose"] for c in calls] == ["public", "private"]
        assert state.events.count("gate") == 1
        assert len({c["identity"] for c in calls}) == 2
        if failure in ("gate", "timeout", "cancel_body"):
            assert summary["unresolved"] == 1
            assert calls[-1]["phase"] == "sent_unknown" and calls[-1]["cost_nusd"] is None
        else:
            assert summary["settled_cost_nusd"] == 20000
            assert summary["settled_tokens"] == 56
    with store.connection() as db:
        assert not db.execute("SELECT * FROM executions").fetchall()
        rows = str([tuple(row) for row in db.execute("SELECT * FROM engine_meta")])
    for marker in (
        SECRET,
        "note-1",
        "section-1",
        state.topic,
        state.adapter._approval.input_digest,
    ):
        assert marker not in rows + str(state.budget) + str(summary)
    assert all(
        set(item) <= {"identity", "tokens", "cost_nusd", "not_sent"} for item in state.budget
    )


def test_shared_private_batch_and_one_use_phase(monkeypatch, store, grant):
    pytest.importorskip("sage_vllm_daily.topics.private_materials")
    from test_private_transport import execute, fixture

    state = fixture(
        monkeypatch,
        run_id=grant.run_id,
        attempt_id=grant.attempt_id,
        multiple=True,
        journal_factory=lambda g: claim(store, g, 10**9),
    )
    journal = state.journal
    create = journal.create

    def once(*args, **kwargs):
        identity = create(*args, **kwargs)
        with pytest.raises(PrivateStopped):
            create(*args, **kwargs)
        return identity

    monkeypatch.setattr(journal, "create", once)
    result = execute(state)
    journal.finish("complete")
    report = json.loads(state.kw["private_access"].read_json(result))["privateReport"]
    receipts = report["materialReceipts"]
    assert [r["status"] for r in receipts] == ["consumed", "excluded", "consumed"]
    summary = view(store, grant)
    (batch,) = [c for c in summary["calls"] if c["purpose"] == "private"]
    assert batch["identity"] == state.budget[-1]["identity"]
    assert batch["cost_nusd"] == 10000 and summary["settled_cost_nusd"] == 20000
    assert state.events == [
        "reserve",
        "sent",
        "public",
        "settle",
        "reserve",
        "sent",
        "gate",
        "private",
        "settle",
    ]


def test_cancel_at_durable_send_fence(monkeypatch, store, grant):
    pytest.importorskip("sage_vllm_daily.topics.private_materials")
    from test_private_transport import execute, fixture

    state = fixture(
        monkeypatch,
        run_id=grant.run_id,
        attempt_id=grant.attempt_id,
        journal_factory=lambda g: claim(store, g, 10**9),
    )
    journal = state.journal
    sent = journal.sent

    def cancel(identity):
        sent(identity)
        if "public" in state.events:
            journal.finish("cancelled")

    monkeypatch.setattr(journal, "sent", cancel)
    with pytest.raises(PrivateStopped):
        execute(state)
    assert "private" not in state.events and "gate" not in state.events
    assert view(store, grant)["status"] == "cancelled"


def test_expiry_does_not_reopen_or_allow_negative_settlement(store, grant):
    journal = claim(store, grant)
    journal.bind(grant)
    identity = synthetic_intent(journal, grant.attempt_id, "public", 1, 10)
    store.clock = lambda: 201
    with pytest.raises(AttemptDenied):
        journal.check()
    store.clock = lambda: 101
    with pytest.raises(AttemptDenied):
        journal.sent(identity)
    with pytest.raises(AttemptDenied):
        journal.receipt(identity, tokens=0, cost_nusd=-1, not_sent=False)
    journal.finish("complete")
    assert view(store, grant)["status"] == "expired"
