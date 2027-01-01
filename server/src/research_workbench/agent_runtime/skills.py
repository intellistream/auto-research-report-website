"""Registered skill implementations and bounded retrieval for the two turn executors."""

from __future__ import annotations

import asyncio
import hashlib
import inspect
import json
import logging
import math
import re
import sys
import threading
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
from dataclasses import asdict
from functools import lru_cache, wraps
from time import monotonic
from uuid import uuid4

from ..agent_storage.queries import read_snapshot
from ..agent_storage.user_kb_store import _summary_chars, build_safe_fts_query
from ..feedback_lookup import (
    feedback_snapshot,
    normalize_arguments,
)
from ..feedback_store import FeedbackError
from ..public_content_search import search_publications
from ..public_content_source import SourceResolutionError
from ..request_timing import stage, stage_sample
from ..retrieval.decision_rag import (
    ConversationalNotepad,
    DecisionRAGEngine,
    NotepadPage,
    SourceAccessPolicy,
)
from ..retrieval.tree_builder import (
    KBTree,
    KBTreeNode,
    build_search_text,
    estimate_tokens,
)
from ..retrieval.tree_cache import TreeCacheCapacityError, estimate_tree_entry_bytes
from .metered_client import MeteredSystemOneClient
from .reference_contract import clean_string, public_url_or_none
from .retrieval_round import ReadFailure, current_read, read_source, retrieve
from .skill_contract import (
    PublicSearchUnavailable,
    SkillContext,
    SkillNotAllowedError,
    SkillOutput,
    SkillRegistry,
    SkillSpec,
)
from .source_graph import DEFAULT_SETTINGS, source_snapshot
from .sse import (
    AgentRuntimeError,
    fail,
    json_line,
)


class SnapshotChanged(TreeCacheCapacityError):
    """A pinned snapshot no longer matches its admission key."""


RETRIEVAL_SECONDS = 30
SOURCE_SECONDS = 10
LOG = logging.getLogger(__name__)
_public_expansions = ContextVar("public_expansions", default=())
_source_timeout = ContextVar("source_timeout", default=None)
_PUBLIC_INTEGRITY_ERRORS = ("version_mismatch", "artifact_mismatch")


def _degrade_public_scan(context, error):
    if current_read.get() is None:
        return
    if error.code in _PUBLIC_INTEGRITY_ERRORS:
        timeout = _source_timeout.get()
        # A conflict reported while joining an expired reader is still fatal.
        if timeout is not None and timeout.expired():
            return
    elif error.code != "source_unavailable":
        return
    LOG.warning("public_search_unavailable turn_id=%s reason=%s", context.turn_id, error.code)
    raise ReadFailure("unavailable") from None


async def _joined_read(function, *args, **kwargs):
    """Stop queued work and signal active readers, then join before releasing the lease.

    The deadline closes admission. A synchronous reader that ignores its
    signal can delay return, but cannot publish its late result.
    """
    from contextlib import suppress

    step = current_read.get()
    if step is not None and step.started and not step.finished:
        function = step.dispatch(function)
    task = asyncio.create_task(asyncio.to_thread(function, *args, **kwargs))
    try:
        # wait() leaves the child alive on caller cancellation without creating
        # a shield future that can log an unobserved late exception on 3.14.
        await asyncio.wait((task,))
        return task.result()
    except asyncio.CancelledError:
        if step is not None:
            step.stop()
        if (stop := kwargs.get("cancelled")) is not None:
            stop.set()
        while not task.done():
            with suppress(asyncio.CancelledError):
                await asyncio.wait((task,))
        # Only our source deadline may yield to a late integrity failure.
        # External cancellation (including one during join) always wins.
        error = None if task.cancelled() else task.exception()
        timeout = _source_timeout.get()
        if (
            timeout is not None
            and timeout.expired()
            and asyncio.current_task().cancelling() == 1
            and error is not None
            and not isinstance(error, TimeoutError)
        ):
            raise error
        raise


def _has_private_files(context):
    from ..local_files.policy import LIVE_FILES, visible_scope

    runtime = context.runtime.service
    with (
        runtime.kb_store.connection(context.owner_user_id) as db,
        runtime.control_store.connection() as control,
    ):
        scope = visible_scope(db, context.session_id, control=control, owner=context.owner_user_id)
        if scope is None:
            return False
        excluded = set(getattr(context.state, "excluded_file_ids", ()))
        return any(
            row[0] not in excluded
            for row in db.execute(
                "SELECT f.file_id FROM local_files f WHERE f.parse_version IS NOT NULL AND "
                + LIVE_FILES,
                scope,
            )
        )


def _storage_skill(read):
    """Resolve a complete report operation against one isolated worker."""

    @wraps(read)
    async def invoke(self, context, *args, **kwargs):
        await context.checkpoint()
        return await context.run_sync(
            lambda ctx: read(ctx.runtime, ctx, *args, **kwargs), content=False
        )

    return invoke


class SkillRuntime:
    def __init__(self, service, registry=None):
        self.service = service
        self.registry = registry or SkillRegistry(
            [
                SkillSpec("kb_decision_search", self.kb_decision_search, frozenset({"query"})),
                SkillSpec("auto_retrieval", self.auto_retrieval, frozenset({"query", "automatic"})),
                SkillSpec(
                    "report_section_reader",
                    self.report_section_reader,
                    frozenset(
                        {
                            "resourceId",
                            "sectionId",
                            "jsonPointer",
                            "reportVersion",
                            "offset",
                            "limit",
                        }
                    ),
                ),
                SkillSpec(
                    "decompose_report",
                    self.decompose_report,
                    frozenset(
                        {
                            "reportId",
                            "resourceId",
                            "reportVersion",
                            "jsonPointer",
                            "offset",
                            "limit",
                        }
                    ),
                ),
                SkillSpec(
                    "compare_reports",
                    self.compare_reports,
                    frozenset({"reportIds", "resourceIds", "focus", "offset", "limit"}),
                ),
                SkillSpec(
                    "note_lookup",
                    self.note_lookup,
                    frozenset({"query", "noteId", "offset", "limit"}),
                ),
                SkillSpec("public_daily_search", self.public_daily_search, frozenset({"query"})),
                SkillSpec(
                    "feedback_lookup",
                    self.feedback_lookup,
                    frozenset(
                        {"query", "offset", "limit", "state", "rating", "status", "feedbackId"}
                    ),
                ),
                SkillSpec(
                    "research_query",
                    self.research_query_draft,
                    frozenset({"studyId", "projectId", "query", "days"}),
                ),
            ]
        )

    def metered_client(self, context):
        if getattr(context.state, "retrieval_model_blocked", False):
            return None
        client = self.service.systemone_client
        return MeteredSystemOneClient(context, client) if client is not None else None

    async def call(self, state, name, arguments):
        spec = self.registry.resolve(name, arguments)
        name = spec.name
        await self.service.wait_connected(state)
        context = SkillContext(self, state, str(uuid4()))
        owner = state.owner_user_id
        draft = name == "research_query"

        def start(context):
            service, state = context.runtime.service, context.state
            service.check_side_effects(state)
            if draft:
                return
            with service.kb_store.transaction(owner) as db:
                service.check_side_effects(state)
                db.execute(
                    "INSERT INTO agent_tool_calls(call_id,turn_id,tool_name,input_json,created_at) VALUES(?,?,?,?,?)",
                    (
                        context.call_id,
                        state.turn_id,
                        name,
                        json_line(arguments),
                        service.clock(),
                    ),
                )

        step = current_read.get()
        if step is not None and not step.can_start():
            output = SkillOutput(step.failure("skipped"))
            step.persisted(output.data)
            return output
        with stage("tool_tx_ms"):
            await context.journal_write(start)
        if not draft:
            await self.service.emit(
                state, "tool.called", dict(callId=context.call_id, tool=name, status="started")
            )
        try:
            if step is None:
                output = spec.handler(context, **arguments)
                if inspect.isawaitable(output):
                    output = await output
            else:
                # The child still gets a durable tool.result when its reader
                # finishes with a recoverable status. Never downgrade a failed
                # admission, provenance check, transaction or event write.
                step.prepared()
                try:
                    output = await step.run(spec.handler, context, arguments)
                except ReadFailure as exc:
                    output = SkillOutput(step.failure(exc.status))
            if not isinstance(output, SkillOutput):
                raise fail("tool_failed")
        except (AgentRuntimeError, asyncio.CancelledError):
            raise
        except Exception:
            raise fail("tool_failed") from None
        from ..local_files.retrieval import enrich_output

        output = await context.run_sync(
            lambda context: enrich_output(context.runtime, context, output)
        )
        await context.checkpoint()
        # Only publish locations that survived authorization and the result byte cap.
        # Worker snapshots do not share mutable evidence with concurrent readers.
        for hit in output.data.get("hits", []):
            if hit.get("fileId") and hit.get("locationId") and hit.get("resourceId"):
                state.local_file_evidence = getattr(state, "local_file_evidence", set()) | {
                    hit["resourceId"]
                }
        if len(json_line(output.data).encode()) > 32_000:
            raise fail("tool_failed")

        def finish(context):
            service, state = context.runtime.service, context.state
            with service.kb_store.transaction(owner) as db:
                service.check_side_effects(state)
                refs, archived = service.journal.persist_refs(
                    owner,
                    db,
                    output.source_refs,
                    "tool",
                    context.call_id,
                    session_id=state.session_id,
                    retained_source_ids=output.retained_source_ids,
                )
                if not draft:
                    db.execute(
                        "UPDATE agent_tool_calls SET output_json=?,source_refs_json=? WHERE call_id=?",
                        (json_line(output.data), json_line(sorted(refs)), context.call_id),
                    )
                    # Persist the original roots and their retention class atomically
                    # with the tool receipt. SSE replay metadata alone can expire.
                    provenance = service.journal.metadata(db, state.turn_id).get(
                        "toolProvenance", {}
                    )
                    roots = set(output.source_refs)
                    retained = roots & set(output.retained_source_ids)
                    provenance[context.call_id] = dict(
                        version=1,
                        sources=sorted(roots),
                        retained=sorted(retained),
                        excerpts=sorted(roots - retained),
                    )
                    service.journal.update_metadata(owner, state.turn_id, toolProvenance=provenance)
            return refs, archived

        with stage("tool_tx_ms"):
            refs, archived = await context.journal_write(finish)
        self.service.track_sources(state, refs, output.retained_source_ids)
        project_required = draft and output.data.get("status") == "project_required"
        if project_required:
            await self.service.emit(
                state, "tool.called", dict(callId=context.call_id, tool=name, status="started")
            )
        elif draft:
            await self.service.emit(
                state,
                "tool.called",
                dict(
                    callId=context.call_id,
                    tool=name,
                    status="pending_confirmation",
                    **{
                        key: output.data[key]
                        for key in (
                            "confirmationHash",
                            "argumentsDigest",
                            "projectId",
                            "query",
                            "days",
                            "confirmationExpiresAt",
                        )
                    },
                ),
            )
        await self.service.emit(
            state,
            "tool.result",
            dict(
                callId=context.call_id,
                status="pending_confirmation" if draft and not project_required else "completed",
                result=output.data,
                sourceArchived=archived or output.source_archived,
            ),
            source_ids=refs,
            retained_source_ids=output.retained_source_ids,
        )
        if step is not None:
            step.persisted(output.data)
        return output

    def settings(self, context):
        session = self.service.live_session(context.owner_user_id, context.session_id)
        study = session["study_id"]
        if study:
            return self.service.project_settings(context.owner_user_id, study)
        return DEFAULT_SETTINGS.copy()

    @contextmanager
    def _node_reader(self, context, db):
        """Coalesce identical source checks only within one live tree pass.

        Neighbouring leaves normally have the same lineage. Keep just the
        previous proof, never a permission cache attached to a tree or user.
        Membership, versions and individual node denials still apply per row.
        """
        with (
            self.service.control_store.connection() as control,
            read_snapshot(control),
            source_snapshot(db, self.service.journal) as graph,
        ):

            @lru_cache(maxsize=1)
            def resolve(keys, excerpt):
                refs, archived = self.service.journal.verify_sources(
                    context.owner_user_id,
                    keys,
                    excerpt=excerpt,
                    session_id=context.session_id,
                    db=db,
                    control=control,
                    graph=graph,
                )
                return tuple(sorted(refs)), archived

            try:
                yield lambda row: self.authorize_node(context, db, row, resolve=resolve)
            finally:
                resolve.cache_clear()

    def authorize_node(
        self, context, db, row, *, control=None, source_checks=None, resolve=None, file_search=False
    ):
        """One policy for every reader and citation, including linked identities."""
        if db.execute(
            "SELECT 1 FROM kb_tombstones WHERE source_id IN (?,?) AND permanently_blocked=1",
            (row["node_id"], "node:" + row["node_id"]),
        ).fetchone():
            raise fail("stream_resume_unavailable")
        refs = {row["source_id"]} | {
            r[0]
            for r in db.execute(
                "SELECT source_id FROM agent_source_refs WHERE target_type='node' AND target_id=?",
                (row["node_id"],),
            )
        }
        for kind, kinds in (
            ("memory", {"memory"}),
            ("note", {"note", "highlight", "highlight_note"}),
        ):
            identity = row[f"{kind}_id"]
            if not identity and row["node_id"].startswith(kind + ":"):
                identity = row["node_id"].split(":")[1]
            if row["kind"] in kinds and not identity:
                raise fail("stream_resume_unavailable")
            if identity:
                refs.add(f"{kind}:{identity}")
        excluded = getattr(context.state, "retrieval_excluded", ())
        # Nodes may be narrower than their source. For committed memories
        # session_id records origin; their current scope is verified below.
        if hasattr(context.state, "retrieval_excluded") and not row["memory_id"]:
            if row["session_id"] not in (None, context.session_id) or (
                row["study_id"] is not None
                and row["study_id"]
                != self.service.kb_store._session(db, context.session_id, writable=False)[
                    "study_id"
                ]
            ):
                raise fail("stream_resume_unavailable")
        if "note_lookup" in excluded and any(key.startswith("note:") for key in refs):
            raise fail("stream_resume_unavailable")
        if (
            "public_daily_search" in excluded
            and db.execute(
                "SELECT 1 FROM kb_sources WHERE source_key=? AND source_type IN ('public_daily','public_selection')",
                (row["source_id"],),
            ).fetchone()
        ):
            raise fail("stream_resume_unavailable")
        retention = row["retention_class"]
        if retention not in {"source_excerpt", "user_summary", "user_note", "metadata"}:
            raise fail("stream_resume_unavailable")
        if retention == "user_summary" and len(row["body"]) + len(row["title"]) > 1200:
            raise fail("stream_resume_unavailable")
        if retention == "metadata" and row["body"]:
            raise fail("stream_resume_unavailable")
        if resolve is not None:
            refs, archived = resolve(frozenset(refs), retention == "source_excerpt")
        elif source_checks is None:
            refs, archived = self.service.journal.verify_sources(
                context.owner_user_id,
                refs,
                excerpt=retention == "source_excerpt",
                session_id=context.session_id,
                db=db,
                control=control,
            )
        else:
            source_checks.append((set(refs), retention == "source_excerpt"))
            archived = False
        from ..local_files.retrieval import filter_refs

        location = db.execute(
            "SELECT l.file_id,l.parse_version,l.location_id,l.page_number,f.parse_version AS current_version FROM local_file_locations l JOIN local_files f ON f.file_id=l.file_id WHERE l.node_id=?",
            (row["node_id"],),
        ).fetchone()
        if location:
            chosen = next(
                (
                    c.get("parseVersion")
                    for c in context.state.references
                    if c.get("kind") == "local_file" and c["fileId"] == location["file_id"]
                ),
                location["current_version"],
            )
            from ..local_files.policy import selected_ranges

            # Only a real leaf on the authorized file's current revision can
            # contribute a search hit outside a user's direct selection.
            locations, pages = selected_ranges(
                context.state,
                location["file_id"],
                for_search=(
                    file_search
                    and row["source_id"] == "local_file:" + location["file_id"]
                    and location["parse_version"] == location["current_version"]
                ),
            )
            if (locations or pages) and (
                location["location_id"] not in locations and location["page_number"] not in pages
            ):
                raise fail("stream_resume_unavailable")
            if location["parse_version"] != chosen:
                raise fail("stream_resume_unavailable")
        elif any(c.get("page") or c.get("locationId") for c in context.state.references):
            from ..local_files.retrieval import verify_derived_range

            verify_derived_range(context, db, row, refs)
        filter_refs(context, db, refs)
        if set(refs) & getattr(context.state, "memory_replacements", set()):
            raise fail("stream_resume_unavailable")
        if retention == "user_summary":
            for ref in refs:
                source = db.execute(
                    "SELECT source_type FROM kb_sources WHERE source_key=?", (ref,)
                ).fetchone()
                if source and source[0] == "report" and _summary_chars(db, ref) > 1200:
                    raise fail("stream_resume_unavailable")
        return refs if resolve is not None else tuple(sorted(refs)), archived

    @staticmethod
    def bounded_items(key, items, *, offset=0, limit=50, **extra):
        """Bound the encoded JSON envelope, including escaping and pagination."""
        total, accepted = len(items), []

        def result():
            end = offset + len(accepted)
            return dict(
                **extra,
                **{key: accepted},
                truncated=end < total,
                returnedSections=len(accepted),
                totalSections=total,
                nextOffset=end if end < total else None,
                omittedSections=max(0, total - end),
            )

        for item in items[offset : offset + limit]:
            accepted.append(dict(item))
            if len(json_line(result()).encode()) > 31_000:
                accepted.pop()
                # A single enormous valid section must still make progress.
                if not accepted:
                    clipped = dict(item)
                    text_keys = [
                        k
                        for k in ("text", "excerpt", "note_markdown", "highlight_text")
                        if k in clipped
                    ]
                    originals = {k: clipped[k] for k in text_keys}
                    low, high = 0, max((len(v) for v in originals.values()), default=0)
                    accepted.append(clipped)
                    clipped["textTruncated"] = True
                    while low < high:
                        mid = (low + high + 1) // 2
                        clipped.update({k: v[:mid] for k, v in originals.items()})
                        if len(json_line(result()).encode()) <= 31_000:
                            low = mid
                        else:
                            high = mid - 1
                    clipped.update({k: v[:low] for k, v in originals.items()})
                    if len(json_line(result()).encode()) > 31_000:
                        accepted.clear()
                break
        value = result()
        value["truncated"] |= any(item.get("textTruncated", False) for item in accepted)
        return value

    @staticmethod
    def _tree_bytes(db):
        # SQL returns only scalar sizes. No node bodies cross into Python before
        # this exact snapshot's construction budget has been reserved.
        total = 256 * 1024
        for table in (
            "kb_sources",
            "kb_nodes",
            "kb_tombstones",
            "agent_source_refs",
            "agent_memories",
            "highlight_notes",
        ):
            columns = [row[1] for row in db.execute(f"PRAGMA table_info({table})")]
            sizes = "+".join(f'COALESCE(length(CAST("{column}" AS BLOB)),0)' for column in columns)
            count, size = db.execute(
                f"SELECT COUNT(*),COALESCE(SUM({sizes}),0) FROM {table}"
            ).fetchone()
            total += count * 16384 + 64 * size
        count, titles = db.execute(
            "SELECT COUNT(*),COALESCE(SUM(length(CAST(title AS BLOB))),0) FROM kb_nodes"
        ).fetchone()
        return total + 8 * count * titles

    def _tree(self, context, *, db=None, reserved_bytes=None):
        if db is None:
            # Keep direct internal callers on the same bounded snapshot path.
            with self.service.kb_store.connection(context.owner_user_id) as connection:
                connection.execute("BEGIN DEFERRED")
                try:
                    bound = self._tree_bytes(connection)
                    with self.service.tree_cache.reserve(bound):
                        return self._tree(context, db=connection, reserved_bytes=bound)
                finally:
                    connection.rollback()
        if not db.in_transaction or not 0 < reserved_bytes <= self.service.tree_cache.max_bytes:
            raise TreeCacheCapacityError()
        used = 1024
        nodes, eligible, authorized_rows, paths = [], [], {}, {}

        def charge(amount):
            nonlocal used
            used += amount
            if used > reserved_bytes:
                # Drop retained partial work before the cache releases its charge.
                nodes.clear()
                eligible.clear()
                authorized_rows.clear()
                paths.clear()
                raise TreeCacheCapacityError()

        def rows(query, parameters=()):
            cursor = db.execute(query, parameters)
            try:
                for row in cursor:
                    # Charge row scratch plus conversion/tokenization overhead
                    # before retaining it or constructing any nodes from it.
                    charge(4096 + 8 * sum(sys.getsizeof(value) for value in row))
                    yield row
            finally:
                cursor.close()

        owner = context.owner_user_id
        root = KBTreeNode(
            "root",
            None,
            0,
            "space",
            owner,
            "1",
            "root",
            "",
            None,
            "space",
            "metadata",
            "",
            "",
            "",
            "",
            (),
            "",
            0,
        )
        nodes, authorized = [root], set()
        with self._node_reader(context, db) as authorize:
            for source in rows("""SELECT s.* FROM kb_sources s WHERE EXISTS(
                SELECT 1 FROM kb_nodes WHERE source_id=s.source_key) ORDER BY s.source_key"""):
                key = source["source_key"]
                eligible, authorized_rows = [], {}
                for row in rows("SELECT * FROM kb_nodes WHERE source_id=? ORDER BY id", (key,)):
                    try:
                        refs, archived = authorize(row)
                    except AgentRuntimeError:
                        continue
                    authorized_rows[row["id"]] = row
                    if row["body"]:
                        eligible.append((row, refs, archived))
                if not eligible:
                    continue
                authorized.add(key)
                paths = {}
                for row, _, _ in eligible:
                    titles, ancestor, seen = [], row, set()
                    while ancestor is not None and ancestor["id"] not in seen:
                        seen.add(ancestor["id"])
                        if ancestor["level"] > 0 and ancestor["title"]:
                            titles.append(ancestor["title"])
                        ancestor = authorized_rows.get(ancestor["parent_id"])
                    path = " > ".join(reversed(titles)) or key
                    charge(sys.getsizeof(path))
                    paths[row["node_id"]] = path

                def node(
                    identity,
                    parent,
                    level,
                    body,
                    title="",
                    refs=(),
                    retention="metadata",
                    archived=False,
                ):
                    result = KBTreeNode(
                        identity,
                        parent,
                        level,
                        source["source_type"],
                        source["source_id"],
                        source["source_version"],
                        key,
                        "",
                        source["study_id"],
                        "chunk",
                        retention,
                        title,
                        title,
                        body,
                        build_search_text(title + " " + body),
                        tuple(refs),
                        "",
                        estimate_tokens(body),
                        metadata={
                            "sourceArchived": archived,
                            "sourcePath": paths.get(identity, key),
                            **(
                                {"reportId": source["source_id"]}
                                if source["source_type"] == "report"
                                else {}
                            ),
                        },
                    )

                    charge(estimate_tree_entry_bytes(result, include_fts_estimate=False))
                    return result

                route, page = f"route:{key}", f"page:{key}"
                # Routing labels contain no report text; evidence lives only on authorized leaves.
                nodes.extend([node(route, "root", 1, ""), node(page, route, 2, "")])
                nodes.extend(
                    node(
                        row["node_id"],
                        page,
                        3,
                        row["body"],
                        row["title"],
                        refs,
                        row["retention_class"],
                        archived,
                    )
                    for row, refs, archived in eligible
                )
        return KBTree("root", tuple(nodes)), SourceAccessPolicy(
            authorized_source_keys=frozenset(authorized), clock=self.service.clock
        )

    @contextmanager
    def _tree_snapshot(self, context, *, reserved=None):
        from contextlib import nullcontext

        cache = self.service.tree_cache
        with self.service.kb_store.connection(context.owner_user_id) as db:
            started = monotonic()
            version = db.execute("PRAGMA data_version").fetchone()[0]
            db.execute("BEGIN DEFERRED")
            try:
                builder_bytes = self._tree_bytes(db)
                # Fingerprinting is also a streamed, budgeted read. Its
                # scratch is dropped before cache lookup/build admission.
                if reserved is not None and builder_bytes > reserved:
                    raise TreeCacheCapacityError()
                with cache.reserve(builder_bytes) if reserved is None else nullcontext():
                    generation = db.execute("SELECT kb_generation FROM agent_kb_meta").fetchone()[0]
                    digest = hashlib.sha256()
                    for table in (
                        "kb_sources",
                        "kb_nodes",
                        "kb_tombstones",
                        "agent_source_refs",
                        "agent_memories",
                        "highlight_notes",
                    ):
                        where = (
                            " WHERE target_type IN ('source','node','memory','note')"
                            if table == "agent_source_refs"
                            else ""
                        )
                        for row in db.execute(f"SELECT * FROM {table}{where} ORDER BY rowid"):
                            digest.update(repr(tuple(row)).encode())
                    session = self.service.live_session(context.owner_user_id, context.session_id)
                    digest.update(
                        json_line(
                            (
                                context.session_id,
                                sorted(getattr(context.state, "excluded_file_ids", ())),
                                getattr(context.state, "retrieval_excluded", None),
                                [
                                    (c.get("fileId"), c.get("parseVersion"))
                                    for c in context.state.references
                                    if c.get("kind") == "local_file"
                                ],
                                session["study_id"],
                                self.settings(context),
                                sorted(getattr(context.state, "memory_replacements", set())),
                            )
                        ).encode()
                    )
                    for row in db.execute(
                        "SELECT readable_until FROM kb_sources WHERE readable_until IS NOT NULL"
                    ):
                        digest.update(
                            str(
                                type(row[0]) not in (int, float) or self.service.clock() >= row[0]
                            ).encode()
                        )
                    with self.service.control_store.connection() as control_db:
                        for table in ("wb_research_reports", "wb_research_tombstones"):
                            for row in control_db.execute(
                                f"SELECT * FROM {table} WHERE owner_user_id=? ORDER BY rowid",
                                (context.owner_user_id,),
                            ):
                                digest.update(repr(tuple(row)).encode())
                                if "user_readable_until" in row.keys():
                                    cutoff = row["user_readable_until"]
                                    digest.update(
                                        str(
                                            type(cutoff) not in (int, float)
                                            or self.service.clock() >= cutoff
                                        ).encode()
                                    )
                    row = session = None
                stage_sample("tree_snapshot_ms", started)
                started = None
                yield db, generation, digest.hexdigest(), builder_bytes
            finally:
                if started is not None:
                    stage_sample("tree_snapshot_ms", started)
                db.rollback()
            # A concurrent commit cannot expand the pinned snapshot. Use
            # fresh bounded owner FTS if it changed while we built the tree.
            if db.execute("PRAGMA data_version").fetchone()[0] != version:
                raise SnapshotChanged()

    @contextmanager
    def _tree_lease(self, context):
        with ExitStack() as lease:
            with self._tree_snapshot(context) as (db, generation, fingerprint, builder_bytes):
                entry = lease.enter_context(
                    self.service.tree_cache.acquire(
                        context.owner_user_id,
                        generation,
                        fingerprint,
                        lambda: self._tree(context, db=db, reserved_bytes=builder_bytes)[0],
                        builder_bytes=builder_bytes,
                        wait=False,
                    )
                )
            yield entry

    async def _interactive_search(self, context, query):
        from ..retrieval.interactive_cache import InteractiveTreeKey, StaleTreeError

        def identify():
            with self._tree_snapshot(context) as (_, generation, digest, size):
                return InteractiveTreeKey(
                    context.owner_user_id, context.session_id, None, generation, digest, digest
                ), size

        key, size = await _joined_read(identify)

        def build():
            with self._tree_snapshot(context, reserved=size) as (db, generation, digest, _):
                if (generation, digest) != (key.generation, key.source_version):
                    raise SnapshotChanged()
                return self._tree(context, db=db, reserved_bytes=size)[0]

        try:
            async with self.service.interactive.cache.acquire(
                key, build, builder_bytes=size
            ) as entry:
                policy = await _joined_read(self._authorize_tree, context, entry)
                return await self._search_tree(context, query, entry.tree, policy, entry.index)
        except StaleTreeError:
            raise fail("not_found") from None

    async def kb_decision_search(self, context, query):
        if not isinstance(query, str) or not query.strip():
            raise fail("invalid_request")
        settings = await context.run_sync(
            lambda context: context.runtime.settings(context), content=False
        )
        step = current_read.get()
        if step is not None:
            if step.catalog:
                step.scanning()
                from .turn_loop import _project_catalog

                return await context.run_sync(lambda ctx: _project_catalog(ctx, query))
            if step.phase == "assist" and not any(
                settings[key] for key in ("use_reports", "use_notes", "use_global_memory")
            ):
                raise SkillNotAllowedError()
            if (
                step.phase == "assist"
                or not hasattr(context.state, "material_scope")
                and any(
                    chip["kind"] in {"report", "section", "local_file"}
                    for chip in context.state.references
                )
            ):
                step.scanning()
                return await self._private_decision_search(context, query)
            return await self._search_owner_fts(context, query)
        if (
            not settings["use_public_daily"]
            or self.service.public_daily_provider is None
            or context.state.references
        ):
            return await self._private_decision_search(context, query)
        public = await self.public_daily_search(context, query, catalog_only=True)
        exclusive = not any(
            settings[key] for key in ("use_reports", "use_notes", "use_global_memory")
        ) or (
            "日报" in query
            and not any(
                word in query for word in ("项目", "归档", "摘要", "笔记", "记忆", "混合", "同时")
            )
        )
        if exclusive and not await context.run_sync(_has_private_files, content=False):
            return public
        private = await self._private_decision_search(context, query)
        facts = [
            hit
            for hit in private.data.get("hits", [])
            if hit.get("sourceType") not in {"session", "history", "public_daily"}
        ]
        candidates = public.data["hits"][:5] + facts[:5] if public.data.get("hits") else facts
        data = self.bounded_items(
            "hits",
            candidates,
            mode="published_and_private",
            coverage=public.data.get("coverage"),
        )
        return self._selected_search_output(
            SkillOutput(
                data,
                citations=public.citations + private.citations,
                hit_sources={**public.hit_sources, **private.hit_sources},
            ),
            data,
        )

    @staticmethod
    def _selected_search_output(output, data):
        refs, excerpts, selected = set(), set(), {}
        for hit in data["hits"]:
            # Generated from authorized nodes, never from client input.
            own, retained = output.hit_sources[hit["resourceId"]]
            refs.update(own)
            excerpts.update(set(own) - set(retained))
            selected[hit["resourceId"]] = (own, retained)
        urls = {hit.get("url") for hit in data["hits"]} - {None}
        citations = tuple(
            c for c in output.citations if c.get("resourceId") in selected or c.get("url") in urls
        )
        return SkillOutput(
            data,
            tuple(sorted(refs)),
            citations,
            any(hit.get("sourceArchived") for hit in data["hits"]),
            tuple(sorted(refs - excerpts)),
            selected,
        )

    def _selected_decision_evidence(self, context, query, *, mandatory=False):
        reports = [
            chip
            for chip in context.state.references
            if chip["kind"] in {"report", "section"}
            # An exact selection is already present in selectedContent.
            and not (
                "anchor" in chip
                and (mandatory or getattr(context.state, "full_file_context", None))
            )
        ]
        local_files = [chip for chip in context.state.references if chip["kind"] == "local_file"]
        if reports or local_files or mandatory:
            from ..local_files.retrieval import selected_hits

            hits, refs, lineage = selected_hits(self, context, query)
            seen = {item["resourceId"] for item in hits}
            for chip in reports:
                resolved = self._reference_report(context, chip)
                sections, own_refs = self._report_sections(context, resolved, selected=True)
                refs.update(own_refs)
                for item in sections:
                    if not item["excerpt"] or item["nodeId"] in seen:
                        continue
                    seen.add(item["nodeId"])
                    lineage[item["nodeId"]] = (tuple(sorted(own_refs)), ())
                    hits.append(
                        dict(
                            resourceId=item["nodeId"],
                            text=item["excerpt"],
                            sourceId=resolved["source"]["source_key"],
                            sourceArchived=False,
                            score=None,
                            scoreKind="retrieval_relevance",
                            modelId=None,
                            sourcePath=item["jsonPointer"],
                            title=item["title"],
                            level=item["level"],
                            reportId=item["reportId"],
                            jsonPointer=item["jsonPointer"],
                        )
                    )
            if (mandatory or local_files) and any(
                chip["kind"] != "local_file" for chip in context.state.references
            ):
                # Give each explicitly selected source a first evidence slot before
                # filling the remaining budget with neighboring chunks.
                groups = {}
                for hit in hits:
                    if len(hit.get("text", "")) > 2500:
                        hit = dict(hit, text=hit["text"][:2500], textTruncated=True)
                    groups.setdefault(hit.get("sourceId", hit["resourceId"]), []).append(hit)
                hits = []
                while any(groups.values()):
                    for group in groups.values():
                        if group:
                            hits.append(group.pop(0))
            data = self.bounded_items("hits", hits, mode="reference")
            return SkillOutput(
                data,
                tuple(sorted(refs)),
                tuple(dict(resourceId=item["resourceId"]) for item in data["hits"]),
                hit_sources=lineage,
            )

    async def _private_decision_search(self, context, query):
        if not isinstance(query, str) or not query.strip():
            raise fail("invalid_request")
        await context.checkpoint()
        # On a classified turn explicit material is already in the required
        # context. Search other eligible records without widening the selection
        # or sending a tree containing the rest of the chosen document.
        if getattr(context.state, "answer_policy", None) and context.state.references:
            return await self._search_owner_fts(context, query)
        if any(
            chip["kind"] in {"report", "section", "local_file"} for chip in context.state.references
        ):
            from .context_work import context_work

            return await context_work(
                self.service,
                context.state,
                lambda worker, snapshot: worker.skills._selected_decision_evidence(
                    SkillContext(worker.skills, snapshot), query
                ),
            )
        try:
            if hasattr(self.service, "interactive"):
                return await self._interactive_search(context, query)
            lease = self._tree_lease(context)
            acquired = []

            def acquire():
                acquired.append(lease.__enter__())

            try:
                # Keep proof of acquisition even if cancellation arrives while
                # the worker is building; _joined_read drains it before finally.
                await _joined_read(acquire)
                entry = acquired[0]
                policy = await context.run_sync(lambda ctx: ctx.runtime._authorize_tree(ctx, entry))
                return await self._search_tree(context, query, entry.tree, policy, entry.index)
            finally:
                if acquired:
                    await _joined_read(lease.__exit__, *sys.exc_info())
        except TreeCacheCapacityError as exc:
            if current_read.get():
                if isinstance(exc, SnapshotChanged):
                    raise fail("not_found") from None
                raise ReadFailure("unavailable") from None
            reason = "snapshot_changed" if isinstance(exc, SnapshotChanged) else "capacity_or_stale"
        return await self._search_owner_fts(context, query, fallback_reason=reason)

    def _authorize_tree(self, context, entry):
        # Reauthorize actual rows on every query; cache keys are never an ACL.
        authorized = set()
        with (
            self.service.kb_store.connection(context.owner_user_id) as db,
            self._node_reader(context, db) as authorize,
        ):
            for node in entry.tree.at_level(3):
                row = db.execute(
                    "SELECT n.*,s.source_version FROM kb_nodes n JOIN kb_sources s ON s.source_key=n.source_id WHERE n.node_id=? AND n.body=? AND n.title=? AND s.source_version=?",
                    (node.node_id, node.body, node.title, node.source_version),
                ).fetchone()
                if row is None:
                    raise TreeCacheCapacityError()
                live, _ = authorize(row)
                if set(live) != set(node.source_ids):
                    raise SnapshotChanged()
                authorized.add(node.source_key)
        return SourceAccessPolicy(
            authorized_source_keys=frozenset(authorized), clock=self.service.clock
        )

    async def _search_owner_fts(self, context, query, *, fallback_reason=None):
        """Bounded lexical fallback using the owner's already maintained index.

        No tree, transient in-memory index, or new SQLite connection is created.
        Stream candidates and reauthorize before the result limit, exactly as on
        the tree path. Existing owner-store connection memory belongs to that
        store's budget, not an uncharged allocation owned by KBTreeCache.
        """
        with stage("fts_ms", fallback_reason=fallback_reason):
            result = await read_source(
                context.run_sync, lambda ctx: ctx.runtime._owner_fts(ctx, query), reader=True
            )
        await context.checkpoint()
        await context.run_sync(
            lambda ctx: ctx.runtime.service.verify_sources(ctx.state, result.source_refs)
        )
        return result

    @staticmethod
    def _overlaps_focus(state, refs):
        for chip in state.references:
            for attribute, prefix in (
                ("reportId", "report:"),
                ("noteId", "note:"),
            ):
                if chip.get(attribute) and prefix + chip[attribute] in refs:
                    return True
        return False

    @staticmethod
    def _selected_roots(context, db):
        """Bounded non-file selections already supplied, including linked excerpts.

        Files stay searchable throughout their authorized range: the prepared
        file input can be larger than the final request.
        """
        if not hasattr(context.state, "material_scope"):
            return set()
        roots = set()
        for chip in context.state.references:
            if chip["kind"] in {"report", "section"}:
                roots.update(
                    row[0]
                    for row in db.execute(
                        "SELECT source_key FROM kb_sources WHERE source_type='report' "
                        "AND (source_id=? OR source_key=?)",
                        (chip["reportId"], chip["reportId"]),
                    )
                )
        return roots

    def _owner_fts(self, context, query):
        hits, lineage = [], {}
        expression = build_safe_fts_query(query)
        scope = getattr(context.state, "material_scope", {})
        self.service.tree_cache.record_owner_disk_fallback()
        with self.service.kb_store.connection(context.owner_user_id) as db:
            selected = self._selected_roots(context, db)
            settings = {
                name: db.execute(f"PRAGMA {name}").fetchone()[0]
                for name in ("cache_size", "temp_store", "mmap_size")
            }
            cursor = None
            try:
                db.execute("PRAGMA cache_size=-128")
                db.execute("PRAGMA temp_store=FILE")
                db.execute("PRAGMA mmap_size=0")
                from ..local_files.retrieval import owner_fts_cursor

                cursor = owner_fts_cursor(db, expression, scope)
                try:
                    from .context_work import check_cancelled

                    for row in cursor or ():
                        check_cancelled(context.state)
                        try:
                            refs, archived = self.authorize_node(context, db, row, file_search=True)
                        except AgentRuntimeError:
                            continue
                        if not row["body"] or not selected.isdisjoint(refs):
                            continue
                        if scope:
                            if any(
                                row["original_source_id"]
                                in (
                                    chip.get("reportId"),
                                    chip.get("dailyReportId"),
                                    chip.get("noteId"),
                                )
                                for chip in context.state.references
                            ):
                                continue
                            if self._overlaps_focus(context.state, refs) or row["source_type"] in {
                                "session",
                                "history",
                            }:
                                continue
                            if scope["skip_history"] and row["memory_id"]:
                                continue
                            if (
                                row["source_type"] == "local_file"
                                and not db.execute(
                                    "SELECT 1 FROM local_file_locations WHERE node_id=?",
                                    (row["node_id"],),
                                ).fetchone()
                            ):
                                continue
                            if row["source_type"] in {"public_daily", "public_selection"} and any(
                                c["kind"] == "public_selection"
                                and c["dailyReportId"] in row["original_source_id"]
                                for c in context.state.references
                            ):
                                continue
                        retained = refs if row["retention_class"] != "source_excerpt" else ()
                        lineage[row["node_id"]] = (refs, retained)
                        hits.append(
                            dict(
                                resourceId=row["node_id"],
                                text=row["body"][:31000],
                                textTruncated=len(row["body"]) > 31000,
                                sourceId=row["source_id"],
                                sourceType=row["source_type"],
                                sourceArchived=archived,
                                score=None,
                                scoreKind="retrieval_relevance",
                                modelId="fts5_local",
                                sourcePath=row["title"] or row["source_id"],
                                title=row["title"],
                                level=3,
                                **(
                                    {"reportId": row["original_source_id"]}
                                    if row["source_type"] == "report"
                                    else {}
                                ),
                            )
                        )
                        if len(hits) == 20:
                            break
                finally:
                    if cursor is not None:
                        cursor.close()
            finally:
                for name, value in settings.items():
                    db.execute(f"PRAGMA {name}={int(value)}")
        data = self.bounded_items("hits", hits, mode="fts5_fallback", capacityFallback=True)
        refs, retained = set(), set()
        for hit in data["hits"]:
            own, keep = lineage[hit["resourceId"]]
            refs.update(own)
            retained.update(keep)
        self.service.track_sources(context.state, refs, retained)
        data["sourceArchived"] = any(hit["sourceArchived"] for hit in data["hits"])
        return SkillOutput(
            data,
            tuple(sorted(refs)),
            tuple(dict(resourceId=hit["resourceId"]) for hit in data["hits"]),
            data["sourceArchived"],
            tuple(sorted(retained)),
            {hit["resourceId"]: lineage[hit["resourceId"]] for hit in data["hits"]},
        )

    async def _search_tree(self, context, query, tree, policy, index):
        state = context.state
        notepad = ConversationalNotepad(clock=self.service.clock)
        session = await context.run_sync(
            lambda ctx: ctx.runtime.service.live_session(ctx.owner_user_id, ctx.session_id)
        )
        try:
            pages = json.loads(session["notepad_json"]).get("pages", [])
            notepad._pages = [NotepadPage(**page) for page in pages[: notepad.max_size]]
        except (ValueError, TypeError, KeyError):
            notepad._pages = []
        notepad.reauthorize(tree, policy)
        # Any content sent to the decision provider carries full source lineage.
        refs = {ref for node in tree.nodes if node.level for ref in node.source_ids}
        excerpts = {
            ref
            for node in tree.nodes
            if node.retention_class == "source_excerpt"
            for ref in node.source_ids
        }
        retained = refs - excerpts
        self.service.track_sources(state, refs, retained)
        await context.run_sync(lambda ctx: ctx.runtime.service.verify_sources(ctx.state, refs))
        engine = DecisionRAGEngine(
            tree,
            self.metered_client(context),
            index=index,
            policy=policy,
            notepad=notepad,
            circuit_breaker=self.service.circuit_breaker,
            **({"max_concurrency": 1} if current_read.get() else {}),
        )
        async with engine:
            result = await engine.retrieve(query, cancel_event=context.cancel_event)
        if step := current_read.get():
            step.end_read()
        if current_read.get() and result.degraded:
            from .answer_policy import check_accounting

            await context.run_sync(check_accounting, content=False)
            if result.degrade_reason in {"timeout", "transport_error", "circuit_open"}:
                raise ReadFailure(
                    "timeout" if result.degrade_reason == "timeout" else "unavailable"
                )
            raise fail("provider_unavailable")
        await context.checkpoint()
        await context.run_sync(lambda ctx: ctx.runtime.service.verify_sources(ctx.state, refs))
        notepad.reauthorize(tree, policy)
        safe_pages = [page for page in notepad.pages if page.source_key not in retained]
        await context.run_sync(
            lambda ctx: ctx.runtime.service.kb_store.update_session_notepad(
                context.owner_user_id,
                context.session_id,
                {"pages": [asdict(page) for page in safe_pages]},
                source_ids=tuple(page.source_key for page in safe_pages),
                now=self.service.clock(),
            )
        )
        hits = [self._retrieval_hit(hit, tree, result.mode) for hit in result.hits]
        data = self.bounded_items("hits", hits, mode=result.mode)
        selected = {hit["resourceId"] for hit in data["hits"]}
        hit_nodes = [hit.node for hit in result.hits if hit.node_id in selected]
        hit_refs = {ref for node in hit_nodes for ref in node.source_ids}
        hit_excerpts = {
            ref
            for node in hit_nodes
            if node.retention_class == "source_excerpt"
            for ref in node.source_ids
        }
        archived = any(node.metadata.get("sourceArchived") for node in hit_nodes)
        data["sourceArchived"] = archived
        return SkillOutput(
            data,
            tuple(sorted(hit_refs)),
            tuple(dict(resourceId=node.node_id) for node in hit_nodes),
            archived,
            tuple(sorted(hit_refs - hit_excerpts)),
            {
                node.node_id: (
                    tuple(node.source_ids),
                    tuple(node.source_ids) if node.retention_class != "source_excerpt" else (),
                )
                for node in hit_nodes
            },
        )

    @staticmethod
    def reference_arguments(tool, arguments, references):
        arguments = dict(arguments)
        reports = [chip for chip in references if chip["kind"] in {"report", "section"}]
        if tool in {"decompose_report", "report_section_reader"}:
            chip = None
            explicit_ids = [key for key in ("reportId", "resourceId") if key in arguments]
            if reports:
                if explicit_ids:
                    matched = [
                        candidate
                        for candidate in reports
                        if any(
                            isinstance(arguments[key], str)
                            and arguments[key]
                            in {
                                candidate.get("reportId"),
                                candidate.get("nodeId"),
                                candidate.get("sectionId"),
                            }
                            for key in explicit_ids
                        )
                    ]
                    if matched:
                        if len({item.get("reportVersion") for item in matched}) > 1:
                            raise fail("version_conflict")
                        chip = matched[0]
                else:
                    chip = reports[0]
            if chip is not None:
                if not explicit_ids:
                    if (
                        tool == "report_section_reader"
                        or "jsonPointer" in chip
                        or "jsonPointer" in arguments
                    ):
                        arguments["resourceId"] = chip["reportId"]
                    else:
                        arguments["resourceId"] = chip.get("nodeId", chip.get("sectionId"))
                if "reportVersion" in arguments:
                    version = arguments["reportVersion"]
                    if not isinstance(version, str) or not version.strip():
                        raise fail("invalid_request")
                    if chip.get("reportVersion") is not None and version != chip["reportVersion"]:
                        raise fail("version_conflict")
                elif "reportVersion" in chip:
                    arguments["reportVersion"] = chip["reportVersion"]
                if tool == "report_section_reader":
                    explicit_locations = {
                        key: arguments[key]
                        for key in ("jsonPointer", "sectionId")
                        if key in arguments
                    }
                    if explicit_locations:
                        locators = {
                            chip[key]
                            for key in ("jsonPointer", "sectionId", "nodeId")
                            if isinstance(chip.get(key), str)
                        }
                        if locators and any(
                            isinstance(value, str) and value not in locators
                            for value in explicit_locations.values()
                        ):
                            raise fail("invalid_request")
                    elif "jsonPointer" in chip:
                        arguments["jsonPointer"] = chip["jsonPointer"]
                    elif "sectionId" in chip:
                        arguments["sectionId"] = chip["sectionId"]
                    elif "nodeId" in chip:
                        arguments["sectionId"] = chip["nodeId"]
                elif "jsonPointer" in chip:
                    if (
                        "jsonPointer" in arguments
                        and arguments["jsonPointer"] != chip["jsonPointer"]
                    ):
                        raise fail("invalid_request")
                    if "jsonPointer" not in arguments:
                        arguments["jsonPointer"] = chip["jsonPointer"]
            return arguments
        if tool == "compare_reports" and not any(
            key in arguments for key in ("reportIds", "resourceIds")
        ):
            arguments["reportIds"] = list(dict.fromkeys(chip["reportId"] for chip in reports))
        elif tool == "note_lookup" and "noteId" not in arguments:
            notes = [chip for chip in references if chip["kind"] == "note"]
            if notes:
                arguments["noteId"] = notes[0]["noteId"]
        return arguments

    def _reference_report(self, context, chip):
        return self.service.references.report(
            context.owner_user_id,
            report_id=chip["reportId"],
            version=chip["reportVersion"],
            json_pointer=chip.get("jsonPointer"),
            node_id=chip["nodeId"]
            if "jsonPointer" not in chip and chip["kind"] == "section"
            else None,
            section_id=chip.get("sectionId"),
            context=context,
        )

    @staticmethod
    def _page_arguments(offset, limit):
        if (
            type(offset) is not int
            or not 0 <= offset <= 1_000_000
            or type(limit) is not int
            or not 1 <= limit <= 50
        ):
            raise fail("invalid_request")

    def _report_sections(self, context, resolved, *, selected=False):
        rows = resolved["nodes"]
        if selected:
            wanted = {row["id"] for row in resolved["selected"]}
            for row in rows:
                if row["parent_id"] in wanted:
                    wanted.add(row["id"])
            rows = [row for row in rows if row["id"] in wanted]
        sections, refs = [], set()
        with self.service.kb_store.connection(context.owner_user_id) as db:
            for row in rows:
                row = db.execute(
                    "SELECT * FROM kb_nodes WHERE node_id=? AND source_id=?",
                    (row["node_id"], resolved["source"]["source_key"]),
                ).fetchone()
                if row is None:
                    continue
                try:
                    own_refs, _ = self.authorize_node(context, db, row)
                except AgentRuntimeError:
                    continue
                refs.update(own_refs)
                node = resolved["metadata"].get(row["node_id"])
                sections.append(
                    dict(
                        nodeId=row["node_id"],
                        level=row["level"],
                        kind=row["kind"],
                        title=row["title"][:500],
                        jsonPointer=node.source_path if node else None,
                        excerpt=row["body"],
                        reportId=resolved["report"]["report_id"],
                    )
                )
        self.service.track_sources(context.state, refs)
        self.service.verify_sources(context.state, refs)
        return sections, refs

    @_storage_skill
    def decompose_report(
        self,
        context,
        reportId=None,
        resourceId=None,
        reportVersion=None,
        jsonPointer=None,
        offset=0,
        limit=50,
    ):
        if not self.settings(context)["use_reports"]:
            raise SkillNotAllowedError()
        self._page_arguments(offset, limit)
        resolved = self.service.references.report(
            context.owner_user_id,
            report_id=reportId,
            resource_id=resourceId,
            version=reportVersion,
            json_pointer=jsonPointer,
            context=context,
        )
        sections, refs = self._report_sections(context, resolved, selected=True)
        data = self.bounded_items(
            "sections",
            sections,
            offset=offset,
            limit=limit,
            reportId=resolved["report"]["report_id"],
            title=resolved["nodes"][0]["title"][:500],
        )
        data["hasMore"] = data["nextOffset"] is not None
        return SkillOutput(
            data,
            tuple(sorted(refs)),
            tuple(dict(resourceId=item["nodeId"]) for item in data["sections"]),
        )

    @_storage_skill
    def compare_reports(
        self, context, reportIds=None, resourceIds=None, focus="", offset=0, limit=50
    ):
        if not self.settings(context)["use_reports"]:
            raise SkillNotAllowedError()
        self._page_arguments(offset, limit)
        clean_string(focus, 2000, empty=True)
        if reportIds is not None and resourceIds is not None:
            raise fail("invalid_request")
        identities = reportIds if reportIds is not None else resourceIds
        if (
            type(identities) is not list
            or not 2 <= len(identities) <= 5
            or any(not isinstance(x, str) for x in identities)
            or len(set(identities)) != len(identities)
        ):
            raise fail("invalid_request")
        reports, comparisons, refs, themes = [], [], set(), []
        for identity in identities:
            resolved = self.service.references.report(
                context.owner_user_id,
                context=context,
                **({"report_id": identity} if reportIds is not None else {"resource_id": identity}),
            )
            report_id = resolved["report"]["report_id"]
            if any(item["reportId"] == report_id for item in reports):
                raise fail("invalid_request")
            chips = [chip for chip in context.state.references if chip.get("reportId") == report_id]
            if chips:
                sections, own_refs, seen = [], set(), set()
                for chip in chips:
                    selected, selected_refs = self._report_sections(
                        context, self._reference_report(context, chip), selected=True
                    )
                    own_refs.update(selected_refs)
                    for item in selected:
                        if item["nodeId"] not in seen:
                            sections.append(item)
                            seen.add(item["nodeId"])
            else:
                sections, own_refs = self._report_sections(context, resolved)
            refs.update(own_refs)
            reports.append(
                dict(
                    reportId=report_id,
                    title=resolved["nodes"][0]["title"][:500],
                    reportVersion=resolved["report"]["report_version"],
                )
            )
            comparisons.extend(sections)
            themes.append(
                {item["title"][:80] for item in sections if item["level"] == 2 and item["title"]}
            )
        shared = set.intersection(*themes)
        data = self.bounded_items(
            "comparisons",
            comparisons,
            offset=offset,
            limit=limit,
            reports=reports,
            focus=focus,
            sharedThemes=sorted(shared)[:5],
            uniqueThemes=[
                dict(
                    reportId=report["reportId"],
                    themes=sorted(
                        own
                        - set.union(*(other for index, other in enumerate(themes) if index != i))
                    )[:5],
                )
                for i, (report, own) in enumerate(zip(reports, themes, strict=True))
            ],
        )
        data["hasMore"] = data["nextOffset"] is not None
        self.service.verify_sources(context.state, refs)
        return SkillOutput(
            data,
            tuple(sorted(refs)),
            tuple(dict(resourceId=item["nodeId"]) for item in data["comparisons"]),
        )

    def _retrieval_hit(self, hit, tree, mode):
        score = next(
            (
                value
                for value in (hit.choice_probability, hit.binary_score, hit.bm25_score)
                if value is not None
            ),
            None,
        )
        try:
            score = float(score) if score is not None and math.isfinite(float(score)) else None
            if score is not None and hit.choice_probability is None and hit.binary_score is None:
                score = round(score, 6)
        except (ValueError, TypeError, OverflowError):
            score = None
        model = "fts5_local" if mode == "fts5_fallback" else None
        if mode == "decision_rag":
            client = self.service.systemone_client
            for obj in (client, getattr(client, "config", None)):
                for key in ("model", "noul_model", "choice_model"):
                    candidate = getattr(obj, key, None)
                    if isinstance(candidate, str) and 0 < len(candidate) <= 200:
                        model = candidate
                        break
                if model:
                    break
        titles, node, seen = [], hit.node, set()
        while node is not None and node.level > 0 and node.node_id not in seen:
            seen.add(node.node_id)
            if node.title:
                titles.append(node.title)
            node = tree.by_id.get(node.parent_id)
        return dict(
            resourceId=hit.node_id,
            text=hit.node.body,
            sourceId=hit.source_key,
            sourceType=hit.node.source_type,
            sourceArchived=bool(hit.node.metadata.get("sourceArchived")),
            score=score,
            scoreKind="retrieval_relevance",
            modelId=model,
            sourcePath=hit.node.metadata.get("sourcePath")
            or " > ".join(reversed(titles))
            or hit.source_key,
            title=hit.node.title,
            level=hit.node.level,
            **{
                key: hit.node.metadata[key]
                for key in ("reportId", "sectionId", "jsonPointer")
                if key in hit.node.metadata
            },
        )

    def _legacy_report_source(self, owner, resource_id):
        if not isinstance(resource_id, str) or not resource_id.strip() or len(resource_id) > 300:
            return None
        with self.service.kb_store.connection(owner) as db:
            source = db.execute(
                "SELECT s.source_key,s.source_id "
                "FROM kb_sources s "
                "LEFT JOIN kb_nodes n ON n.source_id=s.source_key AND n.node_id=? "
                "WHERE s.source_type='report' AND (s.source_key=? OR s.source_id=? OR n.node_id=?)",
                (resource_id, resource_id, resource_id, resource_id),
            ).fetchone()
        if source is None:
            return None
        report_id = source["source_id"]
        if isinstance(report_id, str) and re.fullmatch(
            r"[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}",
            report_id,
        ):
            with self.service.control_store.connection() as control:
                if (
                    control.execute(
                        "SELECT 1 FROM wb_research_reports WHERE report_id=?",
                        (report_id.lower(),),
                    ).fetchone()
                    is not None
                ):
                    return None
        return source

    @_storage_skill
    def report_section_reader(
        self,
        context,
        resourceId,
        sectionId=None,
        jsonPointer=None,
        reportVersion=None,
        offset=0,
        limit=50,
    ):
        if not self.settings(context)["use_reports"]:
            raise SkillNotAllowedError()
        if type(offset) is not int or offset < 0 or type(limit) is not int or not 1 <= limit <= 50:
            raise fail("invalid_request")
        kb, owner = self.service.kb_store, context.owner_user_id
        sections, provenance = [], {}
        resolved = None
        try:
            resolved = self.service.references.report(
                owner,
                resource_id=resourceId,
                version=reportVersion,
                json_pointer=jsonPointer,
                section_id=sectionId,
                context=context,
            )
        except AgentRuntimeError as error:
            if (
                reportVersion is not None
                or jsonPointer is not None
                or error.code not in {"not_found", "invalid_request"}
            ):
                raise
            # Legacy/synthetic report nodes can exist in kb_sources without a
            # research report catalog row; preserve only that local read path.
            if self._legacy_report_source(owner, resourceId) is None:
                raise
        source_key = resolved["source"]["source_key"] if resolved is not None else None
        selected = None
        if resolved is not None and (
            jsonPointer is not None
            or sectionId is not None
            or resourceId not in (resolved["source"]["source_id"], resolved["source"]["source_key"])
        ):
            selected = {row["id"] for row in resolved["selected"]}
        resolved_nodes = (
            {row["node_id"] for row in resolved["nodes"]} if resolved is not None else None
        )
        resource_root = None
        with kb.connection(owner) as db:
            if resolved is None:
                source = db.execute(
                    "SELECT s.*, n.node_id AS matched_node_id "
                    "FROM kb_sources s "
                    "LEFT JOIN kb_nodes n ON n.source_id=s.source_key AND n.node_id=? "
                    "WHERE s.source_type='report' AND (s.source_key=? OR s.source_id=? OR n.node_id=?)",
                    (resourceId, resourceId, resourceId, resourceId),
                ).fetchone()
                if source is None:
                    raise fail("not_found")
                source_key = source["source_key"]
                if resourceId == source["matched_node_id"]:
                    resource_root = resourceId
            else:
                source = db.execute(
                    "SELECT * FROM kb_sources WHERE source_type='report' AND source_key=?",
                    (source_key,),
                ).fetchone()
                if source is None:
                    raise fail("not_found")
            _, source_archived = self.service.journal.verify_sources(
                owner,
                (source_key,),
                excerpt=False,
                session_id=context.session_id,
                db=db,
            )
            rows = db.execute(
                "SELECT * FROM kb_nodes WHERE source_id=? ORDER BY id", (source_key,)
            ).fetchall()
            if resolved is not None:
                expected_version = resolved["report"]["report_version"]
                current_source = db.execute(
                    "SELECT source_version FROM kb_sources WHERE source_key=?", (source_key,)
                ).fetchone()
                if current_source is None or current_source["source_version"] != expected_version:
                    raise fail("version_conflict")
                current = self.service.references._catalog(owner, resolved["report"]["report_id"])
                if current["report_version"] != expected_version:
                    raise fail("version_conflict")
                rows = [row for row in rows if row["node_id"] in resolved_nodes]
            if resolved is None and (resource_root is not None or sectionId is not None):
                selected = {
                    row["id"]
                    for row in rows
                    if (resource_root is None or row["node_id"] == resource_root)
                    and (sectionId is None or row["node_id"] == sectionId)
                }
                if not selected:
                    raise fail("not_found")
            if selected is not None:
                # Section chips resolve to routing nodes; include descendants below
                # each selected node while authorization is still checked per row.
                changed = True
                while changed:
                    changed = False
                    for row in rows:
                        if row["parent_id"] in selected and row["id"] not in selected:
                            selected.add(row["id"])
                            changed = True
            # Restrict to this report and authorize every released row.
            for row in rows:
                if selected is not None and row["id"] not in selected:
                    continue
                if not row["body"]:
                    continue
                try:
                    refs, archived = self.authorize_node(context, db, row)
                except AgentRuntimeError:
                    continue
                sections.append(
                    dict(
                        resourceId=row["node_id"],
                        text=row["body"],
                        retentionClass=row["retention_class"],
                        sourceArchived=archived,
                    )
                )
                provenance[row["node_id"]] = refs
        data = self.bounded_items(
            "sections", sections, offset=offset, limit=limit, sourceArchived=source_archived
        )
        refs, excerpts = set(), set()
        for section in data["sections"]:
            own = provenance[section["resourceId"]]
            refs.update(own)
            if section["retentionClass"] == "source_excerpt":
                excerpts.update(own)
        archived = source_archived or any(section["sourceArchived"] for section in data["sections"])
        data["sourceArchived"] = archived
        return SkillOutput(
            data,
            tuple(sorted(refs)),
            source_archived=archived,
            retained_source_ids=tuple(sorted(refs - excerpts)),
        )

    async def note_lookup(self, context, query="", noteId=None, offset=0, limit=20):
        return await read_source(
            context.run_sync,
            lambda ctx: ctx.runtime._read_notes(ctx, query, noteId, offset, limit),
            content=False,
            reader=True,
        )

    def _read_notes(self, context, query, noteId, offset, limit):
        from .context_work import check_cancelled

        if not self.settings(context)["use_notes"]:
            raise SkillNotAllowedError()
        if not isinstance(query, str):
            raise fail("invalid_request")
        self._page_arguments(offset, limit)
        if len(query) > 4000 or (noteId is not None and not isinstance(noteId, str)):
            raise fail("invalid_request")
        # A page scans at most 100 candidate notes, including inaccessible/non-matching
        # rows. Never fetch the entire personal library or call a partial count a total.
        notes, provenance, positions = [], {}, {}
        scanned = 0
        with stage("notes_auth_ms"), self.service.kb_store.connection(context.owner_user_id) as db:
            selected = self._selected_roots(context, db)
            candidates = db.execute(
                "SELECT note_id FROM highlight_notes WHERE deleted_at IS NULL AND (? IS NULL OR note_id=?) ORDER BY updated_at DESC,note_id LIMIT 101 OFFSET ?",
                (noteId, noteId, offset),
            ).fetchall()
            for note in candidates[:100]:
                check_cancelled(context.state)
                scanned += 1
                text, highlight, refs, excerpts, archived = "", "", set(), set(), False
                for row in db.execute(
                    "SELECT * FROM kb_nodes WHERE (note_id=? OR node_id IN (?,?)) AND kind!='notes_wire_metadata'",
                    (
                        note["note_id"],
                        f"note:{note['note_id']}:note",
                        f"note:{note['note_id']}:highlight",
                    ),
                ):
                    try:
                        own, old = self.authorize_node(context, db, row)
                    except AgentRuntimeError:
                        continue
                    if not selected.isdisjoint(own):
                        continue
                    if row["retention_class"] == "user_note":
                        text = row["body"]
                    elif row["retention_class"] == "source_excerpt":
                        highlight = row["body"]
                        excerpts.update(own)
                    refs.update(own)
                    archived |= old
                if hasattr(context.state, "material_scope") and (
                    any(c.get("noteId") == note["note_id"] for c in context.state.references)
                    or self._overlaps_focus(context.state, refs)
                ):
                    continue
                if not refs or query.casefold() not in (text + highlight).casefold():
                    continue
                notes.append(
                    dict(
                        noteId=note["note_id"],
                        note_markdown=text,
                        highlight_text=highlight,
                        sourceArchived=archived,
                    )
                )
                provenance[note["note_id"]] = refs, excerpts
                positions[note["note_id"]] = offset + scanned
                if len(notes) == limit:
                    break
        lookup = dict(query=query, limit=limit, **({"noteId": noteId} if noteId else {}))
        data = self.bounded_items("notes", notes, limit=limit, lookup=lookup)
        # The byte budget may cut this page earlier than the requested row limit.
        # Resume after the last returned note, so trimmed matches are not lost.
        consumed = positions[data["notes"][-1]["noteId"]] - offset if data["notes"] else scanned
        next_offset = offset + consumed if consumed < len(candidates) else None
        data = dict(
            notes=data["notes"],
            returnedNotes=len(data["notes"]),
            scannedNotes=consumed,
            hasMore=next_offset is not None,
            nextOffset=next_offset,
            truncated=data["truncated"] or next_offset is not None,
            countScope="page",
            lookup=lookup,
        )
        refs, excerpts = set(), set()
        for note in data["notes"]:
            own, raw = provenance[note["noteId"]]
            refs.update(own)
            excerpts.update(raw)
        return SkillOutput(
            data,
            tuple(sorted(refs)),
            source_archived=any(note["sourceArchived"] for note in data["notes"]),
            retained_source_ids=tuple(sorted(refs - excerpts)),
        )

    async def auto_retrieval(self, context, query, automatic=False):
        if type(automatic) is not bool:
            raise fail("invalid_request")

        return await retrieve(self, context, query)

    async def feedback_lookup(self, context, **arguments):
        if self.service.feedback_store is None and current_read.get() is not None:
            raise ReadFailure("unavailable")
        return await context.run_sync(
            lambda ctx: ctx.runtime._feedback_lookup(ctx, **arguments), content=False
        )

    def _feedback_lookup(self, context, **arguments):
        try:
            args = normalize_arguments(**arguments)
        except (ValueError, TypeError):
            raise fail("invalid_request") from None
        try:
            data, version = feedback_snapshot(
                self.service.feedback_store, context.owner_user_id, args
            )
        except FeedbackError as exc:
            raise fail("not_found" if exc.status == 404 else "tool_failed") from None
        except ValueError:
            raise fail("tool_failed") from None
        identity = json.dumps(
            dict(arguments=args, digest=version),
            sort_keys=True,
            separators=(",", ":"),
            ensure_ascii=False,
        )
        key = "feedback-query:" + hashlib.sha256(identity.encode()).hexdigest()
        with self.service.kb_store.connection(context.owner_user_id) as db:
            exists = db.execute("SELECT 1 FROM kb_sources WHERE source_key=?", (key,)).fetchone()
        if not exists:
            self.service.kb_store.upsert_kb_source(
                context.owner_user_id,
                source_id=identity,
                source_key=key,
                source_type="feedback",
                source_version=version,
                now=self.service.clock(),
            )
        self.service.track_sources(context.state, (key,))
        self.service.verify_sources(context.state, (key,))
        return SkillOutput(data, (key,))

    async def public_daily_search(self, context, query, *, catalog_only=False):
        settings = await context.run_sync(lambda ctx: ctx.runtime.settings(ctx), content=False)
        if not settings["use_public_daily"]:
            raise SkillNotAllowedError()
        if not isinstance(query, str):
            raise fail("invalid_request")
        if not query.strip() or len(query) > 4000:
            raise fail("invalid_request")
        provider = self.service.public_daily_provider
        if not catalog_only and self.service.public_source_resolver is not None:
            try:
                with stage("public_scan_ms"):
                    page = await read_source(
                        _joined_read,
                        search_publications,
                        self.service.public_source_resolver,
                        query,
                        expansions=_public_expansions.get(),
                        cancelled=threading.Event(),
                    )
            except SourceResolutionError as exc:
                _degrade_public_scan(context, exc)
                if exc.code in _PUBLIC_INTEGRITY_ERRORS:
                    raise fail("not_found") from None
                if exc.code == "source_unavailable":
                    raise PublicSearchUnavailable() from None
                raise fail("provider_unavailable") from None
            await context.checkpoint()
            # The public index can return overlapping windows or a different
            # version of a selected page. Keep only the pinned excerpt from
            # selectedContent, before registering, persisting or emitting hits.
            results = page["results"]
            if hasattr(context.state, "material_scope"):
                pinned = {
                    chip["dailyReportId"].rsplit("@", 1)[0]
                    for chip in context.state.references
                    if chip["kind"] == "public_selection"
                }
                results = [
                    item
                    for item in results
                    if item["target"]["dailyReportId"].rsplit("@", 1)[0] not in pinned
                ]
            data = self.bounded_items(
                "results",
                results,
                mode=page["mode"],
                scannedDocuments=page["scannedDocuments"],
                totalDocuments=page["totalDocuments"],
            )
            data["truncated"] |= page["truncated"]
            originals = {item["resourceId"]: item for item in results}
            selected = [originals[item["resourceId"]] for item in data["results"]]

            def register(context):
                from .public_provenance import register as register_sources

                service = context.runtime.service
                service.check_side_effects(context.state)
                return register_sources(
                    service, context.state, ((item["target"], item["text"]) for item in selected)
                )

            keys = await context.journal_write(register)
            context.state.public_sources.update(
                {
                    item["resourceId"]: dict(item, sourceKey=key)
                    for item, key in zip(selected, keys, strict=True)
                }
            )
            return SkillOutput(
                data, tuple(keys), tuple({"resourceId": item["resourceId"]} for item in selected)
            )
        rows = None
        if provider is not None:
            from .public_daily import PublishedDailySearch

            if isinstance(provider, PublishedDailySearch) and current_read.get() is not None:
                try:
                    rows = await read_source(
                        _joined_read,
                        provider.search,
                        query,
                        expansions=_public_expansions.get(),
                        cancelled=threading.Event(),
                    )
                except SourceResolutionError as exc:
                    _degrade_public_scan(context, exc)
                    raise fail("not_found") from None
            else:
                try:

                    async def load():
                        rows = await _joined_read(provider, query)
                        return await rows if inspect.isawaitable(rows) else rows

                    rows = await read_source(load)
                except PublicSearchUnavailable:
                    if current_read.get() is None:
                        raise
                    raise ReadFailure("unavailable") from None
            if isinstance(rows, dict):
                coverage = rows.get("coverage") or {}
                status = coverage.get("status")
                if current_read.get() is not None and status in (
                    "unavailable",
                    "timeout",
                    "skipped",
                ):
                    # A declared outage is not a successful scan with zero hits.
                    # Keep provider diagnostics and any unverified rows out of the journal.
                    raise ReadFailure(status)
                if current_read.get() is not None and status not in (
                    None,
                    "ready",
                    "partial",
                    "completed",
                ):
                    raise fail("tool_failed")
                return await context.journal_write(
                    lambda ctx: ctx.runtime._daily_rows(ctx, query, rows)
                )

        def collect(ctx):
            return ctx.runtime._daily_rows(ctx, query, rows)

        if provider is None:
            return await read_source(context.run_sync, collect, content=False, reader=True)
        return await context.run_sync(collect, content=False)

    def _daily_rows(self, context, query, rows):
        results, provenance = [], []
        if rows is not None:
            if isinstance(rows, dict):
                hits, refs, citations = [], set(), []
                with self.service.kb_store.transaction(context.owner_user_id):
                    self.service.check_side_effects(context.state)
                    for row in rows.get("results", [])[:10]:
                        url = public_url_or_none(row.get("url"))
                        if row.get("url") is not None and url is None:
                            continue
                        source_id = (
                            "public-daily:" + hashlib.sha256(row["resourceId"].encode()).hexdigest()
                        )
                        self.service.kb_store.upsert_kb_source(
                            context.owner_user_id,
                            source_id,
                            source_key=source_id,
                            source_type="public_daily",
                            source_version=row["version"],
                            title=f"{row['day']} · {row['title']}",
                        )
                        refs.add(source_id)
                        hits.append(
                            dict(
                                resourceId=row["resourceId"],
                                sourceId=source_id,
                                sourceType="public_daily",
                                title=row["title"],
                                day=row["day"],
                                text=f"{row['day']} · {row['title']}\n{row['text']}",
                                url=url,
                                reportUrl=row["reportUrl"],
                                sourcePath=f"公开日报 > {row['day']} > {row['title']}",
                                sourceArchived=False,
                                score=row["score"],
                                scoreKind="retrieval_relevance",
                                modelId="published_catalog",
                                level=3,
                            )
                        )
                        if url:
                            citations.append(dict(url=url))
                data = self.bounded_items(
                    "hits", hits, mode="published_catalog", coverage=rows.get("coverage")
                )
                data["truncated"] |= (rows.get("coverage") or {}).get("status") == "partial"
                output = SkillOutput(
                    data,
                    tuple(sorted(refs)),
                    tuple(citations),
                    hit_sources={hit["resourceId"]: ((hit["sourceId"],), ()) for hit in hits},
                )
                return self._selected_search_output(output, data)
            for row in rows[:20]:
                url = public_url_or_none(row.get("url"))
                if url is None:
                    continue
                refs, archived = self.service.journal.verify_sources(
                    context.owner_user_id, row.get("source_ids", ()), session_id=context.session_id
                )
                results.append(dict(text=str(row.get("text", "")), url=url))
                provenance.append((refs, set(refs), archived))
        else:
            results, provenance = self._public_index(context, query)
        data = self.bounded_items("results", results)
        refs, excerpts = set(), set()
        archived = False
        for own, raw, old in provenance[: len(data["results"])]:
            refs.update(own)
            excerpts.update(raw)
            archived |= old
        return SkillOutput(
            data,
            tuple(sorted(refs)),
            tuple(dict(url=row["url"]) for row in data["results"]),
            archived,
            tuple(sorted(refs - excerpts)),
        )

    def _public_index(self, context, query):
        results, provenance = [], []
        with self.service.kb_store.connection(context.owner_user_id) as db:
            terms = (query, *_public_expansions.get())
            matches = " OR ".join("n.body LIKE ?" for _ in terms)
            rows = db.execute(
                "SELECT n.* FROM kb_nodes n JOIN kb_sources s ON n.source_id=s.source_key "
                f"WHERE s.source_type='public_daily' AND ({matches}) LIMIT 20",
                tuple("%" + term + "%" for term in terms),
            ).fetchall()
            for row in rows:
                try:
                    refs, archived = self.authorize_node(context, db, row)
                except AgentRuntimeError:
                    continue
                source = db.execute(
                    "SELECT title FROM kb_sources WHERE source_key=?", (row["source_id"],)
                ).fetchone()
                url = public_url_or_none(source[0])
                if url is None:
                    continue
                results.append(dict(text=row["body"], url=url))
                provenance.append(
                    (
                        set(refs),
                        set(refs) if row["retention_class"] == "source_excerpt" else set(),
                        archived,
                    )
                )
        return results, provenance

    async def research_query_draft(self, context, query, days, studyId=None, projectId=None):
        if studyId is not None and projectId is not None and studyId != projectId:
            raise fail("invalid_request")
        project = projectId if projectId is not None else studyId
        if project is None:
            project = await context.run_sync(
                lambda ctx: ctx.runtime.service.live_session(ctx.owner_user_id, ctx.session_id)[
                    "study_id"
                ],
                content=False,
            )
        if project is None:
            return SkillOutput(
                dict(
                    status="project_required",
                    code="project_required",
                    requiresProjectSelection=True,
                    message="独立会话发起 @研究查询 时必须显式选择目标项目，不会静默归属到任意项目。",
                    query=query.strip() if isinstance(query, str) else "",
                    days=days if type(days) is int and days in {7, 30, 90, 180, 365} else 30,
                )
            )
        if not isinstance(project, str):
            raise fail("invalid_request")
        await context.run_sync(
            lambda ctx: ctx.runtime.service.project_settings(ctx.owner_user_id, project),
            content=False,
        )
        if (
            not isinstance(query, str)
            or not 2 <= len(query.strip()) <= 120
            or type(days) is not int
            or days not in {7, 30, 90, 180, 365}
        ):
            raise fail("invalid_request")

        from ..agent_skills.research_skill import ResearchSkillBridge, ResearchSkillError

        kwargs = dict(
            user={"user_id": context.owner_user_id, "authz_version": context.state.authz_version},
            session_id=context.session_id,
            project_id=project,
            query=query.strip(),
            days=days,
            turn_id=context.turn_id,
        )

        def create(ctx):
            service = ctx.runtime.service
            service.check_side_effects(ctx.state)
            creator = service.research_draft_creator
            if creator is None:
                bridge = ResearchSkillBridge(
                    service.control_store,
                    service.kb_store,
                    service.research_store,
                    clock=service.clock,
                )
                return bridge.create_draft(**kwargs, call_id=ctx.call_id)
            parameters = inspect.signature(creator).parameters
            if "call_id" in parameters or any(p.kind == p.VAR_KEYWORD for p in parameters.values()):
                return creator(**kwargs, call_id=ctx.call_id)
            return creator(**kwargs)

        # One creation attempt only. The card owns the idempotency key for
        # the distinct, user-confirmed execution.
        try:
            card = await context.run_sync(create, content=False)
            if inspect.isawaitable(card):
                card = await card
        except ResearchSkillError as error:
            code = {
                "invalid_input": "invalid_request",
                "content_gone": "source_deleted",
                "confirmation_mismatch": "state_conflict",
                "manifest_rebuild_required": "state_conflict",
                "confirmation_expired": "state_conflict",
                "confirmation_rejected": "state_conflict",
                "already_confirmed": "state_conflict",
                "unauthenticated": "unauthenticated",
                "authz_stale": "authz_stale",
                "forbidden": "forbidden",
                "not_found": "not_found",
                "idempotency_conflict": "idempotency_conflict",
            }.get(error.code)
            raise fail(code or "tool_failed") from None
        context.call_id = card["callId"]
        return await context.run_sync(
            lambda ctx: ctx.runtime._pending_card(ctx, card), content=False
        )

    def _pending_card(self, context, card):
        with self.service.kb_store.connection(context.owner_user_id) as db:
            if not db.execute(
                "SELECT 1 FROM agent_tool_calls WHERE call_id=? AND turn_id=? AND tool_name='research_query'",
                (context.call_id, context.turn_id),
            ).fetchone():
                raise fail("tool_failed")
        return SkillOutput(
            {
                key: card[key]
                for key in (
                    "callId",
                    "projectId",
                    "query",
                    "days",
                    "argumentsDigest",
                    "confirmationHash",
                    "confirmationExpiresAt",
                    "researchIdempotencyKey",
                    "status",
                )
            }
        )
