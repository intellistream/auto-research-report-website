"""First submission is a single recoverable operation, even with multiple tabs."""

from concurrent.futures import ThreadPoolExecutor

import pytest
import test_agent_runtime_and_sse as harness

from research_workbench.agent_runtime.ledger import AgentLedgerManager

env, no_network = harness.env, harness.no_network
OWNER, OTHER = harness.OWNER, harness.OTHER
QUESTION = {
    "message": "阅读材料",
    "tool": "auto_retrieval",
    "arguments": {"query": "阅读材料", "automatic": True},
    "references": [],
}


def client(env, owner=OWNER):
    app, _ = harness.app_for(env, owner=owner)
    return harness.OfflineClient(app, base_url=harness.ORIGIN, headers=harness.headers(env, owner))


def ask(api, key="first", body=QUESTION):
    return api.post("/api/agent/turns", json=body, headers={"Idempotency-Key": key})


def counts(env):
    with env.control.connection() as control, env.kb.connection(OWNER) as db:
        return (
            control.execute("SELECT count(*) FROM wb_agent_usage_ledger").fetchone()[0],
            control.execute("SELECT count(*) FROM wb_agent_calls").fetchone()[0],
            db.execute("SELECT count(*) FROM agent_sessions").fetchone()[0],
            db.execute("SELECT count(*) FROM agent_turns").fetchone()[0],
            db.execute("SELECT count(*) FROM agent_messages").fetchone()[0],
        )


def test_same_key_recovers_both_identities_and_new_tabs_never_share_empty_sessions(env):
    api = client(env)
    with ThreadPoolExecutor(max_workers=4) as pool:
        replies = list(pool.map(lambda key: ask(api, key), ["a", "b"] * 3))
    assert [r.status_code for r in replies] == [201] * 6
    pairs = [(r.json()["session"]["sessionId"], r.json()["turn"]["turnId"]) for r in replies]
    assert pairs[::2] == [pairs[0]] * 3 and pairs[1::2] == [pairs[1]] * 3
    assert pairs[0][0] != pairs[1][0] and pairs[0][1] != pairs[1][1]
    for sid, tid in pairs[:2]:
        detail = api.get("/api/agent/sessions/" + sid).json()
        assert [(m["turnId"], m["body"]) for m in detail["messages"]] == [
            (tid, QUESTION["message"])
        ]
    assert ask(api, "a", {"message": "new body"}).status_code == 409
    assert ask(api, "b", QUESTION | {"studyId": env.studies[OWNER]}).status_code == 409
    assert counts(env) == (2, 0, 2, 2, 2)
    other = ask(client(env, OTHER), "a")
    assert other.status_code == 201
    assert other.json()["session"]["sessionId"] not in {p[0] for p in pairs}


def test_interrupted_private_insert_rolls_back_and_recovers_the_original_receipt(env, monkeypatch):
    api = client(env)
    body = QUESTION | {"studyId": env.studies[OWNER]}
    with monkeypatch.context() as patch:

        def interrupted(*args, **kwargs):
            raise RuntimeError("interruption after private session insertion")

        patch.setattr(type(env.kb), "append_message", interrupted)
        assert ask(api, body=body).status_code == 500
    assert counts(env) == (1, 0, 0, 0, 0)
    with env.control.connection() as db:
        receipt = db.execute("SELECT session_id,turn_id FROM wb_agent_usage_ledger").fetchone()
    recovered = ask(api, body=body)
    assert recovered.status_code == 201
    result = recovered.json()
    assert result["session"]["studyId"] == env.studies[OWNER]
    assert result["session"]["sessionId"] == result["turn"]["sessionId"] == receipt[0]
    assert result["turn"]["turnId"] == receipt[1]
    assert counts(env) == (1, 0, 1, 1, 1)


@pytest.mark.parametrize("first", [True, False])
@pytest.mark.parametrize("terminal", ["cancelled", "failed"])
def test_late_replay_uses_the_conversation_status_not_the_quota_state(env, first, terminal):
    app, runtime = harness.app_for(env)
    api = harness.OfflineClient(app, base_url=harness.ORIGIN, headers=harness.headers(env))
    sid = None if first else env.kb.create_session(OWNER)

    def submit():
        if first:
            return ask(api).json()["turn"]
        return api.post(
            f"/api/agent/sessions/{sid}/turns",
            json=QUESTION,
            headers={"Idempotency-Key": "again"},
        ).json()

    created = submit()
    assert created["state"] == "prepared"
    tid = created["turnId"]
    if terminal == "cancelled":
        assert api.post(f"/api/agent/turns/{tid}/cancel").status_code in (200, 202)
    else:
        runtime.journal.update_metadata(OWNER, tid, errorCode="provider_unavailable")
        env.ledger.settle_turn_if_reconciled(tid, error_code="provider_unavailable")
        runtime.journal.append(
            OWNER, tid, "turn.completed", dict(status=terminal, settlementState="settled")
        )
    replay = submit()
    assert replay["turnId"] == tid and replay["sessionId"] == created["sessionId"]
    assert (replay["state"], replay["settlementState"]) == (terminal, "settled")
    assert counts(env)[:4] == (1, 0, 1, 1)


def test_rejected_first_turn_leaves_no_empty_sessions(env):
    api = client(env)
    assert ask(client(env, harness.VIEWER)).status_code == 403
    assert ask(api, body=QUESTION | {"studyId": env.studies[OTHER]}).status_code == 404
    for fragment in [
        {"references": [{}]},
        {"excludedFileIds": ["x"]},
        {"message": " "},
        {"studyId": 0},
        {"sessionId": env.studies[OWNER]},
    ]:
        assert ask(api, body=QUESTION | fragment).status_code == 400
    assert api.post("/api/agent/turns", json=QUESTION).status_code == 400
    assert counts(env) == (0, 0, 0, 0, 0)
    with env.control.transaction() as db:
        db.execute("UPDATE wb_agent_meta SET daily_turn_limit=0 WHERE owner_user_id=?", (OWNER,))
    assert ask(api).status_code == 429
    assert counts(env) == (0, 0, 0, 0, 0)


def test_deleted_or_moved_session_cannot_be_recreated_by_replay(env):
    api = client(env)
    sid = ask(api).json()["session"]["sessionId"]
    with env.kb.transaction(OWNER) as db:
        db.execute(
            "UPDATE agent_sessions SET study_id=? WHERE session_id=?", (env.studies[OWNER], sid)
        )
    assert ask(api).status_code == 409
    with env.kb.transaction(OWNER) as db:
        db.execute("UPDATE agent_sessions SET deleted_at=1 WHERE session_id=?", (sid,))
    assert ask(api).status_code == 404
    assert counts(env)[2] == 1


@pytest.mark.parametrize("change", ["project", "login"])
def test_revocation_between_control_and_private_cannot_create_or_start_a_turn(
    env, monkeypatch, change
):
    api = client(env)
    materialize = AgentLedgerManager._materialize

    def revoke(self, *args, **kwargs):
        with env.control.transaction() as db:
            if change == "project":
                db.execute("DELETE FROM wb_research_studies WHERE owner_user_id=?", (OWNER,))
            else:
                db.execute("UPDATE wb_auth_sessions SET revoked_at=1 WHERE user_id=?", (OWNER,))
        return materialize(self, *args, **kwargs)

    monkeypatch.setattr(AgentLedgerManager, "_materialize", revoke)
    response = ask(api, body=QUESTION | {"studyId": env.studies[OWNER]})
    assert response.status_code in (401, 403, 404)
    assert counts(env) == (1, 0, 0, 0, 0)
    with env.control.connection() as db:
        assert db.execute("SELECT state FROM wb_agent_usage_ledger").fetchone()[0] == "released"
