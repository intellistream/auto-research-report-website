"""Resolve private deep-research selections locally. Never persist excerpt prose."""

import hashlib
import json
import re

from ..agent_runtime.source_graph import source_snapshot
from ..agent_runtime.sse import EventJournal
from ..agent_storage.history_refs import history_ref
from ..project_evidence.resolver import fail
from ..project_evidence.store import canonical
from ..research_contracts import EvidenceLocator, MaterialSelection

MAX_ITEM = 12_000
MAX_TOTAL = 24_000


def digest(text):
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def bind_text(item, text):
    if not text.strip():
        raise fail(422, "no_readable_material")
    if item.selected:
        size = len(text.encode("utf-8"))
        if size > MAX_ITEM:
            raise fail(422, "material_too_large")
        item.textBytes = size
        item.textDigest = digest(text)
    return item


def check_limits(items):
    selected = [m for m in items if m.selected and m.expectedUse == "private_context"]
    if len(selected) > 16 or sum(m.textBytes or 0 for m in selected) > MAX_TOTAL:
        raise fail(422, "material_budget_exceeded")


def statement(store, owner, project, session, db, control, selection):
    item, _ = resolve_statement(store, owner, project, session, db, control, selection)
    return item


def resolve_statement(store, owner, project, session, db, control, selection):
    """Only original runtime input and private note markdown qualify."""
    identity = selection.evidenceId
    if selection.expectedUse != "private_context" or not re.fullmatch(r"[\w.:/-]{1,160}", identity):
        raise fail(422, "invalid_private_selection")
    journal = EventJournal(store.kb, clock=store.clock)
    if selection.kind == "author_fact":
        row = db.execute(
            "SELECT * FROM agent_messages WHERE message_id=? AND session_id=? "
            "AND role='user' AND message_id=turn_id||':user'",
            (identity, session),
        ).fetchone()
        if row is None:
            raise fail(404, "not_found")
        text = row["body"]
        request = journal.metadata(db, row["turn_id"]).get("request")
        if not isinstance(request, dict) or request.get("message") != text:
            raise fail(409, "original_message_unavailable")
        root = history_ref(db, row)
        key = "message:" + identity
        revision = digest(text)
        fingerprint = root
    else:
        row = db.execute(
            "SELECT n.*,s.source_version FROM highlight_notes n JOIN kb_sources s "
            "ON s.source_key=n.source_id AND s.source_type='note' AND s.source_id=n.note_id "
            "WHERE n.note_id=? AND s.study_id=? AND s.state='ready' AND n.visibility='private' "
            "AND n.deleted_at IS NULL AND n.source_archived=0 AND n.source_id='note:'||n.note_id",
            (identity, project),
        ).fetchone()
        if row is None:
            raise fail(404, "not_found")
        key = root = row["source_id"]
        text = row["note_markdown"]
        revision = str(row["version"])
        if row["source_version"] != revision:
            raise fail(409, "version_conflict")
        fingerprint = canonical([key, revision, row["content_digest"], digest(text)])
    if revision != selection.pinnedRevision:
        raise fail(409, "version_conflict")
    try:
        with source_snapshot(db, journal) as graph:
            graph.check(
                owner,
                [root],
                excerpt=True,
                retained_source_ids=(),
                session_id=session,
                control=control,
            )
    except ValueError:
        raise fail(409, "source_unavailable") from None
    return bind_text(
        MaterialSelection(
            kind=selection.kind,
            evidenceId=identity,
            sourceKey=key,
            pinnedRevision=revision,
            locator=EvidenceLocator(
                page=None,
                section="message" if selection.kind == "author_fact" else "note_markdown",
                locationId=identity,
                parseVersion=None,
            ),
            contentDigest=digest(fingerprint),
            selected=selection.selected,
            expectedUse="private_context",
            exclusionReason=None,
        ),
        text,
    ), text


def file_text(db, item, project):
    """Read every segment in the pinned range, rejecting holes and truncation."""
    loc = item.locator
    fid = item.sourceKey.removeprefix("local_file:")
    version = item.pinnedRevision
    file = db.execute(
        "SELECT format FROM local_files WHERE file_id=? AND parse_version=? "
        "AND state='ready' AND phase='complete' AND deleted_at IS NULL",
        (fid, version),
    ).fetchone()
    if not file or loc.section is not None:
        raise fail(409, "invalid_file_range")
    if file["format"] == "pdf":
        coverage = json.loads(
            db.execute(
                "SELECT coverage_json FROM local_file_versions WHERE file_id=? AND parse_version=?",
                (fid, version),
            ).fetchone()[0]
        )
        if not loc.locationId and any(
            loc.page is None or issue.get("page") in (None, loc.page)
            for issue in coverage.get("missing", [])
        ):
            raise fail(409, "missing_page")
    parts, pages, size = [], set(), 0
    for row in db.execute(
        "SELECT l.page_number,p.page_number AS verified,length(CAST(n.body AS BLOB)) AS bytes, CASE WHEN length(CAST(n.body AS BLOB))<=? THEN n.body END AS body "
        "FROM local_file_locations l LEFT JOIN kb_nodes n ON n.node_id=l.node_id "
        "AND n.source_id=? AND n.retention_class='source_excerpt' AND n.kind='local_file_segment' "
        "AND (n.study_id IS NULL OR n.study_id=?) "
        "AND n.session_id IS NULL AND n.memory_id IS NULL AND n.note_id IS NULL "
        "LEFT JOIN local_file_pages p ON p.file_id=l.file_id AND p.parse_version=l.parse_version "
        "AND p.page_number=l.page_number WHERE l.file_id=? AND l.parse_version=? "
        "AND (? IS NULL OR l.location_id=?) AND (? IS NULL OR l.page_number=?) "
        "ORDER BY l.ordinal,l.location_id",
        (
            MAX_ITEM,
            item.sourceKey,
            project,
            fid,
            version,
            loc.locationId,
            loc.locationId,
            loc.page,
            loc.page,
        ),
    ):
        if file["format"] == "pdf" or row["page_number"] is not None:
            if not row["verified"]:
                raise fail(409, "missing_page")
            if file["format"] == "pdf" and row["verified"] not in coverage.get(
                "usablePages", [row["verified"]]
            ):
                raise fail(409, "missing_page")
            pages.add(row["verified"])
        if (row["bytes"] or 0) > MAX_ITEM:
            raise fail(422, "material_too_large")
        if not row["body"] or not row["body"].strip():
            raise fail(409, "missing_segment")
        size += row["bytes"] + bool(parts)
        if size > MAX_ITEM:
            raise fail(422, "material_too_large")
        parts.append(row["body"])
    if file["format"] == "pdf" and not loc.page and not loc.locationId:
        count = db.execute(
            "SELECT count(*) FROM local_file_pages WHERE file_id=? AND parse_version=?",
            (fid, version),
        ).fetchone()[0]
        if (
            not pages
            or coverage.get("totalPages", count) != count
            or count != len(pages)
            or min(pages) != 1
            or max(pages) != count
        ):
            raise fail(409, "missing_page")
    return "\n".join(parts)
