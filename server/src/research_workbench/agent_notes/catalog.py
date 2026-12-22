"""Report visibility for a point read or a page, from one catalog snapshot."""

import math
from collections import defaultdict

from ..agent_storage.queries import bind_groups, read_snapshot
from .validation import NotesError


def _valid_cutoff(value):
    return type(value) in (float, int) and math.isfinite(value) and value > 0


def _visibility(owner, report, row, facts, studies, blocked, private, now):
    study = row["study_id"] if row else facts[0]["study_id"] if facts else None
    tomb = studies.get(study)
    if (
        (row is not None and row["owner_user_id"] != owner)
        or (tomb is not None and tomb != owner)
        or any(fact["owner_user_id"] != owner for fact in facts)
    ):
        raise NotesError(404, "not_found")
    expired = [fact for fact in facts if fact["reason"] == "expired"]
    if (
        tomb is not None
        or blocked
        or len(expired) != len(facts)
        or (
            row is not None
            and not expired
            and (row["delete_requested_at"] is not None or row["content_state"] == "deleting")
        )
    ):
        return {"deleted": True, "archived": False, "report_id": report}
    if expired:
        # An expired artifact retains the user's notes, without its excerpts.
        # Catalog rows can be gone well before the note is read again.
        cutoff = min(fact["deleted_at"] for fact in expired)
        if row and _valid_cutoff(row["user_readable_until"]):
            cutoff = min(cutoff, row["user_readable_until"])
        source = (
            None
            if row
            else private.execute(
                "SELECT source_version FROM kb_sources WHERE source_type='report' AND source_id=?",
                (report,),
            ).fetchone()
        )
        return {
            **(dict(row) if row else {}),
            "report_id": report,
            "study_id": study,
            "report_version": row["report_version"] if row else source[0] if source else "1",
            "user_readable_until": cutoff,
            "deleted": False,
            "archived": True,
        }
    if row is None:
        raise NotesError(404, "not_found")
    cutoff = row["user_readable_until"]
    return dict(row) | {
        "deleted": False,
        "archived": row["archive_state"] == "archived"
        or not _valid_cutoff(cutoff)
        or cutoff <= now,
    }


def report_states(service, private, owner, reports, *, now=None):
    """Only select authoritative lifecycle/owner metadata. Never load bodies."""
    reports = set(reports)
    if not reports:
        return {}
    rows, facts, studies, blocked = {}, defaultdict(list), {}, set()
    with service._research_connection() as db, read_snapshot(db):
        tables = {
            r[0]
            for r in db.execute(
                "SELECT name FROM sqlite_master WHERE type='table' "
                "AND name IN ('wb_research_reports','wb_research_tombstones')"
            )
        }
        for slots, ids in bind_groups(reports):
            blocked.update(
                r[0]
                for r in private.execute(
                    "SELECT source_id FROM kb_tombstones WHERE source_type='report' "
                    f"AND permanently_blocked=1 AND source_id IN ({slots})",
                    ids,
                )
            )
            if "wb_research_reports" in tables:
                rows.update(
                    (r["report_id"], r)
                    for r in db.execute(
                        "SELECT report_id,owner_user_id,study_id,report_version,user_readable_until,"
                        "archive_state,content_state,delete_requested_at FROM wb_research_reports "
                        f"WHERE report_id IN ({slots})",
                        ids,
                    )
                )
            if "wb_research_tombstones" in tables:
                for r in db.execute(
                    "SELECT object_id,owner_user_id,study_id,deleted_at,reason FROM wb_research_tombstones "
                    f"WHERE kind IN ('job','report') AND object_id IN ({slots})",
                    ids,
                ):
                    facts[r["object_id"]].append(r)
        if "wb_research_tombstones" in tables:
            study_ids = {r["study_id"] for r in rows.values()}
            study_ids.update(r["study_id"] for group in facts.values() for r in group)
            for slots, ids in bind_groups(study_ids):
                studies.update(
                    db.execute(
                        "SELECT object_id,owner_user_id FROM wb_research_tombstones "
                        f"WHERE kind='study' AND object_id IN ({slots}) AND reason!='expired'",
                        ids,
                    )
                )
    clock = service.clock() if now is None else now
    return {
        rid: _visibility(
            owner, rid, rows.get(rid), facts[rid], studies, rid in blocked, private, clock
        )
        for rid in reports
    }
