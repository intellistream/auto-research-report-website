"""Offline storage fault regressions. Never repair or replay a suspect intent."""

import json
from uuid import uuid4

import httpx
import pytest
from research_execution.budget_recovery import PREFIX, BudgetClient, BudgetJournal, InvalidIntent
from research_execution.private_budget import PrivateBudgetJournal
from research_execution.private_transport import PrivateStopped
from research_execution.storage import EngineStore

pytest.importorskip("sage_vllm_daily.topics.private_materials")
from test_private_runner import setup


def damage(s, fault):
    public, private = s.index()["calls"]
    identity = private["identity"]
    with s.store.connection(write=True) as db:
        row = BudgetJournal._read(db, identity)
        receipt = row["receipt"]
        if fault == "lost":
            row.pop("receipt")
            row["phase"] = "sent_unknown"
        elif fault == "missing_key":
            db.execute("DELETE FROM engine_meta WHERE key=?", (PREFIX + identity,))
            return
        elif fault == "outer":
            row["identity"] = public["identity"]
        elif fault == "owner":
            row["execution_id"] = str(uuid4())
        elif fault == "stage":
            row["purpose"] = "public"
        elif fault == "sequence":
            row["sequence"] = 1
        elif fault == "preparing":
            row.pop("receipt")
            row["phase"] = "preparing"
        elif fault == "cost":
            receipt["cost_nusd"] = 1
        elif fault == "tokens":
            receipt["tokens"] = 29
        elif fault == "flag":
            receipt["not_sent"] = 0
        elif fault == "zero":
            receipt.update(not_sent=True, tokens=0, cost_nusd=0)
        else:
            assert fault in ("uuid", "pending", "receipt_swap", "pending_swap")
            receipt["identity"] = public["identity"]
        db.execute(
            "UPDATE engine_meta SET value=? WHERE key=?", (json.dumps(row), PREFIX + identity)
        )


def recover(store):
    reopened = EngineStore(store.directory, clock=lambda: 100)
    reopened.recover_interrupted()
    outbox = BudgetJournal(reopened)
    sent = []

    def wallet(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200)

    client = BudgetClient("http://127.0.0.1:8767", "test", transport=httpx.MockTransport(wallet))
    try:
        for _ in range(2):
            outbox.recover_interrupted()
            client.replay(outbox)
    finally:
        client.close()
    return sent


@pytest.mark.parametrize(
    "fault",
    (
        "missing",
        "receipt_swap",
        "pending_swap",
        "uuid",
        "lost",
        "cost",
        "pending",
        "outer",
        "owner",
        "stage",
        "sequence",
        "preparing",
        "tokens",
        "flag",
        "zero",
        "missing_key",
    ),
)
def test_unverified_never_seals_or_replays(tmp_path, monkeypatch, fault):
    early = fault in ("missing", "receipt_swap", "pending_swap")
    s = setup(tmp_path, monkeypatch, "pending" if fault == "pending" else "")
    injected = []
    if early:
        receipt = PrivateBudgetJournal.receipt

        def intercept(journal, identity, **amounts):
            if not s.gates:
                return receipt(journal, identity, **amounts)
            if fault != "missing":
                receipt(journal, identity, **amounts)
                damage(s, fault)
            injected.append(identity)

        monkeypatch.setattr(PrivateBudgetJournal, "receipt", intercept)
        if fault == "receipt_swap":
            ack = PrivateBudgetJournal.acknowledge
            monkeypatch.setattr(
                PrivateBudgetJournal,
                "acknowledge",
                lambda j, i: ack(j, s.gates[0][0] if s.gates else i),
            )
    else:
        check = s.runner._check

        def corrupt(binding):
            if s.gates and s.events[-1] == "settle" and not injected:
                damage(s, fault)
                injected.append(s.gates[0][0])
            return check(binding)

        monkeypatch.setattr(s.runner, "_check", corrupt)
    with pytest.raises(PrivateStopped):
        s.runner.run()
    identity = s.gates[0][0]
    assert injected == [identity] and not s.sealed
    assert s.events.count("settle") == (1 if early else 2)
    assert s.events.count("private") == 1
    index = s.index()
    assert index["unresolved"] == 1 and index["total_cost_nusd"] is None
    assert index["calls"][-1]["phase"] == ("sent_unknown" if fault == "missing" else "conflict")
    assert index["calls"][-1]["cost_nusd"] is None
    assert not recover(s.store)
    with pytest.raises(PrivateStopped):
        s.new().run()
    assert len(s.gates) == 1
    if fault != "missing":
        with pytest.raises(InvalidIntent):
            BudgetJournal(s.store).acknowledge(identity)


def test_recovery_skips_wrong_identity_but_settles_other_attempt(tmp_path, monkeypatch):
    first = setup(tmp_path, monkeypatch, "pending")
    first.runner.run()
    second = setup(tmp_path / "other", monkeypatch, "pending")
    second.runner.store = first.store
    second.store = first.store
    second.runner.run()
    bad = first.gates[0][0]
    good = second.gates[0][0]
    with first.store.connection(write=True) as db:
        db.execute(
            "UPDATE engine_meta SET value=json_set(value,'$.receipt.identity',?) WHERE key=?",
            (good, PREFIX + bad),
        )
    assert recover(first.store) == [dict(identity=good, tokens=28, cost_nusd=10000, not_sent=False)]
    assert first.index()["unresolved"] == 1 and second.index()["unresolved"] == 0


@pytest.mark.parametrize("case", ("pending", ""))
@pytest.mark.parametrize("field", ("cost_nusd", "tokens"))
def test_no_wrong_amount_enters_outbox(tmp_path, monkeypatch, case, field):
    s = setup(tmp_path, monkeypatch, case)
    receipt = PrivateBudgetJournal.receipt

    def incorrect(journal, identity, **amounts):
        if s.gates:
            amounts[field] += 1
        return receipt(journal, identity, **amounts)

    monkeypatch.setattr(PrivateBudgetJournal, "receipt", incorrect)
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.sealed and s.events.count("private") == 1

    assert s.events.count("settle") == 1 and not recover(s.store)


@pytest.mark.parametrize("case", ("pending", ""))
def test_response_is_checked_independently_even_after_callback(tmp_path, monkeypatch, case):
    from research_execution.private_runner import _Observer

    s = setup(tmp_path, monkeypatch, case)
    response = _Observer.response

    def mismatch(self, actual):
        data = actual.json()
        data["usage"]["opencode"]["list_cost"] = "0.000000001"
        response(self, httpx.Response(200, json=data))

    monkeypatch.setattr(_Observer, "response", mismatch)
    with pytest.raises(PrivateStopped):
        s.runner.run()
    assert not s.sealed and s.events.count("private") == 1


def test_real_zero_cost_is_not_void(tmp_path, monkeypatch):
    s = setup(tmp_path, monkeypatch)
    provider = s.runner._ports["provider"]
    original = provider.handler

    def zero(request):
        response = original(request)
        data = response.json()
        data["usage"]["opencode"]["list_cost"] = "0.000000000"
        return httpx.Response(200, json=data)

    provider.handler = zero
    s.runner.run()
    _, proof = s.sealed[0]
    assert (proof.outcome, proof.fee_state) == ("consumed", "settled")
    assert proof.call.cost_nusd == 0 and proof.call.tokens == 28 and proof.call.not_sent is False
