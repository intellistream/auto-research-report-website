"""Opt-in, local read-only evidence ranges over existing private KB identities.

Not registered in the live tool loop. Call with a server-created SkillContext and
its SkillRuntime; source_id is a kb_sources.source_key, or ``note:<note_id>``.
Cursors use a process-local signing key: restarts invalidate them, never grant
access. No content, ACL result or source snapshot is cached between calls.
"""

import base64
import hashlib
import hmac
import json
import secrets
import sqlite3

from ..agent_storage.control_schema import _open_control
from ..agent_storage.revocation_log import recovery_ready
from ..agent_storage.user_kb_store import SourceDeletedError
from ..local_files.context_selection import (
    EvidenceRangeError,
    evidence_preview_indices,
    evidence_range_index,
    evidence_segment_indices,
    range_tools_enabled,
)
from ..local_files.full_context import MAX_CONTEXT_SEGMENTS, MAX_CONTEXT_TEXT_BYTES
from .context_work import check_cancelled
from .sse import AgentRuntimeError

_CURSOR_KEY = secrets.token_bytes(32)
_MAX_RESULT_BYTES = 29000
_MAX_ITEMS_BYTES = 22000
# Base64 is ASCII: this is both a character and UTF-8 byte limit. Keep it
# below the complete result budget and share it between producer and reader.
_MAX_CURSOR_CHARS = 4000
_MAX_QUERY_UTF8_BYTES = 2048
_MAX_QUERY_JSON_BYTES = 2050  # Includes the JSON string's two quote bytes.
_KINDS = {"local_file", "kb_document", "report", "note"}
_PARAMS = {"page", "segment_range", "line_range", "limit", "mode", "query"}


def _json(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(",", ":"))


def _encode_cursor(value):
    raw = _json(value).encode()
    # Reserve the largest source offset now, so later digit growth cannot turn
    # an accepted query into a cursor that no longer fits the same contract.
    largest = _json(dict(value, offset=MAX_CONTEXT_SEGMENTS)).encode()
    signed_bytes = 32 + max(len(raw), len(largest))
    if (4 * signed_bytes + 2) // 3 > _MAX_CURSOR_CHARS:
        raise EvidenceRangeError("cursor_too_large")
    signature = hmac.digest(_CURSOR_KEY, raw, "sha256")
    return base64.urlsafe_b64encode(signature + raw).decode().rstrip("=")


def _decode_cursor(value):
    try:
        if not isinstance(value, str) or not 1 <= len(value) <= _MAX_CURSOR_CHARS:
            raise ValueError
        raw = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
        if base64.urlsafe_b64encode(raw).decode().rstrip("=") != value:
            raise ValueError
        signature, body = raw[:32], raw[32:]
        if not hmac.compare_digest(signature, hmac.digest(_CURSOR_KEY, body, "sha256")):
            raise ValueError
        payload = json.loads(body)
        if (
            type(payload) is not dict
            or set(payload) != {"v", "binding", "params", "offset"}
            or payload["v"] != 1
            or type(payload["v"]) is not int
            or type(payload["binding"]) is not list
            or len(payload["binding"]) != 7
            or any(not isinstance(s, str) for s in payload["binding"])
            or type(payload["offset"]) is not int
            or payload["offset"] < 0
            or type(payload["params"]) is not dict
            or set(payload["params"]) != _PARAMS
        ):
            raise ValueError
        return payload
    except (ValueError, TypeError, UnicodeError):
        raise EvidenceRangeError("invalid_cursor") from None


def _error(code):
    # Do not echo client inputs, exception text, stale hashes, titles or excerpts.
    return dict(
        ok=False,
        error={"code": code},
        items=[],
        content_bytes=0,
        omitted_ranges=[],
        next_cursor=None,
        has_more=False,
    )


def _ready(service, owner):
    status = recovery_ready(
        service.kb_store.data_dir,
        owner_user_id=owner,
        revocation_dir=service.kb_store.revocation_dir,
    )
    if not status.get("ready"):
        raise EvidenceRangeError("source_unavailable")


def _scope(runtime, context, db, control, owner, project):
    service = runtime.service
    state = context.state
    check_cancelled(state)
    if (
        owner != context.owner_user_id
        or owner != state.owner_user_id
        or context.session_id != state.session_id
        or not getattr(state, "auth_session_hash", None)
        or type(getattr(state, "authz_version", None)) is not int
    ):
        raise EvidenceRangeError("scope_denied")
    service.ledger.authorize(
        owner, state.authz_version, auth_session_hash=state.auth_session_hash, db=control
    )
    session = db.execute(
        "SELECT * FROM agent_sessions WHERE session_id=?", (context.session_id,)
    ).fetchone()
    if session is None or session["deleted_at"] is not None:
        raise EvidenceRangeError("source_deleted")
    if session["archived_at"] is not None:
        raise EvidenceRangeError("source_archived")
    if (
        session["study_id"] != project
        or not control.execute(
            "SELECT 1 FROM wb_research_studies WHERE id=? AND owner_user_id=?", (project, owner)
        ).fetchone()
    ):
        raise EvidenceRangeError("scope_denied")
    if control.execute(
        "SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?", (project,)
    ).fetchone():
        raise EvidenceRangeError("source_deleted")


def _verify_refs(runtime, context, db, control, refs):
    from ..local_files.retrieval import filter_refs

    verified, archived = runtime.service.journal.verify_sources(
        context.owner_user_id,
        refs,
        excerpt=False,
        session_id=context.session_id,
        db=db,
        control=control,
    )
    filter_refs(context, db, verified)
    # This tool reads original evidence. Even retained notes/summaries do not
    # turn an expired ancestor into a route back to the original.
    if archived:
        raise EvidenceRangeError("source_archived")


def _source(runtime, context, db, control, source_id, kind, project):
    note = None
    if kind == "note":
        if not source_id.startswith("note:"):
            raise EvidenceRangeError("invalid_request")
        note = db.execute(
            "SELECT * FROM highlight_notes WHERE note_id=?", (source_id[5:],)
        ).fetchone()
        if note is None or note["deleted_at"] is not None:
            raise EvidenceRangeError("source_deleted")
        if note["source_archived"]:
            raise EvidenceRangeError("source_archived")
    key = note["source_id"] if note is not None else source_id
    source = runtime.service.kb_store._live_source(db, key)
    if source is None:
        raise EvidenceRangeError("source_unavailable")
    if source["study_id"] not in {None, project}:
        raise EvidenceRangeError("scope_denied")
    if source["state"] == "summary_only":
        raise EvidenceRangeError("source_archived")
    expected_kind = source["source_type"]
    if kind == "kb_document":
        # KB documents keep the actual source type. Do not disguise a file,
        # report, note, session, memory or public publication as a document.
        if expected_kind not in {"document", "kb_document"}:
            raise EvidenceRangeError("source_kind_mismatch")
    elif kind != "note" and expected_kind != kind:
        raise EvidenceRangeError("source_kind_mismatch")
    revision = [source["source_version"], source["updated_at"]]
    coverage = {}
    if expected_kind == "report":
        report = control.execute(
            "SELECT * FROM wb_research_reports WHERE report_id=?", (source["source_id"],)
        ).fetchone()
        if report is None or report["delete_requested_at"] is not None:
            raise EvidenceRangeError("source_deleted")
        if report["owner_user_id"] != context.owner_user_id or report["study_id"] != project:
            raise EvidenceRangeError("scope_denied")
        # journal.verify_sources above enforces ready/online/finite 30-day
        # readable_until and tombstones against this same control connection.
        revision.extend([report["report_version"], report["updated_at"]])
    if kind == "report" and any(
        c["kind"] == "section" and c["reportId"] == source["source_id"]
        for c in context.state.references
    ):
        raise EvidenceRangeError("scope_denied")
    if kind == "local_file":
        from ..local_files.policy import selected_ranges

        file = db.execute(
            "SELECT * FROM local_files_read WHERE file_id=?", (source["source_id"],)
        ).fetchone()
        if file is None or file["deleted_at"] is not None:
            raise EvidenceRangeError("source_deleted")
        if file["state"] not in {"ready", "processing"} or file["parse_version"] is None:
            raise EvidenceRangeError("source_unavailable")
        chosen = next(
            (
                c.get("parseVersion")
                for c in context.state.references
                if c.get("fileId") == file["file_id"]
            ),
            file["parse_version"],
        )
        if chosen != file["parse_version"] or file["file_id"] in getattr(
            context.state, "excluded_file_ids", ()
        ):
            raise EvidenceRangeError("source_changed")
        coverage = json.loads(file["coverage_json"])
        if (
            not isinstance(coverage, dict)
            or type(coverage.get("totalPages", 0)) is not int
            or coverage.get("totalPages", 0) < 0
        ):
            raise EvidenceRangeError("source_unavailable")
        if any(selected_ranges(context.state, file["file_id"])):
            coverage = {}
        revision.extend([file["sha256"], file["parse_version"], file["updated_at"]])
    if note is not None:
        revision.extend([note["version"], note["content_digest"], note["updated_at"]])
    _verify_refs(runtime, context, db, control, (source_id, key))
    return source, note, revision, coverage


def _segments(runtime, context, db, control, source, note, kind, project):
    if kind == "local_file":
        from ..local_files.policy import location_filter

        restriction, values = location_filter(context.state, source["source_id"])
        predicate = (
            "file_id=? AND parse_version=(SELECT parse_version FROM local_files WHERE file_id=?)"
            + restriction
        )
        params = (source["source_id"], source["source_id"], *values)
        rows = db.execute(
            "SELECT n.*,l.location_json,l.location_id,l.representation,l.ai_reviewed,l.parse_version "
            "FROM (SELECT * FROM local_file_locations_read WHERE " + predicate + ") l "
            "JOIN kb_nodes n ON n.node_id=l.node_id ORDER BY l.ordinal,l.location_id LIMIT ?",
            (*params, MAX_CONTEXT_SEGMENTS + 1),
        ).fetchall()
        count = db.execute(
            "SELECT count(*) FROM local_file_locations_read WHERE " + predicate, params
        ).fetchone()[0]
        if count != len(rows):
            raise EvidenceRangeError("source_unavailable")
    else:
        rows = db.execute(
            "SELECT * FROM kb_nodes WHERE "
            + ("note_id=?" if note is not None else "source_id=? AND note_id IS NULL")
            + " AND kind!='notes_wire_metadata' AND body!='' ORDER BY id LIMIT ?",
            (
                note["note_id"] if note is not None else source["source_key"],
                MAX_CONTEXT_SEGMENTS + 1,
            ),
        ).fetchall()
    if len(rows) > MAX_CONTEXT_SEGMENTS:
        raise EvidenceRangeError("source_too_large")
    segments, checks, size = [], [], 0
    for row in rows:
        check_cancelled(context.state)
        if (
            (note is None and row["source_id"] != source["source_key"])
            or row["study_id"] not in {None, project}
            or row["session_id"]
            not in {
                None,
                context.session_id,
            }
        ):
            raise EvidenceRangeError("scope_denied")
        runtime.authorize_node(context, db, row, control=control, source_checks=checks)
        size += len(row["body"].encode())
        if size > MAX_CONTEXT_TEXT_BYTES:
            raise EvidenceRangeError("source_too_large")
        item = dict(
            resourceId=row["node_id"], text=row["body"], retentionClass=row["retention_class"]
        )
        if kind == "local_file":
            location = json.loads(row["location_json"])
            if not isinstance(location, dict):
                raise EvidenceRangeError("source_unavailable")
            item.update(
                fileId=source["source_id"],
                parseVersion=row["parse_version"],
                locationId=row["location_id"],
                location=location,
                representation=row["representation"],
                aiReviewed=bool(row["ai_reviewed"]),
            )
        segments.append(item)
    refs = {ref for own, _ in checks for ref in own}
    _verify_refs(runtime, context, db, control, refs)
    return segments


def _params(supplied, cursor):
    params = (
        cursor["params"].copy()
        if cursor
        else dict(page=None, segment_range=None, line_range=None, limit=50, mode="read", query="")
    )
    for key, value in supplied.items():
        if value is not None:
            if key.endswith("_range") and isinstance(value, tuple):
                value = list(value)
            if cursor and value != params[key]:
                raise EvidenceRangeError("cursor_scope_mismatch")
            params[key] = value
    if (
        type(params["limit"]) is not int
        or not 1 <= params["limit"] <= 50
        or params["mode"] not in {"read", "preview", "index"}
        or not isinstance(params["query"], str)
        or len(params["query"]) > 4096
        or (
            params["mode"] != "read"
            and any(params[k] is not None for k in ("page", "segment_range", "line_range"))
        )
    ):
        raise EvidenceRangeError("invalid_request")
    try:
        if (
            len(params["query"].encode()) > _MAX_QUERY_UTF8_BYTES
            or len(_json(params["query"]).encode()) > _MAX_QUERY_JSON_BYTES
        ):
            raise EvidenceRangeError("invalid_request")
    except UnicodeError:
        raise EvidenceRangeError("invalid_request") from None
    return params


def _effective_items_budget(envelope, segments, indices):
    # _bounded can return any prefix, whose omission index can differ in size.
    # Use the actual fixed metadata and the longest possible signed cursor,
    # reserving the largest omission index among those possible responses.
    overhead = max(
        len(
            _json(
                dict(
                    envelope,
                    omitted_ranges=evidence_range_index(segments, indices[:count])[
                        "omitted_ranges"
                    ],
                )
            ).encode()
        )
        for count in range(len(indices) + 1)
    )
    if overhead > _MAX_RESULT_BYTES:
        raise EvidenceRangeError("range_result_too_large")
    return min(_MAX_ITEMS_BYTES, _MAX_RESULT_BYTES - overhead)


def _bounded(segments, indices, *, budget, preview=False):
    chosen, size = [], 0
    for i in indices:
        amount = len(_json(dict(segments[i], segment=i + 1)).encode()) + bool(chosen)
        if size + amount > budget:
            if not chosen or preview:
                raise EvidenceRangeError("segment_too_large")
            break
        chosen.append(i)
        size += amount
    return chosen


def read_evidence_range(
    runtime,
    context,
    *,
    user_id,
    project_id,
    source_id,
    source_kind,
    page=None,
    segment_range=None,
    line_range=None,
    cursor=None,
    limit=None,
    mode=None,
    query=None,
):
    """Read, preview or index; continuation inherits signed range parameters.

    ``preview`` returns head/tail/hits, then its cursor reads only omitted
    segments. ``index`` returns no text, then its cursor reads the full source.
    Errors always contain zero body bytes. Range requests return whole anchors;
    line ranges may expand and report the unchanged original location explicitly.
    """
    if not range_tools_enabled():
        return _error("disabled")
    try:
        if (
            any(
                not isinstance(s, str) or not 1 <= len(s) <= 512
                for s in (user_id, project_id, source_id)
            )
            or source_kind not in _KINDS
        ):
            raise EvidenceRangeError("invalid_request")
        saved = _decode_cursor(cursor) if cursor is not None else None
        params = _params(
            dict(
                page=page,
                segment_range=segment_range,
                line_range=line_range,
                limit=limit,
                mode=mode,
                query=query,
            ),
            saved,
        )
        if user_id != context.owner_user_id or user_id != context.state.owner_user_id:
            raise EvidenceRangeError("scope_denied")
        service = runtime.service
        _ready(service, user_id)
        # Maintenance readers are deliberately used instead of connection():
        # no creation, migrations, revocation replay, ledger or evidence writes.
        with (
            service.kb_store.existing_readonly_connection(user_id) as db,
            _open_control(service.control_store.database_path, readonly=True) as control,
        ):
            db.row_factory = control.row_factory = sqlite3.Row
            control.execute("PRAGMA query_only=ON")
            versions = [c.execute("PRAGMA data_version").fetchone()[0] for c in (db, control)]
            _scope(runtime, context, db, control, user_id, project_id)
            source, note, revision, coverage = _source(
                runtime, context, db, control, source_id, source_kind, project_id
            )
            segments = _segments(
                runtime, context, db, control, source, note, source_kind, project_id
            )
            source_hash = hashlib.sha256(_json(segments).encode()).hexdigest()
            revision.append(getattr(context.state, "turn_id", None))
            revision = hashlib.sha256(_json(revision).encode()).hexdigest()
            binding = [
                user_id,
                project_id,
                source_id,
                source_kind,
                context.session_id,
                source_hash,
                revision,
            ]
            if saved and saved["binding"] != binding:
                code = (
                    "source_changed"
                    if saved["binding"][:5] == binding[:5]
                    else "cursor_scope_mismatch"
                )
                raise EvidenceRangeError(code)
            indices = evidence_segment_indices(
                segments, **{k: params[k] for k in ("page", "segment_range", "line_range")}
            )
            preview_indices = []
            if params["mode"] == "preview":
                preview_indices = evidence_preview_indices(
                    segments, params["query"], context.state, limit=params["limit"]
                )
                excluded = set(preview_indices)
                indices = [i for i in indices if i not in excluded]
            envelope = dict(
                ok=True,
                source_id=source_id,
                source_kind=source_kind,
                source_hash=source_hash,
                resource_revision=revision,
                page=params["page"],
                range={k: params[k] for k in ("segment_range", "line_range")},
                items=[],
                next_cursor=(
                    _encode_cursor(
                        dict(v=1, binding=binding, params=params, offset=MAX_CONTEXT_SEGMENTS)
                    )
                    if indices
                    else None
                ),
                has_more=False,  # "false" is longer than "true" in serialized JSON.
                content_bytes=MAX_CONTEXT_TEXT_BYTES,
                **evidence_range_index(segments),
            )
            envelope["total_pages"] = max(envelope["total_pages"], coverage.get("totalPages", 0))
            if preview_indices:
                _bounded(
                    segments,
                    preview_indices,
                    preview=True,
                    budget=_effective_items_budget(envelope, segments, preview_indices),
                )
            offset = saved["offset"] if saved else 0
            if saved and not 0 <= offset < len(indices):
                raise EvidenceRangeError("invalid_cursor")
            if not saved and params["mode"] in {"preview", "index"}:
                selected = preview_indices
                consumed = 0
            else:
                candidates = indices[offset : offset + params["limit"]]
                selected = _bounded(
                    segments,
                    candidates,
                    budget=_effective_items_budget(envelope, segments, candidates),
                )
                consumed = len(selected)
            end = offset + consumed
            next_cursor = (
                _encode_cursor(dict(v=1, binding=binding, params=params, offset=end))
                if end < len(indices)
                else None
            )
            result = dict(
                envelope,
                items=[dict(segments[i], segment=i + 1) for i in selected],
                next_cursor=next_cursor,
                has_more=next_cursor is not None,
                content_bytes=sum(len(segments[i]["text"].encode()) for i in selected),
                omitted_ranges=evidence_range_index(segments, selected)["omitted_ranges"],
            )
            if len(_json(result).encode()) > _MAX_RESULT_BYTES:
                raise EvidenceRangeError("range_result_too_large")
            # Reauthorize at disclosure, rejecting any concurrent commit rather
            # than returning a snapshot whose authorization may have changed.
            _scope(runtime, context, db, control, user_id, project_id)
            _source(runtime, context, db, control, source_id, source_kind, project_id)
            if versions != [c.execute("PRAGMA data_version").fetchone()[0] for c in (db, control)]:
                raise EvidenceRangeError("source_changed")
            _ready(service, user_id)
            return result
    except EvidenceRangeError as error:
        return _error(error.code)
    except SourceDeletedError:
        return _error("source_deleted")
    except AgentRuntimeError:
        return _error("source_unavailable")
    except (OSError, ValueError, TypeError, KeyError, IndexError, sqlite3.Error):
        return _error("source_unavailable")
