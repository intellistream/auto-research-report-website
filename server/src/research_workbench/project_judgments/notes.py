"""Owner-private Notes v1 links and their source dependencies."""

import json

from ..agent_storage.note_sync import item_key
from ..agent_storage.user_kb_store import SourceArchivedError, SourceDeletedError, _source_ancestors
from ..project_evidence.resolver import fail
from ..research_contracts import EvidenceLocator


def note_sources(store, owner, project, db, control, identity, expected=None):
    """Resolve a live Notes v1 link without copying note text into the judgment."""
    row = db.execute(
        "SELECT n.source_app,n.external_note_id,n.version,n.source_id,w.body "
        "FROM highlight_notes n JOIN kb_nodes w ON w.note_id=n.note_id "
        "AND w.node_id='note:'||n.note_id||':wire' AND w.kind='notes_wire_metadata' "
        "AND w.source_id=n.source_id WHERE n.note_id=? AND n.deleted_at IS NULL "
        "AND n.visibility='private' AND n.source_archived=0",
        (identity,),
    ).fetchone()
    if row is None:
        raise fail(404, "not_found")
    try:
        key = row["source_id"]
        source, _ = store.kb._source(db, key, store.clock(), excerpt=True)
        store.kb._deny_revoked(db, "note", identity)
        record = db.execute(
            "SELECT cursor FROM note_sync_cursors WHERE source_app=?",
            (item_key(row["source_app"], row["external_note_id"]),),
        ).fetchone()
        head = json.loads(record[0]) if record else {}
        wire = json.loads(row["body"])
        if (
            source["source_type"] != "note"
            or source["source_id"] != identity
            or source["study_id"] != project
            or source["state"] != "ready"
            or source["source_version"] != str(row["version"])
            or head.get("noteId") != identity
            or head.get("sourceKey") != key
            or any(
                event.get("operation") != "upsert"
                or event.get("visibility") != "private"
                or event.get("projectId") != project
                or event.get("version") != row["version"]
                or event.get("sourceApp") != row["source_app"]
                or event.get("externalNoteId") != row["external_note_id"]
                for event in (head, wire)
            )
        ):
            raise fail(404, "not_found")
        keys = _source_ancestors(db, [key])
        target = wire["target"]
        reports = set(head.get("provenanceReportIds", []))
        if head.get("reportId"):
            reports.add(head["reportId"])
        if target.get("reportId"):
            reports.add(target["reportId"])
        for ancestor in keys - {key}:
            parent, _ = store.kb._source(db, ancestor, store.clock(), excerpt=True)
            if parent["source_type"] == "report":
                report = store.research._report(control, parent["source_id"])
                if (
                    report["owner_user_id"] != owner
                    or report["study_id"] != project
                    or report["report_version"] != parent["source_version"]
                    or report["archive_state"] != "online"
                    or report["content_state"] != "ready"
                    or report["user_readable_until"] <= store.clock()
                    or (
                        target.get("reportId") == parent["source_id"]
                        and target.get("reportVersion", report["report_version"])
                        != report["report_version"]
                    )
                ):
                    raise fail(404, "not_found")
                reports.discard(parent["source_id"])
        if reports:
            raise fail(404, "not_found")
        if target.get("fileId"):
            local_key = "local_file:" + target["fileId"]
            if local_key not in keys:
                raise fail(404, "not_found")
            locator = EvidenceLocator(
                page=None,
                section=None,
                locationId=target["locationId"],
                parseVersion=target["parseVersion"],
            )
            store.resolver.resolve(
                owner, project, db, control, local_key, target["parseVersion"], locator
            )
    except (
        SourceArchivedError,
        SourceDeletedError,
        ValueError,
        KeyError,
        TypeError,
        AttributeError,
    ):
        raise fail(404, "not_found") from None
    if expected is not None and expected != row["version"]:
        raise fail(409, "version_conflict")
    return keys
