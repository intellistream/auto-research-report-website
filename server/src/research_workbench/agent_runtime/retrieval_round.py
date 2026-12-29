"""One turn's read-only source lanes and optional, metered search decisions."""

import asyncio
import inspect
import json
from contextvars import ContextVar
from dataclasses import dataclass, field
from time import monotonic

from ..blocking import drain_thread
from ..public_daily_index import Constraints
from ..request_timing import retrieval_sample
from .auto_retrieval import (
    LABELS,
    keywords,
    merge_search_results,
    model_queries,
    ordinary_plan,
    plan_retrieval,
    search_variants,
)
from .sse import AgentRuntimeError, fail

KB, PUBLIC, NOTES = "kb_decision_search", "public_daily_search", "note_lookup"
current_read = ContextVar("retrieval_read", default=None)
planning = ContextVar("retrieval_planning", default=None)
_SAFE_PLANNING_ERRORS = frozenset(
    {"answer_timeout", "answer_stream_interrupted", "answer_invalid_response", "answer_empty"}
)


class ReadFailure(Exception):
    """A known reader failure, never used for authorization or persistence."""

    def __init__(self, status):
        self.status = status


class PlanningSkipped(Exception):
    """The optional request is no longer useful and was never sent."""


async def read_source(reader, /, *args, **kwargs):
    step = current_read.get()
    if step is not None:
        step.scanning()
    try:
        result = reader(*args, **kwargs)
        if inspect.isawaitable(result):
            result = await result
        if step is not None:
            step.end_read()
        return result
    except (TimeoutError, FileNotFoundError, ConnectionError) as exc:
        if current_read.get() is None:
            raise
        raise ReadFailure("timeout" if isinstance(exc, TimeoutError) else "unavailable") from None


def rows(data):
    return [row for key in ("hits", "results", "notes", "items") for row in data.get(key, []) or []]


def identity(row):
    resource = row.get("resourceId", "")
    if isinstance(resource, str) and resource.startswith("note:"):
        return ":".join(resource.split(":", 2)[:2])
    if row.get("noteId"):
        return "note:" + row["noteId"]
    return resource or row.get("url") or row.get("id") or row.get("note_id")


@dataclass
class Lane:
    source: dict
    remaining: float
    status: str = "skipped"
    pages: list = field(default_factory=list)
    partial: str = ""
    phase: str = ""
    prepare_seconds: float = 0
    persist_seconds: float = 0

    def has_candidates(self):
        # Presence is a cost control for optional sends, never a verdict on the answer.
        return any(
            identity(row) and row.get("sourceType") not in {"session", "history"}
            for page in self.pages
            for row in rows(page.data)
        )

    def can_repeat(self, deadline):
        # Do not start another tool transaction if repeating the observed fixed
        # costs alone would consume the time left before synthesis.
        return (
            self.remaining > 0
            and monotonic() + self.prepare_seconds + self.persist_seconds < deadline
        )

    @property
    def tool(self):
        return self.source["tool"]

    def result(self, catalog, expansions=()):
        item = dict(tool=self.tool, label=LABELS[self.tool], status=self.status)
        if self.pages:
            pages = [p.data for p in self.pages]
            queries = ()
            if self.tool == PUBLIC and not catalog:
                queries = (self.source["arguments"]["query"], *expansions)
            item["data"] = (
                pages[0] if catalog else merge_search_results(pages, public_queries=queries)
            )
            item["matchCount"] = len(
                {identity(row) or json.dumps(row, sort_keys=True) for p in pages for row in rows(p)}
            )
        if self.partial:
            item.update(partialFailure=True, partialReason=self.partial, partialPhase=self.phase)
        return item


def describe(item):
    label = item["label"]
    if item["status"] != "completed":
        return (
            label
            + {
                "skipped": "未执行",
                "timeout": "检索超时",
                "disabled": "已关闭，未检索",
                "unavailable": "暂不可用",
            }[item["status"]]
        )
    count = item["matchCount"]
    clipped = item["data"].get("truncated")
    text = label + (
        f"找到 {count} 条" if count else "本次扫描未找到匹配" if not clipped else "仅完成部分扫描"
    )
    if clipped and count:
        text += "，仅展示部分结果"
    if item.get("partialFailure"):
        text += ("，辅助检索" if item["partialPhase"] == "assist" else "，补充检索") + {
            "timeout": "超时",
            "unavailable": "暂不可用",
            "skipped": "未执行",
        }[item["partialReason"]]
    return text


@dataclass
class Step:
    lane: Lane
    phase: str
    deadline: float
    catalog: bool
    began: float = field(default_factory=lambda: monotonic())
    started: bool = False
    read_ms: float = 0
    prepare_ms: float = 0
    finished: float = 0
    waiting_since: float | None = None
    stopped_at: float | None = None
    queue_ms: float = 0
    drain_ms: float = 0

    def can_start(self):
        return self.lane.remaining > 0 and monotonic() < self.deadline

    def prepared(self):
        self.prepare_ms = (monotonic() - self.began) * 1000

    def stop(self):
        """Close admission immediately. Keep leases until synchronous work exits."""
        if self.stopped_at is None:
            self.stopped_at = monotonic()

    def queued(self):
        if self.waiting_since is None:
            self.waiting_since = monotonic()
        self.started = False
        self.scope.reschedule(
            asyncio.get_running_loop().time() + max(0, self.deadline - monotonic())
        )

    def scanning(self):
        if not self.can_start():
            raise ReadFailure("skipped")
        self._arm(monotonic())

    def _arm(self, started):
        # asyncio.Timeout belongs to the event loop, never the pool thread.
        if self.scope.expired() or self.finished:
            return
        self.started = True
        self.start = started
        self.until = min(self.deadline, started + self.lane.remaining)
        self.scope.reschedule(asyncio.get_running_loop().time() + max(0, self.until - monotonic()))

    def dispatch(self, function):
        """Charge slot/executor waiting to preparation, bounded by the round."""
        self.queued()
        loop = asyncio.get_running_loop()

        def run(*args, **kwargs):
            started = monotonic()
            if self.stopped_at is not None or started >= self.deadline or self.lane.remaining <= 0:
                raise ReadFailure("skipped")
            # This callback is queued before the executor posts completion.
            loop.call_soon_threadsafe(self._arm, started)
            return function(*args, **kwargs)

        return run

    def end_read(self):
        # Verification and persisting the returned page still use the turn's
        # clock. Do not discard a completed scan while writing its receipt.
        self.finished = monotonic()
        if self.scope.expired():
            raise ReadFailure("timeout")
        self.scope.reschedule(None)
        if self.finished >= self.until:
            raise ReadFailure("timeout")

    def failure(self, status):
        return dict(
            status=status, summary=describe(dict(label=LABELS[self.lane.tool], status=status))
        )

    async def run(self, handler, context, arguments):
        from .skills import _source_timeout

        self.scope = asyncio.timeout(None)
        token = _source_timeout.set(self.scope)
        try:
            async with self.scope:
                # These builtins start the reader after settings and scope
                # checks. Injected handlers have no finer-grained read hook.
                if handler not in (
                    context.runtime.public_daily_search,
                    context.runtime.kb_decision_search,
                    context.runtime.note_lookup,
                ):
                    self.scanning()
                elif not self.can_start():
                    raise ReadFailure("skipped")
                output = handler(context, **arguments)
                if inspect.isawaitable(output):
                    output = await output
                if self.started and not self.finished:
                    self.end_read()
            return output
        except TimeoutError:
            if not self.scope.expired():
                raise
            raise ReadFailure("timeout" if self.started else "skipped") from None
        finally:
            _source_timeout.reset(token)
            self.finished = self.finished or monotonic()
            active_end = self.stopped_at if self.stopped_at is not None else self.finished
            self.drain_ms = max(0, self.finished - active_end) * 1000
            if self.waiting_since is not None:
                self.queue_ms = (
                    max(0, (self.start if self.started else active_end) - self.waiting_since) * 1000
                )
            if not self.started:
                self.prepare_ms = (active_end - self.began) * 1000
            if self.started:
                elapsed = self.finished - self.start
                self.lane.remaining -= elapsed
                self.read_ms = max(0, active_end - self.start) * 1000
                self.prepare_ms = (self.start - self.began) * 1000

    def persisted(self, data):
        if not self.finished:
            # No reader started. Time in the admission queue still matters.
            self.prepare_ms = (monotonic() - self.began) * 1000
        persist_seconds = monotonic() - self.finished if self.finished else 0
        if self.started:
            self.lane.prepare_seconds = max(self.lane.prepare_seconds, self.prepare_ms / 1000)
            self.lane.persist_seconds = max(self.lane.persist_seconds, persist_seconds)
        retrieval_sample(
            self.lane.tool,
            self.phase,
            data.get("status", "completed"),
            self.started,
            len(rows(data)),
            self.prepare_ms,
            self.read_ms,
            persist_seconds * 1000,
            queue=self.queue_ms,
            drain=self.drain_ms,
        )


def retrieval_guard(state):
    """Recheck immediately before optional preparation and send, also in workers."""
    if monotonic() >= getattr(state, "turn_deadline", float("inf")):
        raise fail("answer_timeout")
    plan = planning.get()
    if plan is not None and not plan.useful():
        raise PlanningSkipped
    step = current_read.get()
    if step is not None:
        if step.phase != "assist":
            raise fail("tool_failed")
        if not step.can_start() or monotonic() >= step.until:
            raise ReadFailure("skipped")


@dataclass
class Expansion:
    lanes: list
    query: str
    deadline: float
    terms: list = field(default_factory=list)
    failed: bool = False
    skipped: bool = False
    preparing: bool = False
    scope: asyncio.Timeout | None = None

    def stop_unused(self):
        # Stop waiting only before provider preparation. Once admitted, drain
        # through the normal receipt path even if every lane has returned hits.
        if (
            self.scope is not None
            and not self.preparing
            and not self.scope.expired()
            and not self.useful()
        ):
            self.skipped = True
            self.scope.reschedule(asyncio.get_running_loop().time())

    def useful(self):
        return (
            not self.skipped
            and monotonic() < self.deadline
            and any(
                lane.status in {"running", "completed"}
                and lane.source["arguments"]["query"]
                and not lane.has_candidates()
                and lane.can_repeat(self.deadline)
                for lane in self.lanes
            )
        )

    async def run(self, context, planner, loop, policy):
        from .answer_policy import check_accounting

        start = monotonic()
        requested = None
        token = planning.set(self)
        timeout = asyncio.timeout(max(0, self.deadline - start))
        reason = "unavailable"
        try:
            async with timeout:
                self.scope = timeout
                await context.checkpoint()
                if not self.useful():
                    raise PlanningSkipped
                await context.run_sync(check_accounting, content=False)
                if hasattr(context.state, "answer_policy") and not await can_assist(
                    context, policy, loop
                ):
                    raise PlanningSkipped
                if not self.useful():
                    raise PlanningSkipped
                if loop:
                    loop.step()
                requested = monotonic()
                if loop:
                    raw = await loop.invoke(lambda: planner(context=context, query=self.query))
                else:
                    raw = await planner(context=context, query=self.query)
                if monotonic() >= self.deadline:
                    raise fail("answer_timeout")
                try:
                    terms = model_queries(raw)
                except ValueError:
                    self.failed = True
                else:
                    original = {lane.source["arguments"]["query"].casefold() for lane in self.lanes}
                    self.terms = [t for t in terms if t.casefold() not in original]
                    reason = "completed"
        except PlanningSkipped:
            self.skipped = True
        except TimeoutError:
            if not timeout.expired():
                raise
            self.failed = not self.skipped
            reason = "timeout"
        except AgentRuntimeError as exc:
            if (loop and loop.reason) or exc.code not in _SAFE_PLANNING_ERRORS:
                raise
            self.failed = True
            if exc.code == "answer_timeout":
                reason = "timeout"
        finally:
            self.scope = None
            planning.reset(token)
            # A missing receipt can terminate the turn below. Record only
            # bounded phase metadata before that check, never the query.
            end = monotonic()
            began = requested if requested is not None else end
            retrieval_sample(
                "expansion",
                "planning",
                "skipped" if self.skipped else reason,
                requested is not None and not self.skipped,
                len(self.terms),
                (began - start) * 1000,
                (end - began) * 1000,
                0,
            )
            if loop:
                loop.planner_call = None
                await drain_thread(loop.check_debt)
        await context.run_sync(check_accounting, content=False)
        if self.failed:
            context.state.retrieval_model_blocked = True


def routing_inputs(ctx):
    from .skill_contract import SkillNotAllowedError

    runtime = ctx.runtime
    settings = runtime.settings(ctx)
    selected = []
    for chip in ctx.state.references:
        if chip["kind"] == "public_selection":
            if not settings["use_public_daily"]:
                raise SkillNotAllowedError()
            selected.append(runtime.service.references.public_selection(chip)["highlightText"])
        elif chip["kind"] == "project":
            card = runtime.service.references.card_selection(chip, context=ctx)
            if card:
                selected.append(card["excerpt"])
        elif chip["kind"] == "section" and "anchor" in chip:
            if not settings["use_reports"]:
                raise SkillNotAllowedError()
            selected.append(
                runtime.service.references.private_selection(ctx.owner_user_id, chip, context=ctx)[
                    "highlightText"
                ]
            )
    return settings, " ".join(selected)


async def retrieve(runtime, context, query, *, only_kb=False, catalog=False):
    from .answer_policy import check_accounting
    from .skills import RETRIEVAL_SECONDS, SOURCE_SECONDS, _public_expansions
    from .turn_loop import LoopPolicy

    service, state = runtime.service, context.state
    loop = getattr(runtime, "loop", None)
    policy = loop.policy if loop else getattr(service, "turn_loop_policy", LoopPolicy())
    now = monotonic()
    seconds = policy.initial_seconds
    remaining = (
        loop.deadline - loop.clock()
        if loop
        else getattr(state, "turn_deadline", now + seconds) - now
    )
    # A third of the configured turn (initially 15s) belongs to synthesis.
    # Setup and classification have already consumed their wall time.
    deadline = now + min(RETRIEVAL_SECONDS, remaining - seconds / 3)
    settings, selected = await context.run_sync(routing_inputs, content=False)
    try:
        plan = (
            ordinary_plan(query)
            if hasattr(state, "answer_policy")
            else plan_retrieval(query, selected)
        )
    except ValueError:
        raise fail("invalid_request") from None
    if only_kb or catalog:
        plan["sources"] = [
            dict(tool=KB, arguments=dict(query=query if catalog else keywords(query) or query))
        ]
    if not only_kb and not catalog:
        from .material_scope import restrict_plan

        restrict_plan(state, plan)

    # Exclusions also apply to supplements and note nodes inside the KB.
    scope = getattr(state, "material_scope", {})
    excluded = set(plan["excluded"]).union(getattr(state, "retrieval_excluded", ()))
    state.retrieval_excluded = tuple(sorted(excluded))

    if loop:
        await loop.stage("searching")
        plan["mode"] = "unified_project_catalog" if catalog else "unified_local_first"
    enabled = {
        KB: any(settings.values()),
        PUBLIC: settings.get("use_public_daily"),
        NOTES: settings.get("use_notes"),
        "feedback_lookup": True,
    }
    lanes = [
        Lane(s, SOURCE_SECONDS, "running" if enabled[s["tool"]] else "disabled")
        for s in plan["sources"]
        if s["tool"] not in excluded
    ]
    for lane in lanes:
        if lane.status != "running":
            retrieval_sample(lane.tool, "original", lane.status, False, 0, 0, 0, 0)
    active = [lane for lane in lanes if lane.status == "running"]
    planner = getattr(service.answer_generator, "plan_query", None)
    # Reserve a slice for the supplement without holding up original reads.
    expansion = Expansion(active, query, deadline - min(1.0, seconds / 20))
    optional = bool(
        not catalog
        and not plan["clarification"]
        and any(lane.source["arguments"]["query"] for lane in active)
        and (
            not getattr(state, "full_file_context", None)
            or getattr(state, "selected_context_overflow", False)
        )
        and not getattr(state, "retrieval_model_blocked", False)
    )
    planning_task = None

    def progress_blocked(phase):
        return loop and phase != "original" and loop.no_progress >= policy.no_progress_limit

    async def lookup(lane, variant, phase, aliases=()):
        # Reserve the observed write time before timing a subsequent scan.
        step = Step(lane, phase, deadline - lane.persist_seconds, catalog)
        if not lane.can_repeat(deadline) or progress_blocked(phase):
            status = "skipped"
            step.persisted(step.failure(status))
        else:
            # Explicit notes already have a reserved slot. Leave the automatic note search open.
            args = runtime.reference_arguments(
                lane.tool,
                variant["arguments"],
                [] if hasattr(state, "material_scope") else state.references,
            )
            token = current_read.set(step)
            public_token = _public_expansions.set(aliases)
            try:
                await context.checkpoint()
                # Other lanes can hit the limit while authorization is pending.
                # Skip this optional read before the loop's hard stop is entered.
                if progress_blocked(phase):
                    status = "skipped"
                    step.persisted(step.failure(status))
                else:
                    output = await runtime.call(state, lane.tool, args)
                    status = output.data.get("status", "completed")
            finally:
                current_read.reset(token)
                _public_expansions.reset(public_token)
            if status not in {"completed", "timeout", "unavailable", "skipped"}:
                raise fail("tool_failed")
            if status == "completed":
                lane.pages.append(output)
                lane.status = status
                return True
        if lane.pages:
            lane.partial, lane.phase = status, phase
        else:
            lane.status = status
        return False

    async def local(lane):
        completed = await lookup(lane, lane.source, "original")
        if planning_task is None:
            return
        expansion.stop_unused()
        if not completed:
            return
        await asyncio.shield(planning_task)
        # If the model has already returned new terms, use them within the
        # same authorized lanes. A matching title or number says nothing about support.
        variants = search_variants(lane.source, expansion.terms)[1:]
        aliases = ()
        if lane.tool == PUBLIC:
            # A standalone supplement would drop the sealed reader's explicit
            # date or PR constraint. Keep the original scoped results instead.
            if variants and lane.pages[0].data.get("mode") == "sealed_keyword":
                scope = Constraints.parse(lane.source["arguments"]["query"])
                if scope.dates or scope.pulls:
                    return
            aliases = tuple(s["arguments"]["query"] for s in variants[1:])
            variants = variants[:1]
        for variant in variants:
            if not await lookup(lane, variant, "supplement", aliases):
                break

    tasks = [asyncio.create_task(local(lane)) for lane in active]
    try:
        if planner is not None and optional and expansion.useful():
            planning_task = asyncio.create_task(expansion.run(context, planner, loop, policy))
            tasks.append(planning_task)
        await asyncio.gather(*tasks)
    except BaseException:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        raise
    if expansion.failed:
        plan["warnings"].append("扩词未完成。")
    elif expansion.terms and not loop:
        plan["mode"] = "model_keywords_v1"
    if loop:
        await drain_thread(loop.check_debt)
        loop.boundary()
    kb = next(
        (lane for lane in active if lane.tool == KB and lane.pages and not lane.partial), None
    )
    if (
        kb
        and optional
        and any(settings.get(key) for key in ("use_reports", "use_notes", "use_global_memory"))
        and not state.references
        and not scope.get("skip_history")
        and getattr(service, "systemone_client", None) is not None
        and not getattr(state, "retrieval_model_blocked", False)
        and not expansion.failed
        and kb.can_repeat(deadline)
        and not any(lane.has_candidates() for lane in active)
    ):
        await context.run_sync(check_accounting, content=False)
        if (not loop or loop.tool_calls < policy.max_tool_calls) and await can_assist(
            context, policy, loop
        ):
            await lookup(kb, dict(arguments=dict(query=query)), "assist")
        await context.run_sync(check_accounting, content=False)
    return aggregate(plan, lanes, expansion, catalog, only_kb)


async def can_assist(context, policy, loop):
    # Keep one paid send for the main answer. Every internal decision repeats
    # admission; a single tree walk can have multiple batches and levels.
    if loop:
        return loop.paid_sends + 1 < policy.max_paid_sends and loop.steps + 2 < policy.max_steps

    def count(ctx):
        with ctx.runtime.service.control_store.connection() as db:
            return db.execute(
                "SELECT count(*) FROM wb_agent_calls WHERE turn_id=? AND state!='not_started'",
                (ctx.turn_id,),
            ).fetchone()[0]

    return await context.run_sync(count, content=False) + 1 < policy.max_paid_sends


def aggregate(plan, lanes, expansion, catalog, only_kb):
    from .skill_contract import SkillOutput

    sources = [lane.result(catalog, expansion.terms) for lane in lanes]
    outputs = [page for lane in lanes for page in lane.pages]
    refs = set().union(*(set(o.source_refs) for o in outputs))
    excerpts = set().union(*(set(o.excerpt_source_ids) for o in outputs))
    shown = [row for item in sources for row in rows(item.get("data", {}))]
    identities = {row.get("resourceId") for row in shown} - {None}
    urls = {row.get("url") for row in shown} - {None}
    citations = []
    for output in outputs:
        for citation in output.citations:
            if (
                citation.get("resourceId") in identities or citation.get("url") in urls
            ) and citation not in citations:
                citations.append(citation)
    summary = "；".join(describe(s) for s in sources) or plan["clarification"]
    warnings = plan["warnings"]
    if expansion.failed:
        summary += "；扩词未完成"
    for s in sources:
        if s.get("partialFailure") or s["status"] in ("timeout", "unavailable", "skipped"):
            warnings.append(describe(s) + "。")
    if catalog:
        page = next((source["data"] for source in sources if source.get("data")), None)
        if page is not None:
            summary = (
                page.get("clarification")
                or f"当前项目资料目录：本页 {len(page.get('hits', []))} 个授权来源；每页最多核验 20 个来源候选。"
            )
            if page.get("nextQuery"):
                summary += " 继续查看请提问：" + page["nextQuery"] + "。"
            if page.get("truncated"):
                summary += " 本页受分页或节点核验上限限制，不代表全部资料；笔记仅展示预览。"
    data = dict(
        routingMode=plan["mode"],
        expandedQueries=expansion.terms,
        modelPlanningFailed=expansion.failed,
        warnings=warnings,
        summary=summary,
    )
    if only_kb:
        data.update(
            sources[0].get("data", dict(status=sources[0]["status"]))
            if sources
            else dict(status="skipped")
        )
    else:
        data.update(
            mode="auto_retrieval",
            modelAnswerBlocked=False,
            sources=sources,
            clarification=plan["clarification"],
            truncated=any(
                s.get("partialFailure") or s.get("data", {}).get("truncated") for s in sources
            ),
        )
    return SkillOutput(
        data,
        tuple(sorted(refs)),
        tuple(citations),
        any(o.source_archived for o in outputs),
        tuple(sorted(refs - excerpts)),
    )
