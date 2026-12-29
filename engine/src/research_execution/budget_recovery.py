"""Durable, content-free callback outbox in the engine's existing private database."""

import json
from urllib.parse import urlsplit
from uuid import UUID, uuid4

import httpx

PREFIX = "site-budget:v1:"


class InvalidIntent(RuntimeError):
    """An inconsistent intent cannot authorize a callback or a refund."""


def _unique(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise InvalidIntent()
    return result


def _validate(identity, row):
    phase = row["phase"]
    if (
        str(UUID(identity)) != identity
        or row["identity"] != identity
        or phase not in ("preparing", "sent_unknown", "pending", "settled")
        or ("receipt" in row) != (phase in ("pending", "settled"))
        or any(type(row[k]) is not int or row[k] <= 0 for k in ("tokens", "cost_nusd"))
    ):
        raise InvalidIntent()
    if "receipt" in row:
        r = row["receipt"]
        if (
            type(r) is not dict
            or set(r) != {"identity", "tokens", "cost_nusd", "not_sent"}
            or r["identity"] != identity
            or type(r["not_sent"]) is not bool
            or any(type(r[k]) is not int or r[k] < 0 for k in ("tokens", "cost_nusd"))
            or (r["not_sent"] and (r["tokens"] or r["cost_nusd"]))
        ):
            raise InvalidIntent()


class BudgetJournal:
    def __init__(self, store, *, original_response=None):
        self.store = store
        # Optional trusted, local read-only lookup by original execution and
        # charge identity. Never infer an old fee from the rounded outbox.
        self._original_response = original_response

    @staticmethod
    def _write(db, identity, row):
        db.execute(
            "INSERT INTO engine_meta VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            (PREFIX + identity, json.dumps(row, separators=(",", ":"))),
        )

    @staticmethod
    def _read(db, identity):
        row = db.execute(
            "SELECT value FROM engine_meta WHERE key=?", (PREFIX + identity,)
        ).fetchone()
        if row is None:
            raise InvalidIntent()
        return BudgetJournal._decode(db, identity, row[0])

    @staticmethod
    def _decode(db, identity, value):
        from .private_budget import verify_binding

        try:
            row = json.loads(value, object_pairs_hook=_unique)
            _validate(identity, row)
            verify_binding(db, identity, row)
            return row
        except (ValueError, KeyError, TypeError, IndexError, AttributeError):
            raise InvalidIntent() from None

    @staticmethod
    def _scan(db):
        for key, value in db.execute(
            "SELECT key,value FROM engine_meta WHERE key GLOB ? ORDER BY key", (PREFIX + "*",)
        ):
            try:
                yield BudgetJournal._decode(db, key[len(PREFIX) :], value)
            except InvalidIntent:
                # Keep malformed liabilities untouched. Independent intents still recover.
                continue

    def _transition(self, db, identity, row):
        from .private_budget import remember

        _validate(identity, row)
        if "purpose" in row:
            remember(db, row)
        self._write(db, identity, row)

    def create(self, execution_id, *, tokens, cost_nusd):
        identity = str(uuid4())
        with self.store.connection(write=True) as db:
            task = self.store._row(db, execution_id)
            if task["status"] != "running":
                raise ValueError("budget intent requires a running execution")
            self._write(
                db,
                identity,
                dict(
                    identity=identity,
                    execution_id=execution_id,
                    phase="preparing",
                    tokens=tokens,
                    cost_nusd=cost_nusd,
                ),
            )
        return identity

    def _check_send(self, db, row):
        if "purpose" in row:
            raise ValueError("private attempt required")

    def sent(self, identity):
        with self.store.connection(write=True) as db:
            row = self._read(db, identity)
            self._check_send(db, row)
            if row["phase"] != "preparing":
                raise ValueError("budget intent is not sendable")
            row["phase"] = "sent_unknown"
            self._transition(db, identity, row)

    def _hold(self, row):
        from .site_budget import _measured, verify_source

        receipt = row["receipt"]
        if receipt["not_sent"]:
            return "conflicting_source" if "fee_source" in row else None
        try:
            if "fee_source" in row:
                source = row["fee_source"]
                if (
                    type(source) is not dict
                    or set(source) != {"identity", "execution_id", "measurement"}
                    or source["identity"] != row["identity"]
                    or source["execution_id"] != row["execution_id"]
                ):
                    return "invalid_fee_source"
                amount = verify_source(source["measurement"])
            elif "purpose" not in row:
                # Legacy public executions have their own verified executions
                # row. Public planning inside a private attempt never qualifies.
                return None
            elif self._original_response is None:
                return "missing_fee_source"
            else:
                original = self._original_response(
                    row["execution_id"], row["identity"], row["sequence"], row["purpose"]
                )
                if type(original) is not bytes or len(original) > 2 * 1024 * 1024:
                    return "missing_fee_source"
                amount = _measured(original)
        except Exception:
            return "invalid_fee_source"
        if amount != (receipt["tokens"], receipt["cost_nusd"]):
            return "fee_source_mismatch"
        return None

    def frozen(self):
        """Internal reconciliation only. Do not rewrite or release unproven liabilities."""
        with self.store.connection() as db:
            return {
                row["identity"]: reason
                for row in self._scan(db)
                if row["phase"] == "pending" and (reason := self._hold(row))
            }

    def receipt(self, identity, *, tokens, cost_nusd, not_sent, source=None):
        actual = dict(identity=identity, tokens=tokens, cost_nusd=cost_nusd, not_sent=not_sent)
        with self.store.connection(write=True) as db:
            row = self._read(db, identity)
            if row["phase"] == "preparing" and not_sent is not True:
                raise InvalidIntent()
            if "receipt" in row and row["receipt"] != actual:
                raise ValueError("conflicting budget receipt")
            if row["phase"] in ("pending", "settled"):
                return
            if source is not None:
                row["fee_source"] = dict(
                    identity=identity, execution_id=row["execution_id"], measurement=source
                )
            row.update(phase="pending", receipt=actual)
            if self._hold(row):
                raise InvalidIntent()
            self._transition(db, identity, row)

    def acknowledge(self, identity):
        with self.store.connection(write=True) as db:
            row = self._read(db, identity)
            if row["phase"] not in {"pending", "settled"}:
                raise ValueError("budget receipt is not ready")
            if row["phase"] == "settled":
                return
            if self._hold(row):
                raise InvalidIntent()
            row["phase"] = "settled"
            self._transition(db, identity, row)

    def recover_interrupted(self):
        """Only at startup under InstanceLock, after the previous worker has exited.

        Preparing means no provider request could have started. A sent_unknown
        intent remains a liability, even if the process died before socket I/O.
        """
        with self.store.connection(write=True) as db:
            for row in list(self._scan(db)):
                if row["phase"] == "preparing":
                    row.update(
                        phase="pending",
                        receipt=dict(
                            identity=row["identity"],
                            tokens=0,
                            cost_nusd=0,
                            not_sent=True,
                        ),
                    )
                    self._transition(db, row["identity"], row)

    def pending(self, identity=None):
        with self.store.connection() as db:
            if identity is not None:
                rows = [self._read(db, identity)]
            else:
                rows = list(self._scan(db))
        return [
            row["receipt"] for row in rows if row["phase"] == "pending" and not self._hold(row)
        ][:100]


class BudgetClient:
    def __init__(self, origin, token, *, transport=None):
        parsed = urlsplit(origin)
        if (
            parsed.scheme != "http"
            or parsed.hostname not in {"127.0.0.1", "::1"}
            or parsed.username
            or parsed.password
            or parsed.path
            or parsed.query
            or parsed.fragment
        ):
            raise ValueError("explicit loopback budget origin required")
        self.origin, self.token, self.exhausted = origin, token, False
        self.client = httpx.Client(
            transport=transport, trust_env=False, follow_redirects=False, timeout=10
        )

    def close(self):
        self.client.close()

    def send(self, action, **value):
        response = self.client.post(
            self.origin + "/internal/site-budget/" + action,
            headers={"Authorization": "Bearer " + self.token},
            json=value,
        )
        if response.status_code != 200:
            if response.status_code == 429:
                self.exhausted = True
            raise ValueError("site_budget_exhausted" if self.exhausted else "budget_unavailable")

    def replay(self, journal, identity=None):
        """Retry callbacks only. Never invokes a model or releases an unknown call."""
        for receipt in journal.pending(identity):
            try:
                self.send("settle", **receipt)
            except (httpx.HTTPError, ValueError):
                return
            journal.acknowledge(receipt["identity"])
