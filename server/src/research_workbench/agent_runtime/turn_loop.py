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
from contextvars import ContextVar
from dataclasses import dataclass
from time import monotonic

from .auto_retrieval import LABELS, keywords, merge_search_results, model_queries, plan_retrieval
from .engine import SkillContext, SkillOutput, SkillRegistry, SkillRuntime, SkillSpec
from .ledger import AgentLedgerManager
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
UNKNOWN_MESSAGE = "本轮无法完成：模型调用用量不明，费用待核对；已停止后续模型请求。"


def turn_loop_mode():
    value = os.environ.get("WORKBENCH_TURN_LOOP_MODE", "legacy")
    if value not in {"legacy", "unified"}:
        raise fail("invalid_request")
    return value


def in_unified_turn(state):
    loop = _active.get()
    return loop is not None and loop.state is state


def check_unified_completion(state):
    loop = _active.get()
    if loop is not None and loop.state is state:
        loop.check_debt()
        loop.boundary()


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


async def notify_unified_failure(state):
    loop = _active.get()
    if loop is not None and loop.state is state:
        if loop.unresolved():
            loop.unknown = True
            loop.reason = "usage_unknown"
        try:
            await loop.notify_unknown()
        except AgentRuntimeError:
            # Revocation can also fence a content event. Never let the optional
            # fee notice prevent the executor's durable failure/settlement path.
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


def _catalog(query):
    """Only enumerate a named material collection, never infer intent from list.

    Match the whole request against collection-enumeration grammar. In particular
    a topic, analysis clause or requested answer structure after the object is
    not a catalog, regardless of whether it says list, summarize or advantages.
    Unrecognized requests keep the normal synthesis path.
    """
    text = re.sub(r"\s+", " ", query).strip(" 。.!！？?；;")
    scope = r"(?:(?:我的|本人(?:的)?|(?:当前|这个|本|此|该)?项目(?:中|内)?(?:的)?)[ ]*)*"
    material = r"(?:资料|笔记|文件|报告|论文)"
    collection = rf"{scope}(?:(?:全部|所有|现有|已保存|已上传|已入库)(?:的)?[ ]*)?{material}(?:[ 、/和与及]*{material})*"
    chinese = (
        rf"(?:(?:请|请帮我|帮我|麻烦)[ ]*)?"
        rf"(?:(?:列出|列举|罗列|显示|展示|查看)[ ]*{collection}(?:的)?(?:清单|目录|列表|条目)?"
        rf"|{collection}(?:的)?(?:清单|目录|列表))"
    )
    material_en = r"(?:documents?|notes?|files?|reports?|papers?)"
    collection_en = rf"{material_en}(?:\s*(?:,|/|and)\s*{material_en})*"
    project_en = r"(?:(?:this|the|current)\s+)?project(?:'s)?"
    english = (
        rf"(?:please\s+)?(?:list|catalog|show)\s+(?:all\s+)?"
        rf"(?:(?:my\s+(?:project\s+)?|{project_en}\s+){collection_en}"
        rf"|{collection_en}\s+in\s+(?:my\s+project|{project_en}))"
        rf"(?:\s+(?:list|catalog|directory|entries))?"
    )
    return re.fullmatch(chinese, text) is not None or re.fullmatch(english, text, re.I) is not None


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
            for payload in split_message_delta_chunks(
                UNKNOWN_MESSAGE,
                turn_id=self.state.turn_id,
                message_id=f"{self.state.turn_id}:assistant",
                at=self.service.clock(),
            ):
                await self.service.emit(self.state, "message.delta", payload)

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
            self.check_debt()
            if self.clock() >= self.deadline:
                self.stop("deadline")
            raise
        self.check_debt()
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
        plan = plan_retrieval(query, selected)
    except ValueError:
        raise fail("invalid_request") from None
    if only_kb:
        plan["sources"] = [
            dict(tool="kb_decision_search", arguments=dict(query=keywords(query) or query))
        ]
    catalog = _catalog(query)
    if catalog:
        # A project inventory enumerates owned material, not the public corpus.
        plan["sources"] = [s for s in plan["sources"] if s["tool"] != "public_daily_search"]
        for source in plan["sources"]:
            if source["tool"] == "note_lookup":
                # The existing bounded note reader already supports inventories.
                # Enumeration wording is not a literal topic to search for.
                source["arguments"]["query"] = ""
    enabled = {
        "kb_decision_search": any(settings.values()),
        "note_lookup": settings["use_notes"],
        "public_daily_search": settings["use_public_daily"],
        "feedback_lookup": True,
    }
    pages, outputs, expansions = {}, [], []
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
                    source["tool"], source["arguments"], context.state.references
                )
                local_token = _local_only.set(local)
                try:
                    output = await runtime.call(context.state, source["tool"], arguments)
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
                or not keywords(query)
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
            loop.check_debt()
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
            status="completed" if source["tool"] in pages else "disabled",
            **(
                {"data": merge_search_results(pages[source["tool"]])}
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
    data = dict(
        mode="auto_retrieval",
        routingMode="unified_local_first",
        sources=sources,
        expandedQueries=expansions,
        modelPlanningFailed=failed,
        modelAnswerBlocked=False,
        clarification=plan["clarification"],
        warnings=plan["warnings"],
        summary="自动选择（仅本人权限）：已按原词优先检索。",
    )
    if only_kb:
        data = dict(
            merge_search_results(pages.get("kb_decision_search", [dict(hits=[])])),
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
        if _catalog(query) or context.state.answer_tool in {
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
            loop.check_debt()
            loop.boundary()


async def run_unified_turn(service, state, execute):
    """Run the unchanged executor against private, turn-scoped adapters only."""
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
        return await execute(host, state)
    finally:
        loop.active = False
        _active.reset(token)
