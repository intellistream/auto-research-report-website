"""Durable optional routing admission; never reconciles unknown usage.

Only a probe holder marks its newly prepared call. Markers identify a role by
call ID, never by model or historical inference. Existing metadata keeps schema
versions and read-only rollback intact.
"""

import json
import math
from dataclasses import dataclass
from uuid import uuid4

from ..agent_storage.control_schema import UNRECONCILED_AGENT_CALL
from ..retrieval.systemone_client import SystemOneError

CLASSIFIER_MARKER_PREFIX = "agent:optional-classifier:"
CLASSIFIER_PENDING_SQL = (
    "NOT EXISTS (SELECT 1 FROM wb_runtime_meta w WHERE w.key='"
    + CLASSIFIER_MARKER_PREFIX
    + "'||c.call_id)"
)
BLOCKING_AGENT_CALL = "(" + UNRECONCILED_AGENT_CALL + " AND " + CLASSIFIER_PENDING_SQL + ")"
CIRCUIT_KEY = "agent:optional-classifier:circuit:v1"
PROBE_KEY = "agent:optional-classifier:probe:v1"


@dataclass(frozen=True)
class OptionalClassifierConfig:
    region_cooldown_seconds: float = 1800.0
    backoff_seconds: float = 300.0
    max_backoff_seconds: float = 3600.0
    max_unreconciled_calls: int = 2

    def __post_init__(self):
        for key in ("region_cooldown_seconds", "backoff_seconds", "max_backoff_seconds"):
            value = getattr(self, key)
            if type(value) not in (int, float) or not math.isfinite(value) or value <= 0:
                raise ValueError("invalid optional classifier configuration")
        if (
            type(self.max_unreconciled_calls) is not int
            or not 1 <= self.max_unreconciled_calls <= 10
            or self.max_backoff_seconds < self.backoff_seconds
        ):
            raise ValueError("invalid optional classifier configuration")


def _read(db, key):
    row = db.execute("SELECT value FROM wb_runtime_meta WHERE key=?", (key,)).fetchone()
    return json.loads(row[0]) if row else {}


def _write(db, key, value):
    db.execute(
        "INSERT INTO wb_runtime_meta(key,value) VALUES(?,?) "
        "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        (key, json.dumps(value)),
    )


def region_circuit_open(control_store, now):
    with control_store.connection() as db:
        return _read(db, CIRCUIT_KEY).get("region_until", 0) > now


def acquire_probe(control_store, now, config, *, lease_seconds=300.0):
    """Check the global unknown cap BEFORE either wallet reserves a call.

    The lease closes concurrent admission races and expires after crashes.
    Expiry never clears a call, marker, reservation or usage receipt.
    """
    with control_store.transaction() as db:
        circuit = _read(db, CIRCUIT_KEY)
        if max(circuit.get("retry_until", 0), circuit.get("region_until", 0)) > now:
            return None
        if _read(db, PROBE_KEY).get("until", 0) > now:
            return None
        pending = db.execute(
            "SELECT COUNT(*) FROM wb_agent_calls c WHERE "
            + UNRECONCILED_AGENT_CALL
            + " AND NOT "
            + CLASSIFIER_PENDING_SQL
        ).fetchone()[0]
        if pending >= config.max_unreconciled_calls:
            return None
        token = str(uuid4())
        _write(db, PROBE_KEY, dict(token=token, until=now + lease_seconds))
        return token


def mark_classifier_call(control_store, call_id, *, token, now):
    with control_store.transaction() as db:
        lease = _read(db, PROBE_KEY)
        if lease.get("token") != token or lease.get("until", 0) <= now:
            raise SystemOneError("circuit_open")
        # Immediately after prepare_call, before send intent; no guessed IDs.
        row = db.execute(
            "SELECT 1 FROM wb_agent_calls WHERE call_id=? AND state='prepared'", (call_id,)
        ).fetchone()
        if row is None:
            raise SystemOneError("usage_unreconciled")
        db.execute(
            "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,?)",
            (CLASSIFIER_MARKER_PREFIX + call_id, "true"),
        )
        # The actual prepared row now occupies the slot, including after a crash.
        db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (PROBE_KEY,))


def release_probe(control_store, token):
    with control_store.transaction() as db:
        if _read(db, PROBE_KEY).get("token") == token:
            db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (PROBE_KEY,))


def record_failure(control_store, now, config, error):
    with control_store.transaction() as db:
        circuit = _read(db, CIRCUIT_KEY)
        failures = min(32, circuit.get("failures", 0) + 1)
        delay = min(config.max_backoff_seconds, config.backoff_seconds * 2 ** (failures - 1))
        circuit.update(
            failures=failures, retry_until=max(circuit.get("retry_until", 0), now + delay)
        )
        if error.code == "region_restricted":
            circuit["region_until"] = max(
                circuit.get("region_until", 0), now + config.region_cooldown_seconds
            )
        _write(db, CIRCUIT_KEY, circuit)


def record_success(control_store, now):
    with control_store.transaction() as db:
        # A concurrent retrieval region rejection wins over classifier success.
        if _read(db, CIRCUIT_KEY).get("region_until", 0) <= now:
            db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (CIRCUIT_KEY,))
