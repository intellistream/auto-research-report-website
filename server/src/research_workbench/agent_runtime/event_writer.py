"""Opt-in, synchronous event writer. Call from context_work/to_thread, never the loop.

The private EventJournal remains the sole event/provenance store. Admission into
the bounded buffer returns a reserved seq, NOT a durable acknowledgement. Only a
DurableAck returned after an outer FULL-sync COMMIT permits a new paid send.
Execution fences here are independent of browser/SSE connection fences.
"""

from __future__ import annotations

import asyncio
import inspect
import json
import math
import os
import sqlite3
import threading
from collections.abc import Callable, Iterable, Mapping
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from time import monotonic
from typing import TypeVar
from uuid import uuid4

from ..agent_storage.optional_work import bounded_work
from ..agent_storage.user_kb_store import (
    ConnectionPoolExhaustedError,
    private_checkout_conflict,
    private_db_path,
)
from .sse import TERMINAL_STATES, EventJournal, encode_sse_frame, json_line, validate_event

_T = TypeVar("_T")
_BUFFERED = frozenset({"thinking.delta", "message.delta"})
_REASONS = frozenset(
    {"flush", "batch_size", "batch_time", "event", "terminal", "paid_send", "close"}
)
_ERRORS = frozenset(
    {
        "invalid_config",
        "invalid_event",
        "invalid_sequence",
        "writer_closed",
        "writer_failed",
        "fence_expired",
        "sequence_conflict",
        "storage_failed",
        "paid_send_failed",
        "event_loop_blocked",
        "connection_scope_conflict",
        "writer_reentrant_close",
    }
)


class EventWriterError(RuntimeError):
    """Fixed codes only: no SQLite exception text, payloads or arbitrary labels."""

    def __init__(self, code: str):
        self.code = code if isinstance(code, str) and code in _ERRORS else "storage_failed"
        super().__init__(self.code)


class _TimerContention(Exception):
    """No write committed; retain the buffer for a later resource attempt."""


def _resource_busy(exc):
    code = getattr(exc, "sqlite_errorcode", None)
    return isinstance(exc, ConnectionPoolExhaustedError) or (
        isinstance(exc, sqlite3.Error)
        and type(code) is int
        and code & 0xFF in {sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED}
    )


@dataclass(frozen=True)
class DurableAck:
    """Identity fields match core v1: run_id, turn_or_stage_id, attempt, fence.

    last_durable_seq is a checkpoint high-water mark, not a new event seq.
    barrier_id is monotone per execution fence; it records intent, not send success.
    """

    run_id: str
    turn_or_stage_id: str
    attempt: int
    fence: int
    last_durable_seq: int
    barrier_id: int
    barrier_seq: int
    terminal_seq: int | None


def _off_loop() -> None:
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return
    raise EventWriterError("event_loop_blocked")


def _positive_integer(value: object) -> bool:
    return type(value) is int and value >= 1


def _finite_positive(value: object) -> bool:
    return type(value) in (int, float) and math.isfinite(value) and value > 0


def _record_ack(record: dict) -> DurableAck | None:
    if not record or record.get("barrier_id") == 0:
        return None
    if (
        record.get("schema_version") != "1.0"
        or not all(_positive_integer(record.get(key)) for key in ("attempt", "fence", "barrier_id"))
        or any(
            type(record.get(key)) is not int or record[key] < 0
            for key in ("last_durable_seq", "barrier_seq")
        )
        or record["barrier_seq"] > record["last_durable_seq"]
        or (
            record.get("terminal_seq") is not None
            and (
                not _positive_integer(record["terminal_seq"])
                or record["terminal_seq"] > record["last_durable_seq"]
            )
        )
    ):
        raise EventWriterError("storage_failed")
    return DurableAck(
        record["run_id"],
        record["turn_or_stage_id"],
        record["attempt"],
        record["fence"],
        record["last_durable_seq"],
        record["barrier_id"],
        record["barrier_seq"],
        record["terminal_seq"],
    )


def read_barrier_state(journal: EventJournal, owner: str, run_id: str) -> DurableAck | None:
    """Read a previous executor's durable receipt without claiming its fence.

    Recovery callers must separately authorize the owner/run and inspect billing
    records. An intent receipt proves no provider outcome and never permits resend.
    """
    _off_loop()
    try:
        with journal.kb_store.connection(owner) as db:
            record = journal.metadata(db, run_id).get("eventWriter", {})
            if record and record.get("run_id") != run_id:
                raise EventWriterError("storage_failed")
            return _record_ack(record)
    except EventWriterError:
        raise
    except Exception:
        raise EventWriterError("storage_failed") from None


class ReliableEventWriter:
    """One fenced writer per private run. No business entry point enables it yet.

    Creation durably claims a strictly newer execution fence. Recovery must prove
    the previous executor stopped before claiming one; this class cannot prove a
    remote process died. lease_until uses journal.clock() wall-clock seconds.
    Timers use monotonic scheduling and borrow guarded handles on their own thread.
    Call close() on cancellation; an error poisons the writer and discards its buffer.
    All instance operations must run outside any checkout in this pool, and any
    pool's checkout of this private DB file, including nontransactional scopes.
    Scope conflicts reject before the writer lock using thread-local reads only,
    without changing its buffer or failure state. close() also cannot be reentered
    from a writer operation/callback: it joins timers only after all locks return.
    """

    def __init__(
        self,
        journal: EventJournal,
        owner: str,
        run_id: str,
        *,
        fence_epoch: int,
        lease_until: float,
        attempt: int = 1,
        turn_or_stage_id: str | None = None,
        event_batch: str | None = None,
        batch_size: int = 32,
        batch_seconds: float = 0.05,
    ):
        _off_loop()
        mode = (
            os.environ.get("WORKBENCH_EVENT_BATCH_MODE", "off")
            if event_batch is None
            else event_batch
        )
        stage = run_id if turn_or_stage_id is None else turn_or_stage_id
        if (
            not isinstance(mode, str)
            or mode not in {"off", "on"}
            or not _positive_integer(fence_epoch)
            or not _positive_integer(attempt)
            or not _finite_positive(lease_until)
            or not _positive_integer(batch_size)
            or batch_size > 1000
            or not _finite_positive(batch_seconds)
            or not isinstance(stage, str)
            or not stage.strip()
        ):
            raise EventWriterError("invalid_config")
        self.journal, self.owner, self.run_id = journal, owner, run_id
        self._db_path = private_db_path(journal.kb_store.pool.data_dir, owner)
        self._reject_checkout()
        self.fence_epoch, self.attempt, self.turn_or_stage_id = fence_epoch, attempt, stage
        self.event_batch, self.batch_size, self.batch_seconds = mode, batch_size, batch_seconds
        self._writer_id = uuid4().hex
        self._lock = threading.RLock()
        self._operation_depth = threading.local()
        self._pending: list[dict] = []
        self._timer: threading.Timer | None = None
        self._timer_stop: threading.Event | None = None
        self._timers: set[threading.Timer] = set()
        self._timer_generation = 0
        self._pending_since: float | None = None
        self._closed = self._failed = False
        self._ack: DurableAck | None = None
        self._last_durable_seq = 0
        try:
            with journal.writer_transaction(owner, durable=True) as db:
                meta = journal.metadata(db, run_id)
                current = meta.get("eventWriter", {})
                if current.get("fence", 0) >= fence_epoch or lease_until <= journal.clock():
                    raise EventWriterError("fence_expired")
                self._check_turn(db, meta)
                high = self._high(db, meta)
                record = dict(
                    schema_version="1.0",
                    run_id=run_id,
                    turn_or_stage_id=stage,
                    attempt=attempt,
                    fence=fence_epoch,
                    writer_id=self._writer_id,
                    lease_until=lease_until,
                    last_durable_seq=high,
                    barrier_id=0,
                    barrier_seq=high,
                    terminal_seq=None,
                    closed=False,
                )
                journal.update_metadata(owner, run_id, eventWriter=record)
            self._last_durable_seq = high
        except EventWriterError:
            raise
        except Exception:
            raise EventWriterError("storage_failed") from None

    def _reject_checkout(self) -> None:
        if private_checkout_conflict(self.journal.kb_store.pool, self._db_path):
            raise EventWriterError("connection_scope_conflict")

    @contextmanager
    def _operation(self):
        self._reject_checkout()
        with self._lock:
            depth = getattr(self._operation_depth, "value", 0)
            self._operation_depth.value = depth + 1
            try:
                yield
            finally:
                self._operation_depth.value = depth

    def _high(self, db, meta) -> int:
        maximum = db.execute(
            "SELECT COALESCE(MAX(seq),0) FROM agent_turn_events WHERE turn_id=?", (self.run_id,)
        ).fetchone()[0]
        high = meta.get("lastSeq", maximum)
        if type(high) is not int or high != maximum:
            raise EventWriterError("sequence_conflict")
        return high

    def _check_turn(self, db, meta) -> None:
        row = db.execute(
            "SELECT t.state,t.session_id FROM agent_turns t JOIN agent_sessions s "
            "ON s.session_id=t.session_id WHERE t.turn_id=? AND s.deleted_at IS NULL "
            "AND NOT EXISTS (SELECT 1 FROM kb_tombstones k WHERE k.permanently_blocked=1 "
            "AND ((k.source_type='session' AND k.source_id=s.session_id) "
            "OR (k.source_type='turn' AND k.source_id=t.turn_id)))",
            (self.run_id,),
        ).fetchone()
        if row is None or row[0] in TERMINAL_STATES or meta.get("terminalSeq") is not None:
            raise EventWriterError("writer_closed")
        if meta.get("cancelRequested"):
            raise EventWriterError("writer_closed")
        self.journal.kb_store._session(db, row["session_id"])

    def _guard(self, db, *, terminal_allowed=False) -> tuple[dict, dict]:
        meta = self.journal.metadata(db, self.run_id)
        record = meta.get("eventWriter", {})
        if (
            record.get("writer_id") != self._writer_id
            or record.get("fence") != self.fence_epoch
            or record.get("closed") is not False
            or record.get("lease_until", 0) <= self.journal.clock()
        ):
            raise EventWriterError("fence_expired")
        if not terminal_allowed:
            self._check_turn(db, meta)
        return meta, record

    def _ready(self) -> None:
        if self._failed:
            raise EventWriterError("writer_failed")
        if self._closed:
            raise EventWriterError("writer_closed")

    def _cancel_timer(self) -> None:
        self._timer_generation += 1
        if self._timer_stop is not None:
            self._timer_stop.set()
            self._timer_stop = None
        if self._timer is not None:
            self._timer.cancel()
            self._timer = None

    def _poison(self) -> None:
        self._failed = self._closed = True
        self._pending.clear()
        self._pending_since = None
        self._cancel_timer()

    def _schedule(self) -> None:
        if self._timer is not None:
            return
        self._timer_generation += 1
        generation = self._timer_generation
        stopped = threading.Event()

        def expired():
            while not stopped.is_set():
                with self._operation():
                    if generation != self._timer_generation or self._closed or not self._pending:
                        return
                    try:
                        self._flush_locked("batch_time", background=True)
                        return
                    except _TimerContention:
                        # A failed nonblocking resource acquisition is not a
                        # storage failure. No ACK, no lost buffer, no new thread.
                        pass
                    except EventWriterError:
                        # Actual write/lease/fence errors still fail closed.
                        return
                # Wait only with no writer lock or connection. close/foreground
                # flush cancels this wait and joins the same tracked Timer.
                if stopped.wait(max(0.01, self.batch_seconds)):
                    return

        self._timer = threading.Timer(self.batch_seconds, expired)
        self._timer_stop = stopped
        self._timer.daemon = True
        self._timers = {timer for timer in self._timers if timer.is_alive()}
        self._timers.add(self._timer)
        self._timer.start()

    @property
    def pending_count(self) -> int:
        with self._operation():
            return len(self._pending)

    def append(
        self,
        event_type: str,
        payload: dict,
        *,
        seq: int | None = None,
        source_ids: Iterable[str] = (),
        retained_source_ids: Iterable[str] = (),
    ) -> int:
        """Return reserved seq; ordinary deltas may still be buffered in mode on."""
        return self.append_many(
            [
                dict(
                    event_type=event_type,
                    payload=payload,
                    seq=seq,
                    source_ids=source_ids,
                    retained_source_ids=retained_source_ids,
                )
            ]
        )[-1]

    def append_many(self, events: Iterable[Mapping]) -> tuple[int, ...]:
        """Validate the whole input before admission; bounded, contiguous seq only.

        Explicit bulk input is atomic in either mode. Normal append in mode off
        commits immediately; mode on only buffers the two existing delta types.
        Every other type (including tool.called and terminal) forces an ACK.
        """
        _off_loop()
        with self._operation():
            self._ready()
            staged = []
            try:
                for item in events:
                    if len(staged) >= self.batch_size:
                        raise EventWriterError("invalid_event")
                    value = dict(item)
                    if set(value) - {
                        "event_type",
                        "payload",
                        "seq",
                        "source_ids",
                        "retained_source_ids",
                    }:
                        raise EventWriterError("invalid_event")
                    expected = self._last_durable_seq + len(self._pending) + len(staged) + 1
                    seq = value.get("seq")
                    if seq is not None and (type(seq) is not int or seq != expected):
                        raise EventWriterError("invalid_sequence")
                    if staged and staged[-1]["event_type"] == "turn.completed":
                        raise EventWriterError("writer_closed")
                    validate_event(value["event_type"], value["payload"])
                    encode_sse_frame(
                        self.run_id,
                        expected,
                        value["event_type"],
                        value["payload"],
                        at=self.journal.clock(),
                    )
                    # Freeze the JSON and iterables; callers cannot mutate an admitted batch.
                    staged.append(
                        dict(
                            event_type=value["event_type"],
                            payload=json.loads(json_line(value["payload"])),
                            seq=expected,
                            source_ids=tuple(value.get("source_ids", ())),
                            retained_source_ids=tuple(value.get("retained_source_ids", ())),
                        )
                    )
                if not staged or len(staged) + len(self._pending) > 1000:
                    raise EventWriterError("invalid_event")
            except EventWriterError:
                raise
            except Exception:
                raise EventWriterError("invalid_event") from None
            try:
                # Even buffered admission rejects an expired/replaced execution,
                # a concurrent terminal or a legacy writer advancing the journal.
                with self.journal.kb_store.connection(self.owner) as db:
                    meta, _ = self._guard(db)
                    if self._high(db, meta) != self._last_durable_seq:
                        raise EventWriterError("sequence_conflict")
            except EventWriterError:
                self._poison()
                raise
            except Exception:
                self._poison()
                raise EventWriterError("storage_failed") from None
            self._pending.extend(staged)
            if self._pending_since is None:
                self._pending_since = monotonic()
            if any(item["event_type"] not in _BUFFERED for item in staged):
                self._flush_locked(
                    "terminal" if staged[-1]["event_type"] == "turn.completed" else "event"
                )
            elif self.event_batch == "off" or len(self._pending) >= self.batch_size:
                self._flush_locked("batch_size")
            elif monotonic() - self._pending_since >= self.batch_seconds:
                self._flush_locked("batch_time")
            else:
                self._schedule()
            return tuple(item["seq"] for item in staged)

    def _rolled_back(self, before_record):
        # A BUSY/LOCKED after BEGIN may be retried only with positive evidence
        # that the journal's transaction rolled back. Never retry an uncertain
        # COMMIT/cleanup outcome or treat arbitrary write errors as contention.
        try:
            with bounded_work(float("inf")), self.journal.kb_store.connection(self.owner) as db:
                meta = self.journal.metadata(db, self.run_id)
                return (
                    not db.in_transaction
                    and meta.get("eventWriter") == before_record
                    and self._high(db, meta) == self._last_durable_seq
                )
        except Exception:
            return False

    def _flush_locked(self, reason: str, *, closing=False, background=False) -> DurableAck:
        self._ready()
        if not background:
            self._cancel_timer()
        entered = False
        before_record = None
        try:
            # Optional-work mode makes pool acquisition and SQLite busy waits
            # nonblocking, restoring PRAGMAs on exit. A non-None infinite deadline
            # selects zero resource wait without interrupting a valid batch.
            with (
                bounded_work(float("inf")) if background else nullcontext(),
                self.journal.writer_transaction(self.owner, durable=True) as db,
            ):
                entered = True
                meta, record = self._guard(db)
                before_record = record
                if self._high(db, meta) != self._last_durable_seq:
                    raise EventWriterError("sequence_conflict")
                if self._pending:
                    sequences = self.journal.append_many(self.owner, self.run_id, self._pending)
                    high = sequences[-1]
                else:
                    high = self._last_durable_seq
                meta, record = self._guard(db, terminal_allowed=True)
                terminal = meta.get("terminalSeq")
                record = record | dict(
                    last_durable_seq=high,
                    barrier_id=record["barrier_id"] + 1,
                    barrier_seq=high,
                    barrier_reason=reason,
                    terminal_seq=terminal,
                    closed=closing or terminal is not None,
                )
                self.journal.update_metadata(self.owner, self.run_id, eventWriter=record)
                ack = DurableAck(
                    self.run_id,
                    self.turn_or_stage_id,
                    self.attempt,
                    self.fence_epoch,
                    high,
                    record["barrier_id"],
                    high,
                    terminal,
                )
            # Only publish after the outer durable COMMIT and pool context return.
            self._last_durable_seq, self._ack = high, ack
            self._pending.clear()
            self._pending_since = None
            self._closed = record["closed"]
            if background:
                self._cancel_timer()
            return ack
        except EventWriterError:
            self._poison()
            raise
        except BaseException as exc:
            if (
                background
                and _resource_busy(exc)
                and (not entered or before_record is not None and self._rolled_back(before_record))
            ):
                raise _TimerContention from None
            self._poison()
            if not isinstance(exc, Exception):
                raise
            raise EventWriterError("storage_failed") from None

    def flush(self, *, barrier_reason: str = "flush") -> DurableAck:
        _off_loop()
        if not isinstance(barrier_reason, str) or barrier_reason not in _REASONS:
            raise EventWriterError("invalid_config")
        with self._operation():
            return self._flush_locked(barrier_reason)

    def append_barrier(self, event_type: str, payload: dict, **options) -> DurableAck:
        """Persist this event and all preceding deltas before returning its ACK."""
        _off_loop()
        with self._operation():
            self.append(event_type, payload, **options)
            if self._pending:
                return self._flush_locked("event")
            return self._ack

    def flush_before_paid_send(self) -> DurableAck:
        """Persist a fresh paid-send intent, even with no pending events.

        A prior ACK is never reusable as send permission. The caller still owns
        authorization, wallet admission and transport fencing; no automatic retry
        is safe after an unknown send. Prefer send_paid() to keep this ordering.
        """
        _off_loop()
        with self._operation():
            ack = self._flush_locked("paid_send")
            try:
                # COMMIT/fsync or pool return may have taken us past the lease,
                # or recovery may have replaced this fence after COMMIT. The
                # intent remains durable, but it no longer permits dispatch.
                with self.journal.kb_store.connection(self.owner) as db:
                    meta, record = self._guard(db)
                    if (
                        record["barrier_id"] != ack.barrier_id
                        or self._high(db, meta) != ack.last_durable_seq
                    ):
                        raise EventWriterError("sequence_conflict")
                return ack
            except EventWriterError:
                self._poison()
                raise
            except Exception:
                self._poison()
                raise EventWriterError("storage_failed") from None

    def send_paid(self, send: Callable[[DurableAck], _T]) -> _T:
        """Call a synchronous transport once, only after a fresh durable intent.

        Keep the local writer lock through dispatch, not a SQLite transaction.
        This does not claim atomicity between private DB, wallet and remote I/O.
        Callback failures stop this writer; they never trigger a resend/refund.
        """
        _off_loop()
        with self._operation():
            if not callable(send) or inspect.iscoroutinefunction(send):
                raise EventWriterError("invalid_config")
            ack = self.flush_before_paid_send()
            try:
                result = send(ack)
                if inspect.isawaitable(result):
                    if inspect.iscoroutine(result):
                        result.close()
                    raise EventWriterError("paid_send_failed")
                return result
            except BaseException as exc:
                self._poison()
                if not isinstance(exc, Exception):
                    raise
                raise EventWriterError("paid_send_failed") from None

    def emit_terminal(
        self, status: str, *, settlement_state: str = "pending", seq: int | None = None
    ) -> DurableAck:
        """Commit one terminal; a second call and all later events/sends reject.

        Settlement is independent: pending never implies zero cost or a refund.
        """
        return self.append_barrier(
            "turn.completed", dict(status=status, settlementState=settlement_state), seq=seq
        )

    def barrier_state(self) -> DurableAck | None:
        """Read the last committed ACK for this fence, including after terminal.

        Query only; the returned receipt is not permission for a new paid send.
        None means this fence has claimed ownership but has not flushed yet.
        """
        _off_loop()
        with self._operation():
            try:
                with self.journal.kb_store.connection(self.owner) as db:
                    record = self.journal.metadata(db, self.run_id).get("eventWriter", {})
                    if (
                        record.get("writer_id") != self._writer_id
                        or record.get("fence") != self.fence_epoch
                    ):
                        raise EventWriterError("fence_expired")
                    return _record_ack(record)
            except EventWriterError:
                raise
            except Exception:
                raise EventWriterError("storage_failed") from None

    def renew_lease(self, *, lease_until: float) -> None:
        _off_loop()
        if not _finite_positive(lease_until):
            raise EventWriterError("invalid_config")
        with self._operation():
            self._ready()
            try:
                with self.journal.writer_transaction(self.owner, durable=True) as db:
                    _, record = self._guard(db)
                    if lease_until < record["lease_until"]:
                        raise EventWriterError("invalid_config")
                    self.journal.update_metadata(
                        self.owner, self.run_id, eventWriter=record | dict(lease_until=lease_until)
                    )
            except EventWriterError:
                self._poison()
                raise
            except Exception:
                self._poison()
                raise EventWriterError("storage_failed") from None

    def close(self) -> None:
        """Flush and durably close this writer; this is not a run terminal event."""
        _off_loop()
        self._reject_checkout()
        if getattr(self._operation_depth, "value", 0):
            raise EventWriterError("writer_reentrant_close")
        try:
            with self._operation():
                if not self._closed:
                    self._flush_locked("close", closing=True)
        finally:
            # No caller checkout is allowed above, and every writer/transaction
            # context has exited. A cancelled timer may still be waiting to take
            # the writer lock and observe its obsolete generation; let it finish.
            with self._lock:
                timers = tuple(self._timers)
            for timer in timers:
                timer.join()
            with self._lock:
                self._timers.difference_update(timers)
