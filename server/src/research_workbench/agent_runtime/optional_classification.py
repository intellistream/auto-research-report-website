"""Durable optional routing admission; never reconciles unknown usage.

Only a probe holder marks its newly prepared call. Markers identify a role by
call ID, never by model or historical inference. Existing metadata keeps schema
versions and read-only rollback intact.
"""

import json
import math
from contextlib import nullcontext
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
    main_answer_tokens: int = 64000
    # Match the existing answer reservation's conservative tokens * 10_000
    # bound (also above AnswerLLMConfig's default 250_000_000 nUSD floor).
    main_answer_cost_nusd: int = 640_000_000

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
        for value in (self.main_answer_tokens, self.main_answer_cost_nusd):
            if type(value) is not int or not 1 <= value <= 10**15:
                raise ValueError("invalid optional classifier headroom")


@dataclass(frozen=True)
class Probe:
    token: str
    generation: int


class ClassificationSkipped(SystemOneError):
    """Optional admission denied before any new reservation or provider send."""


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
        probe = Probe(str(uuid4()), circuit.get("failure_generation", 0))
        _write(
            db,
            PROBE_KEY,
            dict(token=probe.token, generation=probe.generation, until=now + lease_seconds),
        )
        return probe


def mark_classifier_call(control_store, call_id, *, token, now, _db=None):
    with control_store.transaction() if _db is None else nullcontext(_db) as db:
        lease = _read(db, PROBE_KEY)
        if (
            not _owns(lease, token)
            or lease.get("until", 0) <= now
            or _read(db, CIRCUIT_KEY).get("failure_generation", 0) != token.generation
        ):
            raise ClassificationSkipped("circuit_open")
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
        # Keep the lease until the result and its circuit transition commit.


def release_probe(control_store, token):
    with control_store.transaction() as db:
        if _owns(_read(db, PROBE_KEY), token):
            db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (PROBE_KEY,))


def record_failure(control_store, now, config, error):
    with control_store.transaction() as db:
        circuit = _read(db, CIRCUIT_KEY)
        _failure(circuit, now, config, error)
        _write(db, CIRCUIT_KEY, circuit)


def _owns(lease, probe):
    return lease.get("token") == probe.token and lease.get("generation") == probe.generation


def _failure(circuit, now, config, error):
    failures = min(32, circuit.get("failures", 0) + 1)
    delay = min(config.max_backoff_seconds, config.backoff_seconds * 2 ** (failures - 1))
    circuit.update(
        failures=failures,
        failure_generation=circuit.get("failure_generation", 0) + 1,
        retry_until=max(circuit.get("retry_until", 0), now + delay),
    )
    if error.code == "region_restricted":
        circuit["region_until"] = max(
            circuit.get("region_until", 0), now + config.region_cooldown_seconds
        )


def finish_probe(control_store, probe, now, config, *, error=None, success=False):
    """CAS the lease and failure generation, store the result, then release.

    A stale success cannot erase a newer ordinary or regional failure. A stale
    token cannot release a replacement lease after crash/TTL recovery.
    """
    with control_store.transaction() as db:
        if not _owns(_read(db, PROBE_KEY), probe):
            return False
        circuit = _read(db, CIRCUIT_KEY)
        if circuit.get("failure_generation", 0) == probe.generation:
            if error is not None and not isinstance(error, ClassificationSkipped):
                _failure(circuit, now, config, error)
            elif success:
                circuit.update(failures=0, retry_until=0, region_until=0)
            _write(db, CIRCUIT_KEY, circuit)
        db.execute("DELETE FROM wb_runtime_meta WHERE key=?", (PROBE_KEY,))
        return True
