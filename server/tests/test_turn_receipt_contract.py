"""Read-only receipt contracts using synthetic in-memory rows, without file-store setup.

These tests do not exercise or replace the Linux-only filesystem guards. Native
route tests separately cover admission, private scope and execution boundaries.
"""

import sqlite3
from contextlib import contextmanager
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from research_workbench.agent_runtime.engine import AgentRuntimeService
from research_workbench.agent_runtime.ledger import AgentLedgerManager, request_digests
from research_workbench.agent_runtime.session_creation import SessionScope
from research_workbench.agent_runtime.sse import AgentRuntimeError, fail
from research_workbench.agent_storage.control_schema import TURN_VOID_DDL

BODY = {
    "message": "Synthetic question",
    "tool": "auto_retrieval",
    "arguments": {"query": "Synthetic question", "automatic": True},
    "references": [],
}


class MemoryControl:
    def __init__(self):
        self.db = sqlite3.connect(":memory:")
        self.db.row_factory = sqlite3.Row
        self.db.executescript("""
          CREATE TABLE wb_auth_members(user_id,role,status,authz_version,is_admin);
          INSERT INTO wb_auth_members VALUES('owner','researcher','active',1,0);
          CREATE TABLE wb_auth_sessions(token_hash,user_id,expires_at,revoked_at,authz_version);
          INSERT INTO wb_auth_sessions VALUES('synthetic-login','owner',9999999999,NULL,1);
          CREATE TABLE wb_agent_meta(owner_user_id,state);
          INSERT INTO wb_agent_meta VALUES('owner','ready');
          CREATE TABLE wb_research_studies(id,owner_user_id);
          INSERT INTO wb_research_studies VALUES('project','owner');
          CREATE TABLE wb_research_tombstones(kind,object_id);
          CREATE TABLE wb_agent_usage_ledger(
            turn_id,session_id,request_digest,authz_version,owner_user_id,idempotency_digest
          );
        """)
        self.db.executescript(TURN_VOID_DDL)

    @contextmanager
    def connection(self):
        yield self.db


@pytest.fixture
def receipt():
    control = MemoryControl()
    try:
        yield control, AgentLedgerManager(control, None, clock=lambda: 1)
    finally:
        control.db.close()


@pytest.mark.parametrize("first", [False, True])
def test_missing_receipt_is_read_only_snapshot_not_permission_to_resend(receipt, first):
    control, ledger = receipt
    sid = None if first else "session"
    scope = SessionScope("project", "synthetic-login") if first else None
    before = control.db.total_changes
    with pytest.raises(AgentRuntimeError) as caught:
        ledger.turn_receipt("owner", sid, BODY, "original-key", 1, first=scope)
    assert caught.value.status_code == 404
    assert caught.value.detail == {
        "code": "receipt_not_found",
        "message": "No recorded turn receipt was found for this submission yet.",
    }
    assert control.db.total_changes == before
    # A late admission can still arrive after this snapshot. Nothing was reserved
    # or permanently rejected by the read-only lookup.
    key, digest = request_digests(sid, BODY, "original-key", first=scope)
    control.db.execute(
        "INSERT INTO wb_agent_usage_ledger VALUES(?,?,?,?,?,?)",
        ("turn", "session", digest, 1, "owner", key),
    )
    before = control.db.total_changes
    assert (
        ledger.turn_receipt("owner", sid, BODY, "original-key", 1, first=scope)["turn_id"] == "turn"
    )
    assert control.db.total_changes == before


@pytest.mark.parametrize("first", [False, True])
@pytest.mark.parametrize("change", ["message", "arguments", "session", "epoch", "owner"])
def test_existing_key_conflicts_remain_distinct_and_read_only(receipt, first, change):
    control, ledger = receipt
    sid = None if first else "session"
    scope = SessionScope("project", "synthetic-login") if first else None
    key, digest = request_digests(sid, BODY, "original-key", first=scope)
    control.db.execute(
        "INSERT INTO wb_agent_usage_ledger VALUES(?,?,?,?,?,?)",
        ("turn", "session", digest, 1, "owner", key),
    )
    body = BODY
    if change == "message":
        body = BODY | {"message": "Changed"}
    elif change == "arguments":
        body = BODY | {"arguments": {"query": "Changed", "automatic": True}}
    elif change == "session":
        if first:
            scope = SessionScope(None, "synthetic-login")
        else:
            sid = "another-session"
    elif change == "epoch":
        control.db.execute("UPDATE wb_agent_usage_ledger SET authz_version=2")
    else:
        control.db.execute("UPDATE wb_agent_usage_ledger SET owner_user_id='other-owner'")
    before = control.db.total_changes
    with pytest.raises(AgentRuntimeError) as caught:
        ledger.turn_receipt("owner", sid, body, "original-key", 1, first=scope)
    code, status = (
        ("receipt_not_found", 404) if change == "owner" else ("idempotency_conflict", 409)
    )
    assert caught.value.code == code and caught.value.status_code == status
    assert control.db.total_changes == before


def test_paused_normal_submission_keeps_usage_pending(receipt):
    _, ledger = receipt
    with pytest.raises(AgentRuntimeError) as caught:
        ledger.turn_receipt("owner", "session", BODY, "original-key", 1, missing="usage_pending")
    assert caught.value.status_code == 409
    assert caught.value.detail["code"] == "usage_pending"
    assert caught.value.detail["retryable"] is False


@pytest.mark.parametrize(
    "code,status,message",
    [
        ("receipt_not_found", 404, "No recorded turn receipt was found for this submission yet."),
        ("idempotency_conflict", 409, "The request conflicts with an earlier operation."),
        ("state_conflict", 409, "The requested state transition is unavailable."),
        ("version_conflict", 409, "The source version has changed."),
    ],
)
def test_safe_http_error_mapping(code, status, message):
    error = fail(code)
    assert error.status_code == status
    assert error.detail == {"code": code, "message": message}


@pytest.mark.parametrize(
    "state,started,unavailable",
    [("prepared", 0, False), ("running", 0, False), ("failed", 1, True)],
)
def test_unstarted_or_unavailable_receipt_stays_state_conflict(state, started, unavailable):
    runtime = SimpleNamespace(
        revalidate_turn_payload=Mock(),
        ledger=SimpleNamespace(turn=Mock(return_value={"started": started})),
    )
    payload = {
        "turnId": "turn",
        "sessionId": "session",
        "state": state,
        "referencesUnavailable": unavailable,
    }
    with pytest.raises(AgentRuntimeError) as caught:
        AgentRuntimeService.revalidate_receipt(runtime, "owner", payload, BODY, 1)
    assert caught.value.status_code == 409 and caught.value.code == "state_conflict"
