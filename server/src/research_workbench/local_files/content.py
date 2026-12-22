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
