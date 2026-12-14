"""Private projections written under the same lease as the stage transition."""

import json

from ..project_evidence.resolver import fail
from .output_verification import CAPACITY


def cutoff(db, manifest, now, run=None):
    dates = [now + 30 * 86400]
    for material in manifest.materials:
        dates.extend(
            row[0]
            for row in db.execute(
                "SELECT readable_until FROM kb_sources WHERE source_key=? AND readable_until IS NOT NULL",
                (material.sourceKey,),
            )
        )
    if run:
        dates.extend(
            row[0]
            for row in db.execute(
                "SELECT readable_until FROM agent_skill_artifacts WHERE run_id=? AND readable_until IS NOT NULL",
                (run,),
            )
        )
    return min(dates)


def save(db, run, diagnostic, text, until, artifact=None):
    key = (run, diagnostic["stage"], diagnostic["attempt"])

    def insert(part, kind, value):
        db.execute(
            "INSERT INTO research_stage_record VALUES(?,?,?,?,?,?,?,?)",
            (*key, part, artifact, kind, json.dumps(value, ensure_ascii=False), until),
        )

    insert(0, "verification", diagnostic)
    for i in range(CAPACITY if artifact else 0, len(text), CAPACITY):
        insert(
            1 + i // CAPACITY,
            "content_part" if artifact or i else "partial_draft",
            text[i : i + CAPACITY],
        )


def read(db, row, now, artifact, attempt, stage, content):
    if row["state"] == "revoked":
        raise fail(409, "source_revoked")
    query = "SELECT * FROM research_stage_record WHERE run_id=? AND record_kind='verification' AND readable_until>?"
    args = [row["run_id"], now]
    if artifact:
        query += " AND artifact_id=?"
        args.append(artifact)
    else:
        query += " AND artifact_id IS NULL AND stage=?"
        args.append(stage or row["phase"])
        if attempt is not None:
            query += " AND attempt=?"
            args.append(attempt)
    record = db.execute(query + " ORDER BY attempt DESC LIMIT 1", args).fetchone()
    if not record:
        return None
    if not content:
        return json.loads(record["body_json"])
    parts = db.execute(
        "SELECT body_json FROM research_stage_record WHERE run_id=? AND stage=? AND attempt=? "
        "AND record_kind IN ('content_part','partial_draft') AND readable_until>? ORDER BY part",
        (row["run_id"], record["stage"], record["attempt"], now),
    )
    return dict(
        markdown="".join(json.loads(part[0]) for part in parts),
        readableUntil=record["readable_until"],
    )


def remember(db, run, spec, attempt, prior, until):
    # Exact receipt snapshot is private, never returned by either projection.
    db.execute(
        "INSERT OR IGNORE INTO research_stage_record VALUES(?,?,?,-1,NULL,'call_cursor',?,?)",
        (run, spec.stageKey, attempt, json.dumps(prior), until),
    )


def forget(db, run, stage, attempt):
    db.execute(
        "DELETE FROM research_stage_record WHERE run_id=? AND stage=? AND attempt=? AND record_kind='call_cursor'",
        (run, stage, attempt),
    )


def recover_unsent(store, db, control, row, owner):
    """Repair interrupted refunds on authorized reopen, never infer proof from a receipt."""
    run = row["run_id"]
    if row["state"] == "revoked" or (row["lease_until"] or 0) > store.clock():
        return
    repaired = False
    for stage, attempt, prior in db.execute(
        "SELECT stage,attempt,body_json FROM research_stage_record WHERE run_id=? AND record_kind='call_cursor' AND readable_until>?",
        (run, store.clock()),
    ).fetchall():
        turn = "nature-skill:" + store.model_call_key(
            owner, run, row["workflow_version"], stage, attempt
        )
        call = store.ledger.call_identity(turn, 1)
        store.control.release_unsent_nature(control, call)
        if not control.execute(
            "SELECT 1 FROM wb_agent_usage_ledger WHERE turn_id=? AND owner_user_id=? AND state='released' AND charged_turn=0",
            (turn, owner),
        ).fetchone():
            continue
        db.execute(
            "UPDATE agent_skill_stage_attempts SET billing_state='none',cost_units=0 WHERE run_id=? AND stage=? AND attempt=?",
            (run, stage, attempt),
        )
        if not db.execute(
            "SELECT 1 FROM agent_skill_stage_attempts WHERE run_id=? AND stage=? AND attempt>?",
            (run, stage, attempt),
        ).fetchone():
            db.execute(
                "UPDATE agent_material_manifests SET body_json=json_set(body_json,'$.receipts',json(?)) WHERE manifest_id=? AND state='confirmed'",
                (prior, row["manifest_id"]),
            )
        forget(db, run, stage, attempt)
        repaired = True
    return repaired
