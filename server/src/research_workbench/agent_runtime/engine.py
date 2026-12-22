"""Owner-only agent orchestration, read-only skills, and source reauthorization.

Injected answer generators are trusted server adapters, called as
``generator(context=SkillContext, query=str, evidence=SkillOutput)``. They return
text or {text, citations, memory_proposals}; async iterables of those values are
also supported. Paid adapters must use context.runtime.metered_client (or the
ledger call lifecycle), never perform unmetered provider I/O.
"""

from __future__ import annotations

import asyncio
import inspect
import json
from contextlib import ExitStack, contextmanager
from time import monotonic, time
from uuid import uuid4

from ..agent_storage.cold_retention import iter_cold_session, load_cold_session
from ..feedback_lookup import (
    verify_feedback_source,
)
from ..public_content_source import SourceResolutionError
from ..request_timing import stage, stage_sample
from ..retrieval.decision_rag import (
    CircuitBreaker,
)
from ..retrieval.tree_builder import (
    build_session_tree,
)
from ..retrieval.tree_cache import KBTreeCache
from .answer_llm import deterministic_answer
from .auto_retrieval import (
    direct_selection,
    names_selection,
)
from .conversation_history import message_sources
from .ledger import AgentLedgerManager
from .reference_contract import ReferenceResolver, clean_string, public_url
from .session_history import HistoryPage, check_messages, ledger_rows
from .session_service import SessionService, closing_cold_records, session_payload
from .skill_contract import (
    SkillContext,
    SkillNotAllowedError,
    SkillOutput,
    requested_skill,
)
from .skills import SkillRuntime
from .sse import (
    CONTENT_EVENTS,
    DEFAULT_SETTINGS,
    REPLAY_EVENTS,
    REPLAY_SECONDS,
    SAFE_ERROR_MESSAGES,
    TERMINAL_STATES,
    AgentRuntimeError,
    EventJournal,
    StreamCoordinator,
    TurnRuntimeState,
    fail,
    json_line,
    observe_lifecycle,
    safe_error_payload,
    split_message_delta_chunks,
    utc_iso,
)

_RETRYABLE_TURN_ERRORS = frozenset(
    {
        "cancelled",
        "stream_start_timeout",
        "provider_unavailable",
        "local_file_context_too_large",
        "answer_timeout",
        "answer_stream_interrupted",
        "answer_invalid_response",
        "answer_empty",
        "tool_failed",
        "internal_error",
        "rate_limited",
        "quota_exceeded",
        "site_budget_exhausted",
        "stream_conflict",
    }
)


class AgentRuntimeService:
    max_terminal_states = 128

    @property
    def _context_slots(self):
        # An ASGI app can be hosted by independent event loops in tests.
        loop = asyncio.get_running_loop()
        if getattr(self._slots, "loop", None) is not loop:
            self._slots.loop = loop
            self._slots.context = asyncio.Semaphore(2)
            self._slots.stream = asyncio.Semaphore(4)
        return self._slots.context

    def __init__(
        self,
        *,
        control_store,
        kb_store,
        research_store=None,
        systemone_client=None,
        answer_generator=None,
        memory_config=None,
        memory_client=None,
        legacy_memory_proposals=False,
        skill_registry=None,
        auth_config=None,
        clock=time,
        heartbeat_seconds=15.0,
        disconnect_grace_seconds=15.0,
        research_draft_creator=None,
        tree_cache=None,
        public_daily_provider=None,
        revocation_recorder=None,
    ):
        from threading import local

        from .request_work import AgentRequests

        self.requests = AgentRequests()
        self._slots = local()
        self.control_store, self.kb_store, self.research_store = (
            control_store,
            kb_store,
            research_store,
        )
        self.systemone_client, self.answer_generator, self.auth_config = (
            systemone_client,
            answer_generator,
            auth_config,
        )
        self.research_draft_creator = research_draft_creator
        from .memory_extraction import MemoryExtractionConfig

        self.memory_config = memory_config or MemoryExtractionConfig()
        self.memory_client = memory_client
        self.legacy_memory_proposals = legacy_memory_proposals
        self.clock, self.states = clock, {}
        self.public_daily_provider = public_daily_provider
        self.public_source_resolver = None
        self.feedback_store = None
        self.circuit_breaker = CircuitBreaker(clock=clock)
        self.ledger = AgentLedgerManager(control_store, kb_store, clock=clock)
        self.journal = EventJournal(
            kb_store,
            clock=clock,
            control_store=control_store,
            public_source_validator=self.verify_public_source,
            feedback_source_validator=lambda owner, source: verify_feedback_source(
                self.feedback_store, owner, source
            ),
        )
        self.streams = StreamCoordinator(
            self,
            heartbeat_seconds=heartbeat_seconds,
            disconnect_grace_seconds=disconnect_grace_seconds,
        )
        self.references = ReferenceResolver(self)
        self.tree_cache = tree_cache if tree_cache is not None else KBTreeCache()
        self.sessions = SessionService(self, revocation_recorder=revocation_recorder)
        self.skills = SkillRuntime(self, skill_registry)
        self._closed = False

    def session(self, owner, session_id, *, allow_pending_cleanup=True):
        # The router uses this owner lookup before DELETE. An unfinished deletion
        # must pass that preflight; every content/execution consumer uses live_session.
        with self.kb_store.connection(owner) as db:
            row = db.execute(
                "SELECT * FROM agent_sessions WHERE session_id=? AND (deleted_at IS NULL OR (? AND EXISTS (SELECT 1 FROM note_sync_cursors WHERE source_app=?)))",
                (session_id, allow_pending_cleanup, "@session-v1:delete:" + session_id),
            ).fetchone()
        if row is None:
            raise fail("not_found")
        return dict(row)

    def live_session(self, owner, session_id):
        return self.session(owner, session_id, allow_pending_cleanup=False)

    def project_settings(self, owner, study_id):
        with self.control_store.connection() as db:
            if not db.execute(
                "SELECT 1 FROM wb_research_studies WHERE id=? AND owner_user_id=?",
                (study_id, owner),
            ).fetchone():
                raise fail("not_found")
        settings = self.control_store.get_project_settings(owner, study_id)
        return {
            key: bool(settings[key]) if settings else value
            for key, value in DEFAULT_SETTINGS.items()
        }

    def authorize_state(self, state, *, auth_session_hash=None, write=True, db=None):
        return self.ledger.authorize(
            state.owner_user_id,
            state.authz_version,
            write=write,
            auth_session_hash=auth_session_hash or state.auth_session_hash,
            db=db,
        )

    def check_side_effects(self, state):
        with (
            self.control_store.connection() as control,
            self.kb_store.connection(state.owner_user_id) as db,
        ):
            return self._check_side_effects(state, control, db)

    def _check_side_effects(self, state, control, db):
        self.authorize_state(state, write=True, db=control)
        private = db.execute(
            "SELECT state FROM agent_turns WHERE turn_id=?", (state.turn_id,)
        ).fetchone()
        meta = self.journal.metadata(db, state.turn_id)
        state.cancelled |= bool(meta.get("cancelRequested"))
        if private is None or private[0] in TERMINAL_STATES:
            state.terminal = True
            state.cancelled = private is None or private[0] == "cancelled"
            state.allow_new_side_effects = False
        if state.terminal or state.cancelled or state.cancel_event.is_set():
            raise asyncio.CancelledError
        lease = self.streams._apply_execution_connection(
            state, self.streams.execution_lease(control, state)
        )
        if not state.allow_new_side_effects:
            raise fail("stream_conflict")
        return lease

    async def wait_connected(self, state):
        from .context_work import stream_work

        while True:
            if state.terminal or state.cancelled or state.cancel_event.is_set():
                raise asyncio.CancelledError
            owner = (state.connection_id, state.fence)
            try:
                # This is a read-only admission check. A disconnect can land
                # during any of its reads. Pause on a lost lease without treating
                # the turn as failed or retrying an operation with side effects.
                lease = await stream_work(
                    self, state, lambda worker, snapshot: worker.check_side_effects(snapshot)
                )
            except AgentRuntimeError as exc:
                if exc.code != "stream_conflict":
                    raise
            else:
                if state.cancel_event.is_set() or state.cancelled or state.terminal:
                    raise asyncio.CancelledError
                if owner == (state.connection_id, state.fence):
                    self.streams._apply_execution_connection(state, lease)
                    if state.allow_new_side_effects:
                        return
            await self.reconcile_disconnect_deadline(state.turn_id)
            try:
                await asyncio.wait_for(state.connected.wait(), timeout=self.streams.tick)
            except TimeoutError:
                pass

    @staticmethod
    def track_sources(state, source_ids, retained_source_ids=()):
        state.source_ids.update(source_ids)
        state.excerpt_source_ids.update(set(source_ids) - set(retained_source_ids))
        state.retained_source_ids.update(retained_source_ids)
        state.retained_source_ids.difference_update(state.excerpt_source_ids)

    def verify_public_source(self, source):
        from .public_provenance import verify

        return verify(self.public_source_resolver, source)

    def register_public_source(self, state, target, text):
        from .public_provenance import register

        return register(self, state, [(target, text)])[0]

    def verify_sources(
        self,
        state,
        source_ids,
        *,
        excerpt=True,
        retained_source_ids=None,
        db=None,
        control=None,
        authorized=False,
    ):
        # A batch owns both connections and one fresh authorization snapshot.
        if db is None or control is None:
            with ExitStack() as stack:
                db = (
                    db
                    if db is not None
                    else stack.enter_context(self.kb_store.connection(state.owner_user_id))
                )
                control = (
                    control
                    if control is not None
                    else stack.enter_context(self.control_store.connection())
                )
                return self.verify_sources(
                    state,
                    source_ids,
                    excerpt=excerpt,
                    retained_source_ids=retained_source_ids,
                    db=db,
                    control=control,
                    authorized=authorized,
                )
        if not authorized:
            self.authorize_state(state, write=True, db=control)
        try:
            self.kb_store._session(db, state.session_id, writable=False)
        except ValueError:
            raise fail("not_found") from None
        from ..local_files.policy import verify_selected_versions

        verify_selected_versions(db, control, state)
        for item in state.public_sources.values():
            try:
                if self.public_source_resolver is None:
                    raise SourceResolutionError("source_unavailable")
                self.public_source_resolver.verified_text(
                    item["target"], expected_text=item["text"]
                )
            except SourceResolutionError:
                raise fail("not_found") from None
        for chip in state.references:
            if chip["kind"] == "public_selection":
                self.references.public_selection(chip)
            elif chip["kind"] == "section" and "anchor" in chip:
                self.references.private_selection(
                    state.owner_user_id, chip, context=SkillContext(self.skills, state)
                )
        refs, archived = self.journal.verify_sources(
            state.owner_user_id,
            source_ids,
            excerpt=excerpt,
            retained_source_ids=state.retained_source_ids
            if retained_source_ids is None
            else retained_source_ids,
            session_id=state.session_id,
            db=db,
            control=control,
        )
        from ..local_files.retrieval import filter_refs

        filter_refs(SkillContext(self.skills, state), db, refs)
        return refs, archived

    def finalize_completed_turn(self, owner, turn_id):
        with self.kb_store.connection(owner) as db:
            meta = self.journal.metadata(db, turn_id)
            private = db.execute(
                "SELECT state FROM agent_turns WHERE turn_id=?", (turn_id,)
            ).fetchone()
        if private is None or private[0] not in TERMINAL_STATES:
            raise fail("idempotency_conflict")
        settlement = self.ledger.settle_turn_if_reconciled(
            turn_id,
            error_code=meta.get("errorCode"),
            finalize_optional=True,
            provably_unsent=getattr(self.states.get(turn_id), "memory_unsent_calls", ()),
        )
        appended = False
        if meta.get("completionPending"):
            with self.kb_store.transaction(owner) as db:
                # A competing recovery may already have appended the terminal.
                current = self.journal.metadata(db, turn_id)
                if current.get("completionPending"):
                    self.journal.append(
                        owner,
                        turn_id,
                        "turn.completed",
                        dict(status=private[0], settlementState=settlement["settlement_state"]),
                    )
                    appended = True
        if appended:
            observe_lifecycle(
                "terminal_settlement",
                at=self.clock(),
                turn_id=turn_id,
                reason=meta.get("errorCode"),
                status=settlement["settlement_state"],
            )
        return settlement

    def _state_records(self, owner, turn_id):
        ledger = self.ledger.turn(turn_id, owner_user_id=owner)
        session = self.live_session(owner, ledger["session_id"])
        if session["archived_at"] is not None:
            raise fail("stream_resume_unavailable")
        with self.kb_store.connection(owner) as db:
            turn = db.execute("SELECT * FROM agent_turns WHERE turn_id=?", (turn_id,)).fetchone()
            meta = self.journal.metadata(db, turn_id)
        if turn is None:
            raise fail("not_found")
        if ledger["state"] == "released" and turn["state"] not in TERMINAL_STATES:
            self.journal.append(
                owner,
                turn_id,
                "turn.completed",
                dict(status="cancelled", settlementState="settled"),
            )
            with self.kb_store.connection(owner) as db:
                turn = db.execute(
                    "SELECT * FROM agent_turns WHERE turn_id=?", (turn_id,)
                ).fetchone()
        if turn["state"] in TERMINAL_STATES and (
            ledger["state"] in {"reserved", "running"} or meta.get("completionPending")
        ):
            self.finalize_completed_turn(owner, turn_id)
        return dict(ledger), dict(turn), meta

    async def load_state(self, owner, turn_id):
        recover_answer = turn_id not in self.states

        def read(worker):
            records = worker._state_records(owner, turn_id)
            if (
                recover_answer
                and records[2].get("answerPersisted")
                and records[1]["state"] not in TERMINAL_STATES
            ):
                # Cold recovery commits stay in the thread that owns its handles.
                worker.state(owner, turn_id, records=records)
                records = worker._state_records(owner, turn_id)
            return records

        records = await self.requests.run(self, owner, read, lane="control")
        return self.state(owner, turn_id, records=records)

    def state(self, owner, turn_id, *, records=None):
        ledger, turn, meta = records if records is not None else self._state_records(owner, turn_id)
        state = self.states.get(turn_id)
        if state is None:
            state = TurnRuntimeState(turn_id, owner, ledger["session_id"], ledger["authz_version"])
            state.local_context_turn = hasattr(self, "interactive") or any(
                chip.get("kind") == "local_file"
                for chip in meta.get("request", {}).get("references", [])
            )
            state.terminal = turn["state"] in TERMINAL_STATES
            state.cancelled = turn["state"] == "cancelled" or bool(meta.get("cancelRequested"))
            state.fence = meta.get("fence", 0)
            state.disconnect_deadline = meta.get("disconnectDeadline")
            self.states[turn_id] = state
            if meta.get("answerPersisted") and not state.terminal:
                with self.kb_store.connection(owner) as db:
                    message = db.execute(
                        "SELECT source_refs_json FROM agent_messages WHERE message_id=?",
                        (f"{turn_id}:assistant",),
                    ).fetchone()
                    state.source_ids.update(json.loads(message[0]))
                self._complete_answer(state)
        elif turn["state"] in TERMINAL_STATES:
            state.terminal = True
            state.cancelled = turn["state"] == "cancelled"
            state.allow_new_side_effects = False
        self.prune_states()
        return state

    def prune_states(self):
        # Active executions and responses keep their exact state objects. Idle
        # terminal turns can always be reconstructed from their durable journal.
        terminal = [
            identity
            for identity, state in self.states.items()
            if state.terminal
            and state.connection_id is None
            and (state.task is None or state.task.done())
        ]
        for identity in terminal[: -self.max_terminal_states]:
            self.states.pop(identity, None)

    def _recovery_session(self, owner, session_id):
        self.ledger.authorize(owner)
        session = self.live_session(owner, session_id)
        with self.kb_store.connection(owner) as db:
            if db.execute(
                "SELECT 1 FROM kb_tombstones WHERE source_type='session' AND source_id IN (?,?) AND permanently_blocked=1",
                (session_id, "session:" + session_id),
            ).fetchone():
                raise fail("not_found")
        if session["study_id"]:
            self.project_settings(owner, session["study_id"])
            with self.control_store.connection() as db:
                if db.execute(
                    "SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?",
                    (session["study_id"],),
                ).fetchone():
                    raise fail("not_found")
        return session

    def _cold_turn_data(self, records, turn_ids):
        """Use only the storage loader's redacted view; never reopen raw archives."""
        result = {
            identity: dict(meta={}, user=None, high=0, first=None, error=None, sequences=set())
            for identity in turn_ids
        }
        cutoff = self.clock() - REPLAY_SECONDS
        for record in records:
            row, table = record["row"], record["table"]
            data = result.get(row.get("turn_id"))
            if data is None:
                continue
            if table == "agent_turns":
                data["turn"] = row
            elif table == "agent_messages" and row["role"] == "user":
                if data["user"] is None or row["message_id"] == row["turn_id"] + ":user":
                    data["user"] = row
            elif table == "agent_tool_calls" and row["call_id"] == row["turn_id"] + ":runtime":
                data["meta"] = json.loads(row["output_json"])
                data["redacted"] = row.get("source_redacted", False)
            elif table == "agent_turn_events":
                data["high"] = max(data["high"], row["seq"])
                if row["created_at"] >= cutoff:
                    data["sequences"].add(row["seq"])
                if row["event_type"] == "error":
                    prior = data["error"]
                    if prior is None or row["seq"] > prior[0]:
                        data["error"] = (row["seq"], json.loads(row["payload_json"]).get("code"))
        for data in result.values():
            sequences = data.pop("sequences")
            data["first"] = max(
                (seq for seq in sequences if seq - 1 not in sequences), default=None
            )
        return result

    def _recovery_ledger(self, owner, turn_id, data=None):
        with self.control_store.connection() as db:
            row = db.execute(
                "SELECT * FROM wb_agent_usage_ledger WHERE turn_id=?", (turn_id,)
            ).fetchone()
        if row is not None:
            if row["owner_user_id"] != owner:
                raise fail("not_found")
            return dict(row)
        # Old private history may predate the control ledger. Its owner-scoped
        # session proves read access, but absent accounting never proves settlement.
        turn = data.get("turn") if data else None
        if turn is None:
            with self.kb_store.connection(owner) as db:
                turn = db.execute(
                    "SELECT session_id FROM agent_turns WHERE turn_id=?", (turn_id,)
                ).fetchone()
        if turn is None:
            raise fail("not_found")
        return dict(
            session_id=turn["session_id"],
            state="pending",
            authz_version=self.ledger.authorize(owner)["authz_version"],
        )

    def _turn_data(self, owner, turn_id, *, ledger=None):
        with self.kb_store.connection(owner) as db:
            turn = db.execute("SELECT * FROM agent_turns WHERE turn_id=?", (turn_id,)).fetchone()
            if turn is None:
                if ledger is None:
                    raise fail("not_found")
                # A crash between reservation and private materialization is
                # readable without retrying phase 2 or inventing a user message.
                status = {
                    "reserved": "prepared",
                    "running": "running",
                    "released": "cancelled",
                }.get(ledger["state"], "failed" if ledger.get("error_code") else "completed")
                return dict(
                    turn=dict(
                        turn_id=turn_id,
                        session_id=ledger["session_id"],
                        state=status,
                        created_at=ledger["created_at"],
                        completed_at=ledger.get("settled_at"),
                    ),
                    meta={},
                    user=None,
                    high=0,
                    first=None,
                    error=None,
                )
            user = db.execute(
                "SELECT * FROM agent_messages WHERE turn_id=? AND role='user' ORDER BY (message_id=?) DESC,created_at,message_id LIMIT 1",
                (turn_id, turn_id + ":user"),
            ).fetchone()
            high, first = db.execute(
                "SELECT COALESCE(MAX(seq),0),MAX(CASE WHEN created_at>=? AND NOT EXISTS (SELECT 1 FROM agent_turn_events p WHERE p.turn_id=e.turn_id AND p.seq=e.seq-1 AND p.created_at>=?) THEN seq END) FROM agent_turn_events e WHERE turn_id=?",
                (self.clock() - REPLAY_SECONDS, self.clock() - REPLAY_SECONDS, turn_id),
            ).fetchone()
            error = db.execute(
                "SELECT seq,payload_json FROM agent_turn_events WHERE turn_id=? AND event_type='error' ORDER BY seq DESC LIMIT 1",
                (turn_id,),
            ).fetchone()
            return dict(
                turn=dict(turn),
                meta=self.journal.metadata(db, turn_id),
                user=dict(user) if user is not None else None,
                high=high,
                first=first,
                error=(error[0], json.loads(error[1]).get("code")) if error else None,
            )

    def _recovery_references(self, owner, request, context, *, redacted=False):
        if type(request) is not dict:
            return [], True
        chips = request.get("references", [])
        if redacted or type(chips) is not list or len(chips) > 16:
            return [], True
        valid, unavailable = [], False
        for chip in chips:
            try:
                # Persisted report chips must pin their original version. Missing
                # history is not permission to substitute the current version.
                if type(chip) is not dict or (
                    chip.get("kind") in {"report", "section"} and not chip.get("reportVersion")
                ):
                    raise fail("invalid_request")
                resolved = self.references.resolve(owner, [chip], context=context, resolved=True)[0]
                valid.append({key: value for key, value in resolved.items() if key != "nodeIds"})
            except AgentRuntimeError:
                unavailable = True
        return valid, unavailable

    def _retry_input(self, owner, session, data, references, context):
        """Reapply the create-request contract without executing a skill or reserving."""
        request, user = data["meta"].get("request", {}), data["user"]
        try:
            self.ledger.authorize(owner, write=True)
            if (
                session["archived_at"] is not None
                or data.get("redacted")
                or type(request) is not dict
                or "message" not in request
            ):
                return None
            with self.kb_store.connection(owner) as db:
                if db.execute(
                    "SELECT 1 FROM kb_tombstones WHERE source_type='message' AND source_id IN (?,?) AND permanently_blocked=1",
                    (context.turn_id + ":user", "message:" + context.turn_id + ":user"),
                ).fetchone():
                    return None
                refs = [
                    row[0]
                    for row in db.execute(
                        "SELECT source_id FROM agent_source_refs WHERE (target_type='turn' AND target_id=?) OR (target_type='tool' AND target_id=?)",
                        (context.turn_id, context.turn_id + ":runtime"),
                    )
                ]
                self.journal.verify_sources(owner, refs, session_id=context.session_id, db=db)
                if user is not None:
                    if user.get("source_redacted"):
                        return None
                    message_sources(self, owner, context.session_id, db, user)
            message = user["body"] if user is not None else request.get("message")
            if not isinstance(message, str) or not 1 <= len(message.strip()) <= 32000:
                return None
            retry = dict(message=message, references=references)
            if "excludedFileIds" in request:
                retry["excludedFileIds"] = request["excludedFileIds"]
            if "arguments" in request and "tool" not in request:
                return None
            if "tool" in request:
                tool, arguments = request["tool"], request.get("arguments", {})
                self.skills.registry.resolve(tool, arguments)
                self.references.revalidate_arguments(
                    owner,
                    tool,
                    arguments,
                    data["meta"].get("reportArgumentVersions"),
                    context=context,
                )
                # Explicit tool identities need the same owner/source checks as chips.
                effective = self.skills.reference_arguments(tool, arguments, references)
                if (
                    tool in {"decompose_report", "report_section_reader"}
                    and not any(key in arguments for key in ("reportId", "resourceId"))
                    and any(key in effective for key in ("reportId", "resourceId"))
                ):
                    self.references.report(
                        owner,
                        report_id=effective.get("reportId"),
                        resource_id=effective.get("resourceId"),
                        version=effective.get("reportVersion"),
                        json_pointer=effective.get("jsonPointer"),
                        section_id=effective.get("sectionId"),
                        context=context,
                    )
                if tool == "compare_reports" and not any(
                    key in arguments for key in ("reportIds", "resourceIds")
                ):
                    for key in ("reportIds", "resourceIds"):
                        if key in effective:
                            if type(effective[key]) is not list or len(effective[key]) > 16:
                                return None
                            for identity in effective[key]:
                                self.references.report(
                                    owner,
                                    **{
                                        "report_id"
                                        if key == "reportIds"
                                        else "resource_id": identity
                                    },
                                    version=next(
                                        chip["reportVersion"]
                                        for chip in references
                                        if chip.get("reportId") == identity
                                    ),
                                    context=context,
                                )
                if tool == "note_lookup" and effective.get("noteId"):
                    self.references.resolve(
                        owner,
                        [
                            dict(
                                id="retry-note",
                                kind="note",
                                label="Note",
                                noteId=effective["noteId"],
                            )
                        ],
                        context=context,
                    )
                if tool in {"research_query", "research_query_draft"}:
                    for key in ("projectId", "studyId"):
                        if arguments.get(key) is not None:
                            self.project_settings(owner, arguments[key])
                            with self.control_store.connection() as db:
                                if db.execute(
                                    "SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?",
                                    (arguments[key],),
                                ).fetchone():
                                    return None
                retry["tool"] = tool
                if "arguments" in request:
                    retry["arguments"] = arguments
            json_line(retry)
            return retry
        except (AgentRuntimeError, ValueError, TypeError, RecursionError):
            return None

    def turn_payload(self, owner, turn_id):
        """Owner-only durable projection. This path never hydrates execution state."""
        row = self._recovery_ledger(owner, turn_id)
        session = self._recovery_session(owner, row["session_id"])
        if session["archived_at"] is not None:
            with closing_cold_records(
                load_cold_session(self.kb_store, owner, row["session_id"], now=self.clock())
            ) as records:
                data = self._cold_turn_data(records, {turn_id})[turn_id]
        else:
            data = self._turn_data(owner, turn_id, ledger=row)
        payload = self._project_turn(owner, turn_id, session, row, data)
        self.revalidate_turn_payload(owner, payload)
        return payload

    def _project_turn(self, owner, turn_id, session, row, data):
        if "turn" not in data or data["turn"]["session_id"] != row["session_id"]:
            raise fail("not_found")
        turn, meta = data["turn"], data["meta"]
        if turn["state"] not in TERMINAL_STATES | {"prepared", "running"}:
            raise fail("internal_error")
        raw_error = next(
            (
                value
                for value in (
                    meta.get("publicErrorCode"),
                    meta.get("errorCode"),
                    row.get("error_code"),
                    data["error"][1] if data["error"] else None,
                )
                if value is not None
            ),
            None,
        )
        code = (
            raw_error
            if isinstance(raw_error, str) and raw_error in SAFE_ERROR_MESSAGES
            else "internal_error"
            if raw_error is not None or turn["state"] == "failed"
            else "cancelled"
            if turn["state"] == "cancelled"
            else None
        )
        high = max(data["high"], meta.get("lastSeq", 0))
        first = max(1, meta.get("firstSeq", 1), high - REPLAY_EVENTS + 1, data["first"] or high + 1)
        if data["high"] != high:
            first = high + 1  # A removed tail is not a replayable window.
        context = SkillContext(
            self.skills, TurnRuntimeState(turn_id, owner, row["session_id"], row["authz_version"])
        )
        request = meta.get("request", {})
        references, unavailable = self._recovery_references(
            owner, request, context, redacted=data.get("redacted", False)
        )
        # Native erasure may scrub the entire request record. Missing evidence
        # is unavailable; never reconstruct erased labels or retry options.
        unavailable |= type(request) is not dict or "message" not in request
        unavailable |= self._report_arguments_unavailable(owner, meta, context)
        payload = dict(
            turnId=turn_id,
            sessionId=row["session_id"],
            state=turn["state"],
            errorCode=code,
            retryable=False,
            settlementState="settled" if row["state"] in {"settled", "released"} else "pending",
            lastEventId=f"{turn_id}:{high}" if high else None,
            eventsUrl=f"/api/agent/turns/{turn_id}/events",
            createdAt=utc_iso(turn["created_at"]),
            completedAt=utc_iso(turn["completed_at"]) if turn["completed_at"] is not None else None,
            userMessageId=data["user"]["message_id"] if data["user"] is not None else None,
            requestedSkill=requested_skill(request),
            references=references,
            excludedFileIds=request.get("excludedFileIds", []) if type(request) is dict else [],
            sourceNotices=[],
            referencesUnavailable=unavailable,
            replayStartSeq=first,
            retryInput=None,
        )
        if (
            turn["state"] in {"failed", "cancelled"}
            and payload["settlementState"] == "settled"
            and not unavailable
            and code in _RETRYABLE_TURN_ERRORS
        ):
            payload["retryInput"] = self._retry_input(owner, session, data, references, context)
            payload["retryable"] = payload["retryInput"] is not None
        return payload

    def _report_arguments_unavailable(self, owner, meta, context):
        request = meta.get("request", {})
        if type(request) is not dict or type(request.get("arguments", {})) is not dict:
            return True
        try:
            self.references.revalidate_arguments(
                owner,
                request.get("tool"),
                request.get("arguments", {}),
                meta.get("reportArgumentVersions"),
                context=context,
            )
            return False
        except (AgentRuntimeError, ValueError, TypeError):
            return True

    def revalidate_turn_payload(self, owner, payload):
        session = self._recovery_session(owner, payload["sessionId"])
        row = self._recovery_ledger(
            owner, payload["turnId"], dict(turn=dict(session_id=payload["sessionId"]))
        )
        # Every state must use the current owner-scoped request, including the
        # storage loader's redacted cold view, rather than a previously built DTO.
        payload["requestedSkill"] = None
        if session["archived_at"] is not None:
            with closing_cold_records(
                load_cold_session(self.kb_store, owner, payload["sessionId"], now=self.clock())
            ) as records:
                data = self._cold_turn_data(records, {payload["turnId"]})[payload["turnId"]]
        else:
            try:
                data = self._turn_data(owner, payload["turnId"], ledger=row)
            except (json.JSONDecodeError, UnicodeDecodeError, RecursionError):
                data = dict(meta={}, user=None)
        with self.kb_store.connection(owner) as db:
            self._check_turn(owner, session, payload, row, data, db)
        self._recovery_session(owner, payload["sessionId"])

    def _check_turn(self, owner, session, payload, row, data, db):
        key = payload["turnId"]
        prefix = "@local-files:deleted:" + key + ":"
        payload["sourceNotices"] = [
            json.loads(entry[0])
            for entry in db.execute(
                "SELECT cursor FROM note_sync_cursors WHERE source_app>=? AND source_app<? ORDER BY source_app LIMIT 100",
                (prefix, prefix[:-1] + ";"),
            )
        ]
        payload["requestedSkill"] = None
        meta = data["meta"] if type(data["meta"]) is dict else {}
        request = meta.get("request")
        request_unavailable = (
            data.get("redacted", False) or type(request) is not dict or "message" not in request
        )
        if not request_unavailable:
            payload["requestedSkill"] = requested_skill(request)
        if db.execute(
            "SELECT 1 FROM kb_tombstones WHERE source_type='turn' AND source_id IN (?,?) AND permanently_blocked=1",
            (payload["turnId"], "turn:" + payload["turnId"]),
        ).fetchone():
            payload.update(
                references=[],
                referencesUnavailable=True,
                retryable=False,
                retryInput=None,
                requestedSkill=None,
            )
        context = SkillContext(
            self.skills,
            TurnRuntimeState(payload["turnId"], owner, payload["sessionId"], row["authz_version"]),
        )
        references, unavailable = self._recovery_references(
            owner, dict(references=payload["references"]), context
        )
        payload["references"] = references
        payload["referencesUnavailable"] |= unavailable
        payload["settlementState"] = (
            "settled" if row["state"] in {"released", "settled"} else "pending"
        )
        if payload["retryable"]:
            payload["referencesUnavailable"] |= request_unavailable
            payload["referencesUnavailable"] |= self._report_arguments_unavailable(
                owner, meta, context
            )
            payload["retryInput"] = (
                None
                if payload["referencesUnavailable"] or payload["settlementState"] != "settled"
                else self._retry_input(owner, session, data, references, context)
            )
            payload["retryable"] = payload["retryInput"] is not None
        references, unavailable = self._recovery_references(
            owner, dict(references=payload["references"]), context
        )
        payload["references"] = references
        payload["referencesUnavailable"] |= unavailable
        if unavailable:
            payload.update(retryable=False, retryInput=None)

    async def turn_status(self, owner, turn_id):
        return await self.requests.run(
            self, owner, lambda worker: worker.turn_payload(owner, turn_id), lane="history"
        )

    def start_turn(self, state):
        if self._closed:
            raise fail("internal_error")
        if state.prepared and state.task is None and not state.terminal:
            state.task = asyncio.create_task(self._execute(state))

    async def _monitor(self, state):
        from .context_work import stream_work

        while not state.terminal:
            try:
                if await stream_work(
                    self,
                    state,
                    lambda worker, snapshot: worker.streams.monitor_needs_reconciliation(snapshot),
                ):
                    await self.reconcile_disconnect_deadline(state.turn_id)
            except AgentRuntimeError:
                state.revoked_event.set()
                await self.cancel_turn(state.turn_id)
                return
            if not state.terminal:
                await asyncio.sleep(self.streams.tick)

    async def emit(self, state, event_type, payload, *, source_ids=(), retained_source_ids=None):
        first_token_ms = None
        reconnect = False
        while True:
            # _emit_checked performs admission under the lock. Wait separately
            # only when a disconnected turn actually needs to resume.
            if reconnect or not state.allow_new_side_effects:
                await self.wait_connected(state)
                reconnect = False
            window = getattr(state, "delivery_window", None)
            if window is not None:
                with stage("backpressure_wait_ms"):
                    await window.wait()
            async with state.lock:
                # Disconnect can win while this producer waits for the lock.
                # Release it before waiting again so grace expiry can cancel.
                if not state.allow_new_side_effects:
                    continue
                started = monotonic()
                from .context_work import context_work

                try:
                    # All progress writes use thread-owned handles, including text-only turns.
                    sequence = await context_work(
                        self,
                        state,
                        lambda worker, snapshot: worker._emit_checked(
                            snapshot, event_type, payload, source_ids, retained_source_ids
                        ),
                        content=False,
                        reuse_store=True,
                    )
                except AgentRuntimeError as exc:
                    if exc.code != "stream_conflict":
                        raise
                    # _emit_checked's lease gate rejects before append. A remote
                    # disconnect pauses this local event; no paid call is retried.
                    reconnect = True
                    continue
                stage_sample("event_write_ms", started)
                if window is not None:
                    window.published = sequence
                state.changed.set()
                if (
                    event_type == "message.delta"
                    and payload.get("text")
                    and not state.first_token_observed
                ):
                    state.first_token_observed = True
                    if state.execution_began is not None:
                        first_token_ms = (monotonic() - state.execution_began) * 1000
                break
        if first_token_ms is not None:
            runtime = getattr(self, "interactive", None)
            observe_lifecycle(
                "first_token",
                at=self.clock(),
                turn_id=state.turn_id,
                executor_kind=runtime.adapter.config.executor if runtime else "python",
                timings={"first_token_ms": first_token_ms},
            )

    def _emit_checked(self, state, event_type, payload, source_ids, retained_source_ids):
        retained = state.retained_source_ids if retained_source_ids is None else retained_source_ids
        # Reuse fresh handles within this event; do not replay the revocation
        # journal and reopen both databases for each of the two source checks.
        with (
            self.control_store.connection() as control,
            self.kb_store.connection(state.owner_user_id) as db,
        ):
            self._check_side_effects(state, control, db)
            self.verify_sources(state, state.source_ids, db=db, control=control)
            refs, archived = self.verify_sources(
                state, source_ids, retained_source_ids=retained, db=db, control=control
            )
            if event_type in CONTENT_EVENTS and refs:
                payload = dict(payload, sourceArchived=archived)
            return self.journal.append(
                state.owner_user_id,
                state.turn_id,
                event_type,
                payload,
                source_ids=refs,
                retained_source_ids=set(retained) & refs,
            )

    def _claim_execution(self, state):
        # The control writer lock serializes claim/cancel across service instances.
        with self.control_store.transaction() as control:
            ledger = control.execute(
                "SELECT state,started FROM wb_agent_usage_ledger WHERE turn_id=?",
                (state.turn_id,),
            ).fetchone()
            if ledger is None or ledger[0] != "reserved" or ledger[1]:
                return None
            if not control.execute(
                "SELECT 1 FROM wb_agent_stream_leases WHERE turn_id=? AND lease_until>?",
                (state.turn_id, self.clock()),
            ).fetchone():
                raise fail("stream_conflict")
            self.ledger.authorize(
                state.owner_user_id,
                state.authz_version,
                write=True,
                auth_session_hash=state.auth_session_hash,
                db=control,
            )
            with self.kb_store.transaction(state.owner_user_id) as db:
                meta = self.journal.metadata(db, state.turn_id)
                if meta.get("cancelRequested"):
                    return None
                claimed = db.execute(
                    "UPDATE agent_turns SET state='running' WHERE turn_id=? AND state='prepared'",
                    (state.turn_id,),
                ).rowcount
                if not claimed:
                    return None
                self.journal.update_metadata(
                    state.owner_user_id,
                    state.turn_id,
                    disconnectGraceSeconds=self.streams.disconnect_grace_seconds,
                )
                control.execute(
                    "UPDATE wb_agent_usage_ledger SET state='running',started=1 WHERE turn_id=?",
                    (state.turn_id,),
                )
        return meta

    async def _admit_execution(self, state):
        from .context_work import stream_work

        while True:
            if not state.allow_new_side_effects:
                await self.wait_connected(state)
            async with state.lock:
                if state.cancel_event.is_set() or state.cancelled or state.terminal:
                    raise asyncio.CancelledError
                if not state.allow_new_side_effects:
                    continue
                try:
                    return await stream_work(
                        self, state, lambda worker, snapshot: worker._claim_execution(snapshot)
                    )
                except AgentRuntimeError as exc:
                    if exc.code != "stream_conflict":
                        raise
                    # Another process released the lease before the first write.
                    # Keep the prepared execution alive through disconnect grace.
                    state.allow_new_side_effects = False
                    state.connected.clear()

    async def _execute(self, state):
        pieces, paragraphs, saved_citations = [], [], []
        state.answer_progress = dict(
            pieces=pieces, paragraphs=paragraphs, citations=saved_citations
        )
        try:
            from .turn_loop import (
                check_unified_completion,
                in_unified_turn,
                notify_unified_failure,
                run_unified_tail,
                run_unified_turn,
                turn_loop_mode,
            )

            if not in_unified_turn(state) and turn_loop_mode() == "unified":
                return await run_unified_turn(self, state, AgentRuntimeService._execute)
            if state.execution_began is None:
                state.execution_began = monotonic()
                observe_lifecycle(
                    "executor_ready",
                    at=self.clock(),
                    turn_id=state.turn_id,
                    executor_kind="python",
                    timings={"executor_ready_ms": (monotonic() - state.execution_began) * 1000},
                )
            if self.memory_config.enabled and not self.legacy_memory_proposals:
                from ..agent_storage.memory_records import migrate_proposals
                from .context_work import context_work

                await context_work(
                    self,
                    state,
                    lambda worker, snapshot: migrate_proposals(
                        worker.kb_store, snapshot.owner_user_id, now=worker.clock()
                    ),
                    content=False,
                    reuse_store=True,
                )
            meta = await self._admit_execution(state)
            if meta is None:
                return
            observe_lifecycle(
                "turn_started", at=self.clock(), turn_id=state.turn_id, status="running"
            )
            state.monitor = asyncio.create_task(self._monitor(state))
            state.local_context_turn = hasattr(self, "interactive") or any(
                chip.get("kind") == "local_file"
                for chip in meta.get("request", {}).get("references", [])
            )
            await self.emit(
                state,
                "turn.started",
                dict(
                    sessionId=state.session_id,
                    messageId=f"{state.turn_id}:assistant",
                    reservationId=state.turn_id,
                    requestedSkill=requested_skill(meta.get("request")),
                ),
            )
            await self.emit(state, "thinking.delta", dict(phase="retrieving", status="started"))
            body = meta["request"]
            query = body["message"]
            # A declared replacement must not consume the identity it will erase.
            from .memory_policy import user_assertions

            replacements = user_assertions(query, refs=(), independent=not body.get("references"))
            state.memory_replacements = set()
            replace_candidates = [
                candidate for candidate in replacements.values() if candidate.replace
            ]
            if replace_candidates:
                with self.kb_store.connection(state.owner_user_id) as db:
                    for candidate in replace_candidates:
                        state.memory_replacements.update(
                            "memory:" + row[0]
                            for row in db.execute(
                                "SELECT memory_id FROM agent_memory_meta WHERE scope='global' AND slot_key=? AND condition_key=? AND manual_lock=0",
                                (candidate.slot, candidate.condition),
                            )
                        )
            state.excluded_file_ids = tuple(body.get("excludedFileIds", ()))
            tool = body.get("tool", "kb_decision_search")
            arguments = body.get("arguments", {"query": query})
            if getattr(state, "local_context_turn", False):
                from .context_work import context_work

                references = await context_work(
                    self,
                    state,
                    lambda worker, snapshot: worker.references.resolve(
                        snapshot.owner_user_id,
                        body.get("references", []),
                        context=SkillContext(worker.skills, snapshot),
                        resolved=True,
                    ),
                    content=False,
                )
            else:
                references = self.references.resolve(
                    state.owner_user_id,
                    body.get("references", []),
                    context=SkillContext(self.skills, state),
                    resolved=True,
                )
            state.references = references
            from ..local_files.full_context import prepare_selected_context

            await prepare_selected_context(self, state, query)
            if "tool" not in body:
                for mention, name in (
                    ("@研究查询", "research_query"),
                    ("@拆解报告", "decompose_report"),
                    ("@跨报告对比", "compare_reports"),
                    ("@检索笔记", "note_lookup"),
                    ("@检索公开资料", "public_daily_search"),
                    ("@查询我的反馈", "feedback_lookup"),
                ):
                    if query.lstrip().startswith(mention):
                        tool = name
                        tail = query.lstrip().removeprefix(mention).strip()
                        arguments = (
                            {"query": tail, "days": 30}
                            if name == "research_query"
                            else {"query": tail}
                            if name in {"note_lookup", "public_daily_search", "feedback_lookup"}
                            else {"focus": tail}
                            if name == "compare_reports"
                            else {}
                        )
                        break
            arguments = self.skills.reference_arguments(tool, arguments, references)
            state.answer_tool = tool
            if tool == "kb_decision_search" and not (
                getattr(state, "full_file_context", None)
                and all(chip["kind"] == "local_file" for chip in references)
            ):
                # Attached private references enter the same lineage fence as retrieved evidence.
                def attach_sources(context):
                    from .context_work import check_cancelled

                    service, snapshot = context.runtime.service, context.state
                    with service.kb_store.connection(snapshot.owner_user_id) as db:
                        refs = set()
                        for chip in snapshot.references:
                            check_cancelled(snapshot)
                            if chip["kind"] == "local_file":
                                refs.add("local_file:" + chip["fileId"])
                            if chip["kind"] in {"report", "section", "note"}:
                                if chip["kind"] == "note":
                                    refs.add("note:" + chip["noteId"])
                                else:
                                    for node_id in chip["nodeIds"]:
                                        check_cancelled(snapshot)
                                        row = db.execute(
                                            "SELECT * FROM kb_nodes WHERE node_id=?", (node_id,)
                                        ).fetchone()
                                        if row is None:
                                            raise fail("not_found")
                                        refs.update(
                                            context.runtime.authorize_node(context, db, row)[0]
                                        )
                        service.track_sources(snapshot, refs)
                        service.verify_sources(snapshot, refs, db=db)

                await SkillContext(self.skills, state).run_sync(attach_sources, content=False)
            from .answer_context import has_prior_turn

            file_settings = None
            if tool == "kb_decision_search" and getattr(state, "full_file_context", None):
                file_settings = await SkillContext(self.skills, state).run_sync(
                    lambda context: context.runtime.settings(context), content=False
                )
            if file_settings is not None and not any(file_settings.values()):
                evidence = SkillOutput(
                    dict(mode="selected_files", hits=[]), tuple(state.source_ids)
                )
            elif (
                tool == "auto_retrieval"
                and arguments.get("automatic") is True
                and arguments.get("query") == query
                and len(references) == 1
                and references[0]["kind"] == "public_selection"
                and direct_selection(query)
                and (
                    names_selection(query)
                    or not await SkillContext(self.skills, state).run_sync(
                        lambda ctx: has_prior_turn(ctx.runtime.service, ctx.state), content=False
                    )
                )
            ):
                # Resolution above and live registration below share the normal
                # version, settings, budget and settlement fences.
                evidence = SkillOutput(
                    dict(
                        mode="auto_retrieval",
                        routingMode="selected_public",
                        sources=[],
                        warnings=[],
                        summary="仅使用已核验的公开选文。",
                    )
                )
            else:
                evidence = await self.skills.call(state, tool, arguments)
            selected_public = [
                self.references.public_selection(chip)
                for chip in references
                if chip["kind"] == "public_selection"
            ]

            def private_selections(context):
                from .context_work import check_cancelled

                service, snapshot = context.runtime.service, context.state
                selected = []
                for chip in snapshot.references:
                    check_cancelled(snapshot)
                    if chip["kind"] == "section" and "anchor" in chip:
                        selected.append(
                            service.references.private_selection(
                                snapshot.owner_user_id, chip, context=context
                            )
                        )
                if selected:
                    if not context.runtime.settings(context)["use_reports"]:
                        raise SkillNotAllowedError()
                    with service.kb_store.connection(snapshot.owner_user_id) as db:
                        selected_refs = set()
                        for item in selected:
                            for node_id in item["nodeIds"]:
                                check_cancelled(snapshot)
                                row = db.execute(
                                    "SELECT * FROM kb_nodes WHERE node_id=?", (node_id,)
                                ).fetchone()
                                if row is None:
                                    raise fail("not_found")
                                selected_refs.update(
                                    context.runtime.authorize_node(context, db, row)[0]
                                )
                        service.track_sources(snapshot, selected_refs)
                        service.verify_sources(snapshot, selected_refs, db=db)
                return selected

            selected_private = await SkillContext(self.skills, state).run_sync(
                private_selections, content=False
            )
            if selected_public:
                if not self.skills.settings(SkillContext(self.skills, state))["use_public_daily"]:
                    raise SkillNotAllowedError()
                from .public_provenance import register

                await SkillContext(self.skills, state).journal_write(
                    lambda ctx: register(
                        ctx.runtime.service,
                        ctx.state,
                        ((item["target"], item["highlightText"]) for item in selected_public),
                    )
                )
            if selected_public or selected_private:
                evidence.data = dict(
                    evidence.data,
                    selectedContent=self.skills.bounded_items(
                        "items",
                        [
                            dict(target=item["target"], excerpt=item["highlightText"])
                            for item in [*selected_public, *selected_private]
                        ],
                    ),
                )
            if getattr(state, "full_file_context", None):
                evidence.data = dict(evidence.data, selectedFiles=state.full_file_context)
                evidence.citations = tuple(
                    [
                        *evidence.citations,
                        *(
                            dict(resourceId=segment["resourceId"])
                            for file in state.full_file_context
                            for segment in file["segments"]
                        ),
                    ]
                )
            await self.emit(state, "thinking.delta", dict(phase="retrieving", status="completed"))
            context = SkillContext(self.skills, state)
            if self.answer_generator is None or (
                tool == "auto_retrieval"
                and not getattr(state, "full_file_context", None)
                and (evidence.data.get("clarification") or evidence.data.get("modelAnswerBlocked"))
            ):
                answer = (
                    dict(text="暂时无法生成回答。", paragraphIndex=0)
                    if getattr(state, "full_file_context", None)
                    else deterministic_answer(evidence, tool, request=body)
                )
            else:
                await context.checkpoint()
                if getattr(state, "local_context_turn", False):
                    from .context_work import context_work

                    await context_work(
                        self,
                        state,
                        lambda worker, snapshot: worker.verify_sources(
                            snapshot, snapshot.source_ids
                        ),
                        content=False,
                    )
                else:
                    self.verify_sources(state, state.source_ids)
                answer = self.answer_generator(context=context, query=query, evidence=evidence)
                if inspect.isawaitable(answer):
                    answer = await answer
            proposals, citations = [], []
            attached_identities = set()
            answer_kind = None

            async def consume(value):
                nonlocal answer_kind
                if isinstance(value, str):
                    value = {"text": value}
                if type(value) is not dict or set(value) - {
                    "text",
                    "citations",
                    "memory_proposals",
                    "paragraphIndex",
                    "answerKind",
                }:
                    raise fail("invalid_request")
                text = value.get("text", "")
                new_proposals = value.get("memory_proposals", [])
                new_citations = value.get("citations", [])
                index = value.get("paragraphIndex")
                if "answerKind" in value:
                    kind = value["answerKind"]
                    if kind not in ("synthesized", "retrieval_only") or (
                        answer_kind is not None and kind != answer_kind
                    ):
                        raise fail("invalid_request")
                    answer_kind = kind
                if (
                    not isinstance(text, str)
                    or type(new_proposals) is not list
                    or any(not isinstance(body, str) for body in new_proposals)
                    or type(new_citations) is not list
                ):
                    raise fail("invalid_request")
                if index is not None:
                    if type(index) is not int or not 0 <= index <= len(paragraphs) or index >= 4096:
                        raise fail("invalid_request")
                    if index == len(paragraphs):
                        paragraphs.append(dict(text="", citations=[]))
                    paragraph = paragraphs[index]
                    wire_text = ("\n\n" if index and not paragraph["text"] and text else "") + text
                    paragraph["text"] += text
                else:
                    wire_text = text
                pieces.append(wire_text)
                refs = tuple(state.source_ids)
                extra = {"sourceArchived": False} if refs else {}
                if index is not None:
                    extra["paragraphIndex"] = index
                if "answerKind" in value:
                    extra["answerKind"] = answer_kind
                for payload in split_message_delta_chunks(
                    wire_text,
                    turn_id=state.turn_id,
                    message_id=f"{state.turn_id}:assistant",
                    at=self.clock(),
                    payload_extra=extra,
                ):
                    await self.emit(state, "message.delta", payload, source_ids=refs)
                proposals.extend(new_proposals)
                if index is None:
                    citations.extend(new_citations)
                    return
                for citation in new_citations:
                    if type(citation) is not dict:
                        continue
                    identity = (index, citation.get("resourceId"), citation.get("url"))
                    if identity in attached_identities:
                        continue
                    catalog = getattr(state, "answer_source_catalog", None)
                    if catalog is not None and citation not in catalog.values():
                        continue
                    try:
                        from .context_work import context_work

                        validated, refs = await context_work(
                            self,
                            state,
                            lambda worker, snapshot: worker.validate_citation(snapshot, citation),
                            content=False,
                        )
                    except AgentRuntimeError:
                        # Invalid numbering drops only this entry; revocation still fences the answer.
                        await context.run_sync(
                            lambda ctx: ctx.runtime.service.verify_sources(
                                ctx.state, ctx.state.source_ids
                            ),
                            content=False,
                        )
                        continue
                    attached_identities.add(identity)
                    attached = dict(
                        messageId=f"{state.turn_id}:assistant",
                        citationId=str(uuid4()),
                        paragraphIndex=index,
                        **validated,
                    )
                    await self.emit(state, "citation.attached", attached, source_ids=refs)
                    saved_citations.append(attached)
                    paragraph["citations"].append(attached)

            answer_error = None
            if hasattr(answer, "__aiter__"):
                try:
                    async for piece in answer:
                        await consume(piece)
                except AgentRuntimeError as exc:
                    if (
                        exc.code
                        not in {
                            "answer_timeout",
                            "answer_stream_interrupted",
                            "answer_invalid_response",
                            "provider_unavailable",
                            "rate_limited",
                        }
                        or not "".join(pieces).strip()
                    ):
                        raise
                    answer_error = exc
                finally:
                    close = getattr(answer, "aclose", None)
                    if close is not None:
                        await close()
            else:
                await consume(answer)
            if not "".join(pieces).strip():
                await context.run_sync(
                    lambda ctx: ctx.runtime.service.journal.update_metadata(
                        ctx.owner_user_id,
                        ctx.turn_id,
                        answerDiagnostics=dict(
                            stage="answer", error_code="empty_answer", error_kind="empty_answer"
                        ),
                    ),
                    content=False,
                )
                raise fail("answer_empty")
            for citation in citations:
                from .context_work import context_work

                validated, refs = await context_work(
                    self,
                    state,
                    lambda worker, snapshot: worker.validate_citation(snapshot, citation),
                    content=False,
                )
                attached = dict(
                    messageId=f"{state.turn_id}:assistant", citationId=str(uuid4()), **validated
                )
                await self.emit(state, "citation.attached", attached, source_ids=refs)
                saved_citations.append(attached)
            await self.wait_connected(state)
            async with state.lock:

                def persist(worker, snapshot):
                    worker._persist_generated_answer(
                        snapshot,
                        "".join(pieces),
                        paragraphs,
                        saved_citations,
                        proposals,
                        answer_kind=answer_kind,
                        complete=answer_error is None,
                        draft_error=answer_error.code if answer_error is not None else None,
                    )

                if getattr(state, "local_context_turn", False):
                    from .context_work import context_work

                    await context_work(self, state, persist, content=False)
                else:
                    persist(self, state)
            if answer_error is not None:
                raise answer_error
            from .memory_extraction import extract

            candidates = await run_unified_tail(
                state,
                lambda: extract(
                    self,
                    state,
                    query=query,
                    answer="".join(pieces),
                    evidence=evidence,
                    cited={c["resourceId"] for c in saved_citations if "resourceId" in c},
                ),
            )
            check_unified_completion(state)
            async with state.lock:
                if not state.terminal:
                    if candidates:
                        try:
                            await state.before_optional_io()
                        except TimeoutError:
                            candidates = ()
                    if getattr(state, "local_context_turn", False):
                        from .context_work import context_work

                        await context_work(
                            self,
                            state,
                            lambda worker, snapshot: worker._complete_answer(snapshot, candidates),
                            publish=("terminal", "allow_new_side_effects"),
                            content=False,
                        )
                        state.changed.set()
                    else:
                        self._complete_answer(state, candidates)
        except asyncio.CancelledError:
            state.settling = True
            if not state.terminal:
                await self.cancel_turn(state.turn_id)
        except Exception as exc:
            state.settling = True
            code = exc.code if isinstance(exc, AgentRuntimeError) else "internal_error"
            if not state.terminal:
                if code in {"unauthenticated", "authz_stale", "forbidden"}:
                    await self.cancel_turn(state.turn_id)
                else:
                    await notify_unified_failure(state)
                    async with state.lock:
                        if paragraphs and "".join(pieces).strip():
                            try:

                                def save_draft(worker, snapshot, code=code):
                                    worker._persist_generated_answer(
                                        snapshot,
                                        "".join(pieces),
                                        paragraphs,
                                        saved_citations,
                                        complete=False,
                                        draft_error=code
                                        if code
                                        in {
                                            "answer_timeout",
                                            "answer_stream_interrupted",
                                            "answer_invalid_response",
                                            "provider_unavailable",
                                            "rate_limited",
                                        }
                                        else None,
                                    )

                                if hasattr(self, "interactive"):
                                    from .context_work import context_work

                                    await context_work(
                                        self, state, save_draft, content=False, cancellable=False
                                    )
                                else:
                                    save_draft(self, state)
                            except AgentRuntimeError:
                                pass
                        await self._finish_locked(state, "failed", code)
        finally:
            # Full source text is request-local, never a completed-turn memory cache.
            state.full_file_context = []
            state.full_file_context_bytes = None
            state.prepared_local_context = None
            state.required_answer_data = {}
            state.answer_source_catalog = {}
            state.answer_progress = None

    def _persist_generated_answer(
        self,
        state,
        answer_body,
        paragraphs,
        saved_citations,
        proposals=(),
        *,
        answer_kind=None,
        complete=True,
        disconnected=False,
        draft_error=None,
    ):
        from .answer_paragraphs import paragraph_ranges

        with self.kb_store.connection(state.owner_user_id) as db:
            metadata = self.journal.metadata(db, state.turn_id)
            if metadata.get("answerPersisted") or metadata.get("answerDraft"):
                return
        if draft_error is not None:
            prefix = "未完成草稿（流式中断，不可作为最终结论）\n\n"
            answer_body = prefix + answer_body
            if paragraphs:
                # Keep the model's paragraph indexes and citation ownership. The
                # draft notice is visible in both body and paragraph-based history.
                paragraphs = [
                    dict(paragraphs[0], text=prefix + paragraphs[0]["text"]),
                    *paragraphs[1:],
                ]
        if disconnected:
            self.authorize_state(state, write=True)
        else:
            self.check_side_effects(state)
        self.verify_sources(state, state.source_ids)
        # Hold the authoritative auth transaction through private commits,
        # with no I/O/await inside. Revocation serializes at this boundary.
        with self.control_store.transaction() as control:
            self.ledger.authorize(
                state.owner_user_id,
                state.authz_version,
                write=True,
                auth_session_hash=state.auth_session_hash,
                db=control,
            )
            with self.kb_store.transaction(state.owner_user_id) as db:
                current = db.execute(
                    "SELECT state FROM agent_turns WHERE turn_id=?", (state.turn_id,)
                ).fetchone()
                if current is None or current[0] in TERMINAL_STATES:
                    raise fail("stream_conflict")
                if not disconnected:
                    self.check_side_effects(state)
                refs, _ = self.journal.persist_refs(
                    state.owner_user_id,
                    db,
                    state.source_ids,
                    "message",
                    f"{state.turn_id}:assistant",
                    session_id=state.session_id,
                    retained_source_ids=state.retained_source_ids,
                )
                real_excerpts = {
                    ref
                    for ref in refs - state.retained_source_ids
                    if db.execute("SELECT 1 FROM kb_sources WHERE source_key=?", (ref,)).fetchone()
                }
                self.kb_store.append_message(
                    state.owner_user_id,
                    state.session_id,
                    answer_body,
                    turn_id=state.turn_id,
                    message_id=f"{state.turn_id}:assistant",
                    source_ids=real_excerpts,
                    now=self.clock(),
                )
                db.execute(
                    "UPDATE agent_messages SET source_refs_json=? WHERE message_id=?",
                    (json_line(sorted(refs)), f"{state.turn_id}:assistant"),
                )
                self.journal.update_metadata(
                    state.owner_user_id,
                    state.turn_id,
                    retainedMessages={
                        f"{state.turn_id}:assistant": sorted(state.retained_source_ids)
                    },
                )
                if (
                    complete
                    and self.legacy_memory_proposals
                    and not any(ref.startswith("local_file:") for ref in state.source_ids)
                ):
                    self._memories(state, proposals)
                self.journal.update_metadata(
                    state.owner_user_id,
                    state.turn_id,
                    answerPersisted=complete,
                    answerPartialPersisted=not complete,
                    answerCitations=saved_citations,
                    **({"answerKind": answer_kind} if complete and answer_kind else {}),
                    **({"answerParagraphs": paragraph_ranges(paragraphs)} if paragraphs else {}),
                    **(
                        {"answerDraft": dict(state="incomplete", errorCode=draft_error)}
                        if draft_error is not None
                        else {}
                    ),
                )

    def _complete_answer(self, state, candidates=()):
        """The answer has its own commit. Optional writes cannot undo it."""
        from ..agent_storage.memory_records import commit_auto_candidates, erase_memory

        self.authorize_state(state)
        self.verify_sources(state, state.source_ids)

        def finish(batch):
            with self.control_store.transaction() as control:
                self.ledger.authorize(
                    state.owner_user_id,
                    state.authz_version,
                    write=True,
                    auth_session_hash=state.auth_session_hash,
                    db=control,
                )
                with self.kb_store.transaction(state.owner_user_id) as db:
                    self.verify_sources(state, state.source_ids, db=db)
                    db.execute(
                        "UPDATE agent_turns SET state='completed',completed_at=? WHERE turn_id=?",
                        (self.clock(), state.turn_id),
                    )
                    superseded = commit_auto_candidates(self, state, batch) if batch else ()
                    self._index_session(state)
                    self.journal.update_metadata(
                        state.owner_user_id, state.turn_id, errorCode=None, completionPending=True
                    )
                    # No further authorization reads after durable private denial facts.
                    for identity in superseded:
                        erase_memory(
                            self.kb_store, db, state.owner_user_id, identity, now=self.clock()
                        )

        try:
            if candidates:
                from ..agent_storage.optional_work import bounded_work

                with bounded_work(state.memory_deadline):
                    finish(candidates)
            else:
                finish(())
        except Exception:
            if not candidates:
                raise
            # Retry only the local completion transaction, never the model call.
            finish(())
        state.terminal, state.allow_new_side_effects = True, False
        self.finalize_completed_turn(state.owner_user_id, state.turn_id)
        state.changed.set()

    def validate_citation(self, state, citation):
        try:
            return self.validate_citations(state, [citation])[0]
        except AgentRuntimeError as exc:
            if (
                exc.code == "stream_resume_unavailable"
                and type(citation) is dict
                and citation.get("resourceId") not in state.public_sources
            ):
                raise fail("not_found") from None
            raise

    def validate_citations(self, state, citations, *, ignore_invalid=False):
        """Validate unique request identities on one fresh control/private snapshot."""
        from .context_work import check_cancelled

        if len(citations) > 16384:
            raise fail("invalid_request")
        with (
            self.control_store.connection() as control,
            self.kb_store.connection(state.owner_user_id) as db,
            self._citation_snapshot(control),
            self._citation_snapshot(db),
        ):
            self.authorize_state(state, write=True, db=control)
            try:
                self.kb_store._session(db, state.session_id, writable=False)
            except ValueError:
                raise fail("not_found") from None
            from ..local_files.policy import verify_selected_versions

            verify_selected_versions(db, control, state)
            checks, results, refs, excerpts = [], [], set(state.source_ids), set()
            for citation in citations:
                check_cancelled(state)
                check_count = len(checks)
                try:
                    result = self._validate_citation(state, citation, db, control, checks)
                except AgentRuntimeError:
                    if not ignore_invalid:
                        raise
                    del checks[check_count:]
                    result = None
                results.append(result)
            for own, is_excerpt in checks:
                refs.update(own)
                if is_excerpt:
                    excerpts.update(own)
            retained = (refs - excerpts) & (
                state.retained_source_ids
                | {ref for own, is_excerpt in checks if not is_excerpt for ref in own}
            )
            self.verify_sources(
                state, refs, retained_source_ids=retained, db=db, control=control, authorized=True
            )
            self.track_sources(state, refs, retained)
            return results

    @staticmethod
    @contextmanager
    def _citation_snapshot(db):
        nested = db.in_transaction
        if not nested:
            db.execute("BEGIN")
        try:
            yield
        finally:
            if not nested:
                db.rollback()

    def _validate_citation(self, state, citation, db, control, checks):
        if (
            type(citation) is not dict
            or set(citation) - {"url", "resourceId"}
            or len(citation) != 1
        ):
            raise fail("invalid_request")
        if "url" in citation:
            return {"url": public_url(citation["url"])}, ()
        clean_string(citation["resourceId"])
        published = state.public_sources.get(citation["resourceId"])
        if published is not None:
            checks.append(({published["sourceKey"]}, True))
            return {
                "resourceId": citation["resourceId"],
                "publicTarget": published["target"],
                "title": published["title"],
            }, (published["sourceKey"],)
        row = db.execute(
            "SELECT * FROM kb_nodes WHERE node_id=?", (citation["resourceId"],)
        ).fetchone()
        if row is None:
            raise fail("not_found")
        try:
            refs, _ = self.skills.authorize_node(
                SkillContext(self.skills, state),
                db,
                row,
                control=control,
                source_checks=checks,
            )
        except AgentRuntimeError:
            raise fail("not_found") from None
        from ..local_files.policy import citation_fields

        fields = citation_fields(db, row["node_id"])
        if fields and row["node_id"] not in getattr(state, "local_file_evidence", set()):
            raise fail("not_found")
        citation = dict(citation, **fields)
        return citation, tuple(refs)

    def _memories(self, state, proposals):
        if not isinstance(proposals, list):
            raise fail("invalid_request")
        for body in proposals:
            if not isinstance(body, str) or not body.strip() or len(body.encode()) > 40_000:
                raise fail("invalid_request")
            self.check_side_effects(state)
            owner, kb = state.owner_user_id, self.kb_store
            with kb.transaction(owner) as db:
                refs, _ = self.verify_sources(state, state.source_ids, db=db)
                self.journal.materialize_history_sources(owner, db, refs)
                # Derivative memories require FK-addressable identity provenance for
                # their existing confirmation API. Materialize only verified identities,
                # atomically with the derivative, never placeholders for missing rows.
                for ref in sorted(refs):
                    if db.execute("SELECT 1 FROM kb_sources WHERE source_key=?", (ref,)).fetchone():
                        continue
                    kind, _, identity = ref.partition(":")
                    if kind not in {"memory", "note"}:
                        raise fail("stream_resume_unavailable")
                    own = self.journal.source_closure(db, (ref,)) - {ref}
                    parents = [
                        key
                        for key in own
                        if db.execute(
                            "SELECT 1 FROM kb_sources WHERE source_key=?", (key,)
                        ).fetchone()
                    ]
                    kb.upsert_kb_source(
                        owner,
                        identity,
                        source_key=ref,
                        source_type=kind,
                        source_refs=parents,
                        now=self.clock(),
                    )
                session = self.live_session(owner, state.session_id)
                identity = kb.propose_memory(
                    owner,
                    state.session_id,
                    body,
                    source_ids=refs - state.retained_source_ids,
                    now=self.clock(),
                )
                self.journal.persist_refs(
                    owner,
                    db,
                    refs,
                    "memory",
                    identity,
                    session_id=state.session_id,
                    retained_source_ids=state.retained_source_ids,
                )
                db.execute(
                    "UPDATE agent_memories SET source_refs_json=? WHERE memory_id=?",
                    (json_line(sorted(refs)), identity),
                )
                # Retained evidence may be proposed, but must not be relabeled as
                # a new committed excerpt by the storage confirmation path.
                auto = (
                    session["memory_mode"] == "auto_commit_with_undo"
                    and session["consent_version"]
                    and not state.retained_source_ids
                )
                if auto:
                    memory = db.execute(
                        "SELECT * FROM agent_memories WHERE memory_id=?", (identity,)
                    ).fetchone()
                    kb._commit_memory(db, memory, self.clock(), session["consent_version"])
                self.journal.append(
                    owner,
                    state.turn_id,
                    "memory.updated" if auto else "memory.proposed",
                    dict(memoryId=identity, version=1, operation="created")
                    if auto
                    else dict(proposalId=identity, body=body),
                    source_ids=refs,
                    retained_source_ids=state.retained_source_ids,
                )

    def _index_session(self, state):
        owner = state.owner_user_id
        with self.kb_store.transaction(owner) as db:
            rows = db.execute(
                "SELECT * FROM agent_messages WHERE session_id=? ORDER BY created_at,message_id",
                (state.session_id,),
            ).fetchall()
            visible, refs, retained = [], set(), set()
            for row in rows:
                turn = db.execute(
                    "SELECT state FROM agent_turns WHERE turn_id=?", (row["turn_id"],)
                ).fetchone()
                if (
                    not row["body"]
                    or turn is None
                    or row["role"] not in {"user", "assistant"}
                    or (row["role"] == "assistant" and turn[0] != "completed")
                ):
                    continue
                try:
                    sources, kept = message_sources(self, owner, state.session_id, db, row)
                    from ..local_files.retrieval import filter_refs

                    # Index only history allowed by this turn's selection/exclusions.
                    # An unrelated older file must not fail an otherwise valid answer.
                    filter_refs(SkillContext(self.skills, state), db, sources)
                except AgentRuntimeError:
                    continue
                if sources & getattr(state, "memory_replacements", set()):
                    continue
                visible.append(row)
                refs.update(sources)
                refs.add(self.journal.history_ref(db, row))
                retained.update(kept)
            self.verify_sources(state, refs, retained_source_ids=retained)
            if retained or any(
                not ref.startswith("history:")
                and not db.execute("SELECT 1 FROM kb_sources WHERE source_key=?", (ref,)).fetchone()
                for ref in refs
            ):
                # Keep the authoritative messages; do not turn retained summaries or
                # identity-only evidence into ungraded derived excerpt nodes.
                return
            key = f"session:{state.session_id}"
            if (
                len(visible) != len(rows)
                and db.execute("SELECT 1 FROM kb_sources WHERE source_key=?", (key,)).fetchone()
            ):
                try:
                    # An existing derived source retains its old provenance. Do not
                    # overwrite or resurrect it after that lineage becomes unreadable.
                    self.verify_sources(state, (key,), db=db)
                except AgentRuntimeError:
                    return
            session = self.live_session(owner, state.session_id)
            tree = build_session_tree(
                dict(
                    session_id=state.session_id,
                    title=session["title"] if len(visible) == len(rows) else "",
                    messages=[
                        dict(body=row["body"], source_ids=json.loads(row["source_refs_json"]))
                        for row in visible
                    ],
                ),
                study_id=session["study_id"],
            )
            old = db.execute(
                "SELECT source_version FROM kb_sources WHERE source_key=?", (key,)
            ).fetchone()
            version = "history-" + str(int(old[0].removeprefix("history-")) + 1 if old else 1)
            self.journal.materialize_history_sources(owner, db, refs)
            self.kb_store.upsert_kb_source(
                owner,
                state.session_id,
                source_key=key,
                source_type="session",
                source_version=version,
                expected_source_version=old[0] if old else None,
                study_id=session["study_id"],
                source_refs=refs,
                now=self.clock(),
            )
            db.execute(
                "INSERT INTO agent_tool_calls(call_id,turn_id,tool_name,output_json,created_at) "
                "VALUES(?,?,'_history_index',?,?) ON CONFLICT(call_id) DO UPDATE SET "
                "turn_id=excluded.turn_id,output_json=excluded.output_json",
                (
                    f"{state.session_id}:history-index",
                    state.turn_id,
                    json_line(dict(version=version, sources=sorted(refs))),
                    self.clock(),
                ),
            )
            old_nodes = [
                row[0]
                for row in db.execute("SELECT node_id FROM kb_nodes WHERE source_id=?", (key,))
            ]
            if old_nodes:
                self.kb_store._delete_nodes(db, old_nodes)
            for node in tree.nodes:
                if node.level == 0:
                    continue
                self.kb_store.upsert_kb_node(
                    owner,
                    node.node_id,
                    key,
                    source_version=version,
                    source_refs=refs,
                    level=node.level,
                    kind=node.node_kind,
                    retention_class="source_excerpt",
                    title=node.title,
                    body=node.body,
                    study_id=session["study_id"],
                    session_id=state.session_id,
                    parent_node_id=node.parent_id if node.level > 1 else None,
                    now=self.clock(),
                )

    async def reconcile_disconnect_deadline(self, turn_id):
        return await self.streams.reconcile_disconnect_deadline(turn_id)

    async def cancel_turn(self, turn_id, *, authorize=None):
        state = self.states.get(turn_id)
        if state is None:
            row = await asyncio.to_thread(self.ledger.turn, turn_id)
            state = await self.load_state(row["owner_user_id"], turn_id)
        async with state.lock:
            if authorize is not None:
                await asyncio.to_thread(authorize)
            if not hasattr(self, "interactive"):
                await self.load_state(state.owner_user_id, turn_id)
            was_terminal = state.terminal
            if not was_terminal:
                await self.cancel_locked(state)
            return not was_terminal

    async def cancel_locked(self, state):
        if state.terminal:
            return
        from .context_work import context_work

        await context_work(
            self,
            state,
            lambda worker, snapshot: worker._begin_cancel(snapshot),
            publish=("terminal", "cancelled", "allow_new_side_effects"),
            cancellable=False,
        )

        if state.terminal:
            return
        state.cancelled, state.allow_new_side_effects = True, False
        state.cancel_event.set()
        state.thread_cancel_event.set()
        state.connected.set()
        state.interrupt_execution()
        await self._finish_locked(state, "cancelled", "cancelled")

    def _begin_cancel(self, state):
        if hasattr(self, "interactive"):
            # A WAL denial may have removed the journal itself. Never append
            # even a cancellation event to a tombstoned session.
            with self.kb_store.connection(state.owner_user_id) as db:
                if not db.execute(
                    "SELECT 1 FROM agent_turns t JOIN agent_sessions s ON s.session_id=t.session_id WHERE t.turn_id=? AND s.deleted_at IS NULL AND NOT EXISTS (SELECT 1 FROM kb_tombstones k WHERE k.permanently_blocked=1 AND ((k.source_type='session' AND k.source_id=s.session_id) OR (k.source_type='turn' AND k.source_id=t.turn_id)))",
                    (state.turn_id,),
                ).fetchone():
                    state.terminal = state.cancelled = True
                    state.allow_new_side_effects = False
                    return
        progress = getattr(state, "answer_progress", None)
        if progress and progress["paragraphs"] and "".join(progress["pieces"]).strip():
            try:
                self._persist_generated_answer(
                    state,
                    "".join(progress["pieces"]),
                    progress["paragraphs"],
                    progress["citations"],
                    complete=False,
                    disconnected=True,
                )
            except (AgentRuntimeError, asyncio.CancelledError):
                # Revocation/deletion and another terminal writer always win.
                pass
        with self.kb_store.transaction(state.owner_user_id) as db:
            private = db.execute(
                "SELECT state FROM agent_turns WHERE turn_id=?", (state.turn_id,)
            ).fetchone()
            if private[0] in TERMINAL_STATES:
                state.terminal = True
                state.cancelled = private[0] == "cancelled"
                state.allow_new_side_effects = False
                return
            self.journal.update_metadata(
                state.owner_user_id,
                state.turn_id,
                cancelRequested=True,
                errorCode="cancelled",
                disconnectDeadline=None,
            )

    async def _finish_locked(self, state, status, error_code):
        from .context_work import context_work

        await context_work(
            self,
            state,
            lambda worker, snapshot: worker._finish_storage(snapshot, status, error_code),
            publish=("terminal", "cancelled", "allow_new_side_effects", "disconnect_deadline"),
            content=False,
            cancellable=False,
        )
        state.changed.set()

    def _finish_storage(self, state, status, error_code):
        with self.kb_store.connection(state.owner_user_id) as db:
            persisted = self.journal.metadata(db, state.turn_id).get("answerPersisted")
        if persisted and error_code not in {"unauthenticated", "authz_stale", "forbidden"}:
            # Explicit cancellation/disconnect only cancels the optional tail.
            # Authorization/source revocation still denies completion and output.
            try:
                self._complete_answer(state)
                return
            except AgentRuntimeError:
                pass
        # prepared is proof of no send; sent_unknown is never downgraded.
        with self.control_store.connection() as db:
            prepared = db.execute(
                "SELECT call_id FROM wb_agent_calls WHERE turn_id=? AND state='prepared'",
                (state.turn_id,),
            ).fetchall()
        for row in prepared:
            try:
                self.ledger.mark_call_not_started(row[0])
            except AgentRuntimeError as exc:
                if exc.code != "idempotency_conflict":
                    raise
        ledger_code = (
            error_code
            if error_code
            in {
                "cancelled",
                "provider_unavailable",
                "tool_failed",
                "internal_error",
                "authz_stale",
                "site_budget_exhausted",
                "quota_exceeded",
                "local_file_context_too_large",
            }
            else "internal_error"
        )
        with self.kb_store.transaction(state.owner_user_id) as db:
            private = db.execute(
                "SELECT state FROM agent_turns WHERE turn_id=?", (state.turn_id,)
            ).fetchone()
            if private[0] in TERMINAL_STATES:
                state.terminal = True
                state.cancelled = private[0] == "cancelled"
                state.allow_new_side_effects = False
                return
            self.journal.append(
                state.owner_user_id, state.turn_id, "error", safe_error_payload(error_code)
            )
            self.journal.update_metadata(
                state.owner_user_id,
                state.turn_id,
                errorCode=ledger_code,
                publicErrorCode=error_code
                if error_code in SAFE_ERROR_MESSAGES
                else "internal_error",
                completionPending=True,
            )
            db.execute(
                "UPDATE agent_turns SET state=?,completed_at=? WHERE turn_id=?",
                (status, self.clock(), state.turn_id),
            )
        state.terminal, state.allow_new_side_effects = True, False
        state.disconnect_deadline = None
        self.finalize_completed_turn(state.owner_user_id, state.turn_id)
        state.changed.set()

    def notify_authz_revoked(self, owner_user_id):
        tasks = []
        for state in self.states.values():
            if state.owner_user_id == owner_user_id:
                state.revoked_event.set()
                state.allow_new_side_effects = False
                state.cancel_event.set()
                state.thread_cancel_event.set()
                if not state.terminal:
                    tasks.append(asyncio.create_task(self.cancel_turn(state.turn_id)))
        return tasks

    async def aclose(self):
        self._closed = True
        try:
            for state in list(self.states.values()):
                if not state.terminal:
                    await self.cancel_turn(state.turn_id)
        finally:
            tasks = [
                task
                for state in self.states.values()
                for task in (state.task, state.watcher, state.monitor)
                if task is not None and task is not asyncio.current_task()
            ]
            for task in tasks:
                if not task.done():
                    task.cancel()
            try:
                if tasks:
                    await asyncio.gather(*tasks, return_exceptions=True)
            finally:
                try:
                    await self.requests.aclose()
                finally:
                    self.tree_cache.close()

    def session_detail(
        self, owner, session_id, *, include_messages=True, turns_cursor=None, turns_limit=50
    ):
        session = self._recovery_session(owner, session_id)
        if session.get("title_origin") == "pending" and session["archived_at"] is None:
            from ..agent_storage.session_titles import summarize_title

            with self.kb_store.connection(owner) as db:
                first = db.execute(
                    "SELECT body FROM agent_messages WHERE session_id=? AND role='user' AND trim(body)<>'' ORDER BY created_at,message_id LIMIT 1",
                    (session_id,),
                ).fetchone()
            if first:
                session = dict(session, title=summarize_title(first[0]))
        if not include_messages:
            if session["archived_at"] is not None:
                # Stream only a count; never materialize cold turn/request bodies
                # for the index or run the recovery projection for summaries.
                with iter_cold_session(
                    self.kb_store, owner, session_id, now=self.clock()
                ) as records:
                    message_count = sum(record["table"] == "agent_messages" for record in records)
            else:
                with self.kb_store.connection(owner) as db:
                    message_count = db.execute(
                        "SELECT count(*) FROM agent_messages WHERE session_id=?", (session_id,)
                    ).fetchone()[0]
            result = session_payload(session, message_count)
            check_messages(self, owner, session, result, None)
            self._recovery_session(owner, session_id)
            return result

        first = turns_cursor is None
        if session["archived_at"] is not None:
            with closing_cold_records(
                load_cold_session(self.kb_store, owner, session_id, now=self.clock())
            ) as records:
                turns, cursor = self.sessions.turn_page(
                    owner,
                    session_id,
                    turns_cursor=turns_cursor,
                    turns_limit=turns_limit,
                    records=records,
                )
                page = HistoryPage.cold(self, records, turns, first=first)
        else:
            turns, cursor = self.sessions.turn_page(
                owner, session_id, turns_cursor=turns_cursor, turns_limit=turns_limit
            )
            page = HistoryPage.hot(self, owner, session_id, turns, first=first)
        result = page.project(self, owner, session, turns, cursor)
        self.revalidate_session_detail(owner, result, initial_page=page)
        return result

    def revalidate_session_detail(self, owner, result, *, initial_page=None):
        """Reopen sources and accounting after the final authentication check.

        Archived records have already passed the redaction loader in the
        projection pass. A subsequent pass reloads the archive exactly once.
        """
        session_id = result["sessionId"]
        session = self._recovery_session(owner, session_id)
        if session["study_id"] != result["studyId"] or (
            (session["archived_at"] is None) != (result["archivedAt"] is None)
        ):
            raise fail("state_conflict")
        ids = [t["turnId"] for t in result["turns"]]
        turns = [{"turn_id": key} for key in ids]
        if session["archived_at"] is not None:
            if initial_page is not None and initial_page.links is not None:
                page = initial_page
            else:
                with closing_cold_records(
                    load_cold_session(self.kb_store, owner, session_id, now=self.clock())
                ) as records:
                    page = HistoryPage.cold(self, records, turns, first=True)
        else:
            page = HistoryPage.hot(
                self, owner, session_id, turns, first=False, recheck=result["turns"]
            )
        ledger = ledger_rows(self, owner, session_id, ids)
        with self.kb_store.connection(owner) as db:
            for payload in result["turns"]:
                key = payload["turnId"]
                if payload["sessionId"] != session_id or (
                    page.data[key].get("turn", {}).get("session_id") != session_id
                ):
                    raise fail("not_found")
                self._check_turn(owner, session, payload, ledger[key], page.data[key], db)
        check_messages(self, owner, session, result, page)
        if self._recovery_session(owner, session_id)["study_id"] != session["study_id"]:
            raise fail("state_conflict")
