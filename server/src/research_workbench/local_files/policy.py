"""Live scope checks shared by HTTP readers, trees, FTS and historical provenance."""


def selected_ranges(state, file_id, *, for_search=False):
    """Limit direct excerpts and range tools to the exact selection.

    Only ordinary file search and its admitted citations can use a separate
    live file grant. A project evidence locator remains a strict boundary.
    """
    refs = [c for c in state.references if c["kind"] == "local_file" and c["fileId"] == file_id]
    if for_search and getattr(state, "material_scope", None):
        refs = [c for c in refs if c.get("evidenceId")]
    return (
        {c["locationId"] for c in refs if c.get("locationId")},
        {c["page"] for c in refs if c.get("page") and not c.get("locationId")},
    )


def location_filter(state, file_id):
    """SQL shared by the ordinary input and the optional read-only range API."""
    import json

    locations, pages = selected_ranges(state, file_id)
    if not locations and not pages:
        return "", ()
    return (
        " AND (location_id IN (SELECT value FROM json_each(?))"
        " OR json_extract(location_json,'$.page') IN (SELECT value FROM json_each(?)))",
        (json.dumps(sorted(locations)), json.dumps(sorted(pages))),
    )


def verify_selected_versions(db, control, state):
    """Recheck scope, deletion and revision at every disclosure boundary."""
    from ..agent_runtime.sse import fail

    for chip in state.references:
        if (
            chip.get("kind") == "note"
            and chip.get("noteVersion")
            and not db.execute(
                "SELECT 1 FROM highlight_notes WHERE note_id=? AND deleted_at IS NULL AND version=?",
                (chip["noteId"], chip["noteVersion"]),
            ).fetchone()
        ):
            raise fail("version_conflict")
        if (
            chip.get("kind") == "daily_report"
            and chip.get("dailyVersion")
            and not db.execute(
                "SELECT 1 FROM kb_sources WHERE source_type='public_daily' AND "
                "(source_id=? OR source_key=?) AND source_version=?",
                (chip["dailyReportId"], chip["dailyReportId"], chip["dailyVersion"]),
            ).fetchone()
        ):
            raise fail("version_conflict")
        if chip.get("kind") != "local_file":
            continue
        identity = chip["fileId"]
        row = db.execute("SELECT * FROM local_files WHERE file_id=?", (identity,)).fetchone()
        if row is None:
            if db.execute(
                "SELECT 1 FROM kb_tombstones WHERE source_type='local_file' AND source_id=?",
                (identity,),
            ).fetchone():
                raise fail("source_deleted")
            raise fail("not_found")
        if row["deleted_at"] is not None:
            raise fail("source_deleted")
        if not allowed(db, identity, state.session_id, control=control, owner=state.owner_user_id):
            raise fail("file_scope_unavailable")
        if identity in getattr(state, "excluded_file_ids", ()):
            raise fail("invalid_request")
        if chip.get("evidenceId"):
            import json

            pin = db.execute(
                "SELECT projection_json FROM agent_project_evidence WHERE evidence_id=? AND "
                "study_id=(SELECT study_id FROM agent_sessions WHERE session_id=?)",
                (chip["evidenceId"], state.session_id),
            ).fetchone()
            if not pin:
                raise fail("not_found")
            item = json.loads(pin[0])
            if (
                item["pinnedRevision"] != chip["pinnedRevision"]
                or item["sourceKey"] != "local_file:" + identity
                or any(item["locator"].get(k) != chip.get(k) for k in ("locationId", "page"))
            ):
                raise fail("version_conflict")
        expected = getattr(state, "selected_file_revisions", {}).get(identity)
        if (
            expected
            and tuple(row[key] for key in ("parse_version", "sha256", "updated_at")) != expected
        ):
            raise fail("version_conflict")
        version = chip.get("parseVersion")
        if version and hasattr(state, "material_scope") and row["parse_version"] != version:
            raise fail("version_conflict")
        if (
            version is not None
            and not db.execute(
                "SELECT 1 FROM local_file_versions WHERE file_id=? AND parse_version=?",
                (identity, version),
            ).fetchone()
        ):
            raise fail("version_conflict")


# Scopes are resolved once for a read snapshot, never cached across requests.
# Use the same grants for single-source checks, lists and the composer.
GRANTS = """
    b.scope='global' OR (b.scope='session' AND b.target_id=?)
    OR (b.scope='study' AND b.target_id=?)"""
VISIBLE_FILES = "SELECT b.file_id FROM local_file_bindings b WHERE " + GRANTS
LIVE_FILES = "f.deleted_at IS NULL AND f.file_id IN (" + VISIBLE_FILES + ")"


def visible_scope(db, session_id=None, *, study_id=None, control=None, owner=None):
    if session_id is not None:
        session = db.execute(
            "SELECT study_id FROM agent_sessions WHERE session_id=? AND deleted_at IS NULL",
            (session_id,),
        ).fetchone()
        if session is None:
            return None
        study_id = session[0]
    if study_id and control is not None:
        if not control.execute(
            "SELECT 1 FROM wb_research_studies WHERE id=? AND owner_user_id=?", (study_id, owner)
        ).fetchone():
            # Historical study schemas use the same identity but no soft-delete field.
            return None
    return session_id or "", study_id or ""


def allowed(db, file_id, session_id=None, *, study_id=None, control=None, owner=None):
    scope = visible_scope(db, session_id, study_id=study_id, control=control, owner=owner)
    if scope is None:
        return False
    # A point lookup should only inspect this file's bindings.
    return bool(
        db.execute(
            """SELECT 1 FROM local_files f JOIN local_file_bindings b USING(file_id)
        WHERE f.file_id=? AND f.deleted_at IS NULL AND ("""
            + GRANTS
            + ") LIMIT 1",
            (file_id, *scope),
        ).fetchone()
    )


def citation_fields(db, node_id):
    row = db.execute(
        "SELECT * FROM local_file_locations_read WHERE node_id=?", (node_id,)
    ).fetchone()
    if row is None:
        return {}
    return location_fields(row)


def location_fields(row):
    import json

    return dict(
        fileId=row["file_id"],
        parseVersion=row["parse_version"],
        locationId=row["location_id"],
        location=json.loads(row["location_json"]),
        representation=row["representation"],
        aiReviewed=bool(row["ai_reviewed"]),
    )
