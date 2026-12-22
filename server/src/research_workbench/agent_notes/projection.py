"""Project only a bounded note page, inside the caller's private snapshot."""

import json
from collections import defaultdict
from contextlib import ExitStack
from dataclasses import dataclass, field

from ..agent_storage.note_sync import item_key
from ..agent_storage.note_targets import sanitize_report_target
from ..agent_storage.queries import bind_groups
from ..agent_storage.user_kb_store import _report_unreadable, source_lineages
from .catalog import report_states
from .validation import NotesError, datetime_parts, iso_time

_DELETE_FIELDS = (
    "externalNoteId",
    "sourceApp",
    "version",
    "operation",
    "visibility",
    "createdAt",
    "updatedAt",
    "deletedAt",
    "noteId",
    "indexState",
)


def apply_deletion(record, row):
    """Reflect a storage-side delete, including a version already at its ceiling."""
    record.update(
        operation="delete", version=max(record["version"], row["version"]), indexState="deleted"
    )
    record.setdefault(
        "deletedAt",
        max(
            (iso_time(row["deleted_at"]), record["createdAt"], record["updatedAt"]),
            key=datetime_parts,
        ),
    )
    record["updatedAt"] = max((record["updatedAt"], record["deletedAt"]), key=datetime_parts)


def _head(entry):
    record = json.loads(entry["cursor"])
    if item_key(record["sourceApp"], record["externalNoteId"]) != entry["source_app"]:
        raise NotesError(404, "not_found")
    return record


@dataclass
class _Lineage:
    reports: set = field(default_factory=set)
    local: bool = False
    readable: bool = True
    archived: bool = False


def _load(db, records, now, external):
    rows, roots = {}, set()
    for slots, ids in bind_groups({r["noteId"] for r in records}):
        for row in db.execute(
            "SELECT n.*,w.body AS wire_body FROM highlight_notes n LEFT JOIN kb_nodes w "
            "ON w.node_id='note:'||n.note_id||':wire' AND w.note_id=n.note_id "
            f"WHERE n.note_id IN ({slots})",
            ids,
        ):
            rows[row["note_id"]] = row
    for record in records:
        row = rows.get(record["noteId"])
        if row is not None:
            if (row["source_app"], row["external_note_id"]) != (
                record["sourceApp"],
                record["externalNoteId"],
            ):
                raise NotesError(404, "not_found")
            if row["deleted_at"] is not None:
                apply_deletion(record, row)
            roots.add(row["source_id"])
        if (external or record["operation"] != "delete") and record.get("sourceKey"):
            roots.add(record["sourceKey"])
    paths = defaultdict(_Lineage)
    for key, source, readable in source_lineages(db, roots):
        path = paths[key]
        path.readable &= readable
        path.archived |= _report_unreadable(source, now)
        path.local |= source["source_type"] == "local_file"
        if source["source_type"] == "report":
            path.reports.add(source["source_id"])
    return rows, paths


def project(service, db, owner, records, *, session_id=None, external=False):
    """Resolve each root and report once. Never cache a grant across requests."""
    rows, paths = _load(db, records, service.clock(), external)
    views, pending, reports = {}, [], set()
    with ExitStack() as stack:
        control = None
        for head in records:
            key = head.get("sourceKey")
            parent = paths.get(key)
            identity = head["noteId"]
            row = rows.get(identity)
            path = paths.get(row["source_id"]) if row else None
            if external and ((parent and parent.local) or (path and path.local)):
                continue
            if head["operation"] == "delete":
                views[identity] = {k: head[k] for k in _DELETE_FIELDS}
                continue
            if row is None or row["wire_body"] is None:
                # Old storage-only notes have no valid selector or tags.
                continue
            event = json.loads(row["wire_body"])
            if event.get("target", {}).get("fileId"):
                if external:
                    continue
                from ..local_files.notes import view

                if control is None:
                    control = stack.enter_context(service.control.connection())
                views[identity] = view(db, control, owner, head, row, event, session_id=session_id)
                continue
            if not path or not path.readable:
                continue
            ids = set(head.get("provenanceReportIds", ())) | path.reports
            if parent:
                ids.update(parent.reports)
            ids.update((head.get("reportId"), row["report_id"]))
            ids.discard(None)
            pending.append((head, row, event, path, ids))
            reports.update(ids)
    states = report_states(service, db, owner, reports)
    for head, row, event, path, ids in pending:
        if any(states[r]["deleted"] for r in ids):
            continue
        archived = path.archived or any(states[r]["archived"] for r in ids)
        if archived:
            event["target"] = sanitize_report_target(
                event["target"], report_id=head.get("reportId")
            )
        event.update(
            version=head["version"],
            updatedAt=head["updatedAt"],
            highlightText="" if archived else row["highlight_text"],
            noteMarkdown=row["note_markdown"],
            noteId=head["noteId"],
            indexState=head["indexState"],
        )
        views[head["noteId"]] = event
    return views


def visible_page(service, db, owner, entries, *, limit, tombstones, session_id, external):
    page = []
    # Hidden file-scoped notes and revoked reports can fill a candidate page.
    # Keep scanning bounded batches even when only the lookahead row is missing.
    take = limit + 1
    while len(page) <= limit:
        batch = entries.fetchmany(take)
        if not batch:
            break
        records = [_head(entry) for entry in batch]
        views = project(service, db, owner, records, session_id=session_id, external=external)
        for record in records:
            if not tombstones and record["operation"] == "delete":
                continue
            item = views.get(record["noteId"])
            if item is not None:
                page.append((record["sequence"], item))
                if len(page) > limit:
                    break
        if len(batch) < take:
            break
        take = max(8, limit + 1 - len(page))
    return page
