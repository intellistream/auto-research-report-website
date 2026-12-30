"""Offline admission-fence SQL and native route acceptance.

PortableSQL is the existing test-owned SQLite adapter: these SQL/process tests
do not certify Linux path guards. Native env tests keep production guards intact.
No provider or production endpoint is contacted.
"""

import multiprocessing
from contextlib import contextmanager
from unittest.mock import Mock

import pytest
import test_agent_runtime_and_sse as harness
from test_first_turn import QUESTION, counts
from test_gennova_9470_accounting import OWNER, PortableSQL
from test_gennova_9470_accounting import sql_env as _sql_env
from test_turn_receipt_contract import BODY, MemoryControl

from research_workbench.agent_runtime.ledger import AgentLedgerManager, request_digests
from research_workbench.agent_runtime.session_creation import SessionScope
from research_workbench.agent_runtime.sse import AgentRuntimeError
from research_workbench.agent_storage.control_schema import ControlStoreError

env, no_network = harness.env, harness.no_network
sql_env = _sql_env
DECISION = dict(
    status="not_admitted_final", chargeStatus="not_charged", amountNusd="0", safeToRestore=True
)


def identities(session="session", body=BODY, key="original-key", study=None):
    return request_digests(
        session, body, key, first=SessionScope(study, "login") if session is None else None
    )


def void(
    control, *, session="session", body=BODY, key="original-key", study=None, epoch=1, owner=OWNER
):
    digest, request = identities(session, body, key, study)
    return control.void_unadmitted_agent_turn(
        owner,
        session,
        idempotency_digest=digest,
        request_digest=request,
        study_id=study,
        authz_version=epoch,
        authorize_scope=lambda db: None,
    )


def reserve(control, *, session="session", body=BODY, key="original-key", owner=OWNER):
    digest, request = identities(session, body, key)
    return control.reserve_agent_turn(
        owner,
        session,
        idempotency_digest=digest,
        request_digest=request,
        authz_version=1,
        reserved_tokens=100,
        reserved_cost_nusd=1000,
        price_version="synthetic-v1",
    )


def records(control, table):
    with control.connection() as db:
        return [dict(row) for row in db.execute(f"SELECT * FROM {table}")]


@pytest.mark.parametrize("first", [False, True])
def test_void_is_durable_idempotent_and_late_admission_never_touches_wallet(sql_env, first):
    control = sql_env.control
    session = None if first else "session"
    private_reference = "Synthetic private reference text"
    body = (
        BODY
        if first
        else BODY | {"references": [{"kind": "note", "id": "note-id", "label": private_reference}]}
    )
    before = sql_env.wallet.summary()
    assert void(control, session=session, body=body) == DECISION
    original = records(control, "wb_agent_turn_void_tombstones")
    assert void(control, session=session, body=body) == DECISION  # Lost response / explicit retry.
    assert records(control, "wb_agent_turn_void_tombstones") == original
    # A new store stands for process restart. The fence is not process memory.
    reopened = PortableSQL(control.database_path)
    reopened.site_budget = Mock()
    for instance in (control, reopened):
        with pytest.raises(ControlStoreError) as caught:
            reserve(instance, session=session, body=body)
        assert caught.value.code == "turn_submission_voided"
    reopened.site_budget.ensure_available.assert_not_called()
    assert not records(control, "wb_agent_usage_ledger")
    assert not records(control, "wb_agent_calls")
    assert sql_env.wallet.summary() == before
    with sql_env.kb.connection(OWNER) as db:
        assert not db.execute("SELECT 1 FROM agent_sessions").fetchone()
        assert not db.execute("SELECT 1 FROM agent_turns").fetchone()
    assert set(original[0]) == {
        "owner_user_id",
        "idempotency_digest",
        "request_digest",
        "session_id",
        "study_id",
        "authz_version",
        "created_at",
    }
    assert BODY["message"] not in str(original) and "original-key" not in str(original)
    assert private_reference not in str(original) and "note-id" not in str(original)


@pytest.mark.parametrize(
    "state,started", [("reserved", 0), ("running", 1), ("settled", 1), ("released", 0)]
)
def test_any_admitted_ledger_row_blocks_void_without_mutation(sql_env, state, started):
    control = sql_env.control
    row = reserve(control)
    with control.transaction() as db:
        db.execute("UPDATE wb_agent_usage_ledger SET state=?,started=?", (state, started))
    before, wallet = records(control, "wb_agent_usage_ledger"), sql_env.wallet.summary()
    with pytest.raises(ControlStoreError) as caught:
        void(control)
    assert caught.value.code == "turn_already_admitted"
    assert records(control, "wb_agent_usage_ledger") == before
    assert not records(control, "wb_agent_turn_void_tombstones")
    assert sql_env.wallet.summary() == wallet
    assert row["turn_id"] == before[0]["turn_id"]


@pytest.mark.parametrize("admitted", [False, True])
@pytest.mark.parametrize(
    "change", ["message", "arguments", "references", "session", "study", "epoch"]
)
def test_scope_or_digest_conflicts_never_produce_restore_permission(sql_env, admitted, change):
    control = sql_env.control
    if admitted:
        reserve(control)
    else:
        void(control)
    params = {}
    if change in {"message", "arguments", "references"}:
        params["body"] = BODY | {
            change: {
                "arguments": {"query": "changed"},
                "references": [{"kind": "note", "id": "private-reference"}],
                "message": "changed",
            }[change]
        }
    elif change == "session":
        params["session"] = "another-session"
    elif change == "study":
        params.update(session=None, study="another-study")
    else:
        with control.transaction() as db:
            db.execute("UPDATE wb_auth_members SET authz_version=2")
        params["epoch"] = 2
    before = records(control, "wb_agent_turn_void_tombstones")
    with pytest.raises(ControlStoreError) as caught:
        void(control, **params)
    assert caught.value.code == "idempotency_conflict"
    assert records(control, "wb_agent_turn_void_tombstones") == before


def test_owner_namespaces_and_scope_validation_failure_are_independent(sql_env):
    other = "another-owner"
    with sql_env.control.transaction() as db:
        db.execute("INSERT INTO wb_auth_members VALUES(?,'researcher','active',1)", (other,))
        db.execute(
            "INSERT INTO wb_agent_meta SELECT ?,kb_generation,kb_schema_version,daily_turn_limit,daily_token_limit,daily_cost_nusd_limit,execution_limit,stream_limit,burst_60s_limit,state,updated_at FROM wb_agent_meta WHERE owner_user_id=?",
            (other, OWNER),
        )
    assert void(sql_env.control) == DECISION
    assert reserve(sql_env.control, owner=other)["owner_user_id"] == other
    before = records(sql_env.control, "wb_agent_turn_void_tombstones")

    def denied(db):
        raise ControlStoreError("not_found", 404)

    digest, request = identities(key="unavailable-scope")
    with pytest.raises(ControlStoreError):
        sql_env.control.void_unadmitted_agent_turn(
            OWNER,
            "session",
            idempotency_digest=digest,
            request_digest=request,
            study_id=None,
            authz_version=1,
            authorize_scope=denied,
        )
    assert records(sql_env.control, "wb_agent_turn_void_tombstones") == before


def test_void_of_unadmitted_key_never_clears_preexisting_usage_pending(sql_env):
    from research_workbench.agent_runtime.answer_policy import pending_session_usage
    from research_workbench.agent_runtime.sse import fail

    old = sql_env.reserve()
    call = sql_env.ledger.prepare_call(old, 1, site_tokens=100, site_cost_nusd=1000)
    sql_env.ledger.mark_call_sent_unknown(call["call_id"])
    before = records(sql_env.control, "wb_agent_usage_ledger")
    wallet = sql_env.wallet.summary()
    assert void(sql_env.control) == DECISION
    with sql_env.control.connection() as db:
        assert pending_session_usage(db, OWNER, "session")

    def guard(db):
        if pending_session_usage(db, OWNER, "session"):
            raise fail("usage_pending")

    digest, request = identities(key="new-explicit-send")
    with pytest.raises(AgentRuntimeError) as caught:
        sql_env.control.reserve_agent_turn(
            OWNER,
            "session",
            idempotency_digest=digest,
            request_digest=request,
            authz_version=1,
            reserved_tokens=0,
            reserved_cost_nusd=0,
            price_version="synthetic",
            check_new_turn=guard,
        )
    assert caught.value.code == "usage_pending"
    assert records(sql_env.control, "wb_agent_usage_ledger") == before
    assert sql_env.wallet.summary() == wallet


class HeldSQL(PortableSQL):
    @contextmanager
    def transaction(self):
        with super().transaction() as db:
            yield db
            self.held.set()
            assert self.release.wait(10), "race commit gate timed out"


def process_operation(path, operation, output, held=None, release=None, entered=None):
    control = HeldSQL(path) if held is not None else PortableSQL(path)
    if held is not None:
        control.held, control.release = held, release
    if entered is not None:
        entered.set()
    try:
        result = void(control) if operation == "void" else reserve(control)
        output.put((operation, "ok", result))
    except ControlStoreError as exc:
        output.put((operation, exc.code, None))


@pytest.mark.parametrize("winner", ["void", "reserve"])
def test_cross_process_commit_orders_are_mutually_exclusive(sql_env, winner):
    ctx = multiprocessing.get_context("spawn")
    held, release, entered, output = ctx.Event(), ctx.Event(), ctx.Event(), ctx.Queue()
    loser = "reserve" if winner == "void" else "void"
    first = ctx.Process(
        target=process_operation,
        args=(sql_env.control.database_path, winner, output, held, release),
    )
    second = ctx.Process(
        target=process_operation,
        args=(sql_env.control.database_path, loser, output, None, None, entered),
    )
    first.start()
    try:
        assert held.wait(10)
        second.start()
        assert entered.wait(10)
        release.set()
        first.join(15)
        second.join(15)
        assert first.exitcode == second.exitcode == 0
        results = {item[0]: item[1:] for item in (output.get(timeout=2), output.get(timeout=2))}
        assert results[winner][0] == "ok"
        assert results[loser][0] == (
            "turn_submission_voided" if winner == "void" else "turn_already_admitted"
        )
        assert len(records(sql_env.control, "wb_agent_turn_void_tombstones")) == (winner == "void")
        assert len(records(sql_env.control, "wb_agent_usage_ledger")) == (winner == "reserve")
    finally:
        release.set()
        for process in (first, second):
            if process.pid and process.is_alive():
                process.terminate()
                process.join(5)
        output.close()


@pytest.mark.parametrize("first", [False, True])
@pytest.mark.parametrize("changed", [False, True])
def test_voided_receipt_is_a_read_only_error_not_a_turn_dto(first, changed):
    control = MemoryControl()
    sid, scope = (None, SessionScope("project", "synthetic-login")) if first else ("session", None)
    digest, request = request_digests(sid, BODY, "original-key", first=scope)
    control.db.execute(
        "INSERT INTO wb_agent_turn_void_tombstones VALUES(?,?,?,?,?,?,?)",
        ("owner", digest, request, sid, "project" if first else None, 1, 1),
    )
    ledger = AgentLedgerManager(control, None, clock=lambda: 1)
    if not first:
        ledger.kb_store = Mock()
        ledger.kb_store.connection.return_value.__enter__ = Mock(return_value=control.db)
        ledger.kb_store.connection.return_value.__exit__ = Mock(return_value=False)
        ledger.kb_store._session.return_value = {"study_id": None}
    before = control.db.total_changes
    try:
        with pytest.raises(AgentRuntimeError) as caught:
            ledger.turn_receipt(
                "owner",
                sid,
                BODY | {"message": "changed"} if changed else BODY,
                "original-key",
                1,
                first=scope,
            )
        assert caught.value.code == (
            "idempotency_conflict" if changed else "turn_submission_voided"
        )
        assert caught.value.status_code == 409
        assert control.db.total_changes == before
    finally:
        control.db.close()


def native_client(env, owner=OWNER, **options):
    app, runtime = harness.app_for(env, owner=owner, **options)
    return harness.OfflineClient(
        app, base_url=harness.ORIGIN, headers=harness.headers(env, owner)
    ), runtime


@pytest.mark.parametrize("first", [False, True])
def test_native_void_routes_no_private_creation_and_receipts_remain_read_only(
    env, first, monkeypatch
):
    api, runtime = native_client(
        env, answer_generator=Mock(side_effect=AssertionError("model called"))
    )
    sid = None if first else env.kb.create_session(OWNER, study_id=env.studies[OWNER])
    body = QUESTION | ({"studyId": env.studies[OWNER]} if first else {})
    path = "/api/agent" if first else f"/api/agent/sessions/{sid}"
    key = {"Idempotency-Key": "native-original"}
    before = counts(env)
    assert (
        api.post(path + "/turn-receipt", json=body, headers=key).json()["detail"]["code"]
        == "receipt_not_found"
    )
    for _ in range(2):
        result = api.post(
            path + "/turn-receipt/void", json=body | {"studyId": env.studies[OWNER]}, headers=key
        )
        assert result.status_code == 200 and result.json() == DECISION
    assert (
        api.post(path + "/turns", json=body, headers=key).json()["detail"]["code"]
        == "turn_submission_voided"
    )
    with env.control.connection() as db:
        before_lookup = list(db.iterdump())
    for changed in (False, True):
        result = api.post(
            path + "/turn-receipt",
            json=body | {"message": "different"} if changed else body,
            headers=key,
        )
        assert result.status_code == 409
        assert result.json()["detail"]["code"] == (
            "idempotency_conflict" if changed else "turn_submission_voided"
        )
    with env.control.connection() as db:
        assert list(db.iterdump()) == before_lookup
        tombstones = list(db.execute("SELECT * FROM wb_agent_turn_void_tombstones"))
        assert len(tombstones) == 1 and QUESTION["message"] not in str(
            [tuple(row) for row in tombstones]
        )
    assert counts(env) == before
    runtime.answer_generator.assert_not_called()


@pytest.mark.parametrize("first", [False, True])
@pytest.mark.parametrize(
    "stage",
    ["private-interrupted", "prepared", "running", "failed", "cancelled", "completed", "pending"],
)
def test_native_all_admitted_stages_refuse_void(env, monkeypatch, first, stage):
    api, runtime = native_client(env)
    sid = None if first else env.kb.create_session(OWNER)
    path = "/api/agent" if first else f"/api/agent/sessions/{sid}"
    key = {"Idempotency-Key": "admitted-original"}
    with monkeypatch.context() as patch:
        if stage == "private-interrupted":
            patch.setattr(
                type(env.kb),
                "append_message",
                Mock(side_effect=RuntimeError("synthetic private interruption")),
            )
        response = api.post(path + "/turns", json=QUESTION, headers=key)
        assert response.status_code == (500 if stage == "private-interrupted" else 201)
    with env.control.transaction() as db:
        if stage in {"running", "pending"}:
            db.execute("UPDATE wb_agent_usage_ledger SET state='running',started=1")
        elif stage in {"failed", "cancelled", "completed"}:
            db.execute("UPDATE wb_agent_usage_ledger SET state='settled',started=1")
        before = [tuple(row) for row in db.execute("SELECT * FROM wb_agent_usage_ledger")]
    if stage not in {"private-interrupted", "prepared"}:
        with env.kb.transaction(OWNER) as db:
            db.execute(
                "UPDATE agent_turns SET state=?", ("failed" if stage == "pending" else stage,)
            )
    result = api.post(path + "/turn-receipt/void", json=QUESTION | {"studyId": None}, headers=key)
    assert result.status_code == 409 and result.json()["detail"]["code"] == "turn_already_admitted"
    assert "safeToRestore" not in result.text and "not_charged" not in result.text
    with env.control.connection() as db:
        assert [tuple(row) for row in db.execute("SELECT * FROM wb_agent_usage_ledger")] == before
        assert not db.execute("SELECT 1 FROM wb_agent_turn_void_tombstones").fetchone()


@pytest.mark.parametrize("first", [False, True])
@pytest.mark.parametrize(
    "invalid",
    [
        "csrf",
        "key",
        "viewer",
        "foreign-project",
        "deleted-project",
        "archived-session",
        "foreign-session",
        "body",
        "reference",
    ],
)
def test_native_void_reuses_write_authorization_and_material_gates(env, first, invalid):
    api, _ = native_client(env, owner=harness.VIEWER if invalid == "viewer" else OWNER)
    sid = None if first else env.kb.create_session(OWNER, study_id=env.studies[OWNER])
    body = QUESTION | ({"studyId": env.studies[OWNER]} if first else {})
    if invalid == "foreign-project":
        if first:
            body["studyId"] = env.studies[harness.OTHER]
        else:
            with env.kb.transaction(OWNER) as db:
                db.execute(
                    "UPDATE agent_sessions SET study_id=? WHERE session_id=?",
                    (env.studies[harness.OTHER], sid),
                )
    elif invalid == "deleted-project":
        with env.control.transaction() as db:
            db.execute(
                "INSERT INTO wb_research_tombstones VALUES('study',?,?,?,?, 'deleted')",
                (env.studies[OWNER], OWNER, env.studies[OWNER], env.clock()),
            )
    elif invalid == "archived-session":
        if first:
            body["studyId"] = "missing-project"
        else:
            with env.kb.transaction(OWNER) as db:
                db.execute("UPDATE agent_sessions SET archived_at=1 WHERE session_id=?", (sid,))
    elif invalid == "foreign-session" and not first:
        sid = env.kb.create_session(harness.OTHER)
    elif invalid == "foreign-session":
        body["studyId"] = "missing-project"
    elif invalid == "body":
        body["unexpected"] = True
    elif invalid == "reference":
        body["references"] = [{"kind": "note", "id": "foreign-private-note"}]
    path = "/api/agent" if first else f"/api/agent/sessions/{sid}"
    headers = {"Idempotency-Key": "invalid-scope"}
    if invalid == "key":
        headers["Idempotency-Key"] = "invalid key"
    if invalid == "csrf":
        headers["X-CSRF-Token"] = "wrong"
    before = counts(env)
    body.setdefault("studyId", env.studies[OWNER])
    result = api.post(path + "/turn-receipt/void", json=body, headers=headers)
    assert result.status_code in {400, 401, 403, 404, 409}
    assert "safeToRestore" not in result.text
    assert counts(env) == before
    with env.control.connection() as db:
        assert not db.execute("SELECT 1 FROM wb_agent_turn_void_tombstones").fetchone()
