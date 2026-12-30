"""Shared execution, evidence, answer streaming and settlement for both turn policies."""

from __future__ import annotations

import asyncio
import inspect
from contextlib import ExitStack
from time import monotonic
from uuid import uuid4

from . import answer_policy
from .answer_llm import deterministic_answer
from .answer_policy import GENERAL, check_accounting, ordinary_request
from .context_work import context_work
from .skill_contract import SkillContext, SkillNotAllowedError, SkillOutput, requested_skill
from .sse import AgentRuntimeError, fail, observe_lifecycle, split_message_delta_chunks
from .turn_loop import (
    ORDINARY_TURN_SECONDS,
    LoopPolicy,
    check_unified_completion,
    execution_scope,
    invoke_classification,
    notify_unified_failure,
    run_unified_tail,
)

_DRAFT_ERRORS = frozenset(
    {
        "answer_timeout",
        "answer_stream_interrupted",
        "answer_invalid_response",
        "provider_unavailable",
        "rate_limited",
    }
)


async def execute_turn(service, state):
    """Keep the active policy through failure handling, even for invalid configuration."""
    state.answer_progress = dict(pieces=[], paragraphs=[], citations=[])
    host = service
    turn_timeout = asyncio.timeout(None)
    with ExitStack() as scope:
        try:
            host = scope.enter_context(execution_scope(service, state))
            async with turn_timeout:
                body = await _begin(host, state, turn_timeout)
                if body is None:
                    return
                evidence = await _retrieve(host, state, body)
                if state.ordinary_answer:
                    _allow_ordinary_answer_time(host, state, turn_timeout)
                await _answer(host, state, body, evidence)
            await _complete(host, state, body["message"], evidence)
        except asyncio.CancelledError:
            state.settling = True
            if not state.terminal:
                await host.cancel_turn(state.turn_id)
        except Exception as exc:
            state.settling = True
            if not state.terminal:
                code = (
                    exc.code
                    if isinstance(exc, AgentRuntimeError)
                    else "answer_timeout"
                    if turn_timeout.expired()
                    else "internal_error"
                )
                if code in {"unauthenticated", "authz_stale", "forbidden"}:
                    await host.cancel_turn(state.turn_id)
                else:
                    await _fail(host, state, code)
        finally:
            # Full source text is request-local, never a completed-turn memory cache.
            state.full_file_context = []
            state.full_file_context_bytes = None
            state.prepared_local_context = None
            state.required_answer_data = {}
            state.answer_source_catalog = {}
            state.answer_progress = None
            state.local_answer = None


async def _fail(host, state, code):
    await notify_unified_failure(state, host)
    async with state.lock:
        progress = state.answer_progress
        if progress["paragraphs"] and (answer := "".join(progress["pieces"])).strip():

            def save_draft(worker, snapshot):
                worker._persist_generated_answer(
                    snapshot,
                    answer,
                    progress["paragraphs"],
                    progress["citations"],
                    complete=False,
                    draft_error=code if code in _DRAFT_ERRORS else None,
                )

            try:
                await context_work(host, state, save_draft, content=False, cancellable=False)
            except AgentRuntimeError:
                pass
        await host._finish_locked(state, "failed", code)


def _allow_ordinary_answer_time(host, state, turn_timeout):
    # Keep classification and retrieval on their original budget. Move all
    # deadline observers by the same delta, without restarting the turn clock.
    policy = getattr(host, "turn_loop_policy", LoopPolicy())
    extra = min(ORDINARY_TURN_SECONDS, policy.deadline_seconds) - policy.initial_seconds
    if monotonic() >= state.turn_deadline:
        raise fail("answer_timeout")
    if extra <= 0:
        return
    if (loop := getattr(host.skills, "loop", None)) is not None:
        loop.boundary()
        loop.deadline += extra
    state.turn_deadline += extra
    turn_timeout.reschedule(turn_timeout.when() + extra)


async def _begin(host, state, turn_timeout):
    if state.execution_began is None:
        state.execution_began = monotonic()
        observe_lifecycle(
            "executor_ready",
            at=host.clock(),
            turn_id=state.turn_id,
            executor_kind="python",
            timings={"executor_ready_ms": (monotonic() - state.execution_began) * 1000},
        )
    policy = getattr(host, "turn_loop_policy", LoopPolicy())
    state.turn_deadline = state.execution_began + policy.initial_seconds
    remaining = state.turn_deadline - monotonic()
    if remaining <= 0:
        raise fail("answer_timeout")
    if (loop := getattr(host.skills, "loop", None)) is not None:
        loop.deadline = min(loop.deadline, loop.clock() + remaining)
    turn_timeout.reschedule(asyncio.get_running_loop().time() + remaining)
    if host.memory_config.enabled and not host.legacy_memory_proposals:
        from ..agent_storage.memory_records import migrate_proposals

        await context_work(
            host,
            state,
            lambda worker, snapshot: migrate_proposals(
                worker.kb_store, snapshot.owner_user_id, now=worker.clock()
            ),
            content=False,
        )
    meta = await host._admit_execution(state)
    if meta is None:
        return
    observe_lifecycle("turn_started", at=host.clock(), turn_id=state.turn_id, status="running")
    state.monitor = asyncio.create_task(host._monitor(state))
    await host.emit(
        state,
        "turn.started",
        dict(
            sessionId=state.session_id,
            messageId=f"{state.turn_id}:assistant",
            reservationId=state.turn_id,
            requestedSkill=requested_skill(meta.get("request")),
        ),
    )
    return meta["request"]


def _memory_replacements(worker, snapshot, query, independent):
    from .memory_policy import user_assertions

    assertions = user_assertions(query, refs=(), independent=independent)
    candidates = [item for item in assertions.values() if item.replace]
    if not candidates:
        return set()
    with worker.kb_store.connection(snapshot.owner_user_id) as db:
        return {
            "memory:" + row[0]
            for candidate in candidates
            for row in db.execute(
                "SELECT memory_id FROM agent_memory_meta WHERE scope='global' AND slot_key=? AND condition_key=? AND manual_lock=0",
                (candidate.slot, candidate.condition),
            )
        }


async def _retrieve(host, state, body):
    query = body["message"]
    state.excluded_file_ids = tuple(body.get("excludedFileIds", ()))
    tool = body.get("tool", "kb_decision_search")
    arguments = (
        body["arguments"]
        if "arguments" in body
        else host.skills.registry.default_arguments(tool, query)
    )

    def prepare(worker, snapshot):
        # Exclude any identity the user is replacing before resolving inputs.
        snapshot.memory_replacements = _memory_replacements(
            worker, snapshot, query, not body.get("references")
        )
        return worker.references.resolve(
            snapshot.owner_user_id,
            body.get("references", []),
            context=SkillContext(worker.skills, snapshot),
            resolved=True,
        )

    references = await context_work(
        host, state, prepare, publish=("memory_replacements",), content=False
    )
    state.references = references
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
    arguments = host.skills.reference_arguments(tool, arguments, references)
    state.answer_tool = tool
    context = SkillContext(host.skills, state)
    automatic = ordinary_request(body)
    ordinary = host.answer_generator is not None and automatic
    state.ordinary_answer = ordinary
    if ordinary:
        host.skills.registry.resolve(tool, arguments)
        if not query.strip() or len(query) > 32000:
            raise fail("invalid_request")
    from ..local_files.full_context import check_selected_settings, prepare_selected_context

    general = False
    if automatic:
        from .material_scope import turn_scope

        origin = body.get("selectionOrigin", "explicit" if references else "empty")

        def readable_project_cards(ctx):
            cards = {}
            for chip in ctx.state.references:
                if chip["kind"] == "project":
                    card = ctx.runtime.service.references.card_selection(chip, context=ctx)
                    if card:
                        cards[chip["id"]] = card["target"]["locator"]
            return cards

        cards = (
            await context.run_sync(readable_project_cards, content=False)
            if any(chip["kind"] == "project" for chip in references)
            else {}
        )
        state.material_scope = turn_scope(state, origin, project_cards=cards)
        # Preserve the existing quoted-search syntax when matching file passages.
        state.material_scope["quoted"] = any(c in query for c in ('"', "“", "「"))
        references = state.references = state.material_scope["references"]
        state.excluded_file_ids = state.material_scope["excluded"]
        if ordinary:
            await context.run_sync(check_selected_settings, content=False)
            from .parameter_math import kv_size

            # Consult the ledger independently of the text, history settings
            # and draft state: an unresolved paid call pauses this conversation
            # rather than returning a completed non-answer message.
            pending = await context.run_sync(answer_policy.session_has_pending_send, content=False)
            if pending:
                raise fail("usage_pending")
            if not references and not state.material_scope["metadata"]:
                local = kv_size(query)
                if local:
                    await context.run_sync(check_accounting, content=False)
                    state.local_answer = local
                    state.answer_policy = answer_policy.AnswerPolicy(GENERAL)
                    return SkillOutput()
            # Policy selection is real planning work, before any retrieval.
            # Keep the phase accepted by deployed clients (no new enum value).
            classifying = host.systemone_client is not None
            if classifying:
                await host.emit(state, "thinking.delta", dict(phase="planning", status="started"))
            state.answer_policy = await invoke_classification(
                state, lambda: answer_policy.classify(context, query)
            )
            if classifying:
                await host.emit(state, "thinking.delta", dict(phase="planning", status="completed"))
            general = state.answer_policy.kind == GENERAL
    await prepare_selected_context(host, state, query)
    if (ordinary or tool == "kb_decision_search") and not (
        getattr(state, "full_file_context", None)
        and all(chip["kind"] == "local_file" for chip in references)
    ):
        # Attached private references enter the same lineage fence as retrieved evidence.
        def attach_sources(context):
            from .context_work import check_cancelled

            service, snapshot = context.runtime.service, context.state
            if not snapshot.references:
                return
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
                                refs.update(context.runtime.authorize_node(context, db, row)[0])
                service.track_sources(snapshot, refs)
                service.verify_sources(snapshot, refs, db=db)

        await context.run_sync(attach_sources, content=False)

    if ordinary:
        # Explicit reports/notes must survive a lexical miss, a different
        # source intent or an optional search failure. No new search here.
        if not getattr(state, "full_file_context", None) and any(
            chip["kind"] in {"report", "section", "note", "daily_report"} and "anchor" not in chip
            for chip in references
        ):
            selected = await context.run_sync(
                lambda ctx: ctx.runtime._selected_decision_evidence(ctx, query, mandatory=True)
            )
            host.track_sources(state, selected.source_refs, selected.retained_source_ids)
            state.required_answer_data = dict(selectedMaterials=selected.data)
    if not general:
        await host.emit(state, "thinking.delta", dict(phase="retrieving", status="started"))
    file_settings = None
    if tool == "kb_decision_search" and getattr(state, "full_file_context", None):
        file_settings = await SkillContext(host.skills, state).run_sync(
            lambda context: context.runtime.settings(context), content=False
        )
    if general:
        evidence = SkillOutput()
    elif file_settings is not None and not any(file_settings.values()):
        evidence = SkillOutput(dict(mode="selected_files", hits=[]), tuple(state.source_ids))
    else:
        evidence = await host.skills.call(state, tool, arguments)

    def selections(context):
        from .context_work import check_cancelled

        service, snapshot = context.runtime.service, context.state
        public, selected, cards = [], [], []
        for chip in snapshot.references:
            check_cancelled(snapshot)
            if chip["kind"] == "public_selection":
                public.append(service.references.public_selection(chip))
            elif chip["kind"] == "project":
                card = service.references.card_selection(chip, context=context)
                if card and not any(item["resourceId"] == card["resourceId"] for item in cards):
                    cards.append(card)
            elif chip["kind"] == "section" and "anchor" in chip:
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
                        selected_refs.update(context.runtime.authorize_node(context, db, row)[0])
                service.track_sources(snapshot, selected_refs)
                service.verify_sources(snapshot, selected_refs, db=db)
        return public, selected, cards

    selected_public, selected_private, selected_cards = [], [], []
    if references:
        selected_public, selected_private, selected_cards = await SkillContext(
            host.skills, state
        ).run_sync(selections, content=False)
    if selected_public:
        from .public_provenance import register

        def register_selection(ctx):
            if not ctx.runtime.settings(ctx)["use_public_daily"]:
                raise SkillNotAllowedError()
            return register(
                ctx.runtime.service,
                ctx.state,
                ((item["target"], item["highlightText"]) for item in selected_public),
            )

        await SkillContext(host.skills, state).journal_write(register_selection)
    if selected_public or selected_private:
        evidence.data = dict(
            evidence.data,
            selectedContent=host.skills.bounded_items(
                "items",
                [
                    dict(target=item["target"], excerpt=item["highlightText"])
                    for item in [*selected_public, *selected_private]
                ],
            ),
        )
    if selected_cards:
        from .card_evidence import attach

        await attach(SkillContext(host.skills, state), evidence, selected_cards)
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
    if not general:
        await host.emit(state, "thinking.delta", dict(phase="retrieving", status="completed"))
    if ordinary:
        await context.run_sync(check_accounting, content=False)
    return evidence


async def _answer(host, state, body, evidence):
    query, tool = body["message"], state.answer_tool
    progress = state.answer_progress
    pieces, paragraphs, saved_citations = (
        progress["pieces"],
        progress["paragraphs"],
        progress["citations"],
    )
    context = SkillContext(host.skills, state)
    ordinary = getattr(state, "answer_policy", None) is not None
    if getattr(state, "local_answer", None):
        from .answer_markdown import ANSWER_FORMAT

        answer = dict(text=state.local_answer, paragraphIndex=0, answerFormat=ANSWER_FORMAT)
    elif host.answer_generator is None or (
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
        await context_work(
            host,
            state,
            lambda worker, snapshot: worker.verify_sources(snapshot, snapshot.source_ids),
            content=False,
        )
        answer = host.answer_generator(context=context, query=query, evidence=evidence)
        if inspect.isawaitable(answer):
            answer = await answer
    proposals, citations = [], []
    attached_identities = set()
    answer_kind = None
    answer_format = None

    async def consume(value):
        nonlocal answer_kind, answer_format
        if isinstance(value, str):
            value = {"text": value}
        if type(value) is not dict or set(value) - {
            "text",
            "citations",
            "memory_proposals",
            "paragraphIndex",
            "answerKind",
            "answerFormat",
        }:
            raise fail("invalid_request")
        if "answerFormat" in value:
            from .answer_markdown import ANSWER_FORMAT

            if not ordinary or value["answerFormat"] != ANSWER_FORMAT:
                raise fail("invalid_request")
            if answer_format is None:
                await context.run_sync(
                    lambda ctx: ctx.runtime.service.journal.update_metadata(
                        ctx.owner_user_id, ctx.turn_id, answerFormat=ANSWER_FORMAT
                    ),
                    content=False,
                )
            answer_format = ANSWER_FORMAT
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
        # Policy paragraphs carry text and IDs together. Validate the entire
        # batch before appending to either the stream or the durable draft.
        checked = None
        if ordinary and index is not None and new_citations:
            catalog = getattr(state, "answer_source_catalog", {})
            candidates = []
            for citation in new_citations:
                if not isinstance(citation, dict):
                    raise fail("answer_invalid_response")
                source_id = citation.get("citationSourceId")
                candidate = {k: v for k, v in citation.items() if k != "citationSourceId"}
                if candidate not in catalog.values() or (
                    answer_format and catalog.get(source_id) != candidate
                ):
                    raise fail("answer_invalid_response")
                candidates.append(candidate)
            verified = await context.run_sync(
                lambda ctx: ctx.runtime.service.validate_citations(ctx.state, candidates),
                content=False,
            )
            checked = verified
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
        extra = {"sourceArchived": False} if state.source_ids else {}
        if index is not None:
            extra["paragraphIndex"] = index
        if "answerKind" in value:
            extra["answerKind"] = answer_kind
        if answer_format:
            extra["answerFormat"] = answer_format

        async def emit_text():
            refs = tuple(state.source_ids)
            for payload in split_message_delta_chunks(
                wire_text,
                turn_id=state.turn_id,
                message_id=f"{state.turn_id}:assistant",
                at=host.clock(),
                payload_extra=extra,
            ):
                await host.emit(state, "message.delta", payload, source_ids=refs)

        if not answer_format or index is None:
            await emit_text()
        proposals.extend(new_proposals)
        if index is None:
            citations.extend(new_citations)
            return
        for position, citation in enumerate(new_citations):
            if type(citation) is not dict:
                continue
            identity = (
                index,
                citation.get("resourceId"),
                citation.get("url"),
                citation.get("citationSourceId"),
            )
            if identity in attached_identities:
                continue
            catalog = getattr(state, "answer_source_catalog", None)
            candidate = {k: v for k, v in citation.items() if k != "citationSourceId"}
            if catalog is not None and candidate not in catalog.values():
                continue
            try:
                validated, refs = (
                    checked[position]
                    if checked is not None
                    else await context_work(
                        host,
                        state,
                        lambda worker, snapshot: worker.validate_citation(snapshot, citation),
                        content=False,
                    )
                )
            except AgentRuntimeError:
                # Invalid numbering drops only this entry; revocation still fences the answer.
                await context.run_sync(
                    lambda ctx: ctx.runtime.service.verify_sources(ctx.state, ctx.state.source_ids),
                    content=False,
                )
                continue
            attached_identities.add(identity)
            attached = dict(
                messageId=f"{state.turn_id}:assistant",
                citationId=str(uuid4()),
                paragraphIndex=index,
                **validated,
                **({"citationSourceId": citation["citationSourceId"]} if answer_format else {}),
            )
            await host.emit(state, "citation.attached", attached, source_ids=refs)
            saved_citations.append(attached)
            paragraph["citations"].append(attached)
        if answer_format:
            await emit_text()

    answer_error = None
    if hasattr(answer, "__aiter__"):
        try:
            async for piece in answer:
                await consume(piece)
        except AgentRuntimeError as exc:
            if exc.code not in _DRAFT_ERRORS or not "".join(pieces).strip():
                raise
            answer_error = exc
        finally:
            close = getattr(answer, "aclose", None)
            if close is not None:
                await close()
    else:
        await consume(answer)
    if ordinary and answer_error is None:
        await context.run_sync(check_accounting, content=False)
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
        validated, refs = await context_work(
            host,
            state,
            lambda worker, snapshot: worker.validate_citation(snapshot, citation),
            content=False,
        )
        attached = dict(
            messageId=f"{state.turn_id}:assistant", citationId=str(uuid4()), **validated
        )
        await host.emit(state, "citation.attached", attached, source_ids=refs)
        saved_citations.append(attached)
    await host.wait_connected(state)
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

        await context_work(host, state, persist, content=False)
    if answer_error is not None:
        raise answer_error


async def _complete(host, state, query, evidence):
    progress = state.answer_progress
    pieces, saved_citations = progress["pieces"], progress["citations"]
    from .memory_extraction import extract

    candidates = (
        ()
        if getattr(state, "local_answer", None)
        else await run_unified_tail(
            state,
            lambda: extract(
                host,
                state,
                query=query,
                answer="".join(pieces),
                evidence=evidence,
                cited={c["resourceId"] for c in saved_citations if "resourceId" in c},
            ),
        )
    )
    await check_unified_completion(state)
    async with state.lock:
        if not state.terminal:
            if candidates:
                try:
                    await state.before_optional_io()
                except TimeoutError:
                    candidates = ()
            await context_work(
                host,
                state,
                lambda worker, snapshot: worker._complete_answer(snapshot, candidates),
                publish=("terminal", "allow_new_side_effects"),
                content=False,
            )
            state.changed.set()
