"""Opt-in execution recovery; observe is read-only, never a model retry runner.

All store methods are synchronous executor work. The host supplies supervisor-bound
job handles and ownership checks, never client-provided death/usage booleans.
Private intent/terminal commits precede control-plane execution-slot release.
"""

from __future__ import annotations

import asyncio
import copy
import hashlib
import math
import os
import sqlite3
import stat
import threading
from collections.abc import Callable
from concurrent.futures import Future
from contextlib import suppress
from dataclasses import dataclass, field, replace
from pathlib import Path
from subprocess import Popen
from types import SimpleNamespace
from uuid import UUID

from ..agent_storage.control_schema import _open_control
from ..agent_storage.optional_work import lock_scope
from ..agent_storage.user_kb_store import private_checkout_conflict, private_db_path
from ..archive_backup import RECOVERY_GENERATION_BLOCK
from .event_writer import EventWriterError, ReliableEventWriter, read_barrier_state
from .ledger import _LEDGER_LOCK
from .sse import TERMINAL_STATES, EventJournal

_ERRORS = frozenset(
    {
        "invalid_config",
        "invalid_identity",
        "invalid_proof",
        "storage_unavailable",
        "lease_conflict",
        "observe_only",
        "event_loop_blocked",
        "connection_scope_conflict",
        "instance_busy",
    }
)
_LOCK = threading.RLock()


class ExecutionRecoveryError(RuntimeError):
    def __init__(self, code):
        self.code = code if isinstance(code, str) and code in _ERRORS else "storage_unavailable"
        super().__init__(self.code)


def _off_loop():
    try:
        asyncio.get_running_loop()
    except RuntimeError:
        return
    raise ExecutionRecoveryError("event_loop_blocked")


def _uuid(value):
    try:
        if not isinstance(value, str) or str(UUID(value)) != value:
            raise ValueError
    except (ValueError, TypeError, AttributeError):
        raise ExecutionRecoveryError("invalid_identity") from None
    return value


def _positive(value):
    if type(value) is not int or value < 1:
        raise ExecutionRecoveryError("invalid_identity")
    return value


def _time(value):
    if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
        raise ExecutionRecoveryError("invalid_config")
    return value


@dataclass(frozen=True)
class ExecutionIdentity:
    executor_id: str
    instance_epoch: int
    fence_epoch: int

    def __post_init__(self):
        _uuid(self.executor_id)
        _positive(self.instance_epoch)
        _positive(self.fence_epoch)


def job_stopped(job):
    """Actual completion, not an asyncio wrapper cancelled ahead of its thread."""
    if isinstance(job, threading.Thread):
        return job.ident is not None and not job.is_alive()
    if isinstance(job, Popen):
        return type(job.poll()) is int
    if isinstance(job, Future):
        return job.done() and not job.running()
    return False


def job_supported(job):
    return isinstance(job, (threading.Thread, Popen, Future))


@dataclass(frozen=True)
class ExecutionProof:
    """A host capability bound by the supervisor to its recorded execution identity."""

    identity: ExecutionIdentity
    job: object = field(repr=False)
    ownership_current: Callable[[], bool] = field(repr=False)
    owner_id: str | None = None
    run_id: str | None = None

    def stopped_and_disowned(self):
        try:
            return (
                callable(self.ownership_current)
                and self.ownership_current() is False
                and job_stopped(self.job)
            )
        except Exception:
            return False


class InstanceEpochGuard:
    """Explicit host lifespan lock; taking it proves the prior instance released it.

    No constructor I/O. Keep the returned guard for the entire instance lifespan;
    never acquire it merely to justify one scan. A separate job-stop proof is
    still required, including for orphaned children after an instance exit.
    """

    def __init__(self, path):
        self.path, self.epoch, self.previous_epoch, self._fd = Path(path), 0, 0, None

    def __enter__(self):
        _off_loop()
        if self._fd is not None:
            raise ExecutionRecoveryError("invalid_proof")
        try:
            import fcntl

            fd = os.open(self.path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_CLOEXEC, 0o600)
            try:
                fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                os.close(fd)
                raise ExecutionRecoveryError("instance_busy") from None
            self._fd = fd
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                raise ExecutionRecoveryError("invalid_proof")
            raw = os.pread(fd, 64, 0)
            if raw and (not raw.isdigit() or len(raw) > 18):
                raise ExecutionRecoveryError("invalid_proof")
            self.previous_epoch = int(raw or b"0")
            self.epoch = self.previous_epoch + 1
            os.pwrite(fd, str(self.epoch).encode("ascii"), 0)
            os.ftruncate(fd, len(str(self.epoch)))
            os.fsync(fd)
            return self
        except ExecutionRecoveryError:
            self.close()
            raise
        except Exception:
            self.close()
            raise ExecutionRecoveryError("storage_unavailable") from None

    def proves_previous_exit(self, path, old_epoch):
        if (
            self._fd is None
            or self.path != Path(path)
            or self.epoch <= old_epoch
            or self.previous_epoch < old_epoch
        ):
            return False
        try:
            current, held = os.stat(self.path, follow_symlinks=False), os.fstat(self._fd)
            return (current.st_dev, current.st_ino) == (held.st_dev, held.st_ino)
        except OSError:
            return False

    def close(self):
        if self._fd is not None:
            os.close(self._fd)
            self._fd = None

    def __exit__(self, *_):
        self.close()


@dataclass(frozen=True)
class RecoveryPlan:
    run_id: str
    owner_hash: str
    state: str
    action: str
    fence_epoch: int
    settlement_state: str
    reason_code: str


class ExecutionRecovery:
    """No timers/scanning/activation on construction. Workers explicitly call recover.

    Execution leases live in private runtime metadata, independent of SSE leases.
    No lease means no nonterminal recovery; existing terminals can only finish
    their ledger slot. Legacy running executions require a separate policy.
    """

    def __init__(
        self, ledger, *, journal=None, mode=None, recovery_lease_seconds=30, read_control=None
    ):
        value = (
            os.environ.get("WORKBENCH_EXECUTION_RECOVERY_MODE", "observe") if mode is None else mode
        )
        if not isinstance(value, str) or value not in {"observe", "enforce"}:
            raise ExecutionRecoveryError("invalid_config")
        self.mode, self.ledger, self.clock = value, ledger, ledger.clock
        self.journal = journal or EventJournal(ledger.kb_store, clock=self.clock)
        self.recovery_lease_seconds = _time(recovery_lease_seconds)
        self.epoch_path = ledger.control_store.database_path.parent / "agent-execution.epoch"
        self.pause_path = ledger.control_store.database_path.parent / RECOVERY_GENERATION_BLOCK
        self._read_control = read_control or (
            lambda: _open_control(ledger.control_store.database_path, readonly=True)
        )

    def _entry(self, owner, run_id, *, mutate=False):
        _off_loop()
        _uuid(owner)
        _uuid(run_id)
        pool = self.journal.kb_store.pool
        if private_checkout_conflict(pool, private_db_path(pool.data_dir, owner)):
            raise ExecutionRecoveryError("connection_scope_conflict")
        if mutate and self.mode != "enforce":
            raise ExecutionRecoveryError("observe_only")
        if mutate and self.pause_path.exists():
            raise ExecutionRecoveryError("storage_unavailable")

    def register_execution(self, writer, *, executor_id, instance_epoch):
        owner, run_id = writer.owner, writer.run_id
        self._entry(owner, run_id, mutate=True)
        identity = ExecutionIdentity(executor_id, instance_epoch, writer.fence_epoch)
        try:
            with self.journal.writer_transaction(owner, durable=True) as db:
                meta = self.journal.metadata(db, run_id)
                record = meta.get("eventWriter", {})
                private = db.execute(
                    "SELECT state FROM agent_turns WHERE turn_id=?", (run_id,)
                ).fetchone()
                if (
                    private is None
                    or private[0] not in {"prepared", "running"}
                    or meta.get("executionLease")
                    or record.get("fence") != identity.fence_epoch
                    or record.get("closed") is not False
                    or record.get("lease_until", 0) <= self.clock()
                ):
                    raise ExecutionRecoveryError("lease_conflict")
                lease = dict(
                    executor_id=executor_id,
                    instance_epoch=instance_epoch,
                    fence_epoch=identity.fence_epoch,
                    revision=1,
                    heartbeat_at=self.clock(),
                    lease_until=record["lease_until"],
                )
                self.journal.update_metadata(owner, run_id, executionLease=lease)
            return lease
        except ExecutionRecoveryError:
            raise
        except Exception:
            raise ExecutionRecoveryError("storage_unavailable") from None

    def heartbeat(self, owner, run_id, *, identity, expected_revision, lease_until):
        self._entry(owner, run_id, mutate=True)
        _positive(expected_revision)
        _time(lease_until)
        if not isinstance(identity, ExecutionIdentity):
            raise ExecutionRecoveryError("invalid_identity")
        try:
            with self.journal.writer_transaction(owner, durable=True) as db:
                meta = self.journal.metadata(db, run_id)
                lease, writer = meta.get("executionLease", {}), meta.get("eventWriter", {})
                if lease:
                    ExecutionIdentity(
                        lease.get("executor_id"),
                        lease.get("instance_epoch"),
                        lease.get("fence_epoch"),
                    )
                    _positive(lease.get("revision"))
                    _time(lease.get("lease_until"))
                private = db.execute(
                    "SELECT state FROM agent_turns WHERE turn_id=?", (run_id,)
                ).fetchone()
                if (
                    private is None
                    or private[0] not in {"prepared", "running"}
                    or not self._matches(lease, identity)
                    or lease.get("revision") != expected_revision
                    or lease.get("lease_until", 0) <= self.clock()
                    or writer.get("fence") != identity.fence_epoch
                    or writer.get("closed") is not False
                    or writer.get("lease_until", 0) <= self.clock()
                    or lease_until < max(lease.get("lease_until", 0), writer.get("lease_until", 0))
                    or meta.get("terminalSeq") is not None
                    or meta.get("cancelRequested")
                ):
                    raise ExecutionRecoveryError("lease_conflict")
                renewed = lease | dict(
                    revision=expected_revision + 1,
                    heartbeat_at=self.clock(),
                    lease_until=lease_until,
                )
                self.journal.update_metadata(
                    owner,
                    run_id,
                    executionLease=renewed,
                    eventWriter=writer | dict(lease_until=lease_until),
                )
            return renewed
        except ExecutionRecoveryError:
            raise
        except Exception:
            raise ExecutionRecoveryError("storage_unavailable") from None

    @staticmethod
    def _matches(lease, identity):
        return all(
            lease.get(name) == getattr(identity, name)
            for name in ("executor_id", "instance_epoch", "fence_epoch")
        )

    def _snapshot(self, owner, run_id):
        # This read is deliberately before every writer claim; it never takes ownership.
        # Read-only adapters also prevent observe from bootstrapping a missing
        # pool or replaying revocations as a side effect of ordinary checkout.
        readonly = copy.copy(self.journal)
        readonly.kb_store = SimpleNamespace(
            connection=self.journal.kb_store.existing_readonly_connection
        )
        barrier = read_barrier_state(readonly, owner, run_id)
        with self._read_control() as db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA query_only=ON")
            db.execute("BEGIN")
            finance = self._finance(db, owner, run_id)
        with self.journal.kb_store.existing_readonly_connection(owner) as db:
            row = db.execute("SELECT state FROM agent_turns WHERE turn_id=?", (run_id,)).fetchone()
            meta = self.journal.metadata(db, run_id)
        return (
            dict(
                barrier=barrier,
                state=row[0] if row else "missing",
                meta=meta,
            )
            | finance
        )

    @staticmethod
    def _finance(db, owner, run_id):
        row = db.execute(
            "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=? AND owner_user_id=?",
            (run_id, owner),
        ).fetchone()
        if row is None:
            raise ExecutionRecoveryError("invalid_identity")
        return dict(
            turn=dict(row),
            calls=[
                dict(row)
                for row in db.execute("SELECT * FROM wb_agent_calls WHERE turn_id=?", (run_id,))
            ],
            finished=db.execute(
                "SELECT 1 FROM wb_runtime_meta WHERE key=?", ("agent_execution_finished:" + run_id,)
            ).fetchone()
            is not None,
        )

    @staticmethod
    def _billing(snapshot):
        turn, calls, meta = snapshot["turn"], snapshot["calls"], snapshot["meta"]
        settled = bool(calls) and all(call["state"] == "completed" for call in calls)
        if (
            settled
            or turn["state"] == "settled"
            and not any(call["state"] in {"prepared", "sent_unknown"} for call in calls)
        ):
            return "settled"
        barrier = snapshot["barrier"]
        intent = meta.get("executionRecovery", {})
        if (
            snapshot["state"] in {"prepared", "cancelled"}
            and turn["state"] == "reserved"
            and not turn["started"]
            and not calls
            and not any(
                turn[key]
                for key in (
                    "reserved_tokens",
                    "reserved_cost_nusd",
                    "actual_tokens",
                    "actual_cost_nusd",
                )
            )
            and (barrier is None or barrier.barrier_id == 0)
            and meta.get("eventWriter", {}).get("barrier_id", 0) == 0
            and intent.get("action") not in {"terminal_pending", "terminal_settled"}
        ):
            return "unsent"
        return "pending"

    def _plan(self, owner, run_id, snapshot, proof, startup, guard):
        meta, state = snapshot["meta"], snapshot["state"]
        lease, writer = meta.get("executionLease", {}), meta.get("eventWriter", {})
        fence = lease.get("fence_epoch", 0)
        writer_fence = writer.get("fence", 0)
        if type(fence) is not int or fence < 0 or type(writer_fence) is not int or writer_fence < 0:
            raise ExecutionRecoveryError("invalid_identity")
        billing = self._billing(snapshot)
        base = RecoveryPlan(
            run_id,
            hashlib.sha256(owner.encode()).hexdigest()[:16],
            state,
            "hold",
            max(fence, writer_fence),
            "settled" if billing in {"settled", "unsent"} else "pending",
            "lease_missing",
        )
        if state in TERMINAL_STATES:
            if snapshot["turn"]["state"] == "released":
                return replace(
                    base, action="none", reason_code="already_terminal", settlement_state="settled"
                )
            if (
                billing == "unsent"
                and meta.get("executionRecovery", {}).get("action") == "release_unstarted"
            ):
                return replace(
                    base, action="release_unstarted", reason_code="unstarted_release_incomplete"
                )
            return replace(
                base,
                action="none" if snapshot["finished"] else "release_slot",
                reason_code="already_terminal" if snapshot["finished"] else "terminal_durable",
            )
        if not lease or state not in {"prepared", "running"}:
            return base
        identity = ExecutionIdentity(
            lease["executor_id"], lease["instance_epoch"], lease["fence_epoch"]
        )
        _time(lease["lease_until"])
        if lease["lease_until"] > self.clock():
            return replace(base, reason_code="lease_healthy")
        if (
            not isinstance(proof, ExecutionProof)
            or proof.owner_id != owner
            or proof.run_id != run_id
            or proof.identity != identity
            or not proof.stopped_and_disowned()
        ):
            return replace(base, reason_code="stop_or_ownership_unproved")
        if startup and (
            not isinstance(guard, InstanceEpochGuard)
            or not guard.proves_previous_exit(self.epoch_path, identity.instance_epoch)
        ):
            return replace(base, reason_code="startup_epoch_unproved")
        if writer.get("fence", 0) > identity.fence_epoch:
            if writer.get("turn_or_stage_id") != "execution_recovery":
                return replace(base, reason_code="fence_replaced")
            if writer.get("lease_until", 0) > self.clock():
                return replace(base, reason_code="recovery_in_progress")
        action = "release_unstarted" if billing == "unsent" else "terminal_" + billing
        return replace(base, action=action, reason_code="stopped_execution_verified")

    def recover(self, owner, run_id, *, proof=None, startup=False, epoch_guard=None):
        self._entry(owner, run_id)
        if type(startup) is not bool:
            raise ExecutionRecoveryError("invalid_proof")
        if self.pause_path.exists():
            return RecoveryPlan(
                run_id,
                hashlib.sha256(owner.encode()).hexdigest()[:16],
                "missing",
                "hold",
                0,
                "pending",
                "maintenance_blocked",
            )
        try:
            with _LOCK:
                snapshot = self._snapshot(owner, run_id)
                plan = self._plan(owner, run_id, snapshot, proof, startup, epoch_guard)
                if self.mode == "observe" or plan.action in {"hold", "none"}:
                    return plan
                # Match the existing ledger lock order: ledger -> control writer
                # -> private writer. Keep financial classification and terminal
                # projection under the control writer, blocking new call intents.
                with lock_scope(_LEDGER_LOCK), self.ledger.control_store.transaction() as control:
                    snapshot |= self._finance(control, owner, run_id)
                    plan = self._plan(owner, run_id, snapshot, proof, startup, epoch_guard)
                    if plan.action in {"hold", "none"}:
                        return plan
                    if plan.action == "release_slot":
                        self._finish(run_id, snapshot, plan.settlement_state, control)
                        return plan
                    # Persist the original financial disposition BEFORE the new
                    # writer replaces old barrier metadata, including across a crash.
                    with self.journal.writer_transaction(owner, durable=True) as db:
                        current = self.journal.metadata(db, run_id)
                        private = db.execute(
                            "SELECT state FROM agent_turns WHERE turn_id=?", (run_id,)
                        ).fetchone()
                        if current.get("executionLease") != snapshot["meta"].get("executionLease"):
                            raise ExecutionRecoveryError("lease_conflict")
                        fresh = self._plan(
                            owner,
                            run_id,
                            snapshot
                            | dict(meta=current, state=private[0] if private else "missing"),
                            proof,
                            startup,
                            epoch_guard,
                        )
                        if fresh.action != plan.action:
                            return fresh
                        prior = current.get("executionRecovery")
                        intent = dict(
                            action=plan.action,
                            old_fence=plan.fence_epoch,
                            settlement_state=plan.settlement_state,
                        )
                        if prior != intent:
                            self.journal.update_metadata(owner, run_id, executionRecovery=intent)
                    fence = (
                        max(
                            snapshot["meta"].get("eventWriter", {}).get("fence", 0),
                            plan.fence_epoch,
                        )
                        + 1
                    )
                    writer = ReliableEventWriter(
                        self.journal,
                        owner,
                        run_id,
                        fence_epoch=fence,
                        lease_until=self.clock() + self.recovery_lease_seconds,
                        turn_or_stage_id="execution_recovery",
                        event_batch="off",
                    )
                    if plan.action != "release_unstarted":
                        try:
                            writer.emit_terminal("failed", settlement_state=plan.settlement_state)
                        finally:
                            writer.close()
                        self._finish(run_id, snapshot, plan.settlement_state, control)
                        return replace(
                            plan,
                            state="failed",
                            fence_epoch=fence,
                            reason_code="execution_converged",
                        )
                if plan.action == "release_unstarted":
                    released = self.ledger.release_if_unstarted(run_id, min_age_seconds=0)
                    if released:
                        with suppress(EventWriterError):
                            writer.close()  # Legacy release already committed its terminal.
                    return replace(
                        plan,
                        state="cancelled" if released else plan.state,
                        fence_epoch=fence,
                        reason_code="unstarted_released" if released else "release_raced",
                    )
        except ExecutionRecoveryError:
            raise
        except Exception:
            raise ExecutionRecoveryError("storage_unavailable") from None

    def _finish(self, run_id, snapshot, settlement, control):
        if settlement == "settled" and snapshot["turn"]["state"] != "settled" and snapshot["calls"]:
            self.ledger.settle_turn_if_reconciled(run_id, _db=control)
        self.ledger.mark_execution_finished(run_id, _db=control)
