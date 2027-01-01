"""Recoverable control/private DB handoff and integer Track 2 accounting.

No prompt, result, tool argument, or provider response is passed to ControlPlaneStore.
All retries retain the original operation identities. The process lock limits
SQLite writer contention; SQLite transactions remain the cross-process authority.
"""

from __future__ import annotations

import hashlib
import json
import math
import random
import sqlite3
import threading
from contextlib import nullcontext
from datetime import datetime, timedelta, timezone
from time import monotonic, sleep, time
from uuid import uuid4

from ..agent_storage.control_schema import (
    AGENT_CALL_WRITE_OFF_PREFIX,
    UNRECONCILED_AGENT_CALL,
    UNVERIFIABLE_WRITE_OFF_ERROR,
    ControlStoreError,
    TurnAdmissionLimit,
)
from ..agent_storage.optional_work import lock_scope
from ..agent_storage.queries import UNSETTLED, active_execution_count
from .session_creation import SessionScope
from .sse import (
    ERROR_STATUS,
    AgentRuntimeError,
    EventJournal,
    fail,
    json_line,
    observe_lifecycle,
    safe_error_payload,
    utc_iso,
)

_LEDGER_LOCK = threading.RLock()


def _writable_session(store, db, session_id):
    try:
        return store._session(db, session_id)
    except ValueError:
        raise fail("not_found") from None


def integer(value):
    if type(value) is not int or not 0 <= value < 2**63:
        raise fail("invalid_request")
    return value


def validate_idempotency_key(value):
    if (
        not isinstance(value, str)
        or not 1 <= len(value) <= 128
        or any(not 33 <= ord(char) <= 126 for char in value)
    ):
        raise fail("invalid_request")
    return value


def request_digests(session_id, normalized_body, idempotency_key, *, first=None):
    if (session_id is None) != (first is not None):
        raise fail("invalid_request")
    if first:
        normalized_body = dict(studyId=first.study_id, input=normalized_body)
    key = validate_idempotency_key(idempotency_key)
    return (
        hashlib.sha256(key.encode("ascii")).hexdigest(),
        hashlib.sha256(
            json_line(dict(session_id=session_id, body=normalized_body)).encode()
        ).hexdigest(),
    )


def member_field(member, key, default=None):
    return member.get(key, default) if isinstance(member, dict) else getattr(member, key, default)


class AgentLedgerManager:
    def __init__(
        self,
        control_store,
        kb_store,
        *,
        clock=time,
        retry_seconds=10.0,
        unstarted_grace_seconds=60.0,
    ):
        self.control_store, self.kb_store, self.clock = control_store, kb_store, clock
        self.retry_seconds = retry_seconds
        self.unstarted_grace_seconds = unstarted_grace_seconds

    def control_call(self, operation, *args, **kwargs):
        deadline, attempt = monotonic() + self.retry_seconds, 0
        while True:
            try:
                return operation(*args, **kwargs)
            except ControlStoreError as exc:
                code = exc.code
                if code == "agent_unavailable":
                    code = "forbidden"
                if code in {"turn_state_conflict", "turn_already_started", "usage_unreconciled"}:
                    code = "idempotency_conflict"
                error = fail(code if code in ERROR_STATUS else "internal_error")
                if isinstance(exc, TurnAdmissionLimit):
                    error.detail["reason"] = exc.reason
                raise error from None
            except sqlite3.OperationalError as exc:
                from ..agent_storage.optional_work import deadline as optional_deadline

                if optional_deadline.get() is not None:
                    raise fail("internal_error") from None
                if not any(word in str(exc).lower() for word in ("locked", "busy")):
                    raise fail("internal_error") from None
                if monotonic() >= deadline:
                    raise fail("internal_error") from None
                sleep(min(0.1, 0.002 * 2 ** min(attempt, 6)) * random.uniform(0.5, 1.5))
                attempt += 1

    def authorize(
        self,
        owner,
        authz_version=None,
        *,
        write=False,
        auth_session_hash=None,
        db=None,
        write_denial="forbidden",
    ):
        if db is None:
            with self.control_store.connection() as connection:
                return self.authorize(
                    owner,
                    authz_version,
                    write=write,
                    auth_session_hash=auth_session_hash,
                    db=connection,
                    write_denial=write_denial,
                )
        # One statement pins the member, login and write policy to the same
        # SQLite snapshot, including when called outside a transaction.
        row = db.execute(
            """SELECT m.user_id, m.role, m.status, m.authz_version, m.is_admin,
                      s.expires_at, s.revoked_at, s.authz_version AS session_epoch,
                      a.state AS agent_state
               FROM wb_auth_members m
               LEFT JOIN wb_auth_sessions s ON s.token_hash=? AND s.user_id=m.user_id
               LEFT JOIN wb_agent_meta a ON ? AND a.owner_user_id=m.user_id
               WHERE m.user_id=?""",
            (auth_session_hash, write, owner),
        ).fetchone()
        if row is None or row["status"] != "active":
            raise fail("forbidden")
        # A running execution carries the authorization version under which
        # it was started. Global revocation fences that entire generation,
        # even when the associated login was revoked in the same commit.
        epoch = row["authz_version"]
        if (
            type(epoch) is not int
            or epoch <= 0
            or (
                authz_version is not None
                and (type(authz_version) is not int or authz_version != epoch)
            )
        ):
            raise fail("authz_stale")
        if auth_session_hash is not None and (
            row["revoked_at"] is not None
            or type(row["expires_at"]) not in (int, float)
            or not math.isfinite(row["expires_at"])
            or row["expires_at"] <= self.clock()
        ):
            raise fail("unauthenticated")
        if auth_session_hash is not None and row["session_epoch"] != epoch:
            raise fail("authz_stale")
        if write and row["role"] == "viewer":
            raise fail(write_denial if write_denial in ERROR_STATUS else "forbidden")
        if write and row["agent_state"] != "ready":
            raise fail("forbidden")
        return {key: row[key] for key in ("user_id", "role", "status", "authz_version", "is_admin")}

    def turn(self, turn_id, *, owner_user_id=None, _db=None):
        with self.control_store.connection() if _db is None else nullcontext(_db) as db:
            row = db.execute(
                "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (turn_id,)
            ).fetchone()
        if row is None or (owner_user_id is not None and row["owner_user_id"] != owner_user_id):
            raise fail("not_found")
        return dict(row)

    def turn_receipt(
        self, owner, session_id, body, key, epoch, *, first=None, missing="receipt_not_found"
    ):
        key_digest, body_digest = request_digests(session_id, body, key, first=first)
        with self.control_store.connection() as db:
            if first:
                first.authorize(self, db, owner, epoch)
            else:
                self.authorize(owner, epoch, write=True, db=db)
            row = db.execute(
                "SELECT turn_id, session_id, request_digest, authz_version FROM wb_agent_usage_ledger "
                "WHERE owner_user_id=? AND idempotency_digest=?",
                (owner, key_digest),
            ).fetchone()
            tombstone = db.execute(
                "SELECT * FROM wb_agent_turn_void_tombstones WHERE owner_user_id=? AND idempotency_digest=?",
                (owner, key_digest),
            ).fetchone()
            if tombstone:
                if (
                    tombstone["session_id"] != session_id
                    or tombstone["request_digest"] != body_digest
                    or tombstone["authz_version"] != epoch
                    or (first is not None and tombstone["study_id"] != first.study_id)
                ):
                    raise fail("idempotency_conflict")
                if not first:
                    with self.kb_store.connection(owner) as private:
                        session = _writable_session(self.kb_store, private, session_id)
                        if session["study_id"] != tombstone["study_id"]:
                            raise fail("idempotency_conflict")
                        if (
                            session["study_id"] is not None
                            and not db.execute(
                                "SELECT 1 FROM wb_research_studies WHERE id=? AND owner_user_id=? "
                                "AND NOT EXISTS (SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?)",
                                (session["study_id"], owner, session["study_id"]),
                            ).fetchone()
                        ):
                            raise fail("not_found")
                raise fail("turn_submission_voided")
        if not row:
            raise fail(missing)
        if (
            (not first and row["session_id"] != session_id)
            or row["request_digest"] != body_digest
            or row["authz_version"] != epoch
        ):
            raise fail("idempotency_conflict")
        return dict(row)

    def void_turn(
        self,
        owner,
        session_id,
        body,
        key,
        epoch,
        *,
        login,
        first=None,
        validate_scope,
        expected_study_id=None,
    ):
        key_digest, body_digest = request_digests(session_id, body, key, first=first)
        study_id = first.study_id if first else None
        if not first:
            with self.kb_store.connection(owner) as private:
                _writable_session(self.kb_store, private, session_id)
            study_id = expected_study_id

        def authorize_scope(control):
            scope = first or SessionScope(study_id, login)
            scope.authorize(self, control, owner, epoch)
            if not first:
                with self.kb_store.connection(owner) as private:
                    active = _writable_session(self.kb_store, private, session_id)
                    if active["study_id"] != study_id:
                        raise fail("state_conflict")
            validate_scope()

        return self.control_call(
            self.control_store.void_unadmitted_agent_turn,
            owner,
            session_id,
            idempotency_digest=key_digest,
            request_digest=body_digest,
            study_id=study_id,
            authz_version=epoch,
            authorize_scope=authorize_scope,
        )

    def check_receipt_scope(self, owner, session_id, study_id):
        with self.kb_store.connection(owner) as db:
            active = _writable_session(self.kb_store, db, session_id)
            if active["study_id"] != study_id:
                raise fail("state_conflict")

    def reserve_turn(
        self,
        owner_user_id,
        session_id,
        normalized_body=None,
        *,
        idempotency_key,
        authz_version,
        reserved_tokens=0,
        reserved_cost_nusd=0,
        price_version="list-2026-12",
        currency="USD",
        body=None,
        report_argument_versions=None,
        first: SessionScope | None = None,
        check_new_turn=None,
    ):
        if normalized_body is None:
            normalized_body = body
        if type(normalized_body) is not dict or not isinstance(normalized_body.get("message"), str):
            raise fail("invalid_request")
        if currency != "USD" or not isinstance(price_version, str) or not price_version.strip():
            raise fail("invalid_request")
        integer(reserved_tokens)
        integer(reserved_cost_nusd)
        if type(authz_version) is not int or authz_version <= 0:
            raise fail("authz_stale")
        digests = request_digests(session_id, normalized_body, idempotency_key, first=first)
        candidate = str(uuid4())
        with lock_scope(_LEDGER_LOCK):
            if first:
                with self.control_store.connection() as control:
                    first.authorize(self, control, owner_user_id, authz_version)
            else:
                self.authorize(owner_user_id, authz_version, write=True)
                with self.kb_store.connection(owner_user_id) as db:
                    _writable_session(self.kb_store, db, session_id)

            def reserve():
                return self.control_call(
                    self.control_store.reserve_agent_turn,
                    owner_user_id,
                    session_id,
                    idempotency_digest=digests[0],
                    request_digest=digests[1],
                    authz_version=authz_version,
                    reserved_tokens=reserved_tokens,
                    reserved_cost_nusd=reserved_cost_nusd,
                    price_version=price_version,
                    turn_id=candidate,
                    check_new_turn=check_new_turn,
                )

            try:
                row = reserve()
            except AgentRuntimeError as exc:
                if exc.code != "quota_exceeded":
                    raise
                # First allow same-key retries to materialize their original turn.
                # Only quota pressure needs to reclaim unrelated orphan slots.
                self.reconcile_unstarted_turns(
                    owner_user_id, min_age_seconds=self.unstarted_grace_seconds, orphaned_only=True
                )
                self.reconcile_expired_executions(owner_user_id)
                row = reserve()
            # Phase 2 is one private transaction and can be repeated after Phase 1.
            # Replaying a missing private write cannot prove the original report versions.
            if row["state"] != "released":
                try:
                    self.control_call(
                        self._materialize,
                        row,
                        normalized_body,
                        report_argument_versions if row["turn_id"] == candidate else None,
                        first,
                        row["turn_id"] == candidate,
                    )
                except AgentRuntimeError as exc:
                    if exc.code == "not_found" or (
                        first and row["turn_id"] == candidate and exc.status_code in (401, 403)
                    ):
                        # This caller has abandoned its own materialization;
                        # no grace is needed for this explicit cancellation.
                        self.release_if_unstarted(row["turn_id"], min_age_seconds=0)
                    raise
            if row["turn_id"] == candidate:
                observe_lifecycle(
                    "turn_created", at=self.clock(), turn_id=candidate, status="prepared"
                )
            return row | {"created": row["turn_id"] == candidate, "reservationId": row["turn_id"]}

    def _materialize(self, row, body, report_argument_versions=None, first=None, original=False):
        owner, turn, session = row["owner_user_id"], row["turn_id"], row["session_id"]
        # Match deletion's lock order. Keep liveness and private materialization
        # atomic while holding the control writer lock, without nesting a control
        # checkout under the private checkout.
        with self.control_store.transaction() as control, self.kb_store.transaction(owner) as db:
            if first:
                first.authorize(self, control, owner, row["authz_version"])
                if not db.execute(
                    "SELECT 1 FROM agent_sessions WHERE session_id=?", (session,)
                ).fetchone():
                    # Only an unfinished control/private handoff can construct
                    # the new session. Never recreate a deleted conversation.
                    if (
                        row["started"]
                        or row["state"] != "reserved"
                        or db.execute(
                            "SELECT 1 FROM note_sync_cursors WHERE source_app=?",
                            ("@session-v1:delete:" + session,),
                        ).fetchone()
                    ):
                        raise fail("not_found")
                    try:
                        self.kb_store.create_session(
                            owner, session, study_id=first.study_id, now=row["created_at"]
                        )
                    except ValueError:
                        raise fail("not_found") from None
            active = _writable_session(self.kb_store, db, session)
            if first and active["study_id"] != first.study_id:
                raise fail("state_conflict")
            if db.execute("SELECT 1 FROM agent_turns WHERE turn_id=?", (turn,)).fetchone():
                return
            current = control.execute(
                "SELECT state,started FROM wb_agent_usage_ledger WHERE turn_id=?", (turn,)
            ).fetchone()
            if (
                current is None
                or current[0] != "reserved"
                or current[1]
                or control.execute(
                    "SELECT 1 FROM wb_agent_calls WHERE turn_id=? LIMIT 1", (turn,)
                ).fetchone()
            ):
                raise fail("idempotency_conflict")
            self.kb_store.create_turn(owner, session, turn, now=row["created_at"])
            message_id = f"{turn}:user"
            if not db.execute(
                "SELECT 1 FROM agent_messages WHERE message_id=?", (message_id,)
            ).fetchone():
                self.kb_store.append_message(
                    owner,
                    session,
                    body["message"],
                    role="user",
                    turn_id=turn,
                    message_id=message_id,
                    now=row["created_at"],
                )
            # Store validated execution options only in the owner's private DB.
            # A later handoff repair cannot attest to the original project.
            # Explicit null proves an unassigned session. Absence proves nothing.
            metadata = dict(request=body, reportArgumentVersions=report_argument_versions)
            if original and first is None:
                metadata["requestStudyId"] = active["study_id"]
            EventJournal(self.kb_store, clock=self.clock).update_metadata(owner, turn, **metadata)

    def release_if_unstarted(
        self, turn_id, *, orphaned_only=False, min_age_seconds=None, expired_only=False
    ):
        with lock_scope(_LEDGER_LOCK):
            row = self.turn(turn_id)
            if row["state"] != "reserved" or row["started"]:
                return False

            def release():
                # BEGIN IMMEDIATE is shared with lease acquisition and execution
                # claims across processes. The initial row is only a lookup hint.
                with (
                    self.control_store.transaction() as db,
                    self.kb_store.transaction(row["owner_user_id"]) as private_db,
                ):
                    current = db.execute(
                        "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (turn_id,)
                    ).fetchone()
                    now = self.clock()
                    if (
                        current is None
                        or current["state"] != "reserved"
                        or current["started"]
                        or current["actual_tokens"]
                        or current["actual_cost_nusd"]
                        or db.execute(
                            "SELECT 1 FROM wb_agent_calls WHERE turn_id=? LIMIT 1", (turn_id,)
                        ).fetchone()
                        or db.execute(
                            "SELECT 1 FROM wb_agent_stream_leases WHERE turn_id=? AND lease_until>?",
                            (turn_id, now),
                        ).fetchone()
                    ):
                        return False
                    private = private_db.execute(
                        "SELECT state FROM agent_turns WHERE turn_id=?", (turn_id,)
                    ).fetchone()
                    session = private_db.execute(
                        "SELECT deleted_at FROM agent_sessions WHERE session_id=?",
                        (row["session_id"],),
                    ).fetchone()
                    deleted = (session is not None and session[0] is not None) or bool(
                        private_db.execute(
                            "SELECT 1 FROM kb_tombstones WHERE source_type='session' AND source_id=? AND permanently_blocked=1 UNION ALL SELECT 1 FROM note_sync_cursors WHERE source_app=?",
                            (row["session_id"], "@session-v1:delete:" + row["session_id"]),
                        ).fetchone()
                    )
                    live = session is not None and not deleted
                    cancelled = private is not None and private[0] == "cancelled"
                    grace = (
                        self.unstarted_grace_seconds if min_age_seconds is None else min_age_seconds
                    )
                    stale = now - current["created_at"] >= grace
                    if expired_only and not stale:
                        return False
                    # A missing private row is also the normal cross-process
                    # handoff window. Only deletion, cancellation or age proves
                    # an unstarted reservation can be recovered.
                    if orphaned_only or private is None:
                        if not (deleted or cancelled or stale):
                            return False
                    elif not (deleted or cancelled or private[0] == "prepared"):
                        return False
                    # A private execution claim or cancellation intent also wins.
                    # Existing cancelled rows are never relabelled as timeouts.
                    meta = EventJournal.metadata(private_db, turn_id)
                    if private is not None and private[0] not in {"prepared", "cancelled"}:
                        return False
                    timeout = (
                        stale
                        and grace > 0
                        and not deleted
                        and not cancelled
                        and not meta.get("cancelRequested")
                    )
                    error_code = (
                        "stream_start_timeout"
                        if timeout or meta.get("errorCode") == "stream_start_timeout"
                        else current["error_code"]
                    )
                    released = bool(
                        db.execute(
                            "UPDATE wb_agent_usage_ledger SET state='released',charged_turn=0,reserved_tokens=0,reserved_cost_nusd=0,settled_at=?,error_code=? WHERE turn_id=? AND state='reserved' AND started=0 AND NOT EXISTS (SELECT 1 FROM wb_agent_calls WHERE turn_id=?) AND NOT EXISTS (SELECT 1 FROM wb_agent_stream_leases WHERE turn_id=? AND lease_until>?)",
                            (now, error_code, turn_id, turn_id, turn_id, now),
                        ).rowcount
                    )
                    if released:
                        db.execute("DELETE FROM wb_agent_stream_leases WHERE turn_id=?", (turn_id,))
                    if released and live and private is not None and private[0] == "prepared":
                        journal = EventJournal(self.kb_store, clock=self.clock)
                        if timeout:
                            journal.update_metadata(
                                row["owner_user_id"], turn_id, errorCode=error_code
                            )
                        journal.append(
                            row["owner_user_id"],
                            turn_id,
                            "turn.completed",
                            dict(status="cancelled", settlementState="settled"),
                        )
                    return released

            released = self.control_call(release)
            if released:
                settled = self.turn(turn_id)
                observe_lifecycle(
                    "terminal_settlement",
                    at=self.clock(),
                    turn_id=turn_id,
                    reason=settled["error_code"],
                    status="settled",
                    duration_ms=max(0, self.clock() - settled["created_at"]) * 1000,
                )
            return released

    def expired_unstarted_batch(self, *, limit=32):
        """Read durable candidates; release rechecks eligibility under its writer lock."""
        if type(limit) is not int or not 1 <= limit <= 50:
            raise ValueError("batch limit must be between 1 and 50")
        now = self.clock()
        predicate = (
            "l.state='reserved' AND l.started=0 AND l.actual_tokens=0 AND l.actual_cost_nusd=0 "
            "AND l.created_at<=? "
            "AND NOT EXISTS (SELECT 1 FROM wb_agent_calls c WHERE c.turn_id=l.turn_id) "
            "AND NOT EXISTS (SELECT 1 FROM wb_agent_stream_leases s WHERE s.turn_id=l.turn_id AND s.lease_until>?)"
        )
        args = (now - self.unstarted_grace_seconds, now)
        with self.control_store.connection() as db:
            rows = db.execute(
                "SELECT l.turn_id FROM wb_agent_usage_ledger l WHERE "
                + predicate
                + " ORDER BY l.created_at,l.turn_id LIMIT ?",
                (*args, limit),
            ).fetchall()
            count = db.execute(
                "SELECT COUNT(*) FROM wb_agent_usage_ledger l WHERE " + predicate,
                args,
            ).fetchone()[0]
        return [row[0] for row in rows], count

    def reconcile_expired_executions(self, owner_user_id=None, *, limit=32):
        """Fence abandoned executions, without reconciling or refunding provider usage.

        Age alone is never proof. A durable stream lease must have expired past
        its reconnect grace; lease renewal and this terminal write share the
        control writer lock. A late provider receipt can still settle normally.
        """
        if type(limit) is not int or not 1 <= limit <= 50:
            raise ValueError("batch limit must be between 1 and 50")
        from ..archive_backup import RECOVERY_GENERATION_BLOCK

        pause = self.control_store.database_path.parent / RECOVERY_GENERATION_BLOCK
        if pause.exists():
            return []
        with self.control_store.connection() as db:
            candidates = db.execute(
                "SELECT l.turn_id,l.owner_user_id FROM wb_agent_usage_ledger l "
                "JOIN wb_agent_stream_leases s ON s.turn_id=l.turn_id "
                "WHERE l.state='running' AND s.lease_until<=? "
                "AND NOT EXISTS (SELECT 1 FROM wb_runtime_meta x "
                "WHERE x.key='agent_execution_finished:'||l.turn_id) "
                + ("AND l.owner_user_id=? " if owner_user_id is not None else "")
                + "ORDER BY l.created_at,l.turn_id LIMIT ?",
                (self.clock(), *([owner_user_id] if owner_user_id is not None else []), limit),
            ).fetchall()
        finished = []
        for turn_id, owner in candidates:
            if pause.exists():
                break
            with lock_scope(_LEDGER_LOCK), self.control_store.transaction() as control:
                row = control.execute(
                    "SELECT l.state,s.lease_until,s.fence FROM wb_agent_usage_ledger l "
                    "JOIN wb_agent_stream_leases s ON s.turn_id=l.turn_id WHERE l.turn_id=?",
                    (turn_id,),
                ).fetchone()
                if row is None or row["state"] != "running" or row["lease_until"] > self.clock():
                    continue
                if control.execute(
                    "SELECT 1 FROM wb_runtime_meta WHERE key=?",
                    ("agent_execution_finished:" + turn_id,),
                ).fetchone():
                    continue
                journal = EventJournal(self.kb_store, clock=self.clock)
                with self.kb_store.transaction(owner) as db:
                    private = db.execute(
                        "SELECT t.state FROM agent_turns t JOIN agent_sessions s ON s.session_id=t.session_id "
                        "WHERE t.turn_id=? AND s.deleted_at IS NULL AND NOT EXISTS "
                        "(SELECT 1 FROM kb_tombstones k WHERE k.permanently_blocked=1 AND "
                        "((k.source_type='session' AND k.source_id=s.session_id) OR "
                        "(k.source_type='turn' AND k.source_id=t.turn_id)))",
                        (turn_id,),
                    ).fetchone()
                    if private is None:
                        continue  # Erasure has its own settlement protocol.
                    if private[0] not in {"completed", "failed", "cancelled"}:
                        meta = journal.metadata(db, turn_id)
                        deadline = meta.get("disconnectDeadline")
                        if meta.get("disconnectFence") != row["fence"]:
                            deadline = None
                        if row["lease_until"] == 0 and deadline is None:
                            # A crash can interrupt explicit disconnect after
                            # fencing the lease but before saving its grace.
                            # Start a full grace now; never guess when it began.
                            journal.update_metadata(
                                owner,
                                turn_id,
                                disconnectDeadline=self.clock()
                                + meta.get("disconnectGraceSeconds", 15.0),
                                disconnectFence=row["fence"],
                            )
                            continue
                        if row["lease_until"] > 0:
                            # Persisted per-service grace also covers long reconnect windows.
                            deadline = max(
                                deadline or 0,
                                row["lease_until"] + meta.get("disconnectGraceSeconds", 15.0),
                            )
                        if (
                            type(deadline) not in (int, float)
                            or not math.isfinite(deadline)
                            or deadline > self.clock()
                        ):
                            continue
                        journal.append(
                            owner, turn_id, "error", safe_error_payload("answer_stream_interrupted")
                        )
                        journal.update_metadata(
                            owner,
                            turn_id,
                            cancelRequested=True,
                            errorCode="internal_error",
                            publicErrorCode="answer_stream_interrupted",
                            completionPending=True,
                            disconnectDeadline=None,
                        )
                        journal.append(
                            owner,
                            turn_id,
                            "turn.completed",
                            dict(status="failed", settlementState="pending"),
                        )
                # Commit the private terminal proof before releasing concurrency.
                # A crash between the commits is retried by this same bounded scan.
                self.mark_execution_finished(turn_id, _db=control)
                finished.append(turn_id)
        return finished

    def settle_deleted_session(self, owner, session_id):
        """Reconcile cancelled executions without recreating private event metadata."""
        with self.kb_store.connection(owner) as db:
            if not db.execute(
                "SELECT 1 FROM agent_sessions WHERE session_id=? AND deleted_at IS NOT NULL",
                (session_id,),
            ).fetchone():
                raise fail("not_found")
        # Unified replay may have physically erased the private turn rows before
        # cancellation drains. The owner/session-bound ledger is authoritative.
        with self.control_store.connection() as db:
            cancelled = {
                row[0]
                for row in db.execute(
                    "SELECT turn_id FROM wb_agent_usage_ledger WHERE owner_user_id=? AND session_id=? AND state IN ('reserved','running')",
                    (owner, session_id),
                )
            }
        self.settle_cancelled_turns(owner, cancelled)

    def settle_cancelled_turns(self, owner, cancelled):
        """Settle erased executions, including dependents in a still-live session."""
        with self.control_store.connection() as db:
            turns = [
                row[0]
                for row in db.execute(
                    f"SELECT turn_id FROM wb_agent_usage_ledger WHERE owner_user_id=? AND {UNSETTLED}",
                    (owner,),
                )
                if row[0] in cancelled
            ]
        for turn_id in turns:
            with self.control_store.connection() as db:
                prepared = db.execute(
                    "SELECT call_id FROM wb_agent_calls WHERE turn_id=? AND state='prepared'",
                    (turn_id,),
                ).fetchall()
            for row in prepared:
                try:
                    self.mark_call_not_started(row[0])
                except AgentRuntimeError as exc:
                    if exc.code != "idempotency_conflict":
                        raise
            # Sent-unknown usage remains pending for the existing reconciler.
            try:
                self.settle_turn_if_reconciled(turn_id, error_code="cancelled")
            except AgentRuntimeError as exc:
                if exc.code != "idempotency_conflict" or self.turn(turn_id)["state"] not in {
                    "settled",
                    "released",
                }:
                    raise
                # Another worker already completed accounting. Preserve its receipt.

    def reconcile_unstarted_turns(self, owner_user_id, *, min_age_seconds=0.0, orphaned_only=False):
        if (
            type(min_age_seconds) not in (int, float)
            or not math.isfinite(min_age_seconds)
            or min_age_seconds < 0
        ):
            raise fail("invalid_request")
        with self.control_store.connection() as db:
            rows = db.execute(
                "SELECT turn_id FROM wb_agent_usage_ledger WHERE owner_user_id=? AND state='reserved' AND started=0 ",
                (owner_user_id,),
            ).fetchall()
        return [
            row[0]
            for row in rows
            if self.release_if_unstarted(
                row[0], orphaned_only=True, min_age_seconds=min_age_seconds
            )
        ]

    @staticmethod
    def call_identity(turn_id, call_index):
        integer(call_index)
        return f"{turn_id}:{call_index}"

    def get_call(self, call_id):
        with self.control_store.connection() as db:
            row = db.execute("SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)).fetchone()
            return dict(row) if row else None

    def prepare_call(
        self,
        turn_id,
        call_index,
        *,
        provider="opencode",
        model_id="jev-1.14",
        canonical_id="typesafe/jev-1.14.0",
        price_version=None,
        site_tokens=0,
        site_cost_nusd=0,
        _db=None,
        site_headroom=None,
    ):
        identity = self.call_identity(turn_id, call_index)
        with (
            lock_scope(_LEDGER_LOCK),
            self.control_store.transaction() if _db is None else nullcontext(_db) as db,
        ):
            turn = db.execute(
                "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (turn_id,)
            ).fetchone()
            if turn is None:
                raise fail("not_found")
            version = price_version if price_version is not None else turn["price_version"]
            if not isinstance(version, str) or not version.strip():
                raise fail("invalid_request")
            existing = db.execute(
                "SELECT * FROM wb_agent_calls WHERE call_id=?", (identity,)
            ).fetchone()
            if existing:
                if tuple(
                    existing[k] for k in ("provider", "model_id", "canonical_id", "price_version")
                ) != (provider, model_id, canonical_id, version):
                    raise fail("idempotency_conflict")
                return dict(existing) | {"created": False}
            # Claim execution BEFORE a call intent. This closes the race against
            # the primitive's release operation, which only checks sent calls.
            self.control_call(self.control_store.mark_turn_running, turn_id, db=db)
            wallet = getattr(self.control_store, "site_budget", None)
            if wallet is not None:
                from ..site_budget import SiteBudgetError

                try:
                    wallet.reserve(
                        identity,
                        tokens=site_tokens,
                        cost_nusd=site_cost_nusd,
                        track="agent",
                        db=db,
                        **(
                            {"minimum_remaining": site_headroom}
                            if site_headroom is not None
                            else {}
                        ),
                    )
                except SiteBudgetError as exc:
                    raise fail(exc.code) from None
            row = self.control_call(
                self.control_store.record_agent_call,
                turn_id,
                call_id=identity,
                provider=provider,
                model_id=model_id,
                canonical_id=canonical_id,
                usage_identity=identity,
                state="prepared",
                price_version=version,
                db=db,
            )
            return row | {"created": True}

    def prepare_classifier_call(
        self,
        turn_id,
        call_index,
        *,
        probe,
        config,
        site_tokens,
        site_cost_nusd,
        model_id,
        canonical_id,
        price_version,
    ):
        """Two wallet reservations and role marker commit together, or not at all."""
        from .optional_classification import ClassificationSkipped, mark_classifier_call

        with lock_scope(_LEDGER_LOCK), self.control_store.transaction() as db:
            self.extend_turn_reservation(
                turn_id, additional_tokens=site_tokens, additional_cost_nusd=site_cost_nusd, _db=db
            )
            try:
                call = self.prepare_call(
                    turn_id,
                    call_index,
                    site_tokens=site_tokens,
                    site_cost_nusd=site_cost_nusd,
                    model_id=model_id,
                    canonical_id=canonical_id,
                    price_version=price_version,
                    site_headroom=dict(
                        tokens=config.main_answer_tokens, cost_nusd=config.main_answer_cost_nusd
                    ),
                    _db=db,
                )
            except AgentRuntimeError as exc:
                if exc.code == "site_budget_exhausted":
                    raise ClassificationSkipped("optional_budget_unavailable") from None
                raise
            if not call["created"]:
                raise ClassificationSkipped("usage_unreconciled")
            mark_classifier_call(
                self.control_store, call["call_id"], token=probe, now=self.clock(), _db=db
            )
            return call

    def prepare_optional_call(
        self,
        turn_id,
        *,
        site_tokens,
        site_cost_nusd,
        model_id,
        canonical_id,
        provider="opencode",
        price_version=None,
        attempt=None,
    ):
        """One optional intent per turn, two wallets, one lock and transaction."""
        integer(site_tokens)
        integer(site_cost_nusd)
        key = "memory_call:v2:" + turn_id
        with lock_scope(_LEDGER_LOCK), self.control_store.transaction() as db:
            prior = db.execute("SELECT value FROM wb_runtime_meta WHERE key=?", (key,)).fetchone()
            if prior and (attempt is None or attempt.sequence == 1):
                call_id = json.loads(prior[0])["call_id"]
                return dict(
                    db.execute(
                        "SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)
                    ).fetchone()
                ) | {"created": False}
            if attempt is not None:
                group = json.loads(prior[0]) if prior else None
                if attempt.sequence == 2 and (
                    group is None
                    or group.get("logical_id") != attempt.logical_id
                    or len(group.get("attempts", [])) != 1
                ):
                    raise fail("idempotency_conflict")
                indexes = [
                    int(r[0].rsplit(":", 1)[1])
                    for r in db.execute(
                        "SELECT call_id FROM wb_agent_calls WHERE turn_id=?", (turn_id,)
                    )
                ]
                call = self.prepare_provider_attempt(
                    turn_id,
                    max(indexes, default=0) + 1,
                    attempt,
                    site_tokens=site_tokens,
                    site_cost_nusd=site_cost_nusd,
                    _db=db,
                )
                entry = dict(
                    call_id=call["call_id"], tokens=site_tokens, cost=site_cost_nusd, released=False
                )
                if group is None:
                    group = entry | dict(
                        purpose="memory_extraction",
                        logical_id=attempt.logical_id,
                        attempts=[entry.copy()],
                    )
                else:
                    group["attempts"].append(entry)
                db.execute(
                    "INSERT OR REPLACE INTO wb_runtime_meta(key,value) VALUES(?,?)",
                    (key, json.dumps(group)),
                )
                return call
            indexes = [
                int(r[0].rsplit(":", 1)[1])
                for r in db.execute(
                    "SELECT call_id FROM wb_agent_calls WHERE turn_id=?", (turn_id,)
                )
            ]
            index = max(indexes, default=0) + 1
            self.control_call(
                self.control_store.extend_turn_reservation,
                turn_id,
                additional_tokens=site_tokens,
                additional_cost_nusd=site_cost_nusd,
                db=db,
            )
            call = self.prepare_call(
                turn_id,
                index,
                model_id=model_id,
                canonical_id=canonical_id,
                provider=provider,
                price_version=price_version,
                site_tokens=site_tokens,
                site_cost_nusd=site_cost_nusd,
                _db=db,
            )
            db.execute(
                "INSERT INTO wb_runtime_meta(key,value) VALUES(?,?)",
                (
                    key,
                    json.dumps(
                        dict(
                            call_id=call["call_id"],
                            purpose="memory_extraction",
                            tokens=site_tokens,
                            cost=site_cost_nusd,
                            released=False,
                        )
                    ),
                ),
            )
            return call

    @staticmethod
    def _release_optional(db, call_id):
        turn = db.execute(
            "SELECT turn_id FROM wb_agent_calls WHERE call_id=?", (call_id,)
        ).fetchone()
        key = "memory_call:v2:" + turn[0]
        row = db.execute("SELECT value FROM wb_runtime_meta WHERE key=?", (key,)).fetchone()
        if row is None:
            return
        data = json.loads(row[0])
        entries = data.get("attempts", [data])
        entry = next((item for item in entries if item["call_id"] == call_id), None)
        if entry is None or entry["released"]:
            return
        db.execute(
            "UPDATE wb_agent_usage_ledger SET reserved_tokens=reserved_tokens-?,reserved_cost_nusd=reserved_cost_nusd-? WHERE turn_id=?",
            (entry["tokens"], entry["cost"], turn[0]),
        )
        entry["released"] = True
        db.execute("UPDATE wb_runtime_meta SET value=? WHERE key=?", (json.dumps(data), key))

    def prepare_provider_attempt(
        self,
        turn_id,
        call_index,
        attempt,
        *,
        site_tokens,
        site_cost_nusd,
        reserve_member=True,
        _db=None,
    ):
        """Atomic per-physical budgets, identity and one-use immediate fallback grant."""
        from .provider_metering import AttemptSpec

        if not isinstance(attempt, AttemptSpec):
            raise fail("invalid_request")
        key = "gennova9470:logical:" + turn_id + ":" + attempt.logical_id
        with (
            lock_scope(_LEDGER_LOCK),
            self.control_store.transaction() if _db is None else nullcontext(_db) as db,
        ):
            old = db.execute("SELECT value FROM wb_runtime_meta WHERE key=?", (key,)).fetchone()
            group = json.loads(old[0]) if old else dict(calls=[])
            if len(group["calls"]) != attempt.sequence - 1:
                raise fail("idempotency_conflict")
            except_id = None
            if attempt.sequence == 2:
                first = db.execute(
                    "SELECT * FROM wb_agent_calls WHERE call_id=?", (group["calls"][0],)
                ).fetchone()
                if not self._gennova_call(first):
                    raise fail("idempotency_conflict")
                if first["state"] == "sent_unknown":
                    proof = db.execute(
                        "SELECT value FROM wb_runtime_meta WHERE key=?",
                        ("gennova9470:proof:" + first["call_id"],),
                    ).fetchone()
                    if proof is None or json.loads(proof[0]) != dict(
                        kind="cloudflare_gateway_html",
                        logical_id=attempt.logical_id,
                    ):
                        raise fail("provider_unavailable")
                    except_id = first["call_id"]
                elif first["state"] != "not_started":
                    raise fail("provider_unavailable")
            from .optional_classification import BLOCKING_AGENT_CALL

            pending = db.execute(
                "SELECT c.call_id FROM wb_agent_calls c WHERE c.turn_id=? "
                "AND " + BLOCKING_AGENT_CALL,
                (turn_id,),
            ).fetchall()
            if any(row[0] != except_id for row in pending):
                raise fail("provider_unavailable")
            if reserve_member:
                self.control_call(
                    self.control_store.extend_turn_reservation,
                    turn_id,
                    additional_tokens=site_tokens,
                    additional_cost_nusd=site_cost_nusd,
                    db=db,
                )
            call = self.prepare_call(
                turn_id,
                call_index,
                provider=attempt.provider,
                model_id=attempt.model,
                canonical_id=attempt.canonical_id,
                price_version=attempt.price_version,
                site_tokens=site_tokens,
                site_cost_nusd=site_cost_nusd,
                _db=db,
            )
            if not call["created"]:
                raise fail("idempotency_conflict")
            group["calls"].append(call["call_id"])
            db.execute(
                "INSERT OR REPLACE INTO wb_runtime_meta(key,value) VALUES(?,?)",
                (key, json.dumps(group)),
            )
            return call

    def record_provider_unknown(self, call_id, attempt, proof):
        from .provider_metering import DeliveryEvidence

        if not isinstance(proof, DeliveryEvidence):
            raise fail("invalid_request")
        if proof.kind != "cloudflare_gateway_html" or not proof.permits_fallback:
            return
        with lock_scope(_LEDGER_LOCK), self.control_store.transaction() as db:
            row = db.execute("SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)).fetchone()
            if not self._gennova_call(row) or row["state"] != "sent_unknown":
                raise fail("idempotency_conflict")
            key = "gennova9470:logical:" + row["turn_id"] + ":" + attempt.logical_id
            group = db.execute("SELECT value FROM wb_runtime_meta WHERE key=?", (key,)).fetchone()
            if group is None or json.loads(group[0])["calls"] != [call_id]:
                raise fail("idempotency_conflict")
            db.execute(
                "INSERT OR REPLACE INTO wb_runtime_meta(key,value) VALUES(?,?)",
                (
                    "gennova9470:proof:" + call_id,
                    json.dumps(dict(kind=proof.kind, logical_id=attempt.logical_id)),
                ),
            )

    def record_confirmed_rejection(self, call_id, proof):
        """Generation did not start; unlike not_sent, the HTTP request WAS sent."""
        from .provider_metering import DeliveryEvidence

        if (
            not isinstance(proof, DeliveryEvidence)
            or proof.kind != "confirmed_rejection"
            or not proof.permits_fallback
        ):
            raise fail("invalid_request")
        with lock_scope(_LEDGER_LOCK), self.control_store.transaction() as db:
            row = db.execute("SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)).fetchone()
            if not self._gennova_call(row) or row["state"] not in {"sent_unknown", "not_started"}:
                raise fail("idempotency_conflict")
            self._reject_written_off_call(db, call_id)
            value = json.dumps(
                dict(
                    request_sent=True,
                    generation_started=False,
                    reason=proof.reason,
                    http_status=proof.http_status,
                )
            )
            prior = db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?",
                ("gennova9470:rejection:" + call_id,),
            ).fetchone()
            if row["state"] == "not_started" and (prior is None or prior[0] != value):
                raise fail("idempotency_conflict")
            db.execute(
                "INSERT OR REPLACE INTO wb_runtime_meta(key,value) VALUES(?,?)",
                ("gennova9470:rejection:" + call_id, value),
            )
            db.execute(
                "UPDATE wb_agent_calls SET state='not_started',updated_at=? WHERE call_id=?",
                (self.clock(), call_id),
            )
            self._settle_site(call_id, 0, 0, not_sent=True, db=db)
            self._release_optional(db, call_id)
            if call_id.startswith("nature-skill:"):
                db.execute(
                    "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,'true')",
                    ("nature_unsent:" + call_id,),
                )

    @staticmethod
    def _gennova_call(row):
        from .model_provider_policy import (
            GENNOVA_CANONICAL_ID,
            GENNOVA_MODEL,
            GENNOVA_PRICE_VERSION,
            GENNOVA_PROVIDER,
        )

        return row is not None and tuple(
            row[key]
            for key in (
                "provider",
                "model_id",
                "canonical_id",
                "price_version",
            )
        ) == (GENNOVA_PROVIDER, GENNOVA_MODEL, GENNOVA_CANONICAL_ID, GENNOVA_PRICE_VERSION)

    def _transition(self, call_id, state, **usage):
        with lock_scope(_LEDGER_LOCK), self.control_store.transaction() as db:
            old = db.execute("SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)).fetchone()
            if old is None:
                raise fail("not_found")
            self._reject_written_off_call(db, call_id)
            if state == "not_started" and old["state"] not in {"prepared", "not_started"}:
                raise fail("idempotency_conflict")
            if state == "completed" and old["state"] not in {"sent_unknown", "completed"}:
                raise fail("idempotency_conflict")
            for value in usage.values():
                integer(value)
            if state == "completed":
                result = self.control_call(self._complete_atomic, call_id, usage, db=db)
                self._settle_site(
                    call_id,
                    usage["input_tokens"] + usage["output_tokens"],
                    usage["cost_nusd"],
                    db=db,
                )
                return result
            result = self.control_call(
                self.control_store.record_agent_call,
                old["turn_id"],
                **{
                    k: old[k]
                    for k in (
                        "call_id",
                        "provider",
                        "model_id",
                        "canonical_id",
                        "usage_identity",
                        "price_version",
                    )
                },
                state=state,
                db=db,
                **usage,
            )
            wallet = getattr(self.control_store, "site_budget", None)
            if wallet is not None:
                if state == "sent_unknown":
                    wallet.sent(call_id, track="agent", db=db)
                elif state == "not_started":
                    self._settle_site(call_id, 0, 0, not_sent=True, db=db)
            if state == "not_started":
                self._release_optional(db, call_id)
            return result

    def _complete_atomic(self, call_id, usage, *, db=None):
        # SQLite's input_tokens+output_tokens silently becomes REAL on overflow;
        # SUM may then overflow or lose precision. Bound all day totals using
        # Python integers before committing any definitive usage.
        with self.control_store.transaction() if db is None else nullcontext(db) as db:
            self._reject_written_off_call(db, call_id)
            old = db.execute("SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)).fetchone()
            if old["state"] == "completed":
                if any(old[key] != value for key, value in usage.items()):
                    raise fail("idempotency_conflict")
                return dict(old)
            if old["state"] != "sent_unknown":
                raise fail("idempotency_conflict")
            turn = db.execute(
                "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (old["turn_id"],)
            ).fetchone()
            if turn["state"] not in {"reserved", "running"}:
                raise fail("idempotency_conflict")
            day_tokens = day_cost = 0
            for reservation in db.execute(
                "SELECT * FROM wb_agent_usage_ledger WHERE owner_user_id=? AND utc_day=? AND state!='released'",
                (turn["owner_user_id"], turn["utc_day"]),
            ):
                tokens = cost = 0
                for call in db.execute(
                    "SELECT * FROM wb_agent_calls WHERE turn_id=?", (reservation["turn_id"],)
                ):
                    values = usage if call["call_id"] == call_id else call
                    tokens += integer(values["input_tokens"]) + integer(values["output_tokens"])
                    cost += integer(values["cost_nusd"])
                integer(tokens)
                integer(cost)
                if reservation["state"] == "settled":
                    day_tokens += integer(reservation["actual_tokens"])
                    day_cost += integer(reservation["actual_cost_nusd"])
                else:
                    day_tokens += max(integer(reservation["reserved_tokens"]), tokens)
                    day_cost += max(integer(reservation["reserved_cost_nusd"]), cost)
            integer(day_tokens)
            integer(day_cost)
            db.execute(
                "UPDATE wb_agent_calls SET state='completed',input_tokens=?,output_tokens=?,cached_tokens=?,cost_nusd=?,updated_at=? WHERE call_id=?",
                (
                    usage["input_tokens"],
                    usage["output_tokens"],
                    usage["cached_tokens"],
                    usage["cost_nusd"],
                    self.clock(),
                    call_id,
                ),
            )
            db.execute(
                "UPDATE wb_agent_usage_ledger SET started=1,state='running' WHERE turn_id=?",
                (old["turn_id"],),
            )
            return dict(
                db.execute("SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)).fetchone()
            )

    def mark_call_sent_unknown(self, call_id):
        return self._transition(call_id, "sent_unknown")

    def mark_call_not_started(self, call_id):
        return self._transition(call_id, "not_started")

    def _settle_site(self, call_id, tokens, cost_nusd, *, not_sent=False, db=None):
        wallet = getattr(self.control_store, "site_budget", None)
        if wallet is not None:
            wallet.settle(
                call_id, tokens=tokens, cost_nusd=cost_nusd, not_sent=not_sent, track="agent", db=db
            )

    def mark_call_provably_unsent(self, call_id, *, finish_nature=False):
        """Only a trusted transport's explicit not_sent result permits this."""

        def mark():
            with self.control_store.transaction() as db:
                old = db.execute(
                    "SELECT state FROM wb_agent_calls WHERE call_id=?", (call_id,)
                ).fetchone()
                if old is None:
                    raise fail("not_found")
                self._reject_written_off_call(db, call_id)
                if old[0] not in {"prepared", "sent_unknown", "not_started"}:
                    raise fail("idempotency_conflict")
                db.execute(
                    "UPDATE wb_agent_calls SET state='not_started',updated_at=? WHERE call_id=?",
                    (self.clock(), call_id),
                )
                self._settle_site(call_id, 0, 0, not_sent=True, db=db)
                self._release_optional(db, call_id)
                if call_id.startswith("nature-skill:"):
                    db.execute(
                        "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,'true')",
                        ("nature_unsent:" + call_id,),
                    )
                if finish_nature:
                    self.control_store.release_unsent_nature(db, call_id)

        with lock_scope(_LEDGER_LOCK):
            self.control_call(mark)

    def complete_call(
        self,
        call_id,
        *,
        input_tokens,
        output_tokens,
        cost_nusd,
        cached_tokens=0,
        price_version=None,
    ):
        integer(input_tokens)
        integer(output_tokens)
        integer(input_tokens + output_tokens)
        integer(cached_tokens)
        integer(cost_nusd)
        if cached_tokens > input_tokens:
            raise fail("invalid_request")
        old = self.get_call(call_id)
        if old is None:
            raise fail("not_found")
        if price_version is not None and price_version != old["price_version"]:
            raise fail("idempotency_conflict")
        result = self._transition(
            call_id,
            "completed",
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cached_tokens=cached_tokens,
            cost_nusd=cost_nusd,
        )

        return result

    def extend_turn_reservation(
        self, turn_id, *, additional_tokens=0, additional_cost_nusd=0, _db=None
    ):
        integer(additional_tokens)
        integer(additional_cost_nusd)
        with lock_scope(_LEDGER_LOCK):
            return self.control_call(
                self.control_store.extend_turn_reservation,
                turn_id,
                additional_tokens=additional_tokens,
                additional_cost_nusd=additional_cost_nusd,
                **({"db": _db} if _db is not None else {}),
            )

    def _finalize_optional_call(self, turn_id, provably_unsent):
        """One terminal turn's optional intent, under the normal settlement lock.

        A prepared intent never crossed before_send. A sent_unknown intent is
        refundable only with this process's explicit trusted transport proof.
        Recovery may release prepared work but never invent that proof.
        """
        with self.control_store.transaction() as db:
            marker = db.execute(
                "SELECT value FROM wb_runtime_meta WHERE key=?", ("memory_call:v2:" + turn_id,)
            ).fetchone()
            if marker is None:
                return
            data = json.loads(marker[0])
            for entry in data.get("attempts", [data]):
                identity = entry["call_id"]
                if db.execute(
                    "SELECT 1 FROM wb_runtime_meta WHERE key=?",
                    (AGENT_CALL_WRITE_OFF_PREFIX + identity,),
                ).fetchone():
                    continue
                call = db.execute(
                    "SELECT state FROM wb_agent_calls WHERE call_id=? AND turn_id=?",
                    (identity, turn_id),
                ).fetchone()
                if call is None or not (
                    call[0] == "prepared"
                    or call[0] == "sent_unknown"
                    and identity in provably_unsent
                ):
                    continue
                db.execute(
                    "UPDATE wb_agent_calls SET state='not_started',updated_at=? WHERE call_id=?",
                    (self.clock(), identity),
                )
                self._settle_site(identity, 0, 0, not_sent=True, db=db)
                self._release_optional(db, identity)

    def mark_execution_finished(self, turn_id, *, _db=None):
        """Release only concurrency, after durable terminal/deletion proof.

        Unknown provider costs remain reserved in both financial ledgers.
        """
        turn = self.turn(turn_id, _db=_db)
        # The maintenance path already holds the control writer. Read the
        # existing private database without triggering bootstrap or replay.
        connection = (
            self.kb_store.connection if _db is None else self.kb_store.existing_readonly_connection
        )
        with connection(turn["owner_user_id"]) as db:
            terminal = db.execute(
                "SELECT 1 FROM agent_turns WHERE turn_id=? AND state IN ('completed','failed','cancelled')",
                (turn_id,),
            ).fetchone()
            deleted = (
                db.execute(
                    "SELECT 1 FROM agent_sessions WHERE session_id=? AND deleted_at IS NOT NULL",
                    (turn["session_id"],),
                ).fetchone()
                or db.execute(
                    "SELECT 1 FROM kb_tombstones WHERE source_type='session' AND source_id=? AND permanently_blocked=1",
                    (turn["session_id"],),
                ).fetchone()
            )
        if not terminal and not deleted:
            return False
        with self.control_store.transaction() if _db is None else nullcontext(_db) as db:
            db.execute(
                "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,?)",
                ("agent_execution_finished:" + turn_id, "true"),
            )
        return True

    def settle_turn_if_reconciled(
        self, turn_id, *, error_code=None, finalize_optional=False, provably_unsent=(), _db=None
    ):
        if error_code is not None and error_code not in {
            *ERROR_STATUS,
            "cancelled",
            UNVERIFIABLE_WRITE_OFF_ERROR,
        }:
            raise fail("invalid_request")
        with lock_scope(_LEDGER_LOCK):
            if finalize_optional:
                self._finalize_optional_call(turn_id, provably_unsent)
            with self.control_store.connection() if _db is None else nullcontext(_db) as db:
                row = db.execute(
                    "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (turn_id,)
                ).fetchone()
                if row is None:
                    raise fail("not_found")
                turn = dict(row)
                if db.execute(
                    "SELECT 1 FROM wb_agent_calls c JOIN wb_runtime_meta w ON w.key=?||c.call_id WHERE c.turn_id=?",
                    (AGENT_CALL_WRITE_OFF_PREFIX, turn_id),
                ).fetchone():
                    error_code = UNVERIFIABLE_WRITE_OFF_ERROR
            if turn["state"] == "released":
                return turn | {"settlement_state": "settled"}
            with self.control_store.connection() if _db is None else nullcontext(_db) as db:
                totals = db.execute(
                    "SELECT COALESCE(SUM(input_tokens+output_tokens),0),COALESCE(SUM(cost_nusd),0),COALESCE(SUM("
                    + UNRECONCILED_AGENT_CALL
                    + "),0) FROM wb_agent_calls c WHERE turn_id=?",
                    (turn_id,),
                ).fetchone()
            if totals[2]:
                self.mark_execution_finished(turn_id, _db=_db)
                return turn | {"settlement_state": "pending"}
            if turn["state"] == "reserved" and not turn["started"] and error_code == "cancelled":
                # release_unstarted_turn rechecks state and paid intents under its
                # own SQLite writer lock, so an execution claim cannot race a refund.
                self.control_call(self.control_store.release_unstarted_turn, turn_id)
                with self.control_store.transaction() as db:
                    db.execute(
                        "UPDATE wb_agent_usage_ledger SET error_code=? WHERE turn_id=? AND state='released'",
                        (error_code, turn_id),
                    )
                return self.turn(turn_id) | {"settlement_state": "settled"}
            if turn["state"] == "settled":
                if (turn["actual_tokens"], turn["actual_cost_nusd"], turn["error_code"]) != (
                    *totals[:2],
                    error_code,
                ):
                    raise fail("idempotency_conflict")
                return turn | {"settlement_state": "settled"}
            try:
                result = self.control_call(
                    self.control_store.settle_agent_turn,
                    turn_id,
                    actual_tokens=totals[0],
                    actual_cost_nusd=totals[1],
                    error_code=error_code,
                    **({"db": _db} if _db is not None else {}),
                )
            except AgentRuntimeError as exc:
                # Another process may have prepared a call between the read and
                # settlement. Its durable intent wins; leave the reservation live.
                if exc.code == "idempotency_conflict":
                    with self.control_store.connection() if _db is None else nullcontext(_db) as db:
                        if db.execute(
                            "SELECT 1 FROM wb_agent_calls c WHERE turn_id=? AND "
                            + UNRECONCILED_AGENT_CALL,
                            (turn_id,),
                        ).fetchone():
                            return self.turn(turn_id) | {"settlement_state": "pending"}
                raise
            return result | {"settlement_state": "settled"}

    @staticmethod
    def _reject_written_off_call(db, call_id):
        if db.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key=?",
            (AGENT_CALL_WRITE_OFF_PREFIX + call_id,),
        ).fetchone():
            raise fail("idempotency_conflict")

    def write_off_unverifiable_cancelled_call(
        self, call_id, *, approval_ref, reason, min_age_seconds=900
    ):
        """Administrative closure, explicitly distinct from provider reconciliation.

        The original sent_unknown call and its zero placeholders remain intact.
        A namespaced receipt closes its accounting without extending the SQLite
        CHECK enum. Eligibility, held release and turn settlement are atomic.
        """
        from ..site_budget import SiteBudget, SiteBudgetError

        if (
            not isinstance(call_id, str)
            or not call_id
            or not isinstance(approval_ref, str)
            or not approval_ref.strip()
            or len(approval_ref) > 256
            or not isinstance(reason, str)
            or not reason.strip()
            or len(reason) > 4000
            or type(min_age_seconds) not in (int, float)
            or not math.isfinite(min_age_seconds)
            or min_age_seconds < 300
        ):
            raise fail("invalid_request")
        wallet = getattr(self.control_store, "site_budget", None)
        if (
            not isinstance(wallet, SiteBudget)
            or wallet.store.database_path.resolve() != self.control_store.database_path.resolve()
        ):
            raise fail("state_conflict")
        parameters = dict(approval_ref=approval_ref, reason=reason, min_age_seconds=min_age_seconds)
        key = AGENT_CALL_WRITE_OFF_PREFIX + call_id
        with lock_scope(_LEDGER_LOCK), self.control_store.transaction() as db:
            call = db.execute("SELECT * FROM wb_agent_calls WHERE call_id=?", (call_id,)).fetchone()
            if call is None:
                raise fail("not_found")
            turn = db.execute(
                "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (call["turn_id"],)
            ).fetchone()
            prior = db.execute("SELECT value FROM wb_runtime_meta WHERE key=?", (key,)).fetchone()
            if prior:
                try:
                    audit = json.loads(prior[0])
                except (ValueError, TypeError):
                    raise fail("idempotency_conflict") from None
                reservation = wallet._read(db, "call:" + call_id)
                if (
                    not isinstance(audit, dict)
                    or audit.get("kind") != "unverifiable_write_off"
                    or audit.get("usage_verified") is not False
                    or audit.get("parameters") != parameters
                    or dict(call) != audit.get("original_call")
                    or call["state"] != "sent_unknown"
                    or not isinstance(reservation, dict)
                    or not isinstance(audit.get("site_reservation"), dict)
                    or reservation["state"] != "settled"
                    or reservation.get("settlement_kind") != "unverifiable_write_off"
                    or reservation.get("write_off")
                    != dict(approval_ref=approval_ref, reason=reason)
                    or reservation.get("usage_verified") is not False
                    or reservation.get("actual") != dict(tokens=0, cost_nusd=0)
                    or {k: reservation.get(k) for k in ("day", "track", "tokens", "cost_nusd")}
                    != {
                        k: audit["site_reservation"].get(k)
                        for k in ("day", "track", "tokens", "cost_nusd")
                    }
                ):
                    raise fail("idempotency_conflict")
                return self._write_off_result(db, call, audit, wallet)
            now = self.clock()
            if (
                call["state"] != "sent_unknown"
                or turn["state"] != "running"
                or any(
                    call[k] != 0
                    for k in ("input_tokens", "output_tokens", "cached_tokens", "cost_nusd")
                )
                or not math.isfinite(now)
                or any(
                    not math.isfinite(call[k]) or now - call[k] < min_age_seconds
                    for k in ("created_at", "updated_at")
                )
                or db.execute(
                    "SELECT 1 FROM wb_agent_stream_leases WHERE turn_id=? AND lease_until>?",
                    (call["turn_id"], now),
                ).fetchone()
            ):
                raise fail("state_conflict")
            # Read only an existing owner-bound private DB: no bootstrap, replay,
            # migration, prompt or event metadata access. Terminal turns cannot restart.
            with self.kb_store.existing_readonly_connection(turn["owner_user_id"]) as private_db:
                private = private_db.execute(
                    "SELECT state FROM agent_turns WHERE turn_id=?", (call["turn_id"],)
                ).fetchone()
                if private is None or private[0] not in {"cancelled", "failed", "completed"}:
                    raise fail("state_conflict")
            reservation = wallet._read(db, "call:" + call_id)
            if not reservation or reservation["track"] != "agent" or reservation["state"] != "sent":
                raise fail("state_conflict")
            audit = dict(
                kind="unverifiable_write_off",
                usage_verified=False,
                at=now,
                parameters=parameters,
                original_call=dict(call),
                private_turn_state=private[0],
                turn_reservation={
                    k: turn[k] for k in ("reserved_tokens", "reserved_cost_nusd", "price_version")
                },
                site_reservation=reservation,
                site_before=self._write_off_budget_snapshot(db, wallet),
            )
            db.execute(
                "INSERT INTO wb_runtime_meta(key,value) VALUES(?,?)", (key, json.dumps(audit))
            )
            try:
                wallet.write_off_unverifiable(
                    call_id, approval_ref=approval_ref, reason=reason, db=db
                )
            except SiteBudgetError:
                raise fail("state_conflict") from None
            self.settle_turn_if_reconciled(
                call["turn_id"], error_code=UNVERIFIABLE_WRITE_OFF_ERROR, _db=db
            )
            return self._write_off_result(db, call, audit, wallet)

    @staticmethod
    def _write_off_budget_snapshot(db, wallet):
        return dict(
            held=wallet._read(db, "held", dict(tokens=0, cost_nusd=0)),
            breach=bool(wallet._read(db, "breach", False)),
        )

    def _write_off_result(self, db, call, audit, wallet):
        turn = db.execute(
            "SELECT state,actual_tokens,actual_cost_nusd,error_code FROM wb_agent_usage_ledger WHERE turn_id=?",
            (call["turn_id"],),
        ).fetchone()
        return dict(
            call_state="written_off",
            original_call_state=call["state"],
            usage_verified=False,
            turn_state=turn["state"],
            actual_tokens=turn["actual_tokens"],
            actual_cost_nusd=turn["actual_cost_nusd"],
            error_code=turn["error_code"],
            site_before=audit["site_before"],
            site_after=self._write_off_budget_snapshot(db, wallet),
            agentRunning=db.execute(
                "SELECT count(*) FROM wb_agent_usage_ledger WHERE state='running'"
            ).fetchone()[0],
        )

    def reconcile_call_usage(
        self,
        call_id,
        *,
        input_tokens,
        output_tokens,
        cost_nusd,
        cached_tokens=0,
        error_code=None,
        price_version=None,
    ):
        call = self.complete_call(
            call_id,
            input_tokens=input_tokens,
            output_tokens=output_tokens,
            cost_nusd=cost_nusd,
            price_version=price_version,
            cached_tokens=cached_tokens,
        )
        turn = self.turn(call["turn_id"])
        with self.kb_store.connection(turn["owner_user_id"]) as db:
            meta = EventJournal.metadata(db, turn["turn_id"])
            private = db.execute(
                "SELECT state FROM agent_turns WHERE turn_id=?", (turn["turn_id"],)
            ).fetchone()
        if private is not None and private[0] == "running":
            return turn | {"settlement_state": "pending"}
        return self.settle_turn_if_reconciled(
            turn["turn_id"],
            error_code=error_code
            if error_code is not None
            else meta.get("errorCode", turn["error_code"]),
        )

    def get_dual_track_usage(self, member, *, research_store=None):
        owner = member_field(member, "user_id")
        self.authorize(owner, member_field(member, "authz_version"))
        now = self.clock()
        utc = datetime.fromtimestamp(now, timezone.utc)
        shanghai = utc.astimezone(timezone(timedelta(hours=8)))
        with self.control_store.connection() as db:
            auth = db.execute("SELECT * FROM wb_auth_members WHERE user_id=?", (owner,)).fetchone()
            row = db.execute(
                "SELECT COALESCE(SUM(charged),0),COALESCE(SUM(refunded),0),COALESCE(SUM(outcome='complete'),0),COALESCE(SUM(outcome='failed'),0) FROM wb_research_usage WHERE owner_user_id=? AND day=?",
                (owner, shanghai.date().isoformat()),
            ).fetchone()
            active = db.execute(
                "SELECT COUNT(*) FROM wb_research_jobs WHERE owner_user_id=? AND status IN ('queued','running')",
                (owner,),
            ).fetchone()[0]
            track1 = dict(
                timezone="Asia/Shanghai",
                day=shanghai.date().isoformat(),
                resetsAt=utc_iso(
                    (
                        shanghai.replace(hour=0, minute=0, second=0, microsecond=0)
                        + timedelta(days=1)
                    ).timestamp()
                ),
                dailyGenerationLimit=auth["daily_generation_limit"],
                activeJobLimit=auth["active_job_limit"],
                charged=row[0],
                refunded=row[1],
                succeeded=row[2],
                failed=row[3],
                active=active,
            )
            meta = db.execute(
                "SELECT * FROM wb_agent_meta WHERE owner_user_id=?", (owner,)
            ).fetchone()
            active_executions = active_execution_count(db, owner)
            streams = db.execute(
                "SELECT COUNT(*) FROM wb_agent_stream_leases WHERE owner_user_id=? AND lease_until>?",
                (owner, now),
            ).fetchone()[0]
            burst = db.execute(
                "SELECT COUNT(*) FROM wb_agent_stream_attempts WHERE owner_user_id=? AND at>?",
                (owner, now - 60),
            ).fetchone()[0]
        if research_store is not None:
            track1.update(research_store.usage(member))
            track1["timezone"] = "Asia/Shanghai"
        limits = {
            name: meta[column] if meta else 0
            for name, column in {
                "turns": "daily_turn_limit",
                "tokens": "daily_token_limit",
                "costNusd": "daily_cost_nusd_limit",
                "activeExecutions": "execution_limit",
                "activeStreams": "stream_limit",
                "burst60s": "burst_60s_limit",
            }.items()
        }
        usage = self.control_call(
            self.control_store.get_daily_usage_summary, owner, utc_day=utc.date().isoformat()
        )
        used = dict(
            turns=usage["turns"],
            tokens=usage["tokens"],
            costNusd=usage["cost_nusd"],
            activeExecutions=active_executions,
            activeStreams=streams,
            burst60s=burst,
        )
        return dict(
            track1=track1,
            track2=dict(
                timezone="UTC",
                day=utc.date().isoformat(),
                resetsAt=utc_iso(
                    (
                        utc.replace(hour=0, minute=0, second=0, microsecond=0) + timedelta(days=1)
                    ).timestamp()
                ),
                currency="USD",
                configured=meta is not None,
                state=meta["state"] if meta else "unconfigured",
                limits=limits,
                used=used,
                remaining={key: max(0, limits[key] - used[key]) for key in limits},
            ),
        )
