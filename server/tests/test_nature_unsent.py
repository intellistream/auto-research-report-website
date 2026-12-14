import httpx
import pytest
import test_nature_skill_executor as n

env, evidence, manifests, runs, no_network, go = (
    n.env,
    n.evidence,
    n.manifests,
    n.runs,
    n.no_network,
    n.go,
)


@pytest.fixture(autouse=True)
def enable(runs, go):
    runs.runner.executor.verification = True


@pytest.mark.parametrize(
    "mode",
    ["twice", "success", "previous", "read", "pool", "certificate", "cancel", "expired", "crash"],
)
def test_network_attempts(runs, env, go, mode, monkeypatch):
    view, _, _ = n.local_manifest(runs, env)
    ledger = runs.runs.ledger
    if mode == "crash":
        original = ledger._settle_site

        def fail(*args, **kwargs):
            original(*args, **kwargs)
            raise RuntimeError("rollback")

        monkeypatch.setattr(ledger, "_settle_site", fail)

    def failure(key):
        if mode == "previous" and key == "ingest_evidence":
            return
        if mode == "success" and len(go.calls) > 1:
            return
        if mode == "read":
            raise httpx.ReadTimeout("read")
        if mode == "pool":
            raise httpx.PoolTimeout("pool")
        if mode == "certificate":
            raise httpx.ConnectError("certificate verify failed")
        if mode in {"expired", "cancel"}:
            with env.kb.transaction(n.OWNER) as db:
                db.execute(
                    "UPDATE agent_skill_runs SET "
                    + (
                        "lease_until=0"
                        if mode == "expired"
                        else "state='cancelled',lease_token=NULL"
                    )
                )
        raise httpx.ConnectError("offline")

    go.failure = failure
    run, _ = n.wf.create(runs, view=view)
    final = n.wf.get(runs, run).json()
    calls = n.calls(runs)
    wallet = env.control.site_budget.summary()
    usage = env.control.get_daily_usage_summary(n.OWNER)
    if mode in {"read", "pool", "certificate", "crash"}:
        assert len(go.calls) == 1 and calls[0]["state"] == "sent_unknown"
        assert usage["turns"] == 1 and not final["nextStage"]
        assert wallet["used"] == dict(tokens=0, cost_nusd=0)
        assert wallet["reserved"]["tokens"] > 0 and wallet["reserved"]["cost_nusd"] > 0
        return
    paid = {"success": 3, "previous": 1}.get(mode, 0)
    assert len(go.calls) == paid + (2 if mode in {"twice", "previous"} else 1)
    assert usage == dict(turns=paid, tokens=40 * paid, cost_nusd=n.COST * paid)
    assert wallet["used"] == dict(tokens=40 * paid, cost_nusd=n.COST * paid)
    assert wallet["reserved"] == dict(tokens=0, cost_nusd=0)
    with env.control.connection() as db:
        rows = db.execute(
            "SELECT turn_id,charged_turn FROM wb_agent_usage_ledger WHERE owner_user_id=?",
            (n.OWNER,),
        ).fetchall()
    assert sum(row["charged_turn"] for row in rows) == paid
    assert len({c["call_id"] for c in calls}) == len(calls)
    if mode == "twice":
        assert len(rows) == 1 and rows[0]["charged_turn"] == 0
        assert {c["call_id"] for c in calls} == {rows[0]["turn_id"] + suffix for suffix in (":1", ":2")}
    unsent = [c for c in calls if c["state"] == "not_started"]
    assert len(unsent) == len(calls) - paid
    ledger.mark_call_provably_unsent(unsent[0]["call_id"], finish_nature=True)
    assert usage == env.control.get_daily_usage_summary(n.OWNER)
    assert env.control.site_budget.summary() == wallet
    if mode == "twice":
        assert all(item["status"] != "consumed" for item in final["receipts"])
    if mode == "previous":
        assert any(item["consumerStage"] == "ingest_evidence" for item in final["receipts"])


def test_cross_database_interruption_restores_proved_unsent_on_reopen(runs, env, go, monkeypatch):
    view, _, _ = n.local_manifest(runs, env)

    def failure(key):
        raise httpx.ConnectTimeout("mock")

    go.failure = failure

    def interrupted(*args, **kwargs):
        raise RuntimeError("private connection lost")

    monkeypatch.setattr(runs.runs, "record_model_billing", interrupted)
    run, _ = n.wf.create(runs, view=view)
    final = n.wf.get(runs, run).json()
    assert len(go.calls) == 1
    assert all(item["status"] != "consumed" for item in final["receipts"])
    assert env.control.get_daily_usage_summary(n.OWNER) == dict(turns=0, tokens=0, cost_nusd=0)
    assert env.control.site_budget.summary()["used"] == dict(tokens=0, cost_nusd=0)
    assert n.attempts(runs)[0]["billing_state"] == "none"


def test_connection_error_after_bytes_never_retried(runs, env, go):
    class Broken(httpx.AsyncByteStream):
        async def __aiter__(self):
            yield b'data: {"choices":[{"delta":{"content":"partial"}}]}\\n\\n'
            raise httpx.ConnectError("late")

    go.failure = lambda key: httpx.Response(
        200, headers={"content-type": "text/event-stream"}, stream=Broken()
    )
    run, _ = n.wf.create(runs)
    final = n.wf.get(runs, run).json()
    assert len(go.calls) == 1 and final["errorCode"] == "billing_unknown"
    assert not final["nextStage"] and n.calls(runs)[0]["state"] == "sent_unknown"
