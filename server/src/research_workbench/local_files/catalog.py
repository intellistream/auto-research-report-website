"""Scoped projections for management and the session's attachment picker."""

import json

from .errors import fail
from .manuscript import FORMATS as ORIGINAL_FORMATS
from .policy import LIVE_FILES, visible_scope

# PaperGuard originals are private project files addressed by ID. They have no
# reader projection and never belong in Workbench lists or the composer picker.
ORIGINALS_EXCLUDED = (
    " AND f.format NOT IN (" + ",".join(f"'{fmt}'" for fmt in sorted(ORIGINAL_FORMATS)) + ")"
)


def bindings_by_file(db, ids):
    grouped = {fid: [] for fid in ids}
    if not ids:
        return grouped
    marks = ",".join("?" for _ in ids)
    for b in db.execute(
        f"SELECT * FROM local_file_bindings WHERE file_id IN ({marks}) "
        "ORDER BY file_id,created_at,binding_id",
        ids,
    ):
        item = dict(bindingId=b["binding_id"], scope=b["scope"])
        if b["scope"] != "global":
            item["sessionId" if b["scope"] == "session" else "studyId"] = b["target_id"]
        grouped[b["file_id"]].append(item)
    return grouped


def stale_bindings(db, control, owner):
    stale = [
        r[0]
        for r in db.execute(
            """SELECT b.binding_id FROM local_file_bindings b
           LEFT JOIN agent_sessions s ON s.session_id=b.target_id AND s.deleted_at IS NULL
           WHERE b.scope='session' AND s.session_id IS NULL"""
        )
    ]
    projects = db.execute(
        "SELECT binding_id,target_id FROM local_file_bindings WHERE scope='study'"
    ).fetchall()
    if projects:
        live = {
            r[0]
            for r in control.execute(
                "SELECT id FROM wb_research_studies WHERE owner_user_id=?", (owner,)
            )
        }
        stale.extend(key for key, target in projects if target not in live)
    return stale


def composer_files(db, control, owner, session_id):
    """Omit management bindings, hashes, diagnostics and parse histories."""
    scope = visible_scope(db, session_id, control=control, owner=owner)
    if scope is None:
        raise fail("not_found")
    rows = db.execute(
        """SELECT f.file_id,f.filename,f.state,f.phase,f.parse_version,f.error_json,
                  json_extract(f.coverage_json,'$.totalPages') AS pages,
                  json_array_length(f.coverage_json,'$.usablePages') AS usable
           FROM local_files_read f WHERE """
        + LIVE_FILES
        + ORIGINALS_EXCLUDED
        + " ORDER BY f.created_at DESC,f.file_id LIMIT 100",
        scope,
    )
    return [
        dict(
            fileId=r["file_id"],
            filename=r["filename"],
            state=r["state"],
            phase=r["phase"],
            parseVersion=r["parse_version"],
            error=json.loads(r["error_json"]) if r["error_json"] else None,
            coverage=dict(totalPages=r["pages"] or 0, usableCount=r["usable"] or 0),
        )
        for r in rows
    ]
