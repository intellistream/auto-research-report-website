"""Offline accounting recovery against the unchanged production v4 SQLite schema."""

import json
import sqlite3
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path

import pytest
import test_agent_runtime_and_sse as harness

from research_workbench.agent_runtime import AgentLedgerManager, AgentRuntimeError
from research_workbench.agent_runtime import reconcile_cli as cli
from research_workbench.agent_storage import ControlPlaneStore
from research_workbench.agent_storage.control_schema import (
    AGENT_CALL_WRITE_OFF_PREFIX,
    UNVERIFIABLE_WRITE_OFF_ERROR,
    verify_control_plane_v4,
)
from research_workbench.site_budget import SiteBudget, SiteBudgetError

env = harness.env
no_network = harness.no_network
PARAMETERS = dict(approval_ref="owner-event-81", reason="Provider has no per-request usage lookup")


@pytest.fixture
def stale(env):
    env.control.site_budget = SiteBudget(env.control, clock=env.clock)
    turn = harness.reserve(env, reserved_tokens=201798, reserved_cost_nusd=258064000)
    for index, (tokens, cost) in enumerate(((4000, 100000), (4000, 100000), (3827, 203830)), 1):
        call = env.ledger.prepare_call(
            turn["turn_id"], index, site_tokens=5000, site_cost_nusd=1000000
        )
        env.ledger.mark_call_sent_unknown(call["call_id"])
        env.ledger.complete_call(
            call["call_id"], input_tokens=tokens - 10, output_tokens=10, cost_nusd=cost
        )
    call = env.ledger.prepare_call(turn["turn_id"], 4, site_tokens=10822, site_cost_nusd=250000000)
    env.ledger.mark_call_sent_unknown(call["call_id"])
    with env.kb.transaction(harness.OWNER) as db:
        db.execute("UPDATE agent_turns SET state='cancelled' WHERE turn_id=?", (turn["turn_id"],))
    env.clock.now += 901
    env.call_id, env.turn_id = call["call_id"], turn["turn_id"]
    return env


def write_off(stale, **overrides):
    return stale.ledger.write_off_unverifiable_cancelled_call(
        stale.call_id, **(PARAMETERS | overrides)
    )


def snapshot(stale):
    with stale.control.connection() as db:
        control = list(db.iterdump())
    with stale.kb.connection(harness.OWNER) as db:
        private = list(db.iterdump())
    return control, private


def audit(stale):
    with stale.control.connection() as db:
        return json.loads(
            db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?",
                (AGENT_CALL_WRITE_OFF_PREFIX + stale.call_id,),
            ).fetchone()[0]
        )


def assert_closed(stale, result):
    assert result["call_state"] == "written_off" and result["usage_verified"] is False
    assert result["turn_state"] == "settled" and result["agentRunning"] == 0
    assert (result["actual_tokens"], result["actual_cost_nusd"]) == (11827, 403830)
    assert result["error_code"] == UNVERIFIABLE_WRITE_OFF_ERROR
    assert result["site_before"] == dict(held=dict(tokens=10822, cost_nusd=250000000), breach=False)
    assert result["site_after"] == dict(held=dict(tokens=0, cost_nusd=0), breach=False)
    assert stale.control.site_budget.summary()["used"] == dict(tokens=11827, cost_nusd=403830)
    receipt = audit(stale)
    assert receipt["kind"] == "unverifiable_write_off" and receipt["usage_verified"] is False
    assert receipt["parameters"] == PARAMETERS | dict(min_age_seconds=900)
    assert receipt["original_call"]["state"] == "sent_unknown"
    assert receipt["site_reservation"]["cost_nusd"] == 250000000
    assert receipt["turn_reservation"]["reserved_cost_nusd"] == 258064000
    # The constrained raw call remains honestly unknown, with no invented split.
    assert stale.ledger.get_call(stale.call_id) == receipt["original_call"]
    with stale.control.connection() as db:
        row = stale.control.site_budget._read(db, "call:" + stale.call_id)
        assert row["state"] == "settled" and row["usage_verified"] is False
        assert row["settlement_kind"] == "unverifiable_write_off"
        assert row["tokens"] == 10822 and row["actual"] == dict(tokens=0, cost_nusd=0)
        assert db.execute("PRAGMA foreign_key_check").fetchall() == []
    verify_control_plane_v4(stale.control.database_path)


def test_full_incident_inspect_apply_replay_and_real_usage_retained(stale, capsys):
    before = snapshot(stale)
    assert cli.main(["--database", str(stale.control.database_path)]) == 0
    inspected = json.loads(capsys.readouterr().out)
    assert len(inspected["candidates"]) == 1 and inspected["agentRunning"] == 1
    assert inspected["candidates"][0]["call_state"] == "sent_unknown"
    assert snapshot(stale) == before
    args = [
        "--database",
        str(stale.control.database_path),
        "--apply",
        "--data-dir",
        str(stale.kb.data_dir),
        "--call-id",
        stale.call_id,
        "--approval-ref",
        PARAMETERS["approval_ref"],
        "--reason",
        PARAMETERS["reason"],
    ]
    assert cli.main(args) == 0
    result = json.loads(capsys.readouterr().out)
    assert_closed(stale, result)
    closed = snapshot(stale)
    assert cli.main(args) == 0
    assert json.loads(capsys.readouterr().out) == result
    assert snapshot(stale) == closed
    assert cli.inspect_candidates(stale.control.database_path)["candidates"] == []
    # Other existing settlement callers retain the administrative error marker.
    assert (
        stale.ledger.settle_turn_if_reconciled(stale.turn_id, error_code="cancelled")["error_code"]
        == UNVERIFIABLE_WRITE_OFF_ERROR
    )


@pytest.mark.parametrize("state", ["running", "prepared"])
def test_active_private_turn_hard_refusal_without_writes(stale, state):
    with stale.kb.transaction(harness.OWNER) as db:
        db.execute("UPDATE agent_turns SET state=? WHERE turn_id=?", (state, stale.turn_id))
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


@pytest.mark.parametrize("state", ["failed", "completed"])
def test_other_private_terminal_states_are_allowed(stale, state):
    with stale.kb.transaction(harness.OWNER) as db:
        db.execute("UPDATE agent_turns SET state=? WHERE turn_id=?", (state, stale.turn_id))
    assert_closed(stale, write_off(stale))


@pytest.mark.parametrize("lease_seconds", [1, 1000])
def test_active_stream_lease_hard_refusal(stale, lease_seconds):
    with stale.control.transaction() as db:
        db.execute(
            "INSERT INTO wb_agent_stream_leases VALUES(?,?,?,?,?,?,?)",
            (
                stale.turn_id,
                harness.OWNER,
                "session-hash",
                "connection",
                1,
                1,
                stale.clock() + lease_seconds,
            ),
        )
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


def test_expired_lease_is_allowed(stale):
    with stale.control.transaction() as db:
        db.execute(
            "INSERT INTO wb_agent_stream_leases VALUES(?,?,?,?,?,?,?)",
            (stale.turn_id, harness.OWNER, "hash", "connection", 1, 1, stale.clock()),
        )
    assert_closed(stale, write_off(stale))


@pytest.mark.parametrize(
    "params",
    [
        dict(approval_ref=""),
        dict(approval_ref="  "),
        dict(approval_ref=None),
        dict(reason=""),
        dict(reason="  "),
        dict(reason=None),
        dict(min_age_seconds=299),
        dict(min_age_seconds=True),
        dict(min_age_seconds=float("nan")),
        dict(min_age_seconds=float("inf")),
        dict(min_age_seconds=902),
    ],
)
def test_missing_approval_reason_and_invalid_or_unreached_age_refused(stale, params):
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale, **params)
    assert snapshot(stale) == before


@pytest.mark.parametrize("column", ["created_at", "updated_at"])
def test_recent_call_or_recent_transition_refused(stale, column):
    with stale.control.transaction() as db:
        db.execute(
            f"UPDATE wb_agent_calls SET {column}=? WHERE call_id=?",
            (stale.clock() - 299, stale.call_id),
        )
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale, min_age_seconds=300)
    assert snapshot(stale) == before


@pytest.mark.parametrize("state", ["completed", "prepared", "not_started"])
def test_wrong_call_state_refused(stale, state):
    with stale.control.transaction() as db:
        db.execute("UPDATE wb_agent_calls SET state=? WHERE call_id=?", (state, stale.call_id))
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


@pytest.mark.parametrize("state", ["reserved", "settled", "released"])
def test_wrong_ledger_state_refused(stale, state):
    with stale.control.transaction() as db:
        db.execute(
            "UPDATE wb_agent_usage_ledger SET state=? WHERE turn_id=?", (state, stale.turn_id)
        )
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


def test_unbound_wallet_refused(stale):
    del stale.control.site_budget
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


def test_missing_private_turn_refused(stale):
    stale.kb.create_session(harness.OTHER, study_id=stale.studies[harness.OTHER])
    with stale.control.transaction() as db:
        db.execute(
            "UPDATE wb_agent_usage_ledger SET owner_user_id=? WHERE turn_id=?",
            (harness.OTHER, stale.turn_id),
        )
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


@pytest.mark.parametrize("state", ["reserved", "settled"])
def test_site_reservation_must_be_outstanding_sent_agent(stale, state):
    with stale.control.transaction() as db:
        wallet = stale.control.site_budget
        row = wallet._read(db, "call:" + stale.call_id)
        row["state"] = state
        wallet._write(db, "call:" + stale.call_id, row)
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


def test_inconsistent_held_balance_refused_without_partial_audit(stale):
    with stale.control.transaction() as db:
        stale.control.site_budget._write(db, "held", dict(tokens=1, cost_nusd=1))
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


def test_wallet_bound_to_other_database_refused(stale):
    stale.control.site_budget.store = type(
        "OtherStore", (), {"database_path": Path("/different.sqlite3")}
    )()
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


@pytest.mark.parametrize(
    "params", [dict(approval_ref="another"), dict(reason="another"), dict(min_age_seconds=300)]
)
def test_conflicting_replay_refused(stale, params):
    write_off(stale)
    before = snapshot(stale)
    with pytest.raises(AgentRuntimeError):
        write_off(stale, **params)
    assert snapshot(stale) == before


def test_concurrent_same_receipt_releases_once(stale):
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda _: write_off(stale), range(4)))
    for result in results:
        assert_closed(stale, result)


def test_cannot_convert_writeoff_to_real_provider_receipt_or_unsent(stale):
    write_off(stale)
    before = snapshot(stale)
    for method in (
        lambda: stale.ledger.complete_call(
            stale.call_id, input_tokens=0, output_tokens=0, cost_nusd=0
        ),
        lambda: stale.ledger.mark_call_provably_unsent(stale.call_id),
        lambda: stale.ledger.mark_call_sent_unknown(stale.call_id),
    ):
        with pytest.raises(AgentRuntimeError):
            method()
    with pytest.raises(SiteBudgetError):
        stale.control.site_budget.settle(stale.call_id, tokens=0, cost_nusd=0, track="agent")
    assert snapshot(stale) == before


def test_settlement_failure_rolls_back_audit_and_held_release(stale, monkeypatch):
    before = snapshot(stale)

    def fail(*args, **kw):
        raise RuntimeError("injected settlement failure")

    monkeypatch.setattr(stale.control, "settle_agent_turn", fail)
    with pytest.raises(RuntimeError):
        write_off(stale)
    assert snapshot(stale) == before


def test_other_unknown_call_stays_pending(stale):
    other = stale.ledger.prepare_call(stale.turn_id, 5, site_tokens=10, site_cost_nusd=100)
    stale.ledger.mark_call_sent_unknown(other["call_id"])
    stale.clock.now += 901
    result = write_off(stale)
    assert result["turn_state"] == "running" and result["agentRunning"] == 1
    assert result["site_after"]["held"] == dict(tokens=10, cost_nusd=100)
    stale.ledger.reconcile_call_usage(
        other["call_id"], input_tokens=1, output_tokens=2, cost_nusd=10
    )
    turn = stale.ledger.turn(stale.turn_id)
    assert turn["state"] == "settled" and turn["actual_tokens"] == 11830
    assert turn["error_code"] == UNVERIFIABLE_WRITE_OFF_ERROR


def test_existing_breach_not_cleared(stale):
    with stale.control.transaction() as db:
        stale.control.site_budget._write(db, "breach", True)
    result = write_off(stale)
    assert result["site_before"]["breach"] and result["site_after"]["breach"]


def test_old_production_schema_and_settings_unchanged_without_startup_migrations(
    stale, monkeypatch
):
    with stale.control.transaction() as db:
        db.execute(
            "UPDATE wb_runtime_meta SET key='test:legacy_memory_defaults' WHERE key='memory_defaults:v2'"
        )
        schema = db.execute("SELECT name,sql FROM sqlite_master ORDER BY name").fetchall()

    def forbidden(*args, **kw):
        pytest.fail("maintenance invoked unrelated startup migration")

    monkeypatch.setattr(ControlPlaneStore, "migrate_memory_defaults", forbidden)
    store = cli._ReconciliationStore(stale.control.database_path, clock=stale.clock)
    store.site_budget = SiteBudget(store, clock=stale.clock)
    ledger = AgentLedgerManager(store, stale.kb, clock=stale.clock)
    ledger.write_off_unverifiable_cancelled_call(stale.call_id, **PARAMETERS)
    with stale.control.connection() as db:
        assert db.execute("SELECT name,sql FROM sqlite_master ORDER BY name").fetchall() == schema
        assert (
            db.execute("SELECT 1 FROM wb_runtime_meta WHERE key='memory_defaults:v2'").fetchone()
            is None
        )
        with pytest.raises(sqlite3.IntegrityError):
            db.execute(
                "UPDATE wb_agent_calls SET state='written_off' WHERE call_id=?", (stale.call_id,)
            )
    verify_control_plane_v4(stale.control.database_path)


def test_inspect_enforces_readonly_and_redacts(stale, monkeypatch):
    real_open = cli._open_control

    @contextmanager
    def checked(path, *, readonly=False):
        assert readonly
        with real_open(path, readonly=readonly) as db:
            assert db.execute("PRAGMA query_only").fetchone()[0] == 0
            yield db
            assert db.execute("PRAGMA query_only").fetchone()[0] == 1
            with pytest.raises(sqlite3.OperationalError):
                db.execute("UPDATE wb_runtime_meta SET value=value")

    monkeypatch.setattr(cli, "_open_control", checked)
    encoded = json.dumps(cli.inspect_candidates(stale.control.database_path, clock=stale.clock))
    for private in (
        stale.call_id,
        stale.turn_id,
        harness.OWNER,
        PARAMETERS["reason"],
        "Original question",
    ):
        assert private not in encoded


@pytest.mark.parametrize(
    "args", [["--apply"], ["--call-id", "private"], ["--min-age-seconds", "299"]]
)
def test_cli_rejects_incomplete_apply_or_write_parameters_without_apply(stale, args):
    before = snapshot(stale)
    with pytest.raises(SystemExit) as error:
        cli.main(["--database", str(stale.control.database_path), *args])
    assert error.value.code == 2
    assert snapshot(stale) == before
