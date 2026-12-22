"""Owner-private session DTOs and coordinated deletion, without Track 1 mutations."""

import asyncio
import base64
import binascii
import inspect
import json
import math
import os
import re
import sqlite3
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from heapq import nlargest
from time import monotonic

from ..agent_storage.cold_retention import (
    _COLD_KEY,
    ColdArchiveError,
    _archive_hash,
    _cold_directory,
    _cold_operations_lock,
    _finish_rewrite,
    _intent_directory,
    _stage_archive,
    _unlink_staging,
    _write_intent,
    iter_cold_session,
    locked_archive,
)
from ..agent_storage.optional_work import bounded_work, deadline
from ..agent_storage.queries import read_stamp
from ..agent_storage.session_provenance import (
    deletion_index,
    hot_provenance,
)
from ..agent_storage.session_provenance import (
    target as deletion_target,
)
from ..agent_storage.user_kb_store import _regular_file
from ..agent_storage.writer_metrics import writer_attempt
from ..retrieval.tree_builder import build_search_text
from .reference_contract import uuid_id
from .source_graph import source_snapshot
from .sse import AgentRuntimeError, fail, utc_iso

_DELETE_INTENT = "@session-v1:delete:"
_REWRITE_INTENT = "@session-v1:rewrite:"
_UNSPECIFIED_PROJECT = object()


def _save_intent(db, key, value, now):
    db.execute(
        "INSERT INTO note_sync_cursors VALUES(?,?,?) ON CONFLICT(source_app) DO UPDATE SET cursor=excluded.cursor,updated_at=excluded.updated_at",
        (key, json.dumps(value, sort_keys=True, separators=(",", ":")), now),
    )


VISIBLE_SESSION = """s.deleted_at IS NULL AND NOT EXISTS (
    SELECT 1 FROM kb_tombstones WHERE source_type='session'
    AND source_id IN (s.session_id,'session:'||s.session_id)
    AND permanently_blocked=1)"""


def session_payload(session, message_count):
    return dict(
        sessionId=session["session_id"],
        title=session["title"],
        studyId=session["study_id"],
        memoryMode=session["memory_mode"],
        consentVersion=session["consent_version"],
        createdAt=utc_iso(session["created_at"]),
        lastActiveAt=utc_iso(session["last_active_at"]),
        archivedAt=utc_iso(session["archived_at"]) if session["archived_at"] is not None else None,
        **({"messageCount": message_count} if message_count is not None else {}),
    )


def session_query(params):
    pairs = list(params.multi_items())
    values = dict(pairs)
    from pydantic import ValidationError

    from .http_contracts import SESSION_FILTER

    if len(values) != len(pairs) or (
        "studyId" in values and values.get("standaloneOnly") == "true"
    ):
        raise fail("invalid_request")
    if "studyId" in values and not values["studyId"].strip():
        raise fail("invalid_request")
    if "standaloneOnly" in values:
        if values["standaloneOnly"] not in {"true", "false"}:
            raise fail("invalid_request")
        values["standaloneOnly"] = values["standaloneOnly"] == "true"
    for key, default in (("limit", "100"), ("offset", "0")):
        value = values.get(key, default)
        if not re.fullmatch(r"[0-9]{1,7}", value):
            raise fail("invalid_request")
        values[key] = int(value)
    try:
        return SESSION_FILTER.validate_python(values)
    except ValidationError:
        raise fail("invalid_request") from None


def turns_query(params):
    pairs = list(params.multi_items())
    values = dict(pairs)
    if len(values) != len(pairs) or values.keys() - {"turns_cursor", "turns_limit"}:
        raise fail("invalid_request")
    limit = values.get("turns_limit", "50")
    if not re.fullmatch(r"[0-9]{1,7}", limit) or int(limit) < 1:
        raise fail("invalid_request")
    return dict(turns_cursor=values.get("turns_cursor"), turns_limit=min(int(limit), 100))


def _turn_cursor(session_id, after, pinned):
    raw = json.dumps([session_id, after, pinned], separators=(",", ":")).encode()
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def _read_turn_cursor(session_id, cursor):
    if cursor is None:
        return None, None
    try:
        if not isinstance(cursor, str) or not 1 <= len(cursor) <= 512:
            raise ValueError()
        raw = base64.b64decode(cursor + "=" * (-len(cursor) % 4), altchars=b"-_", validate=True)
        identity, after, pinned = json.loads(raw)
        if identity != session_id:
            raise ValueError()
        if after is not None:
            created, turn = after
            if type(created) not in (int, float) or not math.isfinite(created):
                raise ValueError()
            uuid_id(turn)
        if pinned is not None:
            uuid_id(pinned)
        if after is None and pinned is None:
            raise ValueError()
        return after, pinned
    except (ValueError, TypeError, binascii.Error):
        raise fail("invalid_request") from None


@contextmanager
def closing_cold_records(records):
    """Release a Track 1 cold-reader lease, including when iteration fails."""
    close = getattr(records, "close", None)
    if callable(close):
        try:
            yield records
        finally:
            close()
    elif hasattr(records, "__enter__") and hasattr(records, "__exit__"):
        with records as opened:
            yield opened
    else:
        yield records


def _record_session_revocation(runtime, owner_user_id, session_id, recorder=None):
    """The revocation must be durable before private denial or erasure."""
    if recorder is None:
        from ..agent_storage.revocation_log import record_revocation

        recorder = record_revocation
    revocation_dir = getattr(runtime.kb_store, "revocation_dir", None) or getattr(
        runtime, "revocation_dir", None
    )
    result = recorder(
        runtime.kb_store.data_dir,
        kind="session",
        owner_user_id=owner_user_id,
        target_id=session_id,
        revocation_dir=revocation_dir,
    )
    if inspect.isawaitable(result):
        if inspect.iscoroutine(result):
            result.close()
        raise TypeError("revocation recorder must be synchronous")


@dataclass
class _Page:
    rows: dict
    sources: dict
    stamp: tuple


class SessionService:
    def __init__(self, runtime, *, revocation_recorder=None):
        self.runtime = runtime
        self.revocation_recorder = revocation_recorder

    def list(self, owner, params):
        query = session_query(params)
        study = query.get("studyId")
        if study is not None:
            self.runtime.project_settings(owner, study)
        with self.runtime.kb_store.read_snapshot(owner) as db:
            where = VISIBLE_SESSION
            args = []
            if study is not None:
                where += " AND study_id=?"
                args.append(study)
            if query.get("standaloneOnly"):
                where += " AND study_id IS NULL"
            total = db.execute(
                f"SELECT count(*) FROM agent_sessions s WHERE {where}", args
            ).fetchone()[0]
            rows = db.execute(
                f"SELECT session_id FROM agent_sessions s WHERE {where} ORDER BY last_active_at DESC,session_id LIMIT ? OFFSET ?",
                (*args, query["limit"], query["offset"]),
            ).fetchall()
            ids = [row[0] for row in rows]
            selected = self.page_rows(db, ids, counts=True)
        sessions = self.summaries(owner, ids, selected=selected)
        # The original no-filter empty response is a frozen v2B client contract.
        if not params and total == 0:
            return dict(sessions=[])
        return dict(
            sessions=sessions,
            total=total,
            limit=query["limit"],
            offset=query["offset"],
            hasMore=query["offset"] + len(sessions) < total,
        )

    @staticmethod
    def page_rows(db, ids, *, counts=False):
        if not ids:
            return None
        stamp = read_stamp(db)
        messages = (
            ",(SELECT count(*) FROM agent_messages m WHERE m.session_id=s.session_id) AS message_count"
            if counts
            else ""
        )
        marks = ",".join("?" for _ in ids)
        rows = {
            r["session_id"]: dict(r)
            for r in db.execute(
                f"""SELECT session_id,study_id,title,title_origin,memory_mode,consent_version,
                   created_at,last_active_at,archived_at,cold_storage_key,cold_sha256{messages}
                   FROM agent_sessions s WHERE session_id IN ({marks})
            AND {VISIBLE_SESSION}""",
                ids,
            )
        }
        pending = [
            sid
            for sid, row in rows.items()
            if row["title_origin"] == "pending" and row["archived_at"] is None
        ]
        if pending:
            from ..agent_storage.session_titles import initial_titles

            for sid, title in initial_titles(db, pending).items():
                rows[sid]["title"] = title
        sources = {sid: {} for sid in ids}
        for ref in db.execute(
            f"""SELECT r.target_id,r.source_id,s.source_version,s.state,s.updated_at,
                s.study_id,s.readable_until,s.source_type,s.source_id,
                EXISTS(SELECT 1 FROM kb_tombstones t WHERE t.permanently_blocked=1
                    AND t.source_id=r.source_id) OR
                EXISTS(SELECT 1 FROM kb_tombstones t WHERE t.permanently_blocked=1
                    AND t.source_type=s.source_type AND t.source_id=s.source_id)
                FROM agent_source_refs r LEFT JOIN kb_sources s ON s.source_key=r.source_id
                WHERE r.target_type='session' AND r.target_id IN ({marks})""",
            ids,
        ):
            sources[ref[0]][ref[1]] = tuple(ref)[2:]
        if len(rows) != len(ids):
            raise fail("not_found")
        return _Page(rows, sources, stamp)

    @staticmethod
    def project_policies(control, owner, projects, *, settings=True):
        policies = {}
        if projects:
            placeholders = ",".join("?" for _ in projects)
            where = f"""WHERE s.owner_user_id=? AND s.id IN ({placeholders})
                AND NOT EXISTS (SELECT 1 FROM wb_research_tombstones
                    WHERE kind='study' AND object_id=s.id)"""
            if not settings:
                visible = control.execute(
                    f"SELECT count(*) FROM wb_research_studies s {where}", (owner, *projects)
                ).fetchone()[0]
                if visible != len(projects):
                    raise fail("not_found")
                return {}
            found = control.execute(
                f"""SELECT s.id,p.* FROM wb_research_studies s
                LEFT JOIN wb_project_settings p ON p.study_id=s.id AND p.owner_user_id=s.owner_user_id
                {where}""",
                (owner, *projects),
            ).fetchall()
            if len(found) != len(projects):
                raise fail("not_found")
            policies = {row[0]: tuple(row)[1:] for row in found}
        return policies

    def _checked_page(self, owner, ids, selected=None, previous=None, counts=False):
        """Open fresh replay gates on both sides of the page, including cold reads."""
        runtime = self.runtime
        if selected is None:
            with runtime.kb_store.read_snapshot(owner) as db:
                # Re-enter the full replay gate even when the private database
                # is unchanged. Reuse data only, never the control decision.
                selected = (
                    previous
                    if previous is not None and read_stamp(db) == previous.stamp
                    else self.page_rows(db, ids, counts=counts)
                )
        linked = any(selected.sources.values())
        if (
            previous is None
            and not linked
            and not (
                counts and any(row["archived_at"] is not None for row in selected.rows.values())
            )
        ):
            # The page needs no secondary reads of external sources or
            # archives. Enforce membership and scope at the final gate.
            return selected, {}
        projects = {row["study_id"] for row in selected.rows.values() if row["study_id"]}
        with runtime.control_store.connection() as control:
            runtime.ledger.authorize(owner, db=control)
            policies = self.project_policies(control, owner, projects, settings=linked)
        return selected, policies

    @contextmanager
    def stable_validation(self, owner):
        """Last resort when unrelated WAL commits repeatedly invalidate a page.

        Reserve just this owner's writer on a request worker, only for the
        final database checks. No decompression, provider calls or mutations.
        Use the existing short SQLite handoff for both databases, including
        nested control replay, to avoid waiting on an opposite-order writer.
        """
        store = self.runtime.kb_store
        with store.connection(owner) as db:
            if db.in_transaction or deadline.get() is not None:
                raise fail("state_conflict")
            try:
                with bounded_work(monotonic() + 0.5), writer_attempt(db):
                    try:
                        with store.read_snapshot(owner) as private:
                            yield private
                    finally:
                        db.rollback()
            except TimeoutError:
                raise fail("rate_limited") from None
            except sqlite3.OperationalError as exc:
                code = (getattr(exc, "sqlite_errorcode", 0) or 0) & 255
                if code in (sqlite3.SQLITE_BUSY, sqlite3.SQLITE_LOCKED, sqlite3.SQLITE_INTERRUPT):
                    raise fail("rate_limited") from None
                raise

    def summaries(self, owner, ids, *, counts=True, selected=None):
        if not ids:
            return []
        hidden, archives = set(), {}
        for reserved in (False, False, True):
            with self.stable_validation(owner) if reserved else nullcontext():
                result = self._summaries(owner, ids, counts, selected, hidden, archives, reserved)
                if result is not None:
                    return result
            selected = None
        raise fail("state_conflict")

    def _summaries(self, owner, ids, counts, selected, hidden, archives, reserved):
        page, policies = self._checked_page(owner, ids, selected, None, counts)
        rows, refs = page.rows, page.sources
        runtime = self.runtime
        totals = {sid: row.get("message_count", 0) for sid, row in rows.items()}
        for sid, row in rows.items():
            if counts and row["archived_at"] is not None:
                key = (sid, row["cold_storage_key"], row["cold_sha256"])
                if reserved:
                    if not key[2] or key not in archives:
                        raise fail("state_conflict")
                    totals[sid] = archives[key]
                    continue
                with iter_cold_session(
                    runtime.kb_store, owner, sid, now=runtime.clock()
                ) as records:
                    totals[sid] = sum(r["table"] == "agent_messages" for r in records)
                    archives[key] = totals[sid]
        # Validate each distinct source graph under its live session policy.
        # A failure redacts only that session, never its neighbours.
        changed = False
        if any(refs.values()):
            with (
                runtime.kb_store.connection(owner) as db,
                runtime.control_store.connection() as control,
            ):
                before = read_stamp(db)
                # The same evidence can feed several sessions. Resolve each
                # history identity once within a single, bounded snapshot.
                # Check study policy and control grants for every session.
                with source_snapshot(db, runtime.journal) as graph:
                    for sid, keys in refs.items():
                        if not keys:
                            continue
                        try:
                            runtime.journal.verify_sources(
                                owner, keys, session_id=sid, db=db, control=control, graph=graph
                            )
                        except AgentRuntimeError:
                            hidden.add(sid)
                        graph.trim()
                # Denying an ancestor message needn't change a title or a
                # direct link. A concurrent commit must recheck the lineage.
                changed = read_stamp(db) != before
        current, current_policies = self._checked_page(owner, ids, None, page, counts)
        final, current_refs = current.rows, current.sources
        if any(final[sid]["study_id"] != rows[sid]["study_id"] for sid in ids):
            raise fail("not_found")
        for sid, row in rows.items():
            study = row["study_id"]
            if (refs[sid] or current_refs[sid]) and policies.get(study) != current_policies.get(
                study
            ):
                hidden.add(sid)
            if refs[sid].keys() - current_refs[sid].keys():
                # A removed link can no longer prove the original title safe.
                hidden.add(sid)
        if changed or rows != final or refs != current_refs:
            return None
        return [
            session_payload(
                dict(rows[sid], title="" if sid in hidden else rows[sid]["title"]),
                totals.get(sid, 0) if counts else None,
            )
            for sid in ids
        ]

    def summary(self, owner, session_id):
        return self.runtime.session_detail(owner, session_id, include_messages=False)

    def mutation_result(self, owner, session_id, epoch, session_hash):
        # Read only after releasing BOTH writers. This projection may need to
        # replay a new registry entry published by an unrelated file deletion.
        # Recheck the original login before the result crosses the HTTP boundary.
        payload = self.summary(owner, session_id)
        self.runtime.ledger.authorize(owner, epoch, auth_session_hash=session_hash)
        return payload

    def turn_page(self, db, session_id, *, turns_cursor=None, turns_limit=50, records=None):
        if type(turns_limit) is not int or turns_limit < 1:
            raise fail("invalid_request")
        limit = min(turns_limit, 100)
        after, pinned = _read_turn_cursor(session_id, turns_cursor)
        if records is None:
            where, args = "session_id=?", [session_id]
            if after is not None:
                where += " AND (created_at,turn_id)<(?,?)"
                args.extend(after)
            if pinned:
                where += " AND turn_id!=?"
                args.append(pinned)
            rows = [
                dict(row)
                for row in db.execute(
                    f"SELECT * FROM agent_turns WHERE {where} ORDER BY created_at DESC,turn_id DESC LIMIT ?",
                    (*args, limit + 1),
                )
            ]
            active = (
                db.execute(
                    "SELECT * FROM agent_turns WHERE session_id=? AND state IN ('prepared','running') ORDER BY created_at DESC,turn_id DESC LIMIT 1",
                    (session_id,),
                ).fetchone()
                if turns_cursor is None
                else None
            )
        else:
            rows = nlargest(
                limit + 1,
                (
                    record["row"]
                    for record in records
                    if record["table"] == "agent_turns"
                    and record["row"]["turn_id"] != pinned
                    and (
                        after is None
                        or (record["row"]["created_at"], record["row"]["turn_id"]) < tuple(after)
                    )
                ),
                key=lambda row: (row["created_at"], row["turn_id"]),
            )
            active = None  # Cold archival excludes sessions with active turns.
        injected = active is not None and active["turn_id"] not in {
            row["turn_id"] for row in rows[:limit]
        }
        normal = rows[: limit - int(injected)]
        if injected:
            pinned = active["turn_id"]
        boundary = [normal[-1]["created_at"], normal[-1]["turn_id"]] if normal else after
        next_cursor = (
            _turn_cursor(session_id, boundary, pinned) if len(rows) > len(normal) else None
        )
        return ([dict(active)] if injected else []) + normal, next_cursor

    def rename(self, owner, session_id, title, epoch, session_hash):
        if (
            not isinstance(title, str)
            or not 1 <= len(title.strip()) <= 200
            or re.search(r"[\x00-\x1f\x7f-\x9f\ud800-\udfff]", title)
        ):
            raise fail("invalid_request")
        title = title.strip()
        service = self.runtime
        with service.control_store.transaction() as control:
            service.ledger.authorize(
                owner, epoch, write=True, auth_session_hash=session_hash, db=control
            )
            with service.kb_store.transaction(owner) as db:
                session = service.live_session(owner, session_id)
                if session["archived_at"] is not None:
                    raise fail("state_conflict")
                now = service.clock()
                db.execute(
                    "UPDATE agent_sessions SET title=?,title_origin='manual',last_active_at=? WHERE session_id=?",
                    (title, now, session_id),
                )
                key = "session:" + session_id
                db.execute(
                    "UPDATE kb_sources SET title=?,updated_at=? WHERE source_key=?",
                    (title, now, key),
                )
                # The external-content FTS trigger updates just these rows.
                roots = db.execute(
                    "SELECT node_id,body FROM kb_nodes WHERE source_id=? AND level=1", (key,)
                ).fetchall()
                for row in roots:
                    db.execute(
                        "UPDATE kb_nodes SET title=?,search_text=?,updated_at=? WHERE node_id=?",
                        (title, build_search_text(title + "\n" + row["body"]), now, row["node_id"]),
                    )
                service.ledger.authorize(
                    owner, epoch, write=True, auth_session_hash=session_hash, db=control
                )
                service.kb_store._bump(db)
        return self.mutation_result(owner, session_id, epoch, session_hash)

    def move(
        self,
        owner,
        session_id,
        study_id,
        epoch,
        session_hash,
        *,
        expected_study_id=_UNSPECIFIED_PROJECT,
    ):
        # Explicit null with an expected scope moves the session out of a project.
        if study_id is not None or expected_study_id is _UNSPECIFIED_PROJECT:
            study_id = uuid_id(study_id)
        if expected_study_id is not _UNSPECIFIED_PROJECT and expected_study_id is not None:
            expected_study_id = uuid_id(expected_study_id)
        service = self.runtime
        # Use the same control -> private writer order as turn reservation and deletion.
        # Holding both writers prevents a turn or project deletion racing the move.
        with service.control_store.transaction() as control:
            service.ledger.authorize(
                owner, epoch, write=True, auth_session_hash=session_hash, db=control
            )
            if (
                study_id is not None
                and not control.execute(
                    "SELECT 1 FROM wb_research_studies WHERE id=? AND owner_user_id=?",
                    (study_id, owner),
                ).fetchone()
            ):
                raise fail("not_found")
            with service.kb_store.transaction(owner) as db:
                session = service.live_session(owner, session_id)
                if session["archived_at"] is not None:
                    raise fail("state_conflict")
                if session["study_id"] != study_id:
                    if (
                        expected_study_id is not _UNSPECIFIED_PROJECT
                        and session["study_id"] != expected_study_id
                    ):
                        raise fail("state_conflict")
                    if (
                        control.execute(
                            "SELECT 1 FROM wb_agent_usage_ledger WHERE owner_user_id=? AND session_id=? AND state IN ('reserved','running')",
                            (owner, session_id),
                        ).fetchone()
                        or db.execute(
                            "SELECT 1 FROM agent_turns WHERE session_id=? AND state IN ('prepared','running')",
                            (session_id,),
                        ).fetchone()
                    ):
                        raise fail("state_conflict")
                    now = service.clock()
                    db.execute(
                        "UPDATE agent_sessions SET study_id=?,last_active_at=?,notepad_json='{}' WHERE session_id=?",
                        (study_id, now, session_id),
                    )
                    db.execute(
                        "DELETE FROM agent_source_refs WHERE target_type='notepad' AND target_id=?",
                        (session_id,),
                    )
                    # Move only the session's history index. Reports, notes, memories and
                    # source edges keep their original provenance and retention policy.
                    source_key = "session:" + session_id
                    db.execute(
                        "UPDATE kb_sources SET study_id=?,updated_at=? WHERE source_key=?",
                        (study_id, now, source_key),
                    )
                    db.execute(
                        "UPDATE kb_nodes SET study_id=?,updated_at=? WHERE source_id=?",
                        (study_id, now, source_key),
                    )
                    service.ledger.authorize(
                        owner, epoch, write=True, auth_session_hash=session_hash, db=control
                    )
                    service.kb_store._bump(db)
        return self.mutation_result(owner, session_id, epoch, session_hash)

    async def delete(self, owner, session_id, epoch, session_hash):
        service = self.runtime
        loop = asyncio.get_running_loop()
        tasks = set()

        def notify(targets):
            # Only the event loop may touch execution state or cancel Tasks.
            loop.call_soon_threadsafe(self._cancel_states, owner, frozenset(targets), tasks)

        async with service.requests.admitted(service, owner, "write") as dispatch:
            targets = await dispatch(
                lambda worker: worker.sessions._delete(
                    owner, session_id, epoch, session_hash, notify
                )
            )
            # Include streams admitted during the prepare phase. The denial is
            # now durable, so no further execution can enter this closure.
            self._cancel_states(owner, targets, tasks)
            if tasks:
                await asyncio.gather(*tasks, return_exceptions=True)
            return await dispatch(
                lambda worker: worker.sessions._settle_delete(owner, session_id, targets)
            )

    def _delete(self, owner, session_id, epoch, session_hash, notify):
        service = self.runtime
        # Recover earlier, already authorized receipts first. This does not
        # authorize a new deletion. In particular, do not reserve the global
        # control writer while decoding a large private archive collection.
        service.ledger.authorize(owner, epoch, write=True, auth_session_hash=session_hash)
        self._recover_deletion(owner, session_id)
        with deletion_index(session_id) as index:
            with (
                service.kb_store.connection(owner) as private,
                _cold_operations_lock(service.kb_store, owner),
            ):
                heads = self._archive_heads(private)
                self._index_archives(heads, owner, index)
            return self._commit_deletion(
                owner, session_id, epoch, session_hash, notify, index, heads
            )

    def _recover_deletion(self, owner, session_id):
        service = self.runtime
        # Recover only SQL intents belonging to this deletion's closure.
        # Native loading takes its own file lock, so do it before acquiring
        # the publication lock below. Read raw records again under that lock
        # for erasure: the loader's redacted view is not physical erasure.
        with service.kb_store.connection(owner) as private:
            pending = private.execute(
                "SELECT cursor FROM note_sync_cursors WHERE source_app=?",
                (_DELETE_INTENT + session_id,),
            ).fetchone()
            _, recovery_targets = hot_provenance(private, session_id)
            if pending:
                recovery_targets.update(tuple(t) for t in json.loads(pending[0])["targets"])
            recovery_sessions = {
                identity for kind, identity in recovery_targets if kind == "session"
            }
            with _cold_operations_lock(service.kb_store, owner):
                self._retire_completed_rewrites(private, owner)
                self._recover_rewrites(private, owner, recovery_sessions)
            for target in recovery_sessions - {session_id}:
                row = private.execute(
                    "SELECT 1 FROM agent_sessions WHERE session_id=? AND deleted_at IS NULL AND archived_at IS NOT NULL AND cold_storage_key IS NOT NULL",
                    (target,),
                ).fetchone()
                if row:
                    with iter_cold_session(service.kb_store, owner, target, budget_timeout=0):
                        # This load is only needed to replay cold recovery intents.
                        pass

    def _commit_deletion(self, owner, session_id, epoch, session_hash, notify, index, heads):
        service = self.runtime
        with service.control_store.transaction() as control:
            service.ledger.authorize(
                owner, epoch, write=True, auth_session_hash=session_hash, db=control
            )
            # Same lock order as cold archival: private checkout, then file lock.
            with (
                service.kb_store.connection(owner) as private,
                _cold_operations_lock(service.kb_store, owner),
            ):
                session = private.execute(
                    "SELECT * FROM agent_sessions WHERE session_id=?", (session_id,)
                ).fetchone()
                pending = private.execute(
                    "SELECT cursor FROM note_sync_cursors WHERE source_app=?",
                    (_DELETE_INTENT + session_id,),
                ).fetchone()
                deleted = session is not None and (
                    session["deleted_at"] is not None
                    or private.execute(
                        "SELECT 1 FROM kb_tombstones WHERE source_type='session' AND source_id=? AND permanently_blocked=1",
                        (session_id,),
                    ).fetchone()
                )
                if session is None or (deleted and pending is None):
                    raise fail("not_found")
                # An archive can be published or rewritten between locks.
                # Use exactly the generations indexed at preflight, or stop
                # before admitting a new revocation.
                if self._archive_heads(private) != heads:
                    raise fail("state_conflict")
                now = service.clock()
                _record_session_revocation(service, owner, session_id, self.revocation_recorder)
                service.tree_cache.invalidate_owner(owner)
                intent = json.loads(pending[0]) if pending else None
                with service.kb_store.transaction(owner) as db:
                    source_keys, targets = index.resolve(db, intent)
                    intent = dict(
                        sourceKeys=sorted(source_keys),
                        targets=sorted(targets),
                        coldKey=intent["coldKey"] if intent else session["cold_storage_key"],
                    )
                    # Denial and the recovery receipt must land before any cold
                    # I/O or cancellation can let another runtime copy evidence.
                    self._deny(db, "session", session_id, now)
                    for row in db.execute(
                        "SELECT memory_id FROM agent_memories WHERE session_id=?", (session_id,)
                    ).fetchall():
                        self._deny(db, "memory", row[0], now)
                    db.execute(
                        "UPDATE agent_sessions SET deleted_at=? WHERE session_id=?",
                        (now, session_id),
                    )
                    _save_intent(db, _DELETE_INTENT + session_id, intent, now)
                    notify(targets)
                    # Retire the old derived summary sources now as well. Native
                    # cold recovery must not mistake a denied summary source for
                    # deletion of all independent records in its live session.
                    source_keys, targets = self._erase_closure(
                        db, session_id, now, index, source_keys, targets
                    )
                    intent.update(sourceKeys=sorted(source_keys), targets=sorted(targets))
                    _save_intent(db, _DELETE_INTENT + session_id, intent, now)
                    notify(targets)
                    # The target is being erased in full, so its SQL rewrite must
                    # never be replayed after its archive pointer is cleared.
                    db.execute(
                        "DELETE FROM note_sync_cursors WHERE source_app=?",
                        (_REWRITE_INTENT + session_id,),
                    )
                # An unfinished target journal can be discarded only after the
                # deletion is durable, and before clearing/unlinking its archive.
                self._retire_completed_rewrites(private, owner)
                self._rewrite_archives(owner, index, targets)
                rewritten = targets
                with service.kb_store.transaction(owner) as db:
                    control.execute(
                        "DELETE FROM wb_agent_stream_leases WHERE turn_id IN (SELECT turn_id FROM wb_agent_usage_ledger WHERE owner_user_id=? AND session_id=?)",
                        (owner, session_id),
                    )
                    control.execute(
                        "UPDATE wb_agent_usage_ledger SET state='released',charged_turn=0,settled_at=? WHERE owner_user_id=? AND session_id=? AND state='reserved' AND started=0 AND NOT EXISTS (SELECT 1 FROM wb_agent_calls c WHERE c.turn_id=wb_agent_usage_ledger.turn_id)",
                        (now, owner, session_id),
                    )
                    # Include every write committed since the prepare snapshot,
                    # retaining its edges even after native archive recovery.
                    source_keys, targets = index.resolve(db, intent)
                    notify(targets)
                    source_keys, targets = self._erase_closure(
                        db, session_id, now, index, source_keys, targets
                    )
                    notify(targets)
                    if targets != rewritten:
                        # Keep any late dependency in the crash receipt until
                        # its cold copies have also been durably scrubbed.
                        intent.update(sourceKeys=sorted(source_keys), targets=sorted(targets))
                        _save_intent(db, _DELETE_INTENT + session_id, intent, now)
                    db.execute(
                        "UPDATE agent_sessions SET deleted_at=?,title='',summary='',notepad_json='{}',cold_storage_key=NULL,cold_sha256=NULL WHERE session_id=?",
                        (now, session_id),
                    )
                    service.ledger.authorize(
                        owner, epoch, write=True, auth_session_hash=session_hash, db=control
                    )
                    service.kb_store._bump(db, generation=True)
                    db.execute("INSERT INTO kb_nodes_fts(kb_nodes_fts) VALUES('rebuild')")
                if targets != rewritten:
                    self._rewrite_archives(owner, index, targets)
                key = intent["coldKey"]
                if key:
                    if key.rsplit("/", 1)[-1] != session_id + ".jsonl.gz":
                        raise fail("state_conflict")
                    try:
                        with _cold_directory(service.kb_store, owner, key) as (directory, name):
                            os.unlink(name, dir_fd=directory)
                            os.fsync(directory)
                    except FileNotFoundError:
                        pass
                # secure_delete removes old cells; checkpoint also discards their
                # previous WAL images before reporting completed erasure.
                private.execute("PRAGMA wal_checkpoint(TRUNCATE)")
        return targets

    def _settle_delete(self, owner, session_id, targets):
        service = self.runtime
        service.ledger.settle_deleted_session(owner, session_id)
        with service.kb_store.connection(owner) as db:
            turns = [identity for kind, identity in targets if kind == "turn"]
            cancelled = set()
            for start in range(0, len(turns), 500):
                page = turns[start : start + 500]
                ids = ",".join("?" for _ in page)
                cancelled.update(
                    row[0]
                    for row in db.execute(
                        f"SELECT turn_id FROM agent_turns WHERE state='cancelled' AND turn_id IN ({ids})",
                        page,
                    )
                )
        service.ledger.settle_cancelled_turns(owner, cancelled)
        # The control commit and cold cleanup must both precede this receipt.
        with service.kb_store.transaction(owner) as db:
            db.execute(
                "DELETE FROM note_sync_cursors WHERE source_app=?", (_DELETE_INTENT + session_id,)
            )
        return dict(sessionId=session_id, deleted=True)

    @staticmethod
    def _deny(db, kind, identity, now):
        for key in (identity, f"{kind}:{identity}"):
            db.execute(
                "INSERT INTO kb_tombstones VALUES(?,?,1,1,?) ON CONFLICT(source_type,source_id) DO UPDATE SET permanently_blocked=1",
                (kind, key, now),
            )

    def _cancel_states(self, owner, targets, tasks):
        sessions = {identity for kind, identity in targets if kind == "session"}
        for state in list(self.runtime.states.values()):
            if state.owner_user_id != owner or state.session_id not in sessions:
                continue
            state.allow_new_side_effects = False
            state.revoked_event.set()
            state.superseded_event.set()
            state.cancel_event.set()
            state.thread_cancel_event.set()
            state.connected.set()
            if not state.terminal:
                state.terminal = state.cancelled = True
            for task in (state.task, state.monitor, state.watcher):
                if task is not None and task is not asyncio.current_task() and task not in tasks:
                    if not task.done():
                        task.cancel()
                    tasks.add(task)

    @staticmethod
    def _archive_heads(db):
        return {
            row[0]: (row[1], row[2])
            for row in db.execute(
                "SELECT session_id,cold_storage_key,cold_sha256 FROM agent_sessions WHERE archived_at IS NOT NULL AND cold_storage_key IS NOT NULL AND deleted_at IS NULL"
            )
        }

    def _index_archives(self, heads, owner, index):
        for session_id, (key, digest) in heads.items():
            session = dict(session_id=session_id, cold_storage_key=key, cold_sha256=digest)
            reading = False
            try:
                if key.rsplit("/", 1)[-1] != session["session_id"] + ".jsonl.gz":
                    raise ColdArchiveError("cold session identity mismatch")
                with locked_archive(self.runtime.kb_store, owner, key, digest) as records:
                    reading = True
                    index.index_archive(session, records)
            except ColdArchiveError as error:
                # A corrupt target can be unlinked in its entirety. Never skip
                # a partial edge scan, a missing budget, or another owner's data.
                if (
                    reading
                    or error.code == "cold_budget_exhausted"
                    or session["session_id"] != index.deleting
                ):
                    raise fail("state_conflict") from None

    def _retire_completed_rewrites(self, db, owner):
        # Caller holds the cold-operations lock. Native recovery expects a live
        # archive pointer even when the rewrite's hash commit already succeeded.
        # Retire those receipts before deletion can invalidate that pointer.
        kb = self.runtime.kb_store
        try:
            with _intent_directory(kb, owner) as directory:
                retired = []
                for name in sorted(os.listdir(directory)):
                    if not name.endswith(".json"):
                        continue
                    try:
                        fd = _regular_file(directory, name, os.O_RDONLY)
                        with os.fdopen(fd, "rb") as stream:
                            encoded = stream.read(16385)
                        if len(encoded) > 16384:
                            raise ValueError("oversized rewrite intent")
                        intent = json.loads(encoded)
                        if (
                            not isinstance(intent, dict)
                            or set(intent)
                            != {
                                "session_id",
                                "cold_storage_key",
                                "old_sha256",
                                "new_sha256",
                                "staged_name",
                            }
                            or any(not isinstance(value, str) for value in intent.values())
                            or intent["session_id"] != name[:-5]
                            or not _COLD_KEY.fullmatch(intent["cold_storage_key"])
                        ):
                            raise ValueError("invalid rewrite identity")
                        filename = intent["cold_storage_key"].rsplit("/", 1)[1]
                        if (
                            filename != intent["session_id"] + ".jsonl.gz"
                            or not re.fullmatch(
                                re.escape(filename) + r"\.[0-9a-f]{32}\.tmp", intent["staged_name"]
                            )
                            or any(
                                not re.fullmatch(r"[0-9a-f]{64}", intent[key])
                                for key in ("old_sha256", "new_sha256")
                            )
                        ):
                            raise ValueError("invalid rewrite staging name or digest")
                    except (ValueError, TypeError, OSError) as exc:
                        raise ColdArchiveError("invalid cold rewrite intent") from exc
                    row = db.execute(
                        "SELECT cold_storage_key,cold_sha256,deleted_at,archived_at FROM agent_sessions WHERE session_id=?",
                        (intent["session_id"],),
                    ).fetchone()
                    if (
                        row is None
                        or row[0] is None
                        or row[2] is not None
                        or row[3] is None
                        or (row[0] == intent["cold_storage_key"] and row[1] == intent["new_sha256"])
                    ):
                        retired.append((name, intent))
                # Validate every journal before unlinking. Both directory helpers
                # anchor traversal in private_user_directory with O_NOFOLLOW;
                # unlink of the validated staging basename never follows symlinks.
                for name, intent in retired:
                    try:
                        with _cold_directory(kb, owner, intent["cold_storage_key"]) as (cold, _):
                            os.unlink(intent["staged_name"], dir_fd=cold)
                            os.fsync(cold)
                    except FileNotFoundError:
                        pass
                    os.unlink(name, dir_fd=directory)
                    os.fsync(directory)
        except FileNotFoundError:
            return

    def _recover_rewrites(self, db, owner, session_ids):
        for session_id in sorted(session_ids):
            row = db.execute(
                "SELECT cursor FROM note_sync_cursors WHERE source_app=?",
                (_REWRITE_INTENT + session_id,),
            ).fetchone()
            if row:
                self._finish_rewrite(owner, json.loads(row[0]))

    def _finish_rewrite(self, owner, intent):
        kb = self.runtime.kb_store
        # Mirror the committed private intent in the cold loader's native recovery
        # journal, so independent loaders can recover without a DELETE retry.
        with kb.transaction(owner) as db:
            row = db.execute(
                "SELECT cold_storage_key,cold_sha256,deleted_at,archived_at FROM agent_sessions WHERE session_id=?",
                (intent["session_id"],),
            ).fetchone()
            if (
                row is None
                or row[0] != intent["cold_storage_key"]
                or row[2] is not None
                or row[3] is None
                or row[1] == intent["new_sha256"]
                or row[1] != intent["old_sha256"]
            ):
                # Native recovery or a later purge already advanced this pointer.
                # Never recreate a filesystem journal for an obsolete generation.
                db.execute(
                    "DELETE FROM note_sync_cursors WHERE source_app=?",
                    (_REWRITE_INTENT + intent["session_id"],),
                )
                return
            _write_intent(kb, owner, intent)
            with _cold_directory(kb, owner, intent["cold_storage_key"]) as (directory, filename):
                actual = _archive_hash(directory, filename)
                if actual != intent["new_sha256"]:
                    if (
                        actual != intent["old_sha256"]
                        or _archive_hash(directory, intent["staged_name"]) != intent["new_sha256"]
                    ):
                        raise ColdArchiveError("rewrite archive SHA-256 mismatch")
                    os.replace(
                        intent["staged_name"], filename, src_dir_fd=directory, dst_dir_fd=directory
                    )
                os.fsync(directory)
            db.execute(
                "UPDATE agent_sessions SET cold_sha256=? WHERE session_id=?",
                (intent["new_sha256"], intent["session_id"]),
            )
            db.execute(
                "DELETE FROM note_sync_cursors WHERE source_app=?",
                (_REWRITE_INTENT + intent["session_id"],),
            )
            kb._bump(db)
        _finish_rewrite(kb, owner, intent)

    @staticmethod
    def _scrub_records(records, targets):
        for record in records:
            row, table = record["row"], record["table"]
            if deletion_target(table, row) not in targets:
                yield record
                continue
            if table == "agent_turn_events":
                continue
            row = dict(row, source_redacted=True)
            if table == "agent_messages":
                row.update(body="", source_refs_json="[]")
            elif table == "agent_tool_calls":
                row.update(input_json="{}", output_json="{}", source_refs_json="[]")
            elif table == "agent_sessions":
                row.update(title="", summary="", notepad_json="{}", source_refs_json="[]")
            yield dict(table=table, row=row)

    def _rewrite_archives(self, owner, index, targets):
        kb = self.runtime.kb_store
        for session_id in sorted(index.affected):
            session = index.archives[session_id]
            if self.runtime.session(owner, session_id)["deleted_at"] is not None:
                continue
            key, digest = session["cold_storage_key"], session["cold_sha256"]
            with locked_archive(kb, owner, key, digest) as records:
                staged, sha = _stage_archive(kb, owner, key, self._scrub_records(records, targets))
            if sha == digest:
                with _cold_directory(kb, owner, key) as (directory, _):
                    _unlink_staging(directory, staged)
                continue
            intent = dict(
                session_id=session["session_id"],
                cold_storage_key=session["cold_storage_key"],
                old_sha256=session["cold_sha256"],
                new_sha256=sha,
                staged_name=staged,
            )
            # Protect staging from the cold sweeper even if this process dies
            # immediately after the private prepare commit. Publication still
            # waits for that commit while we hold the cold-operations lock.
            _write_intent(self.runtime.kb_store, owner, intent)
            with self.runtime.kb_store.transaction(owner) as db:
                _save_intent(
                    db, _REWRITE_INTENT + session["session_id"], intent, self.runtime.clock()
                )
            self._finish_rewrite(owner, intent)
            session["cold_sha256"] = sha

    def _erase_closure(self, db, session_id, now, index, source_keys, targets):
        # Undo can materialize a memory's tombstone source for the first time.
        # Resolve those real keys and their dependents before rewriting cold
        # archives, retaining the typed closure after its original edges vanish.
        while True:
            self._erase(db, session_id, now, source_keys=source_keys, targets=targets)
            expanded = index.resolve(db, dict(sourceKeys=source_keys, targets=targets))
            if expanded == (source_keys, targets):
                return source_keys, targets
            source_keys, targets = expanded

    def _erase(self, db, session_id, now, *, source_keys=None, targets=None):
        kb = self.runtime.kb_store
        if source_keys is None:
            source_keys, targets = hot_provenance(db, session_id)
        nodes = {identity for kind, identity in targets if kind == "node"}
        for kind, target in targets:
            if kind == "memory":
                kb._undo_memory(db, target, now)
                db.execute(
                    "DELETE FROM note_sync_cursors WHERE source_app=?",
                    ("@memory-v1:meta:" + target,),
                )
                db.execute(
                    "UPDATE agent_memories SET body='',source_refs_json='[]' WHERE memory_id=?",
                    (target,),
                )
            elif kind == "note":
                note = db.execute(
                    "SELECT * FROM highlight_notes WHERE note_id=?", (target,)
                ).fetchone()
                if note is not None:
                    owner = db.execute("SELECT owner_user_id FROM agent_kb_meta").fetchone()[0]
                    kb.delete_highlight_note(owner, target, version=note["version"] + 1, now=now)
            elif kind == "message":
                db.execute(
                    "UPDATE agent_messages SET body='',source_refs_json='[]' WHERE message_id=?",
                    (target,),
                )
            elif kind == "session":
                db.execute(
                    "UPDATE agent_sessions SET title='',summary='',notepad_json='{}' WHERE session_id=?",
                    (target,),
                )
            elif kind == "turn":
                db.execute(
                    "UPDATE agent_turns SET state='cancelled',completed_at=? WHERE turn_id=? AND state NOT IN ('completed','cancelled','failed')",
                    (now, target),
                )
            elif kind == "tool":
                db.execute(
                    "UPDATE agent_tool_calls SET input_json='{}',output_json='{}',source_refs_json='[]' WHERE call_id=?",
                    (target,),
                )
            elif kind == "event":
                turn, _, seq = target.rpartition(":")
                db.execute("DELETE FROM agent_turn_events WHERE turn_id=? AND seq=?", (turn, seq))
            # Object aliases stay in their typed domain; generic source denial
            # names only resolved keys, never an invented "source:" alias.
            tombstone_ids = {target} if kind == "source" else {target, f"{kind}:{target}"}
            if kind == "session" and target != session_id:
                # The live session must be able to publish a new clean summary.
                tombstone_ids.clear()
            # A source target can be the live session's reusable summary key.
            if (
                kind == "source"
                and target.startswith("session:")
                and target != "session:" + session_id
            ):
                tombstone_ids.clear()
            for identity in tombstone_ids:
                db.execute(
                    "INSERT INTO kb_tombstones VALUES(?,?,1,1,?) ON CONFLICT(source_type,source_id) DO UPDATE SET permanently_blocked=1",
                    (kind, identity, now),
                )
            db.execute(
                "DELETE FROM agent_source_refs WHERE target_type=? AND target_id=?", (kind, target)
            )
            if kind == "session":
                db.execute(
                    "DELETE FROM agent_source_refs WHERE target_type='notepad' AND target_id=?",
                    (target,),
                )
        kb._delete_nodes(db, nodes)
        for source in source_keys:
            row = db.execute(
                "SELECT source_type,source_id FROM kb_sources WHERE source_key=?", (source,)
            ).fetchone()
            if row:
                # Legacy outbox entries can name an object's raw source alias.
                # Resolve it while the source exists: another source's exact key
                # or an ambiguous cross-domain alias must remain untouched.
                db.execute(
                    "UPDATE kb_ingest_outbox SET state='cancelled',error_code='source_deleted' WHERE source_id=? AND state IN ('pending','running') AND NOT EXISTS (SELECT 1 FROM kb_sources WHERE source_key=?) AND NOT EXISTS (SELECT 1 FROM kb_sources WHERE source_id=? AND source_key!=?)",
                    (row["source_id"], row["source_id"], row["source_id"], source),
                )
                tombstone_ids = {source, row["source_id"]}
                if row["source_type"] == "session" and row["source_id"] != session_id:
                    tombstone_ids.clear()
                for identity in tombstone_ids:
                    db.execute(
                        "INSERT INTO kb_tombstones VALUES(?,?,1,1,?) ON CONFLICT(source_type,source_id) DO UPDATE SET permanently_blocked=1",
                        (row["source_type"], identity, now),
                    )
            # Erase note-owned wire metadata before dropping its source FK.
            for note in db.execute(
                "SELECT * FROM highlight_notes WHERE source_id=?", (source,)
            ).fetchall():
                owner = db.execute("SELECT owner_user_id FROM agent_kb_meta").fetchone()[0]
                kb.delete_highlight_note(
                    owner, note["note_id"], version=note["version"] + 1, now=now
                )
            db.execute("DELETE FROM highlight_notes WHERE source_id=?", (source,))
            db.execute(
                "DELETE FROM agent_source_refs WHERE source_id=? OR (target_type='source' AND target_id=?)",
                (source, source),
            )
            db.execute("DELETE FROM kb_sources WHERE source_key=?", (source,))
            db.execute(
                "UPDATE kb_ingest_outbox SET state='cancelled',error_code='source_deleted' WHERE source_id=? AND state IN ('pending','running')",
                (source,),
            )
        for identity in (session_id, "session:" + session_id):
            db.execute(
                "INSERT INTO kb_tombstones VALUES('session',?,1,1,?) ON CONFLICT(source_type,source_id) DO UPDATE SET permanently_blocked=1",
                (identity, now),
            )
        db.execute(
            "DELETE FROM agent_source_refs WHERE (target_type IN ('session','notepad') AND target_id=?) OR (target_type='message' AND target_id IN (SELECT message_id FROM agent_messages WHERE session_id=?)) OR (target_type='turn' AND target_id IN (SELECT turn_id FROM agent_turns WHERE session_id=?)) OR (target_type='tool' AND target_id IN (SELECT call_id FROM agent_tool_calls WHERE turn_id IN (SELECT turn_id FROM agent_turns WHERE session_id=?))) OR (target_type='event' AND EXISTS (SELECT 1 FROM agent_turns t WHERE t.session_id=? AND substr(target_id,1,length(t.turn_id)+1)=t.turn_id||':'))",
            (session_id,) * 5,
        )
        db.execute(
            "UPDATE agent_turns SET state='cancelled',completed_at=? WHERE session_id=? AND state NOT IN ('completed','cancelled','failed')",
            (now, session_id),
        )
        db.execute(
            "DELETE FROM agent_turn_events WHERE turn_id IN (SELECT turn_id FROM agent_turns WHERE session_id=?)",
            (session_id,),
        )
        # Drafts and runtime metadata are private content. Accepted Track 1 jobs,
        # studies, deliveries and accounting remain in the control DB untouched.
        db.execute(
            "DELETE FROM agent_tool_calls WHERE turn_id IN (SELECT turn_id FROM agent_turns WHERE session_id=?)",
            (session_id,),
        )
        db.execute("DELETE FROM agent_messages WHERE session_id=?", (session_id,))
