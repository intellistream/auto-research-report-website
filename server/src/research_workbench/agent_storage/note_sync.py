"""Content-free Notes sync identities and semantic digest migration primitives."""

import hashlib
import hmac
import json
from itertools import combinations

from .note_targets import sanitize_report_target

PREFIX = "@notes-v1:"
SEMANTIC_DIGEST_VERSION = 2
MAX_NOTE_VERSION = 9_007_199_254_740_991
EXPIRY_MIGRATION = PREFIX + "migration:expiry-tracking-v1"
EXPORT_FILTER_FIELDS = {"report": "reportId", "project": "projectId", "source": "sourceApp"}
# A single tree for each filter set. Deleted rows have their own seek range;
# sync merges both ranges while interactive readers skip deleted rows entirely.
_SEQUENCES = {
    filters: "notes_head" + "".join("_" + field for field in filters) + "_sequence"
    for size in range(len(EXPORT_FILTER_FIELDS) + 1)
    for filters in combinations(EXPORT_FILTER_FIELDS, size)
}
EXPORT_READ_INDEXES = (
    *_SEQUENCES.values(),
    "notes_tombstone_source",
    "notes_wire_target",
    "notes_active_identity",
)

# The wire is already updated/redacted in the note transaction. Index only its
# locator, so a move or source deletion cannot leave a stale second mapping.
_TARGET = (
    "CASE WHEN json_valid(body) THEN "
    "coalesce('file:'||json_extract(body,'$.target.fileId'),"
    "'public:'||json_extract(body,'$.target.dailyReportId')) END"
)
_WIRE = "kind='notes_wire_metadata' AND note_id IS NOT NULL"
_ACTIVE = "source_app GLOB '@notes-v1:item:*' AND json_extract(cursor,'$.operation')='upsert'"
# Match kb_nodes.note_id's TEXT affinity or SQLite can scan all heads per match.
_HEAD_ID = "CAST(json_extract(cursor,'$.noteId') AS TEXT)"


def encoded(value):
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, separators=(",", ":"), allow_nan=False
    ).encode("utf-8")


def item_key(source, external):
    return PREFIX + "item:" + hashlib.sha256(encoded([source, external])).hexdigest()


def semantic_digest(db, event, *, normalize_target=True):
    semantic = dict(event)
    if normalize_target and "target" in semantic:
        semantic["target"] = sanitize_report_target(semantic["target"])
    if semantic["operation"] == "upsert":
        semantic.pop("deletedAt", None)
    row = db.execute(
        "SELECT cursor FROM note_sync_cursors WHERE source_app=?", (PREFIX + "key",)
    ).fetchone()
    if row is None:
        raise ValueError("Notes digest key required")
    return hmac.new(
        bytes.fromhex(json.loads(row[0])), encoded(semantic), hashlib.sha256
    ).hexdigest()


def migrate_before_redaction(db, note, wire, record):
    """Only a still-original persisted event can prove a legacy upsert digest.

    Once storage has scrubbed a note, leave its original MAC alone. An identical
    raw retry can subsequently prove that MAC without saving discarded content.
    """
    if (
        record
        and record.get("digest")
        and record.get("semanticDigestVersion") != SEMANTIC_DIGEST_VERSION
        and record["operation"] == "upsert"
        and not note["source_archived"]
        and wire.get("version") == record["version"] == note["version"]
    ):
        original = {
            **wire,
            "highlightText": note["highlight_text"],
            "noteMarkdown": note["note_markdown"],
        }
        digest = semantic_digest(db, original)
        if record["digest"] in {digest, semantic_digest(db, original, normalize_target=False)}:
            record.update(digest=digest, semanticDigestVersion=SEMANTIC_DIGEST_VERSION)


def install_export_sequence(db):
    """Filter and operation equalities precede the monotonically increasing sequence."""
    for filters, index in _SEQUENCES.items():
        columns = [f"json_extract(cursor,'$.{EXPORT_FILTER_FIELDS[field]}')" for field in filters]
        # Rows already contain the 80-byte identity. The sequence is the
        # export cursor, so duplicating the identity in every tree is wasteful.
        columns.extend(("json_extract(cursor,'$.operation')", "updated_at"))
        db.execute(
            f"CREATE INDEX IF NOT EXISTS {index} ON note_sync_cursors({','.join(columns)}) "
            "WHERE source_app GLOB '@notes-v1:item:*'"
        )
        for old in ("active", "export"):
            db.execute(f"DROP INDEX IF EXISTS {index.replace('notes_head', 'notes_' + old)}")
    # The report tree also serves as the repair queue's report lookup.
    db.execute("DROP INDEX IF EXISTS notes_record_report")
    # Rendering an active note checks source IDs across tombstone types. Keep
    # that guard bounded too when unrelated deleted notes accumulate.
    db.execute(
        "CREATE INDEX IF NOT EXISTS notes_tombstone_source "
        "ON kb_tombstones(source_id,source_type,permanently_blocked)"
    )
    db.execute(
        f"CREATE INDEX IF NOT EXISTS notes_wire_target ON kb_nodes(({_TARGET}),note_id) WHERE {_WIRE}"
    )
    db.execute(
        "CREATE INDEX IF NOT EXISTS notes_active_identity "
        f"ON note_sync_cursors({_HEAD_ID},updated_at) WHERE {_ACTIVE}"
    )


def seek_target(db, after, *, source, bounds):
    """Start with the document, then seek its active heads in export order.

    CROSS JOIN fixes the outer loop even on owner databases without statistics.
    Only matches get sorted and passed through the normal visibility checks.
    """
    clauses = [
        _WIRE,
        f"({_TARGET}) BETWEEN ? AND ?",
        "node_id='note:'||note_id||':wire'",
        _ACTIVE,
        f"{_HEAD_ID}=note_id",
        "h.updated_at>?",
    ]
    params = [*bounds, after]
    if source is not None:
        clauses.append("json_extract(cursor,'$.sourceApp')=?")
        params.append(source)
    return db.execute(
        "SELECT h.source_app,h.cursor,h.updated_at FROM kb_nodes INDEXED BY notes_wire_target "
        "CROSS JOIN note_sync_cursors AS h INDEXED BY notes_active_identity "
        f"WHERE {' AND '.join(clauses)} ORDER BY h.updated_at",
        params,
    )


def seek_notes(db, after, *, source, project, report, tombstones):
    values = {"source": source, "project": project, "report": report}
    filters = tuple(field for field in EXPORT_FILTER_FIELDS if values[field] is not None)
    clauses = [
        "source_app GLOB '@notes-v1:item:*'",
        *(f"json_extract(cursor,'$.{EXPORT_FILTER_FIELDS[key]}')=?" for key in filters),
        "json_extract(cursor,'$.operation')=?",
        "updated_at>?",
    ]
    query = (
        f"SELECT source_app,cursor,updated_at FROM note_sync_cursors INDEXED BY {_SEQUENCES[filters]} "
        f"WHERE {' AND '.join(clauses)}"
    )
    args = [values[field] for field in filters]
    params = [*args, "upsert", after]
    if tombstones:
        query += " UNION ALL " + query
        params.extend([*args, "delete", after])
    return db.execute(query + " ORDER BY updated_at", params)


def install_repair_tracking(db):
    """One bounded legacy enqueue; later writes enqueue identities through triggers.

    Keep the v1 storage schema and opaque cursor API: this adds indexes and
    content-free work markers, never a second copy of a note or report body.
    """
    migration = PREFIX + "migration:repair-tracking-v1"
    if db.execute("SELECT 1 FROM note_sync_cursors WHERE source_app=?", (migration,)).fetchone():
        return
    statements = [
        "CREATE INDEX IF NOT EXISTS kb_nodes_note ON kb_nodes(note_id,kind)",
        "CREATE INDEX IF NOT EXISTS kb_sources_identity ON kb_sources(source_id)",
        "CREATE INDEX IF NOT EXISTS highlight_notes_source ON highlight_notes(source_id)",
        "CREATE INDEX IF NOT EXISTS highlight_notes_report ON highlight_notes(report_id)",
    ]
    for table, action, condition, identity in [
        ("highlight_notes", "INSERT", "1", "NEW.note_id"),
        ("highlight_notes", "UPDATE", "1", "NEW.note_id"),
        ("kb_nodes", "INSERT", "NEW.kind='notes_wire_metadata'", "NEW.note_id"),
        (
            "kb_nodes",
            "UPDATE",
            "NEW.kind='notes_wire_metadata' AND (NEW.body!=OLD.body OR NEW.search_text!=OLD.search_text)",
            "NEW.note_id",
        ),
        (
            "note_sync_cursors",
            "INSERT",
            "NEW.source_app GLOB '@notes-v1:item:*'",
            "json_extract(NEW.cursor,'$.noteId')",
        ),
        (
            "note_sync_cursors",
            "UPDATE",
            "NEW.source_app GLOB '@notes-v1:item:*'",
            "json_extract(NEW.cursor,'$.noteId')",
        ),
    ]:
        statements.append(
            f"CREATE TRIGGER IF NOT EXISTS notes_dirty_{table}_{action} AFTER {action} ON {table} WHEN {condition} AND {identity} IS NOT NULL BEGIN "
            f"INSERT INTO note_sync_cursors VALUES('@notes-v1:dirty-note:' || {identity},'true',0) ON CONFLICT(source_app) DO NOTHING; END"
        )
    for action, condition in [
        ("INSERT", "NEW.source_type='report' OR NEW.readable_until IS NOT NULL"),
        ("UPDATE", "NEW.state!=OLD.state OR NEW.readable_until IS NOT OLD.readable_until"),
    ]:
        statements.append(
            f"CREATE TRIGGER IF NOT EXISTS notes_dirty_source_{action} AFTER {action} ON kb_sources WHEN {condition} BEGIN "
            "INSERT INTO note_sync_cursors VALUES('@notes-v1:dirty-source:' || NEW.source_key,'true',0) ON CONFLICT(source_app) DO NOTHING; END"
        )
    statements.append(
        "CREATE TRIGGER IF NOT EXISTS notes_dirty_provenance AFTER INSERT ON agent_source_refs WHEN NEW.target_type='source' BEGIN "
        "INSERT INTO note_sync_cursors VALUES('@notes-v1:dirty-source:' || NEW.target_id,'true',0) ON CONFLICT(source_app) DO NOTHING; END"
    )
    for statement in statements:
        db.execute(statement)
    db.execute(
        "INSERT OR IGNORE INTO note_sync_cursors SELECT '@notes-v1:dirty-note:' || note_id,'true',0 FROM highlight_notes WHERE deleted_at IS NULL"
    )
    db.execute("INSERT INTO note_sync_cursors VALUES(?, 'true', 0)", (migration,))


def install_expiry_tracking(db):
    """A durable due queue avoids rescanning completed expiries or using clock watermarks.

    Removing a completed entry is monotonic even if a test or system clock moves
    backward. A later source/cutoff change schedules its own new deadline.
    """
    if db.execute(
        "SELECT 1 FROM note_sync_cursors WHERE source_app=?", (EXPIRY_MIGRATION,)
    ).fetchone():
        return
    db.execute(
        "CREATE INDEX IF NOT EXISTS notes_expiry_due ON note_sync_cursors(updated_at,source_app) "
        "WHERE source_app GLOB '@notes-v1:due-*'"
    )
    db.execute("CREATE INDEX IF NOT EXISTS notes_sources_study ON kb_sources(study_id,source_type)")
    for action in ("INSERT", "UPDATE", "DELETE"):
        row = "OLD" if action == "DELETE" else "NEW"
        event = "UPDATE OF source_type,readable_until,state" if action == "UPDATE" else action
        schedule = ""
        if action != "DELETE":
            schedule = (
                "INSERT INTO note_sync_cursors SELECT '@notes-v1:due-source:' || NEW.source_key,'true',"
                "COALESCE(NEW.readable_until,0) WHERE NEW.state NOT IN ('deleted','summary_only') "
                "AND (NEW.source_type='report' OR NEW.readable_until IS NOT NULL) "
                "ON CONFLICT(source_app) DO UPDATE SET updated_at=excluded.updated_at; "
            )
        db.execute(
            f"CREATE TRIGGER IF NOT EXISTS notes_expiry_source_{action} AFTER {event} ON kb_sources BEGIN "
            f"DELETE FROM note_sync_cursors WHERE source_app='@notes-v1:due-source:' || {row}.source_key; "
            f"{schedule}END"
        )
    db.execute(
        "INSERT OR IGNORE INTO note_sync_cursors SELECT '@notes-v1:due-source:' || source_key,'true',"
        "COALESCE(readable_until,0) FROM kb_sources WHERE state NOT IN ('deleted','summary_only') "
        "AND (source_type='report' OR readable_until IS NOT NULL)"
    )
    # Include legacy deleted HEADs too; their publication belongs in the repair
    # writer, so GET/list/export never need an opportunistic record write.
    db.execute(
        "INSERT OR IGNORE INTO note_sync_cursors SELECT '@notes-v1:dirty-note:' || note_id,'true',0 FROM highlight_notes"
    )
    db.execute("INSERT INTO note_sync_cursors VALUES(?, 'true', 0)", (EXPIRY_MIGRATION,))
