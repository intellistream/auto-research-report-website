"""Execution-only private attempt ledger. No query, evidence, actor or network data."""

import json
from threading import Lock
from uuid import uuid4

from .budget_recovery import PREFIX, BudgetJournal, InvalidIntent
from .storage import execution_id

_ATTEMPT = "private-attempt:v1:"
_RUN = "private-run:v1:"


_WITNESS = "private-charge:v1:"


class AttemptDenied(InvalidIntent):
    pass


def prevent_start(store, run, attempt, confirmation):
    """Durably burn both identities before returning independent NoStart evidence."""
    execution_id(run)
    execution_id(attempt)
    if run == attempt:
        raise AttemptDenied()
    with store.connection(write=True) as db:
        if db.execute("SELECT 1 FROM executions WHERE id IN (?,?)", (run, attempt)).fetchone():
            raise AttemptDenied()
        if occupied(db, run) or occupied(db, attempt):
            record = _load(db, run, attempt)
            if record.get("status") != "not_started" or record.get("confirmation") != confirmation:
                raise AttemptDenied()
            return
        record = dict(
            run_id=run,
            attempt_id=attempt,
            status="not_started",
            confirmation=confirmation,
            calls=[],
            call_count=0,
            expires_at=0,
        )
        db.execute("INSERT INTO engine_meta VALUES(?,?)", (_RUN + run, attempt))
        db.execute("INSERT INTO engine_meta VALUES(?,?)", (_ATTEMPT + attempt, json.dumps(record)))


def occupied(db, identity):
    return (
        db.execute(
            "SELECT 1 FROM engine_meta WHERE key IN (?,?)", (_ATTEMPT + identity, _RUN + identity)
        ).fetchone()
        is not None
    )


def _load(db, run, attempt):
    row = db.execute("SELECT value FROM engine_meta WHERE key=?", (_ATTEMPT + attempt,)).fetchone()
    index = db.execute("SELECT value FROM engine_meta WHERE key=?", (_RUN + run,)).fetchone()
    if not row or not index or index[0] != attempt:
        raise AttemptDenied()
    record = json.loads(row[0])
    if record["run_id"] != run or record["attempt_id"] != attempt:
        raise AttemptDenied()
    return record


def _save(db, record):
    db.execute(
        "UPDATE engine_meta SET value=? WHERE key=?",
        (json.dumps(record), _ATTEMPT + record["attempt_id"]),
    )


def interrupt_private(db):
    # Called under the existing startup InstanceLock before callback recovery.
    for (value,) in db.execute(
        "SELECT value FROM engine_meta WHERE key GLOB ?", (_ATTEMPT + "*",)
    ).fetchall():
        record = json.loads(value)
        if record["status"] == "running":
            record["status"] = "interrupted"
            _save(db, record)


def remember(db, row, *, initial=False):
    # A separate, content-free copy of the authorized transition. Never derive
    # this from an outbox scan or rebuild a missing witness from a suspect row.
    key = _WITNESS + row["identity"]
    value = json.dumps(row, sort_keys=True)
    if initial:
        db.execute("INSERT INTO engine_meta VALUES (?,?)", (key, value))
    elif db.execute("UPDATE engine_meta SET value=? WHERE key=?", (value, key)).rowcount != 1:
        raise InvalidIntent()


def verify_binding(db, identity, row):
    witness = db.execute(
        "SELECT value FROM engine_meta WHERE key=?", (_WITNESS + identity,)
    ).fetchone()
    attempt = row["execution_id"]
    if not witness:
        if (
            "purpose" in row
            or "sequence" in row
            or not db.execute("SELECT 1 FROM executions WHERE id=?", (attempt,)).fetchone()
        ):
            raise InvalidIntent()
        return
    if witness[0] != json.dumps(row, sort_keys=True):
        raise InvalidIntent()
    stored = db.execute(
        "SELECT value FROM engine_meta WHERE key=?", (_ATTEMPT + attempt,)
    ).fetchone()
    if not stored:
        raise InvalidIntent()
    record = _load(db, json.loads(stored[0])["run_id"], attempt)
    ids = record["calls"]
    seq = row["sequence"]
    if (
        type(seq) is not int
        or not 1 <= seq <= len(ids)
        or ids[seq - 1] != identity
        or len(set(ids)) != len(ids)
        or row["purpose"] not in ("public", "private")
        or (row["purpose"] == "private" and seq != len(ids))
    ):
        raise InvalidIntent()


def _check_inventory(db, record):
    """Check the entire attempt without weakening recovery of valid single calls."""
    ids = record["calls"]
    if (
        type(ids) is not list
        or not all(type(i) is str for i in ids)
        or len(set(ids)) != len(ids)
        or type(record.get("call_count")) is not int
        or record["call_count"] != len(ids)
    ):
        raise AttemptDenied()
    expected = set(ids)
    # A forward lookup alone cannot see a truncated list or an extra row.
    # Missing/corrupt listed outbox rows are handled as conflicts by _charges.
    for prefix in (_WITNESS, PREFIX):
        keys = {
            key[len(prefix) :]
            for (key,) in db.execute(
                """SELECT key FROM engine_meta WHERE key GLOB ?
                AND CASE WHEN json_valid(value) THEN json_extract(value,'$.execution_id') END = ?""",
                (prefix + "*", record["attempt_id"]),
            )
        }
        if keys - expected or (prefix == _WITNESS and keys != expected):
            raise AttemptDenied()


def _charges(db, record, *, audit=False):
    _check_inventory(db, record)
    calls = []
    for sequence, identity in enumerate(record["calls"], 1):
        try:
            row = BudgetJournal._read(db, identity)
        except InvalidIntent:
            if not audit:
                raise
            # Retain the risk ceiling, never release an amount or replay the
            # witness as a replacement receipt. No witness means no safe view.
            witness = db.execute(
                "SELECT value FROM engine_meta WHERE key=?", (_WITNESS + identity,)
            ).fetchone()
            if not witness:
                raise AttemptDenied() from None
            row = json.loads(witness[0])
            verify_binding(db, identity, row)
            row["phase"] = "conflict"
        if (
            row["identity"] != identity
            or row["sequence"] != sequence
            or row["execution_id"] != record["attempt_id"]
            or row["purpose"] not in ("public", "private")
        ):
            raise AttemptDenied()
        actual = row["receipt"] if row["phase"] == "settled" else None
        # Until acknowledged, keep at least the entire reservation at risk.
        bound = (
            actual["cost_nusd"]
            if actual
            else max(row["cost_nusd"], row.get("receipt", {}).get("cost_nusd", 0))
        )
        calls.append(
            dict(
                identity=identity,
                sequence=sequence,
                purpose=row["purpose"],
                phase=row["phase"],
                reserved_tokens=row["tokens"],
                reserved_cost_nusd=row["cost_nusd"],
                bound_nusd=bound,
                tokens=actual["tokens"] if actual else None,
                cost_nusd=actual["cost_nusd"] if actual else None,
                not_sent=actual["not_sent"] if actual else None,
            )
        )
    return calls


def reconcile(store, run_id, attempt_id):
    """Internal only. Join by identity, never multiply a comparison by material count."""
    with store.connection() as db:
        record = _load(db, run_id, attempt_id)
        calls = _charges(db, record, audit=True)
        status = record["status"]
        if status == "running" and store.clock() >= record["expires_at"]:
            status = "expired"
    settled = [c for c in calls if c["phase"] == "settled"]
    cost = sum(c["cost_nusd"] for c in settled)
    tokens = sum(c["tokens"] for c in settled)
    unresolved = len(calls) - len(settled)
    return dict(
        run_id=run_id,
        attempt_id=attempt_id,
        status=status,
        calls=calls,
        unresolved=unresolved,
        settled_cost_nusd=cost,
        settled_tokens=tokens,
        total_cost_nusd=None if unresolved else cost,
        total_tokens=None if unresolved else tokens,
        bound_nusd=sum(c["bound_nusd"] for c in calls),
    )


class PrivateBudgetJournal(BudgetJournal):
    """Claim once after A authorization. Only the live handle can start requests."""

    def __init__(self, store, approval, *, expires_at, cap_nusd):
        from .private_transport import Approval

        if type(approval) is not Approval:
            raise AttemptDenied()
        super().__init__(store)
        run, attempt = execution_id(approval.run_id), execution_id(approval.attempt_id)
        if (
            run == attempt
            or type(cap_nusd) is not int
            or cap_nusd <= 0
            or type(expires_at) is not int
        ):
            raise AttemptDenied()
        self._approval = approval
        self._binding = Lock()
        self._expired = False
        with store.connection(write=True) as db:
            if expires_at <= store.clock() or any(
                occupied(db, key)
                or db.execute("SELECT 1 FROM executions WHERE id=?", (key,)).fetchone()
                for key in (run, attempt)
            ):
                raise AttemptDenied()
            record = dict(
                run_id=run,
                attempt_id=attempt,
                status="running",
                expires_at=expires_at,
                cap_nusd=cap_nusd,
                calls=[],
                call_count=0,
            )
            db.executemany(
                "INSERT INTO engine_meta VALUES (?,?)",
                [(_RUN + run, attempt), (_ATTEMPT + attempt, json.dumps(record))],
            )

    def bind(self, approval):
        if approval is not self._approval or not self._binding.acquire(blocking=False):
            raise AttemptDenied()
        self.check()

    def _record(self, db):
        return _load(db, self._approval.run_id, self._approval.attempt_id)

    def _active(self, db):
        record = self._record(db)
        # A clock adjustment must not revive a handle that observed expiry.
        if self.store.clock() >= record["expires_at"]:
            self._expired = True
        if not self._binding.locked() or record["status"] != "running" or self._expired:
            raise AttemptDenied()
        return record

    def check(self):
        with self.store.connection() as db:
            self._active(db)

    def finish(self, status):
        if status not in ("complete", "failed", "cancelled"):
            raise AttemptDenied()
        with self.store.connection(write=True) as db:
            record = self._record(db)
            if record["status"] == "running":
                record["status"] = (
                    "expired"
                    if self._expired or self.store.clock() >= record["expires_at"]
                    else status
                )
                _save(db, record)

    def create(self, execution_id, *, tokens, cost_nusd):
        from .private_transport import _take_purpose

        purpose = _take_purpose(self)
        if (
            execution_id != self._approval.attempt_id
            or purpose not in ("public", "private")
            or any(type(n) is not int or n <= 0 for n in (tokens, cost_nusd))
        ):
            raise AttemptDenied()
        identity = str(uuid4())
        with self.store.connection(write=True) as db:
            record = self._active(db)
            calls = _charges(db, record)
            if (
                any(c["purpose"] == "private" for c in calls)
                or sum(c["bound_nusd"] for c in calls) + cost_nusd > record["cap_nusd"]
            ):
                raise AttemptDenied()
            record["calls"].append(identity)
            record["call_count"] += 1
            row = dict(
                identity=identity,
                execution_id=execution_id,
                sequence=len(record["calls"]),
                purpose=purpose,
                phase="preparing",
                tokens=tokens,
                cost_nusd=cost_nusd,
            )
            remember(db, row, initial=True)
            db.execute("INSERT INTO engine_meta VALUES (?,?)", (PREFIX + identity, json.dumps(row)))
            _save(db, record)
        boundary = getattr(self, "boundary", None)
        if boundary is not None:
            boundary.created(identity, row["sequence"], tokens, cost_nusd)
        return identity

    def _read(self, db, identity):
        row = super()._read(db, identity)
        if (
            row["identity"] != identity
            or row["execution_id"] != self._approval.attempt_id
            or identity not in self._record(db)["calls"]
        ):
            raise AttemptDenied()
        return row

    def receipt(self, identity, *, tokens, cost_nusd, not_sent, source=None):
        from .private_transport import _current

        admission = _current.get()
        if admission is not None and (
            admission.transport.journal is not self
            or admission.receipt != (identity, tokens, cost_nusd, not_sent)
        ):
            raise AttemptDenied()
        if (
            any(type(n) is not int or n < 0 for n in (tokens, cost_nusd))
            or type(not_sent) is not bool
            or (not_sent and (tokens or cost_nusd))
        ):
            raise AttemptDenied()
        super().receipt(
            identity, tokens=tokens, cost_nusd=cost_nusd, not_sent=not_sent, source=source
        )

    def _check_send(self, db, row):
        self._active(db)

    def recover_interrupted(self):
        # Only the startup owner may recover the shared outbox.
        raise AttemptDenied()

    def pending(self, identity=None):
        if identity is None:
            raise AttemptDenied()
        return super().pending(identity)
