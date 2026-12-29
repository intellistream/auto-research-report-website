"""Frozen raw billing payload and identity inventory counterexamples."""

import json
from uuid import uuid4

import httpx
import pytest
from research_execution.budget_recovery import PREFIX, InvalidIntent
from research_execution.private_budget import reconcile
from research_execution.private_transport import Approval, PrivateStopped
from research_execution.site_budget import UnverifiedUsage, _measured
from research_execution.storage import EngineStore
from test_private_budget import claim, synthetic_intent, synthetic_source


def wire(value):
    return (
        b'{"usage":{"prompt_tokens":23,"completion_tokens":5,"opencode":'
        b'{"billing_source":"go","list_cost":' + value + b"}}}"
    )


@pytest.mark.parametrize(
    "value",
    (
        b"0.00001000000000000000001",
        b'"0.000010000000000000000000000000000000000001"',
        b"0.0000000009",
        b"1e-99999999",
        b"1e99999999",
        b'"1_0"',
        b'" 0"',
        b'"-1"',
        b"-1",
        b"NaN",
        b"Infinity",
        b"-Infinity",
        b'"NaN"',
        b'"Infinity"',
        b"null",
        b"true",
        b"1000000.000000001",
        b'1,"list_cost":1',
        b'1,"list_\\u0063ost":0',
    ),
)
def test_invalid_cost_has_no_integer_projection(value):
    with pytest.raises(UnverifiedUsage):
        _measured(wire(value))


@pytest.mark.parametrize(
    "value,expected",
    (
        (b"0", 0),
        (b'"0.0"', 0),
        (b"1e-9", 1),
        (b'"0.00000000100000000"', 1),
        (b"0.00001000000000000000000", 10000),
        (b"1.234567891", 1234567891),
        (b"1e6", 10**15),
    ),
)
def test_exact_nanodollars(value, expected):
    assert _measured(wire(value)) == (28, expected)


@pytest.mark.parametrize(
    "start,end",
    (
        (b'"usage":', b'"usage":{},"usage":'),
        (b'"opencode":', b'"opencode":{},"opencode":'),
        (b'"prompt_tokens":23', b'"prompt_tokens":0,"prompt_tokens":23'),
        (b'"prompt_tokens":23', b'"prompt_tokens":true'),
        (b'"completion_tokens":5', b'"completion_tokens":5.0'),
        (b'"completion_tokens":5', b'"completion_tokens":1000000000000000'),
        (b'"billing_source":"go"', b'"billing_source":"go","billing_source":"go"'),
    ),
)
def test_raw_usage_shape(start, end):
    with pytest.raises(UnverifiedUsage):
        _measured(wire(b"0").replace(start, end))


@pytest.mark.parametrize("private", (False, True))
@pytest.mark.parametrize("callback_lost", (False, True))
@pytest.mark.parametrize(
    "replacement",
    (
        b'"list_cost":"0.00001","list_cost":"0.00002"',
        b'"list_cost":0.00001000000000000000001',
        b'"list_cost":"NaN"',
    ),
)
def test_invalid_raw_response_stops_whole_attempt(
    tmp_path, monkeypatch, private, callback_lost, replacement
):
    pytest.importorskip("sage_vllm_daily.topics.private_materials")
    from test_private_fee_integrity import recover
    from test_private_runner import setup

    state = setup(tmp_path, monkeypatch)
    provider = state.runner._ports["provider"]
    original = provider.handler
    callback = state.runner._ports["callback"]
    send = callback.handler
    attempts = []

    def modify(request):
        response = original(request)
        if bool(state.gates) != private:
            return response
        before = b'"list_cost":"0.00001"'
        assert response.content.count(before) == 1
        return httpx.Response(200, content=response.content.replace(before, replacement))

    def wallet(request):
        if request.url.path.endswith("/settle") and bool(state.gates) == private:
            attempts.append(request)
            if callback_lost:
                return httpx.Response(503)
        return send(request)

    provider.handler = modify
    callback.handler = wallet
    with pytest.raises(PrivateStopped):
        state.runner.run()
    assert state.events.count("public") == 1
    assert len(state.gates) == state.events.count("private") == int(private)
    assert not state.sealed and not attempts
    index = state.index()
    assert index["status"] == "failed" and index["unresolved"] == 1
    assert index["total_cost_nusd"] is None and index["calls"][-1]["phase"] == "sent_unknown"
    assert not recover(state.store)
    with pytest.raises(PrivateStopped):
        state.new().run()
    assert len(state.gates) == int(private) and not attempts


def batch(store):
    grant = Approval(str(uuid4()), str(uuid4()), "a" * 64, "deepseek-v4.1-flash", 64000)
    j = claim(store, grant)
    j.bind(grant)
    ids = []
    for purpose in ("public", "public", "private"):
        key = synthetic_intent(j, grant.attempt_id, purpose, 10, 10)
        ids.append(key)
        j.sent(key)
        j.receipt(
            key,
            tokens=5,
            cost_nusd=3,
            not_sent=False,
            source=synthetic_source(
                b'{"usage":{"prompt_tokens":3,"completion_tokens":2,"opencode":{"billing_source":"go","list_cost":3e-9}}}'
            ),
        )
    j.finish("complete")
    return grant, ids


@pytest.mark.parametrize(
    "fault",
    (
        "first",
        "middle",
        "last",
        "empty",
        "duplicate",
        "swap",
        "other",
        "extra_witness",
        "extra_outbox",
        "both",
        "count",
        "drop_all",
    ),
)
def test_inventory_must_be_complete_without_blocking_other_runs(tmp_path, fault):
    pytest.importorskip("sage_vllm_daily.topics.private_materials")
    from test_private_fee_integrity import recover

    store = EngineStore(tmp_path / "engine", clock=lambda: 100)
    grant, ids = batch(store)
    other, good = batch(store)
    key = "private-attempt:v1:" + grant.attempt_id
    with store.connection(write=True) as db:
        record = json.loads(
            db.execute("SELECT value FROM engine_meta WHERE key=?", (key,)).fetchone()[0]
        )
        cases = {
            "first": ids[1:],
            "middle": ids[::2],
            "last": ids[:-1],
            "empty": [],
            "duplicate": [ids[0], ids[0], ids[2]],
            "swap": ids[::-1],
            "other": good,
            "drop_all": [],
        }
        record["calls"] = cases.get(fault, ids)
        # Independent reverse lookup must still detect loss with a matching count.
        if fault != "drop_all":
            record["call_count"] = len(record["calls"]) + int(fault == "count")
        db.execute("UPDATE engine_meta SET value=? WHERE key=?", (json.dumps(record), key))
        extra = str(uuid4())
        for prefix, mode in (("private-charge:v1:", "extra_witness"), (PREFIX, "extra_outbox")):
            if fault in (mode, "both"):
                db.execute(
                    "INSERT INTO engine_meta SELECT ?,json_set(value,'$.identity',?,'$.receipt.identity',?) FROM engine_meta WHERE key=?",
                    (prefix + extra, extra, extra, prefix + ids[0]),
                )
            if fault == "drop_all":
                for item in ids:
                    db.execute("DELETE FROM engine_meta WHERE key=?", (prefix + item,))
    with pytest.raises(InvalidIntent):
        reconcile(store, grant.run_id, grant.attempt_id)
    sent = [r["identity"] for r in recover(store)]
    assert set(good) <= set(sent) <= set(good + ids) and len(sent) == len(set(sent))
    if fault == "last":
        assert set(sent) == set(good + ids[:2])
    assert reconcile(store, other.run_id, other.attempt_id)["total_cost_nusd"] == 9
    with pytest.raises(InvalidIntent):
        reconcile(store, grant.run_id, grant.attempt_id)


@pytest.mark.parametrize("position", range(1, 6))
def test_each_public_stage_stops_before_later_work(tmp_path, monkeypatch, position):
    pytest.importorskip("sage_vllm_daily.topics.private_materials")
    from test_private_fee_integrity import recover
    from test_private_runner import setup

    state = setup(tmp_path, monkeypatch, "full")
    provider = state.runner._ports["provider"]
    original = provider.handler

    def respond(request):
        response = original(request)
        if len(state.calls) != position:
            return response
        raw = response.content.replace(
            b'"list_cost":"0.00001"', b'"list_cost":0.00001000000000000000001'
        )
        assert raw != response.content
        return httpx.Response(200, content=raw)

    provider.handler = respond
    with pytest.raises(PrivateStopped):
        state.runner.run()
    stages = ["pr_write", "pr_review", "read", "synthesis", "research_review"]
    assert [name for name, _ in state.calls] == stages[:position]
    assert not state.gates and not state.sealed
    assert state.events.count("reserve") == position
    assert state.events.count("settle") == position - 1
    index = state.index()
    assert index["calls"][-1]["phase"] == "sent_unknown" and index["total_cost_nusd"] is None
    assert not recover(state.store)
