"""Monotone, content-free private attempt and denial facts outside the rollbackable owner KB."""

import hashlib
import sqlite3
from contextlib import ExitStack
from time import time

from ..archive_contract import RECOVERY_GENERATION_BLOCK

PREFIX = "@private-query-v1:"
WITNESS_PREFIX = PREFIX + "witness:"
MISSING_CURRENT = "private_query_missing_current_authority"


def blocked(control, data):
    try:
        (data / RECOVERY_GENERATION_BLOCK).lstat()
    except FileNotFoundError:
        pass
    else:
        return True
    return bool(
        control.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key IN (?, 'generation_blocked', "
            "'recovery_requires_engine_reconciliation') AND value IS NOT '0'",
            (MISSING_CURRENT,),
        ).fetchone()
    )


def identity(owner, run_id):
    return PREFIX + hashlib.sha256(f"{owner}:{run_id}".encode()).hexdigest()


def record(control, key, fact, attempt):
    control.execute(
        "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,?)", (key + ":" + fact, attempt)
    )


def facts(control, key):
    return {
        k.rsplit(":", 1)[1]: v
        for k, v in control.execute(
            "SELECT key,value FROM wb_runtime_meta WHERE key GLOB ?", (key + ":*",)
        )
    }


def permits(facts, attempt, state, delivery):
    return (
        state not in {"cancelled", "revoked"}
        and facts.get("approval") == attempt
        and not facts.keys() & {"cancelled", "revoked", "retired"}
        and ("claimed" in facts) == (state != "approved")
        and ("admitted" in facts) == (delivery == "unknown")
        and all(value == attempt for value in facts.values())
    )


def _denial_key(owner, manifest_id):
    return PREFIX + "manifest:" + hashlib.sha256(f"{owner}:{manifest_id}".encode()).hexdigest()


def manifest_denied(control, owner, manifest_id):
    return (
        control.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key=?", (_denial_key(owner, manifest_id),)
        ).fetchone()
        is not None
    )


def _current_sources_valid(current_control, db, owner, mid):
    """Run the live, read-only gates on the frozen current pair, never the bundle.

    No login is inferred here. The caller still needs a new authenticated
    approval after recovery. Do not construct stores that initialize databases.
    """
    from fastapi import HTTPException

    from ..agent_runtime.access import AgentAccess
    from ..agent_runtime.ledger import AgentLedgerManager
    from ..agent_skills.material_manifest import MaterialManifestStore
    from ..agent_skills.private_query_host import PrivateQueryHost, PrivateUnavailable
    from ..project_evidence.resolver import EvidenceResolver
    from ..research.storage import ResearchConfig, ResearchStore
    from .user_kb_store import UserKBStore

    class SnapshotCatalog(ResearchStore):
        def __init__(self):
            self.config = ResearchConfig.from_env()
            self.clock = time

    # Only static KB readers and explicit connections are available here.
    ledger = AgentLedgerManager(None, UserKBStore, clock=time)
    store = MaterialManifestStore(
        AgentAccess(ledger, None),
        EvidenceResolver(UserKBStore, SnapshotCatalog(), clock=time),
    )
    try:
        row = store._row(db, mid)
        epoch, project = row["authz_version"], row["study_id"]
        store._authorize(current_control, owner, epoch, None, project, write=True)
        store._session_project(db, row["session_id"], project)
        manifest = store._valid(row, db, current_control, owner, epoch)
        PrivateQueryHost(store)._confirmation(db, manifest)
    except (HTTPException, PrivateUnavailable, ValueError, KeyError, TypeError, IndexError):
        return False
    return True


def _reconcile_manifests(control, db, owner, confirmed, *, staged, current_control):
    """Only an identical current server confirmation can survive a rollback.

    Keep denial facts even for manifests absent from this particular backup.
    Revoked bodies are already scrubbed and may no longer identify their mode.
    """
    if not db.execute(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='agent_material_manifests'"
    ).fetchone():
        return
    erase = []
    for mid, state, revision, digest, epoch, session, project, body in db.execute(
        "SELECT manifest_id,state,revision,digest,authz_version,session_id,study_id,body_json "
        "FROM agent_material_manifests WHERE state='revoked' OR json_extract(body_json,'$.mode')='deep_research'"
    ):
        key = _denial_key(owner, mid)
        binding = (
            revision,
            digest,
            epoch,
            session,
            project,
            hashlib.sha256(body.encode()).digest(),
        )
        if state == "confirmed" and not manifest_denied(control, owner, mid):
            if (
                not staged
                and current_control is not None
                and _current_sources_valid(current_control, db, owner, mid)
            ):
                confirmed[key] = binding
                continue
            if staged and confirmed.get(key) == binding:
                continue
        if staged or state in {"revoked", "confirmed"}:
            control.execute(
                "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,'1')", (key,)
            )
            if staged and state != "revoked":
                erase.append(mid)
    if erase:
        from ..agent_skills.material_manifest import revoke_manifest_records

        db.execute("PRAGMA secure_delete=ON")
        revoke_manifest_records(db, erase, reason="recovery_confirmation_unavailable")


def _scope_attempts(db, owner, pending_runs):
    """Match immutable owner-local fields across images before either is scrubbed."""
    for row in db.execute(
        "SELECT a.*,m.body_json FROM private_query_attempts a "
        "JOIN agent_material_manifests m USING(manifest_id) "
        "WHERE a.confirmation_key GLOB 'private-a1:*' AND a.result IS NULL AND a.binding IS NULL"
    ):
        if row["run_id"] in pending_runs:
            yield (
                (
                    owner,
                    row["run_id"],
                    row["attempt_id"],
                    row["manifest_id"],
                    row["revision"],
                    row["digest"],
                    row["session_id"],
                    row["project_id"],
                    row["epoch"],
                    row["confirmation_key"],
                ),
                row,
            )


def _released_scope(current, old, owner, row):
    """Recognize a committed A1 refund, never infer one from missing activity.

    Only refund_unstarted writes 'refunded', after checking zero cost. On the
    next recovery quarantine has scrubbed the attempt and retired the card, so
    require the receipt left by the first verified recovery as well.
    """
    import json

    from ..agent_skills.private_approval import PURPOSE, _key, _read, digest
    from ..research.storage import ResearchStore

    run, attempt = row["run_id"], row["attempt_id"]
    request = row["confirmation_key"]
    request_key = ResearchStore._private_request(owner, request)
    card_key = _read(current, request_key)
    if not card_key or _read(old, request_key) != card_key:
        return None
    try:
        card = json.loads(_read(current, card_key))
        prior = json.loads(_read(old, card_key))
        binding = card["binding"]
        if (
            card_key != _key(owner, binding["call_id"])
            or binding["purpose"] != PURPOSE
            or binding["request_digest"] != digest(request)
            or binding["project"] != row["project_id"]
            or binding["session"] != row["session_id"]
            or binding["manifest_id"] != row["manifest_id"]
            or binding["manifest_digest"] != row["digest"]
            or binding["revision"] != row["revision"]
            or card["run"] != run
            or card["attempt"] != attempt
            or prior["state"] != "reserved"
            or any(prior[k] != card[k] for k in ("binding", "input", "run", "attempt"))
        ):
            return None
        key = identity(owner, run)
        proof = facts(current, key)
        expected = {"approval": attempt, "cancelled": attempt}
        if card["state"] == "refunded":
            if (row["state"], row["delivery"]) != ("cancelled", "not_sent"):
                return None
            body = json.loads(row["body_json"])
            if (
                body["ownerId"] != owner
                or body["projectId"] != row["project_id"]
                or body["authzVersion"] != row["epoch"]
                or body["digest"] != row["digest"]
                or body["_confirmation"]["requestKey"] != request
            ):
                return None
            scope = ResearchStore._private_scope(
                owner, row["project_id"], body["query"], body["days"]
            )
        elif card["state"] == "retired":
            if (row["state"], row["delivery"]) != ("revoked", "unknown"):
                return None
            scope = card["released_scope"]
            expected["retired"] = attempt
            if "revoked" in proof:
                expected["revoked"] = attempt
        else:
            return None
        if (
            proof != expected
            or facts(old, key) != {"approval": attempt}
            or not scope.startswith(PREFIX + "scope:")
            or _read(old, scope) != run
            or _read(current, scope) is not None
            or not old.execute(
                "SELECT 1 FROM wb_research_usage WHERE job_id=? AND owner_user_id=? "
                "AND study_id=? AND charged=1 AND refunded=0 AND outcome='private_reserved'",
                (run, owner, row["project_id"]),
            ).fetchone()
            or not current.execute(
                "SELECT 1 FROM wb_research_usage WHERE job_id=? AND owner_user_id=? "
                "AND study_id=? AND charged=0 AND refunded=1 AND outcome='failed'",
                (run, owner, row["project_id"]),
            ).fetchone()
        ):
            return None
        return scope, card_key
    except (KeyError, TypeError, ValueError, AttributeError):
        return None


def completed_scope(scope, run):
    return PREFIX + "completed:" + hashlib.sha256(f"{scope}:{run}".encode()).hexdigest()


def _completed(current, old, scope, run):
    # Only the current control transaction can retire an older active scope.
    # A later reservation on the same scope always wins over this old image.
    row = current.execute(
        "SELECT owner_user_id,study_id FROM wb_research_usage WHERE job_id=? "
        "AND charged=1 AND refunded=0 AND outcome='complete'",
        (run,),
    ).fetchone()
    if not row:
        return False
    owner, project = row
    key = identity(owner, run)
    proof = facts(current, key)
    attempt = proof.get("approval")
    return bool(
        attempt
        and proof.get("claimed") == attempt
        and facts(old, key).get("approval") == attempt
        and current.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key=? AND value=?",
            (completed_scope(scope, run), attempt),
        ).fetchone()
        and old.execute(
            "SELECT 1 FROM wb_research_usage WHERE job_id=? AND owner_user_id=? "
            "AND study_id=? AND charged=1 AND refunded=0 AND outcome='private_reserved'",
            (run, owner, project),
        ).fetchone()
    )


def quarantine(stage, current, original):
    """Before publication, retire *all* recovered approvals, even those absent in
    the older owner image. Never derive a refund or a safe retry from a backup.
    """
    from . import recovery as ops

    with ExitStack() as stack, ops._open_control(stage / "workbench.sqlite3") as control, control:
        pending_scopes = {}
        if current is None:
            # A newer run may not exist anywhere in the bundle. Clearing the
            # public generation block cannot reconstruct that missing authority.
            control.execute(
                "INSERT OR REPLACE INTO wb_runtime_meta VALUES(?,'1')", (MISSING_CURRENT,)
            )
        else:
            old = stack.enter_context(
                ops._open_control(original / "workbench.sqlite3", readonly=True)
            )
            # Independent host facts are never repaired by choosing a ledger or
            # a newer report. A conflicting restored witness freezes authority.
            for witness_key, witness_value in old.execute(
                "SELECT key,value FROM wb_runtime_meta WHERE key GLOB ?",
                (WITNESS_PREFIX + "*",),
            ):
                restored = control.execute(
                    "SELECT value FROM wb_runtime_meta WHERE key=?", (witness_key,)
                ).fetchone()
                if restored is not None and restored[0] != witness_value:
                    control.execute(
                        "INSERT OR REPLACE INTO wb_runtime_meta VALUES(?,'1')", (MISSING_CURRENT,)
                    )
            pending_scopes = dict(
                old.execute(
                    "SELECT key,value FROM wb_runtime_meta WHERE key GLOB ?", (PREFIX + "scope:*",)
                )
            )
            # An earlier restore without a current authority cannot itself
            # supply trustworthy confirmation evidence on a later restore.
            if old.execute(
                "SELECT 1 FROM wb_runtime_meta WHERE key=? AND value IS NOT '0'",
                (MISSING_CURRENT,),
            ).fetchone():
                control.execute(
                    "INSERT OR REPLACE INTO wb_runtime_meta VALUES(?,'1')", (MISSING_CURRENT,)
                )
            control.executemany(
                "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,?)",
                old.execute(
                    "SELECT key,CASE WHEN key GLOB ? THEN json_remove(value,'$.released_scope') ELSE value END "
                    "FROM wb_runtime_meta WHERE key GLOB ? AND key NOT GLOB ?",
                    (PREFIX + "a1:card:*", PREFIX + "*", PREFIX + "scope:*"),
                ),
            )
        control.execute(
            "INSERT OR IGNORE INTO wb_runtime_meta(key,value) "
            "SELECT substr(key,1,length(key)-length(':approval'))||':retired',value "
            "FROM wb_runtime_meta WHERE key GLOB ?",
            (PREFIX + "*:approval",),
        )
        # A recovered user confirmation cannot issue or release a reservation.
        # Preserve unknown liabilities and quota until separate reconciliation.
        control.execute(
            "UPDATE wb_runtime_meta SET value=json_set(value,'$.state','retired') WHERE key GLOB ?",
            (PREFIX + "a1:card:*",),
        )
        trusted = not control.execute(
            "SELECT 1 FROM wb_runtime_meta WHERE key=? AND value IS NOT '0'", (MISSING_CURRENT,)
        ).fetchone()
        current_control = None
        if trusted and current is not None:
            current_control = stack.enter_context(
                ops._open_control(current / "workbench.sqlite3", readonly=True)
            )
            current_control.row_factory = sqlite3.Row
            for scope, run in list(pending_scopes.items()):
                if _completed(current_control, old, scope, run):
                    pending_scopes.pop(scope)
        pending_runs = set(pending_scopes.values())
        releases = {}
        confirmed = {}
        for image in (current, stage):
            if image is None:
                continue
            for owner, path in ops.databases(image):
                if not owner:
                    continue
                with ops._open_control(path, readonly=image != stage) as db, db:
                    db.row_factory = sqlite3.Row
                    # Check both frozen attempts before manifest reconciliation
                    # can scrub delivery or change the staged attempt's state.
                    has_attempts = db.execute(
                        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='private_query_attempts'"
                    ).fetchone()
                    if has_attempts and pending_runs and current_control is not None:
                        for binding, row in _scope_attempts(db, owner, pending_runs):
                            if image == current:
                                release = _released_scope(current_control, old, owner, row)
                                if release:
                                    releases[binding] = release
                            elif binding in releases:
                                if (row["state"], row["delivery"]) != ("approved", "not_sent"):
                                    continue
                                scope, card_key = releases[binding]
                                pending_scopes.pop(scope)
                                control.execute(
                                    "UPDATE wb_runtime_meta SET value=json_set(value,'$.released_scope',?) WHERE key=?",
                                    (scope, card_key),
                                )
                    _reconcile_manifests(
                        control,
                        db,
                        owner,
                        confirmed,
                        staged=image == stage,
                        current_control=current_control,
                    )
                    if not has_attempts:
                        continue
                    # Import pre-fence attempts too, including post-backup runs.
                    for run, attempt, state, delivery in db.execute(
                        "SELECT run_id,attempt_id,state,delivery FROM private_query_attempts"
                    ):
                        key = identity(owner, run)
                        record(control, key, "retired", attempt)
                        if delivery == "unknown" and state != "revoked":
                            record(control, key, "admitted", attempt)
                        if state in {"cancelled", "revoked"}:
                            record(control, key, state, attempt)
                    if image == stage:
                        db.execute("PRAGMA secure_delete=ON")
                        db.execute(
                            "UPDATE private_query_attempts SET state='revoked',delivery='unknown',result=NULL,binding=NULL"
                        )
        # Never overwrite a newer reservation, even when evidence is incomplete.
        control.executemany(
            "INSERT OR IGNORE INTO wb_runtime_meta(key,value) VALUES(?,?)", pending_scopes.items()
        )
