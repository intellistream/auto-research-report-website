"""Only an authorized, still in-scope follow-up may expose its receipt."""

import pytest
import test_agent_runtime_and_sse as harness
import test_phase2c_backend_glue as glue
from test_first_turn import OWNER, QUESTION, counts

env, no_network = harness.env, harness.no_network
templates, worlds, published_env = glue.templates, glue.worlds, glue.env
KEY = {"Idempotency-Key": "follow-up"}


def lookup(post, path, body, legacy):
    if legacy:
        return post(path + "/turns", json=body, headers=KEY | {"X-Turn-Receipt-Only": "1"})
    return post(path + "/turn-receipt", json=body, headers=KEY)


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize(
    "change, expected",
    [
        ("move", 409),
        ("missing", 409),
        ("request", 409),
        ("message", 409),
        ("logout", 401),
        ("viewer", 403),
        ("delete", 404),
        ("detach", 409),
    ],
)
def test_receipt_requires_original_scope_and_live_authority(
    env, monkeypatch, legacy, change, expected
):
    app, runtime = harness.app_for(env)
    api = harness.OfflineClient(app, base_url=harness.ORIGIN, headers=harness.headers(env))
    study = None if change in ("move", "missing") else env.studies[OWNER]
    sid = env.kb.create_session(OWNER, study_id=study)
    path = f"/api/agent/sessions/{sid}"
    created = api.post(path + "/turns", json=QUESTION, headers=KEY)
    assert created.status_code == 201
    tid = created.json()["turnId"]
    env.clock.now += 61
    assert env.ledger.release_if_unstarted(tid, expired_only=True)
    assert lookup(api.post, path, QUESTION, legacy).json()["turnId"] == tid
    if change == "move":
        assert api.patch(path + "/project", json={"studyId": env.studies[OWNER]}).status_code == 200
    elif change == "message":
        with env.kb.transaction(OWNER) as db:
            db.execute("DELETE FROM agent_messages WHERE turn_id=?", (tid,))
    elif change in ("missing", "request"):
        field = "requestStudyId" if change == "missing" else "request"
        with env.kb.transaction(OWNER) as db:
            db.execute(
                "UPDATE agent_tool_calls SET output_json=json_remove(output_json, ?) WHERE call_id=?",
                ("$." + field, tid + ":runtime"),
            )
    else:
        project = type(runtime).turn_payload

        def race(*args):
            payload = project(*args)
            if change == "detach":
                with env.kb.transaction(OWNER) as db:
                    db.execute("UPDATE agent_sessions SET study_id=NULL WHERE session_id=?", (sid,))
            else:
                with env.control.transaction() as db:
                    if change == "logout":
                        db.execute(
                            "UPDATE wb_auth_sessions SET revoked_at=1 WHERE user_id=?", (OWNER,)
                        )
                    elif change == "viewer":
                        db.execute(
                            "UPDATE wb_auth_members SET role='viewer' WHERE user_id=?", (OWNER,)
                        )
                    else:
                        db.execute(
                            "INSERT INTO wb_research_tombstones VALUES('study',?,?,?,?, 'deleted')",
                            (study, OWNER, study, env.clock()),
                        )
            return payload

        monkeypatch.setattr(type(runtime), "turn_payload", race)
    before = counts(env)
    with env.kb.connection(OWNER) as db:
        meta = runtime.journal.metadata(db, tid)
    result = lookup(api.post, path, QUESTION, legacy)
    assert result.status_code == expected
    assert tid not in result.text and "settlementState" not in result.text
    assert counts(env) == before == (1, 0, 1, 1, 0 if change == "message" else 1)
    with env.kb.connection(OWNER) as db:
        assert runtime.journal.metadata(db, tid) == meta
    if change == "move":
        replay = api.post(path + "/turns", json=QUESTION, headers=KEY)
        assert replay.status_code == 201 and replay.json()["turnId"] == tid
        assert counts(env) == before


@pytest.mark.parametrize("legacy", [False, True])
@pytest.mark.parametrize("change", ["version", "archive", "late_argument", "late_chip"])
def test_receipt_rechecks_pinned_materials(published_env, monkeypatch, legacy, change):
    world = published_env
    report, _, chip = glue.published(world)
    body = {"message": "Check the report"}
    if change == "late_chip":
        body["references"] = [chip]
    else:
        body.update(tool="decompose_report", arguments={"reportId": report})
    path = f"/api/agent/sessions/{world.session}"

    def post(url, **kwargs):
        return world.request("POST", url, **kwargs)

    created = post(path + "/turns", json=body, headers=KEY)
    assert created.status_code == 201
    tid = created.json()["turnId"]
    world.clock.value += 61
    assert world.runtime.ledger.release_if_unstarted(tid, expired_only=True)
    assert lookup(post, path, body, legacy).json()["turnId"] == tid

    def revoke():
        with world.control.transaction() as db:
            update = "report_version='new'" if change == "version" else "archive_state='archived'"
            db.execute(f"UPDATE wb_research_reports SET {update} WHERE report_id=?", (report,))

    if change.startswith("late"):
        project = type(world.runtime).turn_payload

        def race(*args):
            payload = project(*args)
            revoke()
            return payload

        monkeypatch.setattr(type(world.runtime), "turn_payload", race)
    else:
        revoke()
        if change == "version":
            world.event(report, "report_ready")
            assert world.outbox.run_once()["failed"] == 0
    row = world.runtime.ledger.turn(tid)
    denied = lookup(post, path, body, legacy)
    assert denied.status_code == 409
    assert tid not in denied.text and "settlementState" not in denied.text
    assert world.runtime.ledger.turn(tid) == row


def test_receipt_cannot_repair_interrupted_private_handoff(env, monkeypatch):
    sid = env.kb.create_session(OWNER)
    path = f"/api/agent/sessions/{sid}"
    app, runtime = harness.app_for(env)
    api = harness.OfflineClient(app, base_url=harness.ORIGIN, headers=harness.headers(env))

    def crash(*args):
        raise RuntimeError("interrupted")

    with monkeypatch.context() as patch:
        patch.setattr(env.ledger, "_materialize", crash)
        with pytest.raises(RuntimeError, match="interrupted"):
            env.ledger.reserve_turn(
                OWNER, sid, QUESTION, idempotency_key=KEY["Idempotency-Key"], authz_version=1
            )
    for legacy in (False, True):
        assert lookup(api.post, path, QUESTION, legacy).status_code == 409
        assert counts(env) == (1, 0, 1, 0, 0)
    restored = api.post(path + "/turns", json=QUESTION, headers=KEY)
    assert restored.status_code == 201
    tid = restored.json()["turnId"]
    env.clock.now += 61
    assert env.ledger.release_if_unstarted(tid, expired_only=True)
    for legacy in (False, True):
        assert lookup(api.post, path, QUESTION, legacy).status_code == 409
        assert counts(env) == (1, 0, 1, 1, 1)
    with env.kb.connection(OWNER) as db:
        assert "requestStudyId" not in runtime.journal.metadata(db, tid)
