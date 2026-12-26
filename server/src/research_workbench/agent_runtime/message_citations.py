"""Read saved, authorized answer citations without rerunning retrieval."""

import json

FIELDS = (
    "messageId",
    "citationId",
    "resourceId",
    "url",
    "title",
    "sourcePath",
    "reportId",
    "sectionId",
    "fileId",
    "parseVersion",
    "locationId",
    "location",
    "representation",
    "aiReviewed",
    "publicTarget",
    "paragraphIndex",
    "citationSourceId",
)


def restore_file_citations(
    service, owner, db, session_id, message, authorized_sources, meta, events, result
):
    """A locator must match this answer, its source graph and a live grant."""
    from ..local_files.policy import allowed

    saved = meta.get("answerCitations")
    legacy = not isinstance(saved, list)
    if legacy:
        saved = []
        for event in events:
            try:
                saved.append(json.loads(event["payload_json"]))
            except (ValueError, TypeError, KeyError):
                continue
    unavailable = False
    for citation in saved:
        if not isinstance(citation, dict) or citation.get("messageId") != message["message_id"]:
            continue
        file_id = citation.get("fileId")
        if not file_id and not str(citation.get("resourceId", "")).startswith("local:"):
            continue
        if not isinstance(file_id, str) or "local_file:" + file_id not in authorized_sources:
            unavailable = True
            continue
        row = db.execute(
            "SELECT node_id FROM local_file_locations WHERE file_id=? "
            "AND parse_version=? AND location_id=?",
            (file_id, citation.get("parseVersion"), citation.get("locationId")),
        ).fetchone()
        if row is None or row[0] != citation.get("resourceId"):
            unavailable = True
            continue
        with service.control_store.connection() as control:
            if not allowed(db, file_id, session_id, control=control, owner=owner):
                unavailable = True
                continue
        result["citations"].append({key: citation[key] for key in FIELDS if key in citation})
    local = any(ref.startswith("local_file:") for ref in authorized_sources)
    if unavailable or (legacy and local and not result["citations"]):
        result["citationNotice"] = "原位置不可用；保留当时回答，无法恢复可靠的引用位置。"
