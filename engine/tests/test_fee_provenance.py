"""Legacy upgrades use independent captured bytes, never the rounded receipt."""

import json
from uuid import uuid4

import httpx
import pytest
from research_execution.budget_recovery import PREFIX, BudgetClient, BudgetJournal, InvalidIntent
from research_execution.private_transport import Approval
from research_execution.storage import EngineStore
from test_private_budget import claim, public, synthetic_intent
from test_private_fee_boundaries import wire


def reopen(store, lookup=None):
    reopened = EngineStore(store.directory, clock=lambda: 100)
    reopened.recover_interrupted()
    journal = BudgetJournal(reopened, original_response=lookup)
    journal.recover_interrupted()
    return journal


def replay(journal):
    sent = []

    def wallet(request):
        sent.append(json.loads(request.content))
        return httpx.Response(200)

    client = BudgetClient(
        "http://127.0.0.1:8767", "synthetic", transport=httpx.MockTransport(wallet)
    )
    try:
        client.replay(journal)
    finally:
        client.close()
    return sent


def legacy(tmp_path, purpose):
    store = EngineStore(tmp_path / "engine", clock=lambda: 100)
    grant = Approval(str(uuid4()), str(uuid4()), "b" * 64, "deepseek-v4.1-flash", 64000)
    j = claim(store, grant, cap=100000)
    j.bind(grant)
    key = synthetic_intent(j, grant.attempt_id, purpose, 100, 100000)
    j.sent(key)
    j.finish("complete")
    receipt = dict(identity=key, tokens=28, cost_nusd=10000, not_sent=False)
    # Pre-strict databases stored identical integer receipts for both wires.
    with store.connection(write=True) as db:
        row = BudgetJournal._read(db, key)
        row.update(phase="pending", receipt=receipt)
        for prefix in (PREFIX, "private-charge:v1:"):
            db.execute(
                "UPDATE engine_meta SET value=? WHERE key=?",
                (json.dumps(row, sort_keys=True), prefix + key),
            )
    return store, grant, receipt


@pytest.mark.parametrize("purpose", ("public", "private"))
@pytest.mark.parametrize(
    "token", (b'"0.00001"', b'"0.00001","list_cost":"0.00002"', b"0.00001000000000000000001")
)
def test_legacy_requires_original_wire_for_each_identity(tmp_path, purpose, token):
    store, grant, receipt = legacy(tmp_path, purpose)
    key = receipt["identity"]
    for _ in range(2):
        j = reopen(store)
        assert j.frozen() == {key: "missing_fee_source"}
        assert not replay(j) and not j.pending(key)
        with pytest.raises(InvalidIntent):
            j.acknowledge(key)
    archive = {(grant.attempt_id, key, 1, purpose): wire(token)}

    def lookup(*binding):
        return archive.get(binding)

    sent = []
    for _ in range(2):
        j = reopen(store, lookup)
        sent.extend(replay(j))
    valid = token == b'"0.00001"'
    assert sent == ([receipt] if valid else [])
    assert j.frozen() == ({} if valid else {key: "invalid_fee_source"})
    with store.connection() as db:
        row = BudgetJournal._read(db, key)
        assert row["receipt"] == receipt and "fee_source" not in row
        assert row["phase"] == ("settled" if valid else "pending")


def test_trusted_lookup_is_not_permission_to_change_old_amount(tmp_path):
    store, grant, receipt = legacy(tmp_path, "private")
    j = reopen(store, lambda *_: wire(b"0"))
    assert j.frozen() == {receipt["identity"]: "fee_source_mismatch"}
    assert not replay(j)


def test_original_public_outbox_stays_compatible(tmp_path):
    store = EngineStore(tmp_path / "engine", clock=lambda: 100)
    execution = str(uuid4())
    public(store, execution)
    store.claim_next()
    j = BudgetJournal(store)
    key = j.create(execution, tokens=100, cost_nusd=100000)
    j.sent(key)
    j.receipt(key, tokens=28, cost_nusd=10000, not_sent=False)
    assert replay(reopen(store)) == [dict(identity=key, tokens=28, cost_nusd=10000, not_sent=False)]
    assert not replay(reopen(store))


@pytest.mark.parametrize(
    "fault", ("none", "amount", "version_only", "identity", "tokens", "fraction")
)
def test_new_measurement_is_reparsed_before_replay(tmp_path, monkeypatch, fault):
    pytest.importorskip("sage_vllm_daily.topics.private_materials")
    from test_private_runner import setup

    s = setup(tmp_path, monkeypatch, "pending")
    provider = s.runner._ports["provider"]
    original = provider.handler

    def serve(request):
        response = original(request)
        return httpx.Response(
            200,
            content=response.content.replace(b'"list_cost":"0.00001"', b'"list_cost":1.0000e-5'),
        )

    provider.handler = serve
    s.runner.run()
    key = s.gates[0][0]
    with s.store.connection(write=True) as db:
        row = BudgetJournal._read(db, key)
        source = row["fee_source"]
        measured = source["measurement"]
        assert measured["list_cost_token"] == "1.0000e-5"
        if fault == "amount":
            measured["list_cost_token"] = "0.00002"
        elif fault == "version_only":
            source["measurement"] = {"parser": measured["parser"]}
        elif fault == "identity":
            source["identity"] = str(uuid4())
        elif fault == "tokens":
            measured["completion_tokens"] += 1
        elif fault == "fraction":
            measured["list_cost_token"] = "0.00001000000000000000001"
        if fault != "none":
            # Even matching outbox and witness copies do not establish a valid amount.
            for prefix in (PREFIX, "private-charge:v1:"):
                db.execute(
                    "UPDATE engine_meta SET value=? WHERE key=?",
                    (json.dumps(row, sort_keys=True), prefix + key),
                )
    j = reopen(s.store)
    sent = replay(j)
    if fault == "none":
        assert sent == [dict(identity=key, tokens=28, cost_nusd=10000, not_sent=False)]
    else:
        assert key in j.frozen() and not sent
    assert not replay(reopen(s.store))
