"""Opt-in, bounded host tool loop; business readers and model transports stay unique.

This is the stdlib Web adapter for the shared Core loop's admission/termination
contract. It deliberately does not implement chat function calling on /systemone.
Trusted paid adapters must use the existing ledger lifecycle, as in legacy mode.
Every actual send is fenced by a turn-local ledger copy, including optional tails.
No provider, model, receipt, authorization or confirmation policy is replaced here.
"""

from __future__ import annotations

import asyncio
import copy
import inspect
import json
import math
import os
import re
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from time import monotonic

from ..blocking import drain_thread
from .auto_retrieval import (
    LABELS,
    keywords,
    merge_search_results,
    model_queries,
    ordinary_plan,
    plan_retrieval,
)
from .ledger import AgentLedgerManager
from .skill_contract import (
    PublicSearchUnavailable,
    SkillContext,
    SkillOutput,
    SkillRegistry,
    SkillSpec,
)
from .skills import SkillRuntime
from .sse import AgentRuntimeError, fail, split_message_delta_chunks

_active = ContextVar("unified_turn_loop", default=None)
_local_only = ContextVar("unified_local_retrieval", default=False)
_retrieving = ContextVar("unified_retrieving", default=False)
_TOOLS = frozenset(
    {
        "auto_retrieval",
        "kb_decision_search",
        "public_daily_search",
        "note_lookup",
        "feedback_lookup",
        "report_section_reader",
        "decompose_report",
        "compare_reports",
        "research_query",
    }
)
_SAFE_PLANNING_ERRORS = frozenset(
    {
        "provider_unavailable",
        "answer_timeout",
        "answer_stream_interrupted",
        "answer_invalid_response",
        "answer_empty",
    }
)
UNKNOWN_MESSAGE = "本轮模型调用的费用待核对，已停止后续模型请求。请等用量核对完成后再手动重试。"


def turn_loop_mode():
    value = os.environ.get("WORKBENCH_TURN_LOOP_MODE", "legacy")
    if value not in {"legacy", "unified"}:
        raise fail("invalid_request")
    return value


async def check_unified_completion(state):
    loop = _active.get()
    if loop is not None and loop.state is state:
        await drain_thread(loop.check_debt)
        loop.boundary()


async def invoke_classification(state, callback):
    loop = _active.get()
    if loop is not None and loop.state is state:
        return await loop.invoke(callback)
    return await callback()


async def run_unified_tail(state, callback):
    """Optional work shares the turn deadline; legacy keeps its existing timeout.

    Invoke lazily so an exhausted budget never prepares or authorizes a call.
    Cancellation is delivered through extract's existing cleanup/accounting path:
    it alone classifies provably unsent work; admitted calls without receipts
    remain sent_unknown. The executor still owns the already saved main answer.
    """
    loop = _active.get()
    if loop is None or loop.state is not state:
        return await callback()
    remaining = loop.deadline - loop.clock()
    if remaining <= 0:
        return ()
    try:
        async with asyncio.timeout(remaining):
            return await callback()
    except TimeoutError:
        return ()


async def _emit_pending(service, state):
    for payload in split_message_delta_chunks(
        UNKNOWN_MESSAGE,
        turn_id=state.turn_id,
        message_id=f"{state.turn_id}:assistant",
        at=service.clock(),
    ):
        await service.emit(state, "message.delta", payload)


async def notify_unified_failure(state, service=None):
    loop = _active.get()
    if loop is not None and loop.state is state:
        if await drain_thread(loop.unresolved):
            loop.unknown = True
            loop.reason = "usage_unknown"
        try:
            await loop.notify_unknown()
        except AgentRuntimeError:
            # Revocation can also fence a content event. Never let the optional
            # fee notice prevent the executor's durable failure/settlement path.
            pass
    elif service is not None and getattr(state, "ordinary_answer", False):
        # Legacy has no TurnLoop. Notify only for a durable unknown delivery.
        def pending(ctx):
            with ctx.runtime.service.control_store.connection() as db:
                return (
                    db.execute(
                        "SELECT 1 FROM wb_agent_calls WHERE turn_id=? AND state='sent_unknown'",
                        (ctx.turn_id,),
                    ).fetchone()
                    is not None
                )

        try:
            if await SkillContext(service.skills, state).run_sync(pending, content=False):
                await _emit_pending(service, state)
        except AgentRuntimeError:
            pass


@dataclass(frozen=True)
class LoopPolicy:
    max_steps: int = 24
    max_paid_sends: int = 8
    max_tool_calls: int = 16
    deadline_seconds: float = 45.0
    no_progress_limit: int = 2
    min_local_hits: int = 3

    def __post_init__(self):
        for name in (
            "max_steps",
            "max_paid_sends",
            "max_tool_calls",
            "no_progress_limit",
            "min_local_hits",
        ):
            if type(getattr(self, name)) is not int or getattr(self, name) < 1:
                raise ValueError("invalid loop policy")
        if (
            type(self.deadline_seconds) not in (int, float)
            or not math.isfinite(self.deadline_seconds)
            or self.deadline_seconds <= 0
        ):
            raise ValueError("invalid loop policy")


def _catalog_parts(query):
    text = re.sub(r"\s+", " ", query).strip(" 。.!！？?；;")
    page = re.fullmatch(r"(.+?) (?:第([0-9]{1,6})页|page ([0-9]{1,6}))", text, re.I)
    return (page[1], int(page[2] or page[3])) if page else (text, 1)


def _catalog(query):
    """Only enumerate a named material collection, never infer intent from list.

    Match the whole request against collection-enumeration grammar. In particular
    a topic, analysis clause or requested answer structure after the object is
    not a catalog, regardless of whether it says list, summarize or advantages.
    Unrecognized requests keep the normal synthesis path.
    """
    text, _ = _catalog_parts(query)
    scope = r"(?:(?:我的|本人(?:的)?|(?:当前|这个|本|此|该)?项目(?:中|内)?(?:的)?)[ ]*)*"
    material = r"(?:资料|文档|笔记|文件|报告|论文)"
    collection = rf"{scope}(?:(?:全部|所有|现有|已保存|已上传|已入库)(?:的)?[ ]*)?{material}(?:[ 、/和与及]*{material})*"
    chinese = (
        rf"(?:(?:请|请帮我|帮我|麻烦)[ ]*)?"
        rf"(?:(?:列出|列举|罗列|显示|展示|查看)[ ]*{collection}(?:的)?(?:清单|目录|列表|条目)?"
        rf"|{collection}(?:的)?(?:清单|目录|列表))"
    )
    material_en = r"(?:materials?|documents?|notes?|files?|reports?|papers?)"
    collection_en = rf"{material_en}(?:\s*(?:,|/|and)\s*{material_en})*"
    project_en = r"(?:(?:this|the|current)\s+)?project(?:'s)?"
    english = (
        rf"(?:please\s+)?(?:list|catalog|show)\s+(?:all\s+)?"
        rf"(?:(?:my\s+(?:project\s+)?|{project_en}\s+){collection_en}"
        rf"|{collection_en}\s+in\s+(?:my\s+project|{project_en}))"
        rf"(?:\s+(?:list|catalog|directory|entries))?"
    )
    return re.fullmatch(chinese, text) is not None or re.fullmatch(english, text, re.I) is not None


def _catalog_scope(query):
    text, _ = _catalog_parts(query)
    broad = re.search(r"资料|文档|文件|\b(?:materials?|documents?|files?)\b", text, re.I)
    notes = re.search(r"笔记|\bnotes?\b", text, re.I)
    reports = re.search(r"报告|论文|\b(?:reports?|papers?)\b", text, re.I)
    return (
        "notes"
        if notes and not (broad or reports)
        else "reports"
        if reports and not (broad or notes)
        else "all"
    )


def _project_catalog(context, query):
    """One bounded metadata page, using the normal live source/node fences.

    Each page visits at most 20 source identities and 100 nodes/source. No FTS,
    tree cache or model is involved. Denied candidates consume their page slot;
    neither an inaccessible source nor an oversized library creates an unbounded
    scan. Continuations replay authorization against the current owner/project.
    """
    from .context_work import check_cancelled

    runtime, state = context.runtime, context.state
    service, loop = runtime.service, runtime.loop
    base, page = _catalog_parts(query)
    if not 1 <= page <= 1000:
        raise fail("invalid_request")
    size, scope = 20, _catalog_scope(query)
    hits, citations, refs, lineage = [], [], set(), {}
    node_scan_limited = False
    with (
        service.kb_store.connection(context.owner_user_id) as db,
        service.control_store.connection() as control,
    ):
        service.authorize_state(state, write=True, db=control)
        session = service.kb_store._session(db, context.session_id, writable=False)
        project = session["study_id"]
        if project is None:
            return SkillOutput(
                dict(mode="project_catalog", hits=[], clarification="请先选择项目再查看资料目录。")
            )
        settings = runtime.settings(context)
        if control.execute(
            "SELECT 1 FROM wb_research_tombstones WHERE kind='study' AND object_id=?",
            (project,),
        ).fetchone():
            raise fail("not_found")
        candidates = db.execute(
            "SELECT s.* FROM kb_sources s WHERE s.state='ready' "
            "AND s.source_type IN ('document','report','kb_node','local_file','note','notes') "
            "AND (s.readable_until IS NULL OR s.readable_until>?) "
            "AND (s.study_id=? OR (s.source_type='local_file' AND s.study_id IS NULL AND EXISTS "
            "(SELECT 1 FROM local_file_bindings b WHERE b.file_id=s.source_id AND b.scope='study' AND b.target_id=?))) "
            "ORDER BY s.source_key LIMIT ? OFFSET ?",
            (service.clock(), project, project, size + 1, (page - 1) * size),
        ).fetchall()
        for source in candidates[:size]:
            check_cancelled(state)
            loop.boundary()
            kind, key = source["source_type"], source["source_key"]
            if (scope == "notes" and not settings["use_notes"]) or (
                scope == "reports" and kind != "report"
            ):
                continue
            if (
                kind in {"report", "document", "kb_node"}
                and scope != "notes"
                and not settings["use_reports"]
            ):
                continue
            if kind in {"note", "notes"} and not settings["use_notes"]:
                continue
            if kind == "local_file" and not any(settings.values()):
                continue
            try:
                _, archived = service.verify_sources(state, (key,), db=db, control=control)
            except AgentRuntimeError:
                continue
            if archived:
                continue
            nodes = db.execute(
                "SELECT node_id FROM kb_nodes WHERE source_id=? "
                "AND (study_id=? OR (study_id IS NULL AND ?='local_file')) "
                "AND (session_id IS NULL OR session_id=?) "
                "AND kind!='notes_wire_metadata' AND (?!='notes' OR note_id IS NOT NULL) "
                "ORDER BY id LIMIT 101",
                (key, project, kind, context.session_id, scope),
            ).fetchall()
            node_scan_limited |= len(nodes) > 100
            chosen, own_refs, notes = None, set(), {}
            for candidate in nodes[:100]:
                check_cancelled(state)
                loop.boundary()
                row = db.execute(
                    "SELECT * FROM kb_nodes WHERE node_id=?", (candidate[0],)
                ).fetchone()
                if row is None:
                    continue
                try:
                    own, old = runtime.authorize_node(context, db, row, control=control)
                except AgentRuntimeError:
                    continue
                if old:
                    continue
                chosen = chosen if chosen is not None else row
                own_refs.update(own)
                if row["note_id"] and row["retention_class"] == "user_note" and len(notes) < 3:
                    notes[row["note_id"]] = row["body"][:240]
            if chosen is None:
                continue
            title = (source["title"] or chosen["title"] or key)[:160]
            text = title + "".join("\n笔记：" + note for note in notes.values())
            hit = dict(
                resourceId=chosen["node_id"],
                sourceId=key,
                sourceType=kind,
                title=title,
                text=text[:900],
                sourceArchived=False,
                noteIds=sorted(notes),
                modelId="project_catalog",
            )
            hits.append(hit)
            refs.update(own_refs)
            lineage[hit["resourceId"]] = (tuple(sorted(own_refs)), ())
            citations.append(dict(resourceId=hit["resourceId"]))
    more = len(candidates) > size
    data = runtime.bounded_items("hits", hits, limit=size, mode="project_catalog")
    data.update(
        page=page,
        pageSize=size,
        scannedSources=min(size, len(candidates)),
        countScope="page",
        hasMore=more,
        nextPage=page + 1 if more and page < 1000 else None,
        nextQuery=(f"{base} page {page + 1}" if base.isascii() else f"{base} 第{page + 1}页")
        if more and page < 1000
        else None,
        nodeScanLimited=node_scan_limited,
        truncated=bool(data["truncated"] or more or node_scan_limited),
    )
    return SkillOutput(data, tuple(sorted(refs)), tuple(citations), hit_sources=lineage)


def _rows(output):
    return [
        row
        for key in ("hits", "results", "notes", "items")
        for row in output.data.get(key, []) or []
        if isinstance(row, dict)
    ]


def _identities(output):
    # Evidence identity, never generated answer text, measures retrieval progress.
    return {
        str(row.get("resourceId") or row.get("id") or row.get("noteId") or row.get("note_id"))
        for row in _rows(output)
        if row.get("resourceId") or row.get("id") or row.get("noteId") or row.get("note_id")
    }


class TurnLoop:
    """One controller for action -> receipt -> next action -> terminal boundaries.

    Limits are trusted host configuration, never request/model arguments. Async
    callbacks have the same absolute deadline; synchronous readers retain their
    existing bounded context_work cancellation/handle-draining behavior.
    """

    def __init__(self, service, state, policy=LoopPolicy(), *, clock=monotonic):
        self.service, self.state, self.policy, self.clock = service, state, policy, clock
        self.deadline = clock() + policy.deadline_seconds
        self.steps = self.paid_sends = self.tool_calls = self.no_progress = 0
        self.seen_calls, self.seen_evidence = set(), set()
        self.sent_ids = set()
        self.reason = None
        self.unknown = False
        self.active = True
        self.notified = False
        self.lock = threading.RLock()

    def stop(self, reason):
        self.reason = self.reason or reason
        raise fail("provider_unavailable" if self.unknown else "tool_failed")

    def boundary(self):
        if not self.active or self.reason:
            self.stop("loop_closed")
        if self.clock() >= self.deadline:
            self.stop("deadline")

    def step(self):
        self.boundary()
        if self.steps >= self.policy.max_steps:
            self.stop("max_steps")
        self.steps += 1

    def unresolved(self, *, except_call=None):
        with self.service.control_store.connection() as db:
            return any(
                row[0] != except_call
                for row in db.execute(
                    "SELECT call_id FROM wb_agent_calls WHERE turn_id=? AND state IN ('prepared','sent_unknown')",
                    (self.state.turn_id,),
                )
            )

    def check_debt(self, *, except_call=None):
        if self.unknown or self.unresolved(except_call=except_call):
            self.unknown = True
            self.stop("usage_unknown")

    def before_prepare(self):
        with self.lock:
            self.boundary()
            self.check_debt()
            if self.paid_sends >= self.policy.max_paid_sends:
                self.stop("max_paid_sends")

    def before_send(self, call_id):
        with self.lock:
            self.boundary()
            self.check_debt(except_call=call_id)
            if call_id in self.sent_ids:
                self.stop("duplicate_send")
            if self.paid_sends >= self.policy.max_paid_sends:
                self.stop("max_paid_sends")
            self.step()
            self.paid_sends += 1
            self.sent_ids.add(call_id)

    async def stage(self, phase):
        self.boundary()
        await self.service.emit(self.state, "thinking.delta", dict(phase=phase, status="started"))

    async def notify_unknown(self):
        if self.unknown and not self.notified:
            self.notified = True
            await _emit_pending(self.service, self.state)

    async def invoke(self, callback):
        self.boundary()
        try:
            async with asyncio.timeout(max(0, self.deadline - self.clock())):
                value = callback()
                if inspect.isawaitable(value):
                    value = await value
        except BaseException as exc:
            from ..retrieval.systemone_client import SystemOneError
            from .answer_llm import AnswerLLMError

            if (
                isinstance(exc, (AnswerLLMError, SystemOneError))
                and getattr(exc, "delivery_state", None) == "sent_unknown"
            ):
                self.unknown = True
            await drain_thread(self.check_debt)
            if self.clock() >= self.deadline:
                self.stop("deadline")
            raise
        await drain_thread(self.check_debt)
        self.boundary()
        return value

    async def tool(self, runtime, state, name, arguments):
        spec = runtime.registry.resolve(name, arguments)
        if spec.name not in _TOOLS:
            self.stop("tool_not_allowlisted")
        # Registry resolution rejects nested scope/confirmation overrides before I/O.
        self.step()
        if self.no_progress >= self.policy.no_progress_limit:
            self.stop("no_progress")
        if self.tool_calls >= self.policy.max_tool_calls:
            self.stop("max_tool_calls")
        self.tool_calls += 1
        identity = (spec.name, json.dumps(arguments, sort_keys=True, ensure_ascii=False))
        if identity in self.seen_calls:
            self.stop("repeated_tool_call")
        self.seen_calls.add(identity)
        context = SkillContext(runtime, state)
        await context.checkpoint()
        await context.run_sync(
            lambda ctx: ctx.runtime.service.verify_sources(ctx.state, ctx.state.source_ids),
            content=False,
        )
        output = await self.invoke(lambda: SkillRuntime.call(runtime, state, name, arguments))
        await context.run_sync(
            lambda ctx: ctx.runtime.service.verify_sources(
                ctx.state, output.source_refs, retained_source_ids=output.retained_source_ids
            ),
            content=False,
        )
        if spec.name == "research_query" and output.data.get("status") not in {
            "pending_confirmation",
            "project_required",
        }:
            self.stop("confirmation_required")
        if spec.name not in {"auto_retrieval", "research_query"}:
            identities = _identities(output)
            if not _local_only.get():
                self.no_progress = 0 if identities - self.seen_evidence else self.no_progress + 1
            self.seen_evidence.update(identities)
        return output


class _LoopLedger(AgentLedgerManager):
    """Keep the real durable ledger; fence each send without process-wide patching."""

    def prepare_call(self, *args, **kwargs):
        turn_id = args[0] if args else kwargs.get("turn_id")
        if turn_id != self.loop.state.turn_id:
            self.loop.stop("paid_scope_denied")
        self.loop.before_prepare()
        return super().prepare_call(*args, **kwargs)

    def mark_call_sent_unknown(self, call_id):
        self.loop.before_send(call_id)
        return super().mark_call_sent_unknown(call_id)


class _LoopSkills(SkillRuntime):
    async def call(self, state, name, arguments):
        if name in {"auto_retrieval", "kb_decision_search"} and not _retrieving.get():
            return await SkillRuntime.call(self, state, name, arguments)
        return await self.loop.tool(self, state, name, arguments)

    async def kb_decision_search(self, context, query):
        if not getattr(context.state, "answer_policy", None) and _catalog(query):
            if _retrieving.get():
                return await context.run_sync(lambda ctx: _project_catalog(ctx, query))
            return await _retrieve(self, context, query, only_kb=True)
        if _local_only.get():
            if any(
                chip["kind"] in {"report", "section", "local_file"}
                for chip in context.state.references
            ):
                return await self._private_decision_search(context, query)
            return await self._search_owner_fts(context, query)
        if _retrieving.get():
            return await super().kb_decision_search(context, query)
        return await _retrieve(self, context, query, only_kb=True)

    async def auto_retrieval(self, context, query, automatic=False):
        if type(automatic) is not bool:
            raise fail("invalid_request")
        return await _retrieve(self, context, query)


async def _retrieve(runtime, context, query, *, only_kb=False):
    loop = runtime.loop

    def routing(ctx):
        selected = []
        for chip in ctx.state.references:
            if chip["kind"] == "public_selection":
                selected.append(
                    ctx.runtime.service.references.public_selection(chip)["highlightText"]
                )
            elif chip["kind"] == "section" and "anchor" in chip:
                selected.append(
                    ctx.runtime.service.references.private_selection(
                        ctx.owner_user_id, chip, context=ctx
                    )["highlightText"]
                )
        return ctx.runtime.settings(ctx), " ".join(selected)

    settings, selected = await context.run_sync(routing, content=False)
    try:
        policy = getattr(context.state, "answer_policy", None)
        plan = ordinary_plan(query) if policy else plan_retrieval(query, selected)
    except ValueError:
        raise fail("invalid_request") from None
    if only_kb:
        plan["sources"] = [
            dict(tool="kb_decision_search", arguments=dict(query=keywords(query) or query))
        ]
    catalog = not policy and _catalog(query)
    if catalog:
        plan["sources"] = [dict(tool="kb_decision_search", arguments=dict(query=query))]
    enabled = {
        "kb_decision_search": any(settings.values()),
        "note_lookup": settings["use_notes"],
        "public_daily_search": settings["use_public_daily"],
        "feedback_lookup": True,
    }
    pages, outputs, expansions = {}, [], []
    unavailable = set()
    failed = False
    actions = [(source, True) for source in plan["sources"] if enabled[source["tool"]]]
    phase = "local"
    token = _retrieving.set(True)
    try:
        await loop.stage("searching")
        while True:
            loop.boundary()
            if phase != "local" and loop.no_progress >= loop.policy.no_progress_limit:
                plan["warnings"].append("检索未增加新证据，已停止继续检索。")
                break
            if actions:
                source, local = actions.pop(0)
                arguments = runtime.reference_arguments(
                    source["tool"], source["arguments"], () if policy else context.state.references
                )
                local_token = _local_only.set(local)
                try:
                    output = await runtime.call(context.state, source["tool"], arguments)
                except PublicSearchUnavailable:
                    if not getattr(context.state, "answer_policy", None):
                        raise
                    # Keep this reader's failure distinct from a completed empty
                    # result, without changing action order, deadlines or retries.
                    unavailable.add(source["tool"])
                    continue
                finally:
                    _local_only.reset(local_token)
                pages.setdefault(source["tool"], []).append(output.data)
                outputs.append(output)
                # Finish original-source coverage, but never extend a stalled search.
                continue
            if phase != "local" or plan["clarification"] or catalog:
                break
            phase = "expanded"
            if len(set().union(*(_identities(o) for o in outputs))) >= loop.policy.min_local_hits:
                break
            planner = getattr(runtime.service.answer_generator, "plan_query", None)
            if (
                planner is None
                or not (policy or keywords(query))
                or getattr(context.state, "full_file_context", None)
                or any(c in query for c in ('"', "“", "「"))
            ):
                break
            loop.step()
            try:
                expansions = model_queries(
                    await loop.invoke(lambda: planner(context=context, query=query))
                )
            except (TimeoutError, ValueError):
                failed = True
            except AgentRuntimeError as exc:
                if loop.reason or exc.code not in _SAFE_PLANNING_ERRORS:
                    raise
                failed = True
            # Only the real ledger's not_started/completed receipts permit this
            # continuation. Exception names and delivery strings cannot clear debt.
            await drain_thread(loop.check_debt)
            if failed:
                plan["warnings"].append("扩词未完成，已按原词检索，将基于可用证据继续综合回答。")
                break
            from .auto_retrieval import search_variants

            actions = [
                (variant, False)
                for source in plan["sources"]
                if enabled[source["tool"]]
                for variant in search_variants(source, expansions)[1:]
            ]
    finally:
        _retrieving.reset(token)
    refs = set().union(*(set(o.source_refs) for o in outputs))
    excerpts = set().union(*(set(o.excerpt_source_ids) for o in outputs))
    sources = [
        dict(
            tool=source["tool"],
            label=LABELS[source["tool"]],
            status="completed"
            if source["tool"] in pages
            else "unavailable"
            if source["tool"] in unavailable
            else "disabled",
            **(
                {"partialFailure": True}
                if source["tool"] in unavailable and source["tool"] in pages
                else {}
            ),
            **(
                {
                    "data": pages[source["tool"]][0]
                    if catalog
                    else merge_search_results(pages[source["tool"]])
                }
                if source["tool"] in pages
                else {}
            ),
        )
        for source in plan["sources"]
    ]
    identities = {
        row.get("resourceId")
        for source in sources
        for key in ("hits", "results", "notes", "items")
        for row in source.get("data", {}).get(key, [])
    }
    urls = {
        row.get("url")
        for source in sources
        for key in ("hits", "results", "notes", "items")
        for row in source.get("data", {}).get(key, [])
    }
    citations = []
    for output in outputs:
        for citation in output.citations:
            if (
                citation.get("resourceId") in identities - {None}
                or citation.get("url") in urls - {None}
            ) and citation not in citations:
                citations.append(citation)
    summary = "自动选择（仅本人权限）：已按原词优先检索。"
    if unavailable:
        plan["warnings"].append("公开资料检索未完整执行，不能据此断定没有相关资料。")
    if catalog:
        page = next((source["data"] for source in sources if source.get("data")), {})
        summary = page.get("clarification") or (
            f"当前项目资料目录：本页 {len(page.get('hits', []))} 个授权来源；每页最多核验 20 个来源候选。"
        )
        if page.get("nextQuery"):
            summary += " 继续查看请提问：" + page["nextQuery"] + "。"
        if page.get("truncated"):
            summary += " 本页受分页或节点核验上限限制，不代表全部资料；笔记仅展示预览。"
    data = dict(
        mode="auto_retrieval",
        routingMode="unified_project_catalog" if catalog else "unified_local_first",
        sources=sources,
        expandedQueries=expansions,
        modelPlanningFailed=failed,
        modelAnswerBlocked=False,
        clarification=plan["clarification"],
        warnings=plan["warnings"],
        summary=summary,
    )
    if only_kb:
        data = dict(
            (
                pages["kb_decision_search"][0]
                if catalog and pages.get("kb_decision_search")
                else merge_search_results(pages.get("kb_decision_search", [dict(hits=[])]))
            ),
            routingMode=data["routingMode"],
            expandedQueries=expansions,
            modelPlanningFailed=failed,
            warnings=plan["warnings"],
        )
    return SkillOutput(
        data,
        tuple(sorted(refs)),
        tuple(citations),
        any(o.source_archived for o in outputs),
        tuple(sorted(refs - excerpts)),
    )


class _LoopAnswer:
    def __init__(self, original, loop):
        self.original, self.loop = original, loop

    def __getattr__(self, name):
        return getattr(self.original, name)

    async def __call__(self, *, context, query, evidence):
        from .answer_llm import deterministic_answer

        loop = self.loop
        loop.step()
        await loop.stage("verifying")
        await context.run_sync(
            lambda ctx: ctx.runtime.service.verify_sources(ctx.state, ctx.state.source_ids),
            content=False,
        )
        if (
            not getattr(context.state, "answer_policy", None) and _catalog(query)
        ) or context.state.answer_tool in {
            "research_query",
            "research_query_draft",
        }:
            yield deterministic_answer(evidence, context.state.answer_tool)
            return
        await loop.stage("synthesizing")
        answer = None
        try:
            # Generate returns a lazy stream in production: each anext has the
            # same deadline, and receipts are checked only after its active send.
            answer = await loop.invoke(
                lambda: self.original(context=context, query=query, evidence=evidence)
            )
            if hasattr(answer, "__aiter__"):
                iterator = aiter(answer)
                while True:
                    loop.boundary()
                    try:
                        async with asyncio.timeout(max(0, loop.deadline - loop.clock())):
                            piece = await anext(iterator)
                    except StopAsyncIteration:
                        break
                    loop.boundary()
                    yield piece
            else:
                yield answer
        finally:
            if hasattr(answer, "aclose"):
                await answer.aclose()
            await drain_thread(loop.check_debt)
            loop.boundary()


@contextmanager
def execution_scope(service, state):
    """One turn, one executor. Substitute private adapters only for the opt-in loop."""
    if turn_loop_mode() == "legacy":
        yield service
        return
    host = copy.copy(service)
    loop = TurnLoop(host, state, getattr(service, "turn_loop_policy", LoopPolicy()))
    for name in ("sessions", "references", "streams", "journal"):
        component = copy.copy(getattr(service, name))
        if getattr(component, "service", None) is service:
            component.service = host
        if getattr(component, "runtime", None) is service:
            component.runtime = host
        setattr(host, name, component)
    host.ledger = _LoopLedger.__new__(_LoopLedger)
    host.ledger.__dict__.update(vars(service.ledger), loop=loop)
    host.skills = _LoopSkills.__new__(_LoopSkills)
    host.skills.__dict__.update(vars(service.skills), service=host, loop=loop)
    # Rebind only builtin handlers. Trusted injected registries keep their exact
    # handlers, but cannot extend the loop's closed tool allowlist.
    host.skills.registry = SkillRegistry(
        SkillSpec(
            spec.name,
            getattr(host.skills, spec.handler.__name__)
            if getattr(spec.handler, "__self__", None) is service.skills
            else spec.handler,
            spec.allowed_arg_keys,
        )
        for spec in service.skills.registry._specs.values()
    )
    if service.answer_generator is not None:
        host.answer_generator = _LoopAnswer(service.answer_generator, loop)
    token = _active.set(loop)
    try:
        yield host
    finally:
        loop.active = False
        _active.reset(token)
