"""Authorized, version-pinned parsed content. No original document I/O."""

from .errors import fail
from .policy import location_fields
from .retry import page_number


def segment(row):
    return dict(
        resourceId=row["node_id"], text=row["text"], title=row["title"], **location_fields(row)
    )


def pdf_segments(db, file, version, page, limit, offset):
    if file["format"] != "pdf" or not version:
        raise fail("invalid_request")
    fid = file["file_id"]
    coverage = db.execute(
        "SELECT json_extract(coverage_json,'$.totalPages') FROM local_file_versions "
        "WHERE file_id=? AND parse_version=?",
        (fid, version),
    ).fetchone()
    if coverage is None:
        raise fail("location_unavailable")
    if type(coverage[0]) is int and coverage[0] > 0 and not page_number(page, coverage[0]):
        raise fail("not_found")
    # Select the requested page before materializing JSON, OCR geometry or
    # bodies from the read view. An empty page is valid in a partial parse.
    params = (fid, version, page)
    total = db.execute(
        "SELECT count(*) FROM local_file_locations "
        "WHERE file_id=? AND parse_version=? AND page_number=?",
        params,
    ).fetchone()[0]
    if not total and (type(coverage[0]) is not int or coverage[0] <= 0):
        raise fail("location_unavailable")
    rows = db.execute(
        """WITH hits AS MATERIALIZED (
               SELECT location_id,ordinal FROM local_file_locations
               WHERE file_id=? AND parse_version=? AND page_number=?
               ORDER BY ordinal LIMIT ? OFFSET ?
           )
           SELECT r.* FROM hits h JOIN local_file_locations_read r USING(location_id)
           ORDER BY h.ordinal""",
        (*params, limit, offset),
    )
    return dict(
        fileId=fid,
        parseVersion=version,
        page=page,
        segments=[segment(r) for r in rows],
        total=total,
        limit=limit,
        offset=offset,
    )


def text_position(db, fid, version, start, end, original):
    """Resolve the first overlapping native paragraph, without sending the index."""
    row = db.execute(
        """SELECT location_id, json_extract(location_json,'$.originalStart') AS first
            FROM local_file_locations WHERE file_id=? AND parse_version=?
              AND page_number IS NULL AND json_extract(location_json,'$.originalEnd')>?
            ORDER BY json_extract(location_json,'$.originalEnd') LIMIT 1""",
        (fid, version, start),
    ).fetchone()
    if row is not None:
        if row["first"] >= end:
            raise fail("location_unavailable")
        return segment(
            db.execute(
                "SELECT * FROM local_file_locations_read WHERE location_id=?", (row["location_id"],)
            ).fetchone()
        )
    # Existing immutable publications predate absolute offsets. Match their
    # stored excerpts in order on demand, never reparse or change their IDs.
    head = db.execute(
        "SELECT json_extract(location_json,'$.originalEnd') FROM local_file_locations "
        "WHERE file_id=? AND parse_version=? AND ordinal=0",
        (fid, version),
    ).fetchone()
    if head is not None and head[0] is None:
        from .errors import ParseError
        from .parsing import text_ranges

        rows = db.execute(
            "SELECT l.location_id,n.body AS text FROM local_file_locations l JOIN kb_nodes n USING(node_id) "
            "WHERE l.file_id=? AND l.parse_version=? ORDER BY l.ordinal",
            (fid, version),
        )
        try:
            for entry, first, last in text_ranges(original(), rows):
                if first >= end:
                    break
                if last > start:
                    return segment(
                        db.execute(
                            "SELECT * FROM local_file_locations_read WHERE location_id=?",
                            (entry["location_id"],),
                        ).fetchone()
                    )
        except ParseError:
            pass
    raise fail("location_unavailable")
