"""Unified loop acceptance matrix: real stores/readers/ledger, offline transports.

The shared worlds fixture denies sockets. Gates control the ordering of expansion and local results.
"""

# ruff: noqa: F811 -- shared disk-backed application fixtures
import asyncio
import hashlib
import json
import os
import sqlite3
import sys
from contextlib import contextmanager
from dataclasses import replace
from pathlib import Path
from time import monotonic

import httpx
import pytest
import test_phase2b_fault_matrix_e2e as matrix
from test_agent_auto_retrieval import auto_data
from test_agent_memory_extraction import ordered_memory_io  # noqa: F401
from test_agent_model_retrieval import stream_response
from test_agent_public_search import configure, publication, write_publication  # noqa: F401
from test_agent_runtime_and_sse import FakeSystemOne
from test_phase2b_fault_matrix_e2e import worlds  # noqa: F401

from research_workbench.agent_runtime import (
    SkillOutput,
    SkillRegistry,
    SkillSpec,
)
from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    AnswerLLMError,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
)
from research_workbench.agent_runtime.sse import AgentRuntimeError
from research_workbench.agent_runtime.turn_loop import (
    UNKNOWN_MESSAGE,
    LoopPolicy,
    TurnLoop,
    _LoopSkills,
    turn_loop_mode,
)
from research_workbench.retrieval.systemone_client import SystemOneTransportError

TOPICS = (
    "PagedAttention",
    "FlashAttention",
    "KV cache",
    "AWQ",
    "GPTQ",
    "speculative decoding",
    "tensor parallelism",
    "prefix caching",
    "continuous batching",
    "CUDA graph",
)
CANARY = "PRIVATE_CANARY_NEVER_IN_DIAGNOSTICS"


@pytest.fixture(scope="module")
def portable_file_opening():
    """macOS-only fixture I/O; does NOT certify Linux inotify race protection.

    The baseline requires Linux inotify even for initial schema creation. Keep
    the actual SQLite schemas, _FencedConnection, pool, ledger, ACL/retention and
    source readers; adapt only OS path opening for these stable fixture files.
    Linux runs the unmodified production path. No other test module uses this.
    """
    if sys.platform != "darwin":
        yield
        return
    from research_workbench.agent_storage import control_schema as control
    from research_workbench.agent_storage import user_kb_store as kb

    class StableFixturePath:
        def __init__(self, path, **kwargs):
            self.verified_dir = Path(path).resolve(strict=True)
            self.directory = os.open(self.verified_dir, os.O_RDONLY | os.O_DIRECTORY)
            self.chain = []

        def verify(self):
            expected, current = os.fstat(self.directory), self.verified_dir.stat()
            assert (expected.st_dev, expected.st_ino) == (current.st_dev, current.st_ino)

        def enable_entries(self):
            self.verify()

        def check(self, name):
            self.verify()
            control._safe_file(os.stat(name, dir_fd=self.directory, follow_symlinks=False))

        def close(self):
            os.close(self.directory)

    @contextmanager
    def open_fixture(path, *, readonly=False, shareable=False):
        path = Path(path).resolve(strict=True)
        control._safe_file(path.stat())
        db = sqlite3.connect(
            path.as_uri() + ("?mode=ro" if readonly else "?mode=rw"),
            uri=True,
            isolation_level=None,
            check_same_thread=not shareable,
        )
        try:
            yield db
        finally:
            db.close()

    with pytest.MonkeyPatch.context() as patch:
        original = control._open_control
        for module in list(sys.modules.values()):
            if (
                getattr(module, "__name__", "").startswith("research_workbench")
                and getattr(module, "_open_control", None) is original
            ):
                patch.setattr(module, "_open_control", open_fixture)
        patch.setattr(kb, "_ControlPathGuard", StableFixturePath)
        from research_workbench.agent_storage import control_pool

        patch.setattr(control_pool, "_ControlPathGuard", StableFixturePath)
        patch.setattr(control_pool, "_open_control", open_fixture)
        yield


@pytest.fixture(scope="module")
def templates(tmp_path_factory, portable_file_opening):
    return matrix.templates.__wrapped__(tmp_path_factory)


@pytest.fixture
def public_world(worlds, publication, monkeypatch):
    index = {}
    for i in range(3):
        route = f"/topics/turn-loop-{i}?view=analysis"
        document = dict(
            page=f"topics-turn-loop-{i}",
            route=route,
            title=f"推理优化原文 {i}",
            blocks=[dict(text="；".join(TOPICS) + f" 的性能机制，证据 {i}。", context="机制")],
        )
        raw = json.dumps(document, ensure_ascii=False).encode()
        version = hashlib.sha256(raw).hexdigest()
        write_publication(publication, f"feedback-pages/documents/{version}.json", document)
        index[route] = version
    write_publication(publication, "feedback-pages/index.json", index)
    return configure(worlds, publication, monkeypatch)


def install_model(world, provider):
    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="offline-turn-loop-key"), transport=httpx.MockTransport(provider)
    )
    world.runtime.answer_generator = build_answer_generator(client, allow_fallback=False)
    # This matrix isolates the main loop; optional memory accounting gets its own test.
    world.runtime.memory_client = None
    return client


def answer_payload(request):
    data = json.loads(json.loads(request.content)["messages"][-1]["content"])
    catalog = data.get("sourceCatalog", {})
    sources = list(catalog)[:1] if isinstance(catalog, dict) else [catalog[0]["sourceId"]]
    return json.dumps(
        dict(
            paragraphs=[
                dict(text="综合结论：原文说明减少重复访存可以改善推理效率。", sources=sources)
            ]
        ),
        ensure_ascii=False,
    )


def terminal(response):
    return matrix.frames(response.content)[-1]["payload"]["status"]


def events(response):
    kinds = [line[7:] for line in response.text.splitlines() if line.startswith("event: ")]
    return [
        dict(frame, eventType=kind)
        for kind, frame in zip(kinds, matrix.frames(response.content), strict=True)
    ]


def run_turn(world, *args, **kwargs):
    turn = world.reserve(*args, **kwargs)
    response = world.request("GET", turn["eventsUrl"])
    assert response.status_code == 200, response.text
    return turn, response


@pytest.mark.parametrize("topic", TOPICS)
@pytest.mark.parametrize("mode", ["legacy", "unified"])
def test_ten_public_questions_local_first_and_citation_anchors(
    public_world, monkeypatch, topic, mode
):
    world = public_world
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    calls = []
    planning_started = asyncio.Event()
    from research_workbench.agent_runtime.engine import SkillRuntime

    original = SkillRuntime.call

    async def gated(self, state, name, arguments):
        if name == "public_daily_search":
            await planning_started.wait()
        return await original(self, state, name, arguments)

    monkeypatch.setattr(SkillRuntime, "call", gated)

    def provider(request):
        planning = "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        calls.append("planning" if planning else "answer")
        if planning:
            planning_started.set()
        return stream_response(
            json.dumps(dict(queries=[topic])) if planning else answer_payload(request)
        )

    client = install_model(world, provider)
    try:
        _, response = run_turn(world, f"解释公开资料中的 {topic} 原理", tool="auto_retrieval")
        assert terminal(response) == "completed", response.text
        assert calls == ["planning", "answer"]
        assert not auto_data(response)["expandedQueries"]
        assert "综合结论" in response.text and '"answerKind":"synthesized"' in response.text
        citations = [
            f["payload"] for f in events(response) if f["eventType"] == "citation.attached"
        ]
        assert citations and all(c["publicTarget"]["anchor"] for c in citations)
        if mode == "unified":
            data = auto_data(response)
            assert not data["expandedQueries"]
            frames = events(response)
            assert next(i for i, f in enumerate(frames) if f["eventType"] == "tool.result") < next(
                i for i, f in enumerate(frames) if f["eventType"] == "message.delta"
            )
    finally:
        world.client.portal.call(client.aclose)


def test_insufficient_recall_expands_and_merges_without_duplicate_evidence(
    public_world, monkeypatch
):
    world = public_world
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    calls = []

    def provider(request):
        planning = "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        calls.append("planning" if planning else "answer")
        return stream_response(
            '{"queries":["PagedAttention","Attention"]}' if planning else answer_payload(request)
        )

    client = install_model(world, provider)
    try:
        _, response = run_turn(world, "解释公开资料中的 UnmatchedTopic 原理", tool="auto_retrieval")
        assert terminal(response) == "completed", response.text
        assert calls == ["planning", "answer"]
        data = auto_data(response)
        rows = data["sources"][0]["data"]["results"]
        assert len(rows) == len({row["resourceId"] for row in rows}) == 3
        assert data["expandedQueries"] == ["PagedAttention", "Attention"]
        assert "综合结论" in response.text
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize(
    "failure",
    ["not_sent", "ModelRequestRejected", "settled_empty", "pre_send_timeout", "settled_json"],
)
def test_five_safe_expansion_failures_still_synthesize(public_world, monkeypatch, failure):
    world = public_world
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    sends, attempts = [], []

    def provider(request):
        planning = "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        sends.append("planning" if planning else "answer")
        if planning:
            return stream_response("" if failure == "settled_empty" else "{broken-json")
        return stream_response(answer_payload(request))

    client = install_model(world, provider)
    original = client.stream

    class ModelRequestRejected(AnswerLLMError):
        pass

    async def stream(*args, **kwargs):
        attempts.append(1)
        if len(attempts) == 1 and failure in {
            "not_sent",
            "ModelRequestRejected",
            "pre_send_timeout",
        }:
            error = ModelRequestRejected if failure == "ModelRequestRejected" else AnswerLLMError
            raise error(
                "timeout" if failure == "pre_send_timeout" else "provider_unavailable",
                delivery_state="not_sent",
            )
        async for chunk in original(*args, **kwargs):
            yield chunk

    client.stream = stream
    try:
        turn, response = run_turn(
            world, "解释公开资料中的 PagedAttention 原理", tool="auto_retrieval"
        )
        assert terminal(response) == "completed", response.text
        data = auto_data(response)
        assert data["modelPlanningFailed"] and not data["modelAnswerBlocked"]
        assert len(attempts) == 2 and sends[-1] == "answer"
        assert "综合结论" in response.text and '"answerKind":"synthesized"' in response.text
        states = [
            r["state"]
            for r in world.rows(
                "SELECT state FROM wb_agent_calls WHERE turn_id=? ORDER BY call_id",
                (turn["turnId"],),
            )
        ]
        assert states == (
            ["completed", "completed"]
            if failure.startswith("settled")
            else ["not_started", "completed"]
        )
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize(
    "position", ["expansion", "decision", "tool_continuation", "answer_midstream", "local_retry"]
)
def test_five_unknown_usage_positions_zero_later_paid_sends(
    public_world, monkeypatch, position, record_property
):
    world = public_world
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    paid = []
    at_unknown = []

    def provider(request):
        planning = "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        paid.append("planning" if planning else "answer")
        if position == "expansion" or (
            not planning and position in {"answer_midstream", "local_retry"}
        ):
            at_unknown.append(len(paid))
            # Transport sent, then closes without an authoritative usage receipt.
            body = 'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'
            return httpx.Response(200, headers={"content-type": "text/event-stream"}, content=body)
        # Two empty variants would intentionally stop at the no-progress cap
        # before the second metered tree decision under test.
        return stream_response('{"queries":["KV cache"]}' if planning else answer_payload(request))

    client = install_model(world, provider)
    model = None
    if position in {"decision", "tool_continuation"}:
        world.seed_evidence("Offline allocation results. " + CANARY)
        if position == "tool_continuation":
            # Two leaves force multiple metered calls in the one permitted
            # assisted walk, rather than one walk for each expansion.
            world.seed_evidence("Second allocation measurement.")

        class UnknownSystemOne(FakeSystemOne):
            async def _before(self):
                self.calls += 1
                paid.append("systemone")
                if position == "decision" or self.calls == 2:
                    at_unknown.append(len(paid))
                    raise SystemOneTransportError("timeout", delivery_state="sent_unknown")

        model = UnknownSystemOne()
        world.runtime.systemone_client = model
    if position == "local_retry":
        original = world.runtime.answer_generator

        async def retrying(**kwargs):
            try:
                async for piece in original(**kwargs):
                    yield piece
            except AgentRuntimeError:
                pass
            # Even a trusted adapter that tries a local resend cannot pass the
            # turn's ledger admission after the previous call lost its receipt.
            async for piece in original(**kwargs):
                yield piece

        world.runtime.answer_generator = retrying
    query = "解释项目知识库的显存优化" if model else "解释公开资料中的 PagedAttention 原理"
    try:
        turn, response = run_turn(world, query, tool="auto_retrieval")
        assert terminal(response) == "failed", response.text
        assert at_unknown and len(paid) - at_unknown[0] == 0, paid
        record_property("paid_callbacks", json.dumps(paid))
        record_property("paid_after_unknown", len(paid) - at_unknown[0])
        assert UNKNOWN_MESSAGE in response.text
        rows = world.rows("SELECT * FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],))
        assert any(row["state"] == "sent_unknown" for row in rows)
        assert (
            world.request("GET", f"/api/agent/turns/{turn['turnId']}").json()["settlementState"]
            == "pending"
        )
        diagnostics = world.private_rows(
            "SELECT output_json FROM agent_tool_calls WHERE tool_name='_runtime' AND turn_id=?",
            (turn["turnId"],),
        )
        assert CANARY not in json.dumps(diagnostics)
    finally:
        world.client.portal.call(client.aclose)
        if model:
            world.client.portal.call(model.aclose)


@pytest.mark.parametrize("mode", ["legacy", "unified"])
def test_normal_project_material_list_keeps_deterministic_function(worlds, monkeypatch, mode):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    world = worlds()
    source = world.seed_evidence("PagedAttention project material")
    world.kb.upsert_highlight_note(
        matrix.OWNER,
        source_app="loop",
        external_note_id="one",
        source_id=source,
        version=1,
        note_markdown="PagedAttention 项目资料清单条目",
    )
    world.runtime.answer_generator = None
    _, response = run_turn(
        world, "列出我的笔记资料清单", tool="note_lookup", arguments={"query": ""}
    )
    assert terminal(response) == "completed", response.text
    assert "项目资料清单条目" in response.text
    assert not world.rows("SELECT * FROM wb_agent_calls")


@pytest.mark.parametrize(
    "limit",
    ["max_steps", "max_paid_sends", "max_tool_calls", "no_progress_limit", "deadline_seconds"],
)
def test_all_five_hard_limits_at_actual_callback_boundaries(worlds, monkeypatch, limit):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    policy = replace(LoopPolicy(), **{limit: 0.04 if limit == "deadline_seconds" else 1})
    world.runtime.turn_loop_policy = policy
    counts = dict(tool=0, paid=0)
    turn = world.reserve("bounded offline test")

    async def scenario():
        state = await world.runtime.load_state(matrix.OWNER, turn["turnId"])
        loop = TurnLoop(world.runtime, state, policy)

        # Actions represent the host's tool continuation, never arbitrary model execution.
        async def action():
            counts["tool"] += 1
            if limit == "deadline_seconds":
                await asyncio.sleep(1)
            return SkillOutput(dict(hits=[]))

        started = monotonic()
        with pytest.raises(AgentRuntimeError):
            if limit == "max_paid_sends":
                loop.before_send("one")
                counts["paid"] += 1
                loop.before_send("two")
            elif limit == "max_steps":
                loop.step()
                await loop.invoke(action)
                loop.step()
            elif limit == "deadline_seconds":
                await loop.invoke(action)
            else:

                async def handler(context, query):
                    return await action()

                runtime = _LoopSkills(
                    world.runtime,
                    SkillRegistry([SkillSpec("note_lookup", handler, frozenset({"query"}))]),
                )
                runtime.loop = loop
                state.allow_new_side_effects = True
                await loop.tool(runtime, state, "note_lookup", {"query": "first"})
                await loop.tool(runtime, state, "note_lookup", {"query": "second"})
        assert loop.reason == (
            "deadline"
            if limit == "deadline_seconds"
            else "no_progress"
            if limit == "no_progress_limit"
            else limit
        )
        assert monotonic() - started < 0.8
        assert counts["paid"] <= 1 and counts["tool"] <= 1

    world.client.portal.call(scenario)


@pytest.mark.parametrize(
    "name,arguments",
    [
        ("execute_research", {}),
        ("research_query", {"query": "PagedAttention", "days": 30, "autoConfirm": True}),
        ("note_lookup", {"query": "test", "owner": "other"}),
        ("note_lookup", {"query": {"bypass": True}}),
    ],
)
def test_tool_and_heavy_confirmation_bypass_denied_before_handler(worlds, name, arguments):
    world = worlds()
    called = []

    async def forbidden(context, **kwargs):
        called.append(1)
        return SkillOutput()

    turn = world.reserve()

    async def scenario():
        state = await world.runtime.load_state(matrix.OWNER, turn["turnId"])
        runtime = _LoopSkills(
            world.runtime,
            SkillRegistry(
                [
                    SkillSpec("execute_research", forbidden),
                    SkillSpec("research_query", forbidden, frozenset({"query", "days"})),
                    SkillSpec("note_lookup", forbidden, frozenset({"query"})),
                ]
            ),
        )
        loop = TurnLoop(world.runtime, state)
        with pytest.raises(AgentRuntimeError):
            await loop.tool(runtime, state, name, arguments)
        assert not called

    world.client.portal.call(scenario)


@pytest.mark.parametrize("change", ["deleted", "cold", "other_project", "other_user"])
def test_local_fts_does_not_resurrect_inaccessible_sources(worlds, monkeypatch, change):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    source = world.seed_evidence("PagedAttention " + CANARY)
    with world.kb.transaction(matrix.OWNER) as db:
        if change == "deleted":
            db.execute("UPDATE kb_sources SET state='deleted' WHERE source_key=?", (source,))
        elif change == "cold":
            db.execute(
                "UPDATE kb_sources SET readable_until=? WHERE source_key=?",
                (world.clock() - 1, source),
            )
        elif change == "other_project":
            db.execute(
                "UPDATE kb_sources SET study_id='other-project' WHERE source_key=?", (source,)
            )
            db.execute("UPDATE kb_nodes SET study_id='other-project' WHERE source_id=?", (source,))
        else:
            db.execute("DELETE FROM kb_nodes WHERE source_id=?", (source,))
            world.kb.upsert_kb_source(
                matrix.OTHER, "foreign", title="foreign", readable_until=world.clock() + 3600
            )
            world.kb.upsert_kb_node(
                matrix.OTHER,
                "foreign:leaf",
                "foreign",
                source_version=1,
                level=3,
                body="PagedAttention " + CANARY,
            )
    _, response = run_turn(world, "PagedAttention")
    assert CANARY not in response.text


def test_repeated_identical_tool_call_is_stopped(worlds):
    world = worlds()
    turn = world.reserve()

    async def scenario():
        state = await world.runtime.load_state(matrix.OWNER, turn["turnId"])
        state.allow_new_side_effects = True
        loop = TurnLoop(world.runtime, state)
        runtime = _LoopSkills(world.runtime)
        runtime.loop = loop
        await loop.tool(runtime, state, "note_lookup", {"query": "no-such-term"})
        with pytest.raises(AgentRuntimeError):
            await loop.tool(runtime, state, "note_lookup", {"query": "no-such-term"})
        assert loop.reason == "repeated_tool_call"

    world.client.portal.call(scenario)


@pytest.mark.parametrize("bad", ["", "UNIFIED", "unknown", "unified "])
def test_invalid_mode_fails_closed_before_any_callback(worlds, monkeypatch, bad):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", bad)
    world = worlds(agent_answer_generator=lambda **_: pytest.fail("invalid mode must not run"))
    turn, response = run_turn(
        world,
    )
    assert terminal(response) == "failed"
    assert not world.rows("SELECT * FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],))


def test_default_legacy_never_enters_new_controller(worlds, monkeypatch):
    monkeypatch.delenv("WORKBENCH_TURN_LOOP_MODE", raising=False)
    assert turn_loop_mode() == "legacy"
    import research_workbench.agent_runtime.turn_loop as module

    monkeypatch.setattr(module, "TurnLoop", lambda *_: pytest.fail("legacy routed to loop"))
    world = worlds(agent_answer_generator=lambda **_: "LEGACY_ANSWER")
    _, response = run_turn(
        world,
    )
    assert terminal(response) == "completed" and "LEGACY_ANSWER" in response.text


def delay_planning_admission(world, monkeypatch):
    # The planner may already be running when the last required hit arrives.
    # A final pre-prepare check must still be able to avoid a paid request.
    ready = asyncio.Event()
    original = _LoopSkills.call
    plan = world.runtime.answer_generator.plan_query

    async def completed(self, state, name, arguments):
        result = await original(self, state, name, arguments)
        if name in {"kb_decision_search", "public_daily_search"}:
            ready.set()
        return result

    async def after_read(**kwargs):
        await ready.wait()
        return await plan(**kwargs)

    monkeypatch.setattr(_LoopSkills, "call", completed)
    world.runtime.answer_generator.plan_query = after_read


def test_default_kb_uses_real_local_fts_before_any_model(worlds, monkeypatch):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    for i in range(3):
        world.seed_evidence(f"PagedAttention reduces repeated reads, source {i}.")
    calls = []

    def provider(request):
        assert "rewrite keywords" not in json.loads(request.content)["messages"][0]["content"]
        calls.append(1)
        return stream_response(answer_payload(request))

    client = install_model(world, provider)
    delay_planning_admission(world, monkeypatch)
    try:
        _, response = run_turn(world, "解释 PagedAttention 原理")
        assert terminal(response) == "completed", response.text
        assert calls == [1] and "综合结论" in response.text
        assert any(f["eventType"] == "citation.attached" for f in events(response))
        phases = [f["payload"] for f in events(response) if f["eventType"] == "thinking.delta"]
        assert all(set(p) == {"phase", "status"} for p in phases)
        assert {p["phase"] for p in phases} <= {
            "retrieving",
            "searching",
            "verifying",
            "synthesizing",
        }
    finally:
        world.client.portal.call(client.aclose)


def test_heavy_mention_only_creates_confirmation_card(worlds, monkeypatch):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds(agent_answer_generator=lambda **_: pytest.fail("draft must not send a model"))
    _, response = run_turn(world, "@研究查询 PagedAttention 推理性能")
    assert terminal(response) == "completed", response.text
    card = next(f["payload"]["result"] for f in events(response) if f["eventType"] == "tool.result")
    assert card["status"] == "pending_confirmation" and card["confirmationHash"]
    assert not world.rows("SELECT * FROM wb_research_jobs")
    assert not world.rows("SELECT * FROM wb_agent_calls")


@pytest.mark.parametrize("limit", ["max_steps", "max_paid_sends", "max_tool_calls"])
def test_real_executor_hard_caps_stop_before_next_send(public_world, monkeypatch, limit):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = public_world
    world.runtime.turn_loop_policy = replace(LoopPolicy(), **{limit: 1})
    paid = []

    def provider(request):
        assert "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        paid.append(1)
        return stream_response('{"queries":["Attention"]}')

    client = install_model(world, provider)
    try:
        _, response = run_turn(world, "解释公开资料中的 PagedAttention 原理", tool="auto_retrieval")
        assert terminal(response) == "failed", response.text
        assert len(paid) == (0 if limit == "max_steps" else 1)
    finally:
        world.client.portal.call(client.aclose)


def test_policy_rejects_invalid_bounds():
    for changes in ({"max_steps": 0}, {"max_paid_sends": True}, {"deadline_seconds": float("nan")}):
        with pytest.raises(ValueError):
            LoopPolicy(**changes)


@pytest.mark.parametrize("mode", ["legacy", "unified"])
def test_semantic_review_example_still_synthesizes(public_world, monkeypatch, mode):
    world = public_world
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", mode)
    sends = []

    def provider(request):
        planning = "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        sends.append("planning" if planning else "answer")
        return stream_response(
            '{"queries":["PagedAttention"]}' if planning else answer_payload(request)
        )

    client = install_model(world, provider)
    if mode == "unified":
        delay_planning_admission(world, monkeypatch)
    try:
        _, response = run_turn(
            world, "列出并总结公开资料中 PagedAttention 的三项优势", tool="auto_retrieval"
        )
        assert terminal(response) == "completed", response.text
        assert sends == (["planning", "answer"] if mode == "legacy" else ["answer"])
        assert "综合结论" in response.text and '"answerKind":"synthesized"' in response.text
        assert any(f["eventType"] == "citation.attached" for f in events(response))
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize(
    "query",
    [
        "列举公开资料中 PagedAttention 的优势与建议",
        "列出这两篇论文中 PagedAttention 的优化步骤与优缺点",
        "列出这两篇论文的优化步骤与优缺点",
        "列出公开资料中 PagedAttention 的实施步骤",
        "List and summarize PagedAttention advantages in public papers",
        "List implementation steps and recommendations for PagedAttention",
        "列出我的项目笔记中的 PagedAttention 结论并总结原因",
    ],
)
def test_semantic_list_format_never_selects_catalog(public_world, monkeypatch, query):
    from research_workbench.agent_runtime.turn_loop import _catalog

    assert not _catalog(query)
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = public_world
    if "项目笔记" in query:
        source = world.seed_evidence("PagedAttention note evidence")
        world.kb.upsert_highlight_note(
            matrix.OWNER,
            source_app="loop-v2",
            external_note_id="semantic",
            source_id=source,
            version=1,
            note_markdown="PagedAttention reduces repeated cache reads.",
        )
    sends = []

    def provider(request):
        planning = "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        sends.append("planning" if planning else "answer")
        return stream_response(
            '{"queries":["PagedAttention"]}' if planning else answer_payload(request)
        )

    client = install_model(world, provider)
    try:
        _, response = run_turn(world, query, tool="auto_retrieval")
        assert terminal(response) == "completed", response.text
        assert sends.count("answer") == 1 and sends[-1] == "answer"
        assert "综合结论" in response.text and '"answerKind":"synthesized"' in response.text
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize(
    "configured,tool,query",
    [
        (False, "note_lookup", "列出我的项目笔记清单"),
        (True, "note_lookup", "列举项目资料目录"),
        (False, "auto_retrieval", "List my project notes"),
        (True, "auto_retrieval", "列出我的项目笔记清单"),
    ],
)
def test_actual_catalog_stays_zero_paid_with_or_without_answer_model(
    worlds, monkeypatch, configured, query, tool
):
    from research_workbench.agent_runtime.turn_loop import _catalog

    assert _catalog(query)
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    source = world.seed_evidence("catalog evidence")
    world.kb.upsert_highlight_note(
        matrix.OWNER,
        source_app="loop-v2",
        external_note_id="catalog",
        source_id=source,
        version=1,
        note_markdown="真实项目笔记目录条目",
    )
    client = None
    if configured:
        client = install_model(world, lambda _: pytest.fail("catalog must not send a model"))
    else:
        world.runtime.answer_generator = None
    try:
        _, response = run_turn(
            world,
            query,
            tool=tool,
            arguments={"query": ""} if tool == "note_lookup" else {"query": query},
        )
        assert terminal(response) == "completed", response.text
        assert "真实项目笔记目录条目" in response.text
        assert not world.rows("SELECT * FROM wb_agent_calls")
    finally:
        if client:
            world.client.portal.call(client.aclose)


async def _settled_main_answer(*, context, **kwargs):
    service, state = context.runtime.service, context.state
    state.call_index += 1
    call = service.ledger.prepare_call(
        state.turn_id, state.call_index, site_tokens=100, site_cost_nusd=1000
    )
    service.ledger.mark_call_sent_unknown(call["call_id"])
    service.ledger.complete_call(call["call_id"], input_tokens=20, output_tokens=10, cost_nusd=100)
    state.main_answer_reconciled = True
    return dict(text="截止前完成并保存的主回答。", answerKind="synthesized")


def _memory_deadline_world(worlds, monkeypatch, *, remaining):
    from research_workbench.agent_runtime import AgentRuntimeService, turn_loop

    # Exercise real preparation, model admission, WAL commits and settlement.
    # Only inject the remaining turn budget when the main answer is durable.
    # A busy disk during setup must not quietly turn the slow-tail case into
    # the skipped-tail case. Neither the timer nor the tail itself is mocked.
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    original_persist = AgentRuntimeService._persist_generated_answer
    deadlines = []

    def persist(self, state, *args, **kwargs):
        result = original_persist(self, state, *args, **kwargs)
        loop = turn_loop._active.get()
        assert loop and loop.clock() < loop.deadline
        loop.deadline = min(loop.deadline, loop.clock() + remaining)
        deadlines.append(loop.deadline)
        return result

    monkeypatch.setattr(AgentRuntimeService, "_persist_generated_answer", persist)
    return worlds(agent_answer_generator=_settled_main_answer), deadlines


def test_memory_tail_cancelled_at_turn_deadline(worlds, monkeypatch, record_property):
    from test_agent_memory_extraction import Extractor

    from research_workbench.agent_runtime import memory_extraction
    from research_workbench.agent_runtime import turn_loop as module

    times, cancelled, returned = [], [], []
    original_extract = memory_extraction.extract

    async def timed_extract(*args, **kwargs):
        try:
            return await original_extract(*args, **kwargs)
        finally:
            returned.append(monotonic())

    class SlowMemory(Extractor):
        async def stream(self, messages, *, before_send, **kwargs):
            async def admit():
                await before_send()
                times.append((monotonic(), module._active.get().deadline))

            try:
                async for chunk in super().stream(messages, before_send=admit, **kwargs):
                    yield chunk
            except asyncio.CancelledError:
                cancelled.append(monotonic())
                raise

    memory = SlowMemory(delay=12.0)
    world, deadlines = _memory_deadline_world(worlds, monkeypatch, remaining=1.5)
    monkeypatch.setattr(memory_extraction, "extract", timed_extract)
    world.runtime.memory_client = memory
    turn, response = run_turn(
        world, "我默认使用中文回答。", tool="note_lookup", arguments={"query": ""}
    )
    ended = monotonic()
    assert len(times) == len(memory.requests) == 1 and times[0][0] < times[0][1]
    assert deadlines == [times[0][1]]
    assert len(cancelled) == 1, "the 12s asynchronous sleep must be cancelled"
    assert -0.02 <= cancelled[0] - times[0][1] < 0.15
    assert len(returned) == 1 and 0 <= returned[0] - cancelled[0] < 0.5
    record_property("tail_cancel_overdue_seconds", cancelled[0] - times[0][1])
    record_property("terminal_overdue_seconds", ended - times[0][1])
    record_property("tail_return_after_cancel_seconds", returned[0] - cancelled[0])
    assert terminal(response) == "completed" and UNKNOWN_MESSAGE in response.text
    states = world.rows(
        "SELECT state FROM wb_agent_calls WHERE turn_id=? ORDER BY call_id", (turn["turnId"],)
    )
    assert [row["state"] for row in states] == ["completed", "sent_unknown"]
    status = world.request("GET", f"/api/agent/turns/{turn['turnId']}").json()
    assert status["settlementState"] == "pending"
    assert world.ledger.turn(turn["turnId"])["reserved_cost_nusd"] > 0
    saved = world.private_rows(
        "SELECT body FROM agent_messages WHERE turn_id=? AND role='assistant'", (turn["turnId"],)
    )
    assert [row["body"] for row in saved] == ["截止前完成并保存的主回答。"]
    # The deadline bounds the cancellable model wait above. Mandatory durable
    # accounting/SSE cleanup after cancellation is still awaited, not abandoned.


def test_expired_budget_skips_memory_tail_before_any_authorization(worlds, monkeypatch):
    from test_agent_memory_extraction import Extractor

    from research_workbench.agent_runtime import memory_extraction

    tail_entries = []
    original_extract = memory_extraction.extract

    async def extract_spy(*args, **kwargs):
        tail_entries.append(1)
        return await original_extract(*args, **kwargs)

    memory = Extractor()
    world, deadlines = _memory_deadline_world(worlds, monkeypatch, remaining=0)
    monkeypatch.setattr(memory_extraction, "extract", extract_spy)
    world.runtime.memory_client = memory
    turn, response = run_turn(
        world, "我默认使用中文回答。", tool="note_lookup", arguments={"query": ""}
    )
    assert len(deadlines) == 1 and deadlines[0] <= monotonic()
    assert tail_entries == [] and memory.requests == []
    assert terminal(response) == "completed", response.text
    assert (
        world.request("GET", f"/api/agent/turns/{turn['turnId']}").json()["settlementState"]
        == "settled"
    )
    assert [row["state"] for row in world.rows("SELECT state FROM wb_agent_calls")] == ["completed"]
    saved = world.private_rows(
        "SELECT body FROM agent_messages WHERE turn_id=? AND role='assistant'", (turn["turnId"],)
    )
    assert [row["body"] for row in saved] == ["截止前完成并保存的主回答。"]


@pytest.mark.parametrize("expired", [True, False])
def test_legacy_optional_memory_respects_turn_timeout(worlds, monkeypatch, expired, request):
    from test_agent_memory_extraction import Extractor

    monkeypatch.delenv("WORKBENCH_TURN_LOOP_MODE", raising=False)
    # Only the non-expired case requires a provider attempt. Busy-store
    # skipping is covered separately with the real contention policy.
    if not expired:
        request.getfixturevalue("ordered_memory_io")
    memory = Extractor(delay=0.02)
    world = worlds(agent_answer_generator=_settled_main_answer)
    world.runtime.memory_client = memory
    world.runtime.turn_loop_policy = LoopPolicy(deadline_seconds=0.001 if expired else 45)
    turn, response = run_turn(
        world, "我默认使用中文回答。", tool="note_lookup", arguments={"query": ""}
    )
    if expired:
        assert terminal(response) == "failed"
        assert not memory.requests and not world.rows("SELECT * FROM wb_agent_calls")
        return
    assert terminal(response) == "completed", response.text
    assert len(memory.requests) == 1
    assert [row["state"] for row in world.rows("SELECT state FROM wb_agent_calls")] == [
        "completed",
        "completed",
    ]
    assert (
        world.request("GET", f"/api/agent/turns/{turn['turnId']}").json()["settlementState"]
        == "settled"
    )


def test_completed_optional_usage_is_joined_before_settlement_on_cancellation():
    import threading

    from research_workbench.agent_runtime.memory_extraction import _record_usage
    from research_workbench.agent_storage.optional_work import deadline

    async def scenario():
        started = asyncio.Event()
        commit = threading.Event()
        loop = asyncio.get_running_loop()
        recorded = []

        def record():
            loop.call_soon_threadsafe(started.set)
            assert commit.wait(2)
            recorded.append(deadline.get())

        token = deadline.set(monotonic() - 1)
        try:
            task = asyncio.create_task(_record_usage(record))
            await asyncio.wait_for(started.wait(), 1)
            task.cancel()
            await asyncio.sleep(0)
            assert not task.done()
            commit.set()
            with pytest.raises(asyncio.CancelledError):
                await task
            assert recorded == [None] and deadline.get() is not None
        finally:
            commit.set()
            deadline.reset(token)

    asyncio.run(scenario())


def _catalog_source(world, title, *, owner=matrix.OWNER, study=None, kind="report", nodes=1):
    from uuid import uuid4

    key = str(uuid4())
    study = world.studies[owner]["id"] if study is None else study
    world.kb.upsert_kb_source(
        owner,
        key,
        source_type=kind,
        title=title,
        study_id=study,
        readable_until=world.clock() + 86400,
    )
    for i in range(nodes):
        world.kb.upsert_kb_node(
            owner,
            f"{key}:leaf:{i}",
            key,
            source_version=1,
            level=3,
            title=title,
            body=f"{title} authorized engineering evidence, section {i}.",
            study_id=study,
        )
    return key


def _catalog_hits(response):
    data = auto_data(response)
    return [hit for source in data["sources"] for hit in source.get("data", {}).get("hits", [])]


@pytest.mark.parametrize("configured", [False, True])
@pytest.mark.parametrize("query", ["列举项目资料目录", "List my project documents"])
def test_catalog_pure_document_project_is_not_a_topic_search(
    worlds, monkeypatch, configured, query
):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    world.runtime.answer_generator = None
    source = _catalog_source(world, "UniqueAuthorizedProjectDocument")
    _, lookup = run_turn(world, "UniqueAuthorizedProjectDocument", tool="kb_decision_search")
    assert terminal(lookup) == "completed" and "UniqueAuthorizedProjectDocument" in lookup.text, (
        lookup.text
    )
    client = (
        install_model(world, lambda _: pytest.fail("catalog must not call a model"))
        if configured
        else None
    )
    try:
        _, response = run_turn(world, query, tool="auto_retrieval")
        assert terminal(response) == "completed", response.text
        hits = _catalog_hits(response)
        assert "UniqueAuthorizedProjectDocument" in response.text, (
            "catalog loses an authorized document"
        )
        assert [hit["sourceId"] for hit in hits] == [source]
        assert not world.rows("SELECT * FROM wb_agent_calls")
    finally:
        if client:
            world.client.portal.call(client.aclose)


@pytest.mark.parametrize(
    "query,scope",
    [
        ("列举项目资料目录", "all"),
        ("List my project materials", "all"),
        ("列出我的项目笔记目录", "notes"),
        ("List my project reports", "reports"),
    ],
)
def test_catalog_mixed_sources_scope_and_deduplication(worlds, monkeypatch, query, scope):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    doc = _catalog_source(world, "OwnedDocument", kind="document", nodes=3)
    report = _catalog_source(world, "OwnedReport", nodes=2)
    annotated = _catalog_source(world, "AnnotatedDocument", kind="document", nodes=2)
    note = world.kb.upsert_highlight_note(
        matrix.OWNER,
        source_app="catalog-v3",
        external_note_id="mixed",
        source_id=annotated,
        version=1,
        highlight_text="Authorized highlight",
        note_markdown="UniqueProjectNote",
    )
    world.runtime.public_daily_provider = lambda _: pytest.fail(
        "project catalog read public corpus"
    )
    client = install_model(world, lambda _: pytest.fail("catalog paid a model"))
    try:
        _, response = run_turn(world, query, tool="auto_retrieval")
        assert terminal(response) == "completed", response.text
        hits = _catalog_hits(response)
        expected = (
            {doc, report, annotated}
            if scope == "all"
            else {annotated}
            if scope == "notes"
            else {report}
        )
        assert [h["sourceId"] for h in hits] == sorted(expected)
        assert len(hits) == len({h["sourceId"] for h in hits})
        if scope != "reports":
            assert "UniqueProjectNote" in response.text
            assert note["note_id"] in next(h["noteIds"] for h in hits if h["sourceId"] == annotated)
        assert not world.rows("SELECT * FROM wb_agent_calls")
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize(
    "change",
    [
        "other_project",
        "other_user",
        "deleted",
        "blocked",
        "summary_only",
        "expired",
        "source_tombstone",
        "node_tombstone",
        "control_tombstone",
        "foreign_lineage",
    ],
)
def test_catalog_source_visibility_is_rechecked(worlds, monkeypatch, change):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    own = _catalog_source(world, "VisibleOwnedDocument")
    owner = matrix.OTHER if change == "other_user" else matrix.OWNER
    denied = _catalog_source(world, CANARY, owner=owner)
    with world.kb.transaction(owner) as db:
        if change == "other_project":
            db.execute(
                "UPDATE kb_sources SET study_id='foreign-study' WHERE source_key=?", (denied,)
            )
            db.execute("UPDATE kb_nodes SET study_id='foreign-study' WHERE source_id=?", (denied,))
        elif change in {"deleted", "blocked", "summary_only"}:
            db.execute("UPDATE kb_sources SET state=? WHERE source_key=?", (change, denied))
        elif change == "expired":
            db.execute(
                "UPDATE kb_sources SET readable_until=? WHERE source_key=?",
                (world.clock() - 1, denied),
            )
        elif change in {"source_tombstone", "node_tombstone"}:
            kind, identity = (
                ("report", denied)
                if change == "source_tombstone"
                else ("kb_node", denied + ":leaf:0")
            )
            db.execute(
                "INSERT INTO kb_tombstones VALUES(?,?,1,1,?)", (kind, identity, world.clock())
            )
        elif change == "foreign_lineage":
            foreign = _catalog_source(world, "ForeignDependency", study="foreign-study")
            db.execute(
                "INSERT INTO agent_source_refs VALUES(?,'node',?)", (foreign, denied + ":leaf:0")
            )
    if change == "control_tombstone":
        with world.control.transaction() as db:
            db.execute(
                "INSERT INTO wb_research_tombstones VALUES('report',?,?,?,?, 'deleted')",
                (denied, matrix.OWNER, world.study["id"], world.clock()),
            )
    _, response = run_turn(world, "列举项目资料目录", tool="auto_retrieval")
    assert terminal(response) == "completed", response.text
    assert [hit["sourceId"] for hit in _catalog_hits(response)] == [own]
    assert CANARY not in response.text and denied not in response.text
    assert not world.rows("SELECT * FROM wb_agent_calls")


def test_catalog_pagination_keeps_every_document_once(worlds, monkeypatch):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    expected = {_catalog_source(world, f"OwnedDocument-{i:02}", nodes=2) for i in range(21)}
    _, first = run_turn(world, "列举项目资料目录", tool="auto_retrieval")
    data = auto_data(first)["sources"][0]["data"]
    assert data["mode"] == "project_catalog" and data["pageSize"] == data["scannedSources"] == 20
    assert (
        data["hasMore"] and data["nextPage"] == 2 and data["nextQuery"] == "列举项目资料目录 第2页"
    )
    one = [h["sourceId"] for h in _catalog_hits(first)]
    assert len(one) == 20 and one == sorted(expected)[:20]
    _, second = run_turn(world, data["nextQuery"], tool="auto_retrieval")
    two = [h["sourceId"] for h in _catalog_hits(second)]
    assert two == sorted(expected)[20:] and not set(one) & set(two)
    assert set(one + two) == expected
    assert not auto_data(second)["sources"][0]["data"]["hasMore"]
    assert not world.rows("SELECT * FROM wb_agent_calls")


@pytest.mark.parametrize("page", [0, 1001])
def test_catalog_invalid_page_fails_without_model(worlds, monkeypatch, page):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds(agent_answer_generator=lambda **_: pytest.fail("invalid page paid a model"))
    _, response = run_turn(world, f"列举项目资料目录 第{page}页", tool="auto_retrieval")
    assert terminal(response) == "failed"
    assert not world.rows("SELECT * FROM wb_agent_calls")


def _catalog_file(world, *, bound=True, name="OwnedProjectFile.txt"):
    from uuid import uuid4

    from research_workbench.local_files.parsing import parse_content
    from research_workbench.local_files.worker import LocalFileWorker

    world.app.state.local_files_worker.stop()
    service = world.app.state.local_files_service
    raw = f"{name} real file evidence".encode()
    worker = LocalFileWorker(
        service, parser=lambda owner, job: dict(ok=True, result=parse_content(raw, "txt"))
    )
    response = world.request(
        "POST",
        "/api/agent/local-files",
        params=dict(filename=name, studyId=world.study["id"]),
        headers={"Idempotency-Key": str(uuid4()), "Content-Type": "text/plain"},
        content=raw,
    )
    assert response.status_code == 202, response.text
    identity = response.json()["file"]["fileId"]
    assert worker.run_once()
    detail = service.detail(matrix.OWNER, identity, study_id=world.study["id"])["file"]
    assert detail["state"] == "ready"
    if not bound:
        with world.kb.transaction(matrix.OWNER) as db:
            db.execute("DELETE FROM local_file_bindings WHERE file_id=?", (identity,))
    return identity


@pytest.mark.parametrize("change", ["visible", "unbound", "deleted", "excluded"])
def test_catalog_real_uploaded_file_obeys_project_binding(worlds, monkeypatch, change):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    identity = _catalog_file(world, bound=change != "unbound")
    if change == "deleted":
        world.app.state.local_files_service.delete(matrix.OWNER, identity)
    arguments = dict(tool="auto_retrieval")
    if change == "excluded":
        arguments["excludedFileIds"] = [identity]
    client = install_model(world, lambda _: pytest.fail("file catalog paid a model"))
    try:
        _, response = run_turn(world, "List my project files", **arguments)
        assert terminal(response) == "completed", response.text
        hits = _catalog_hits(response)
        assert ("OwnedProjectFile.txt" in response.text) == (change == "visible")
        assert [h["sourceId"] for h in hits] == (
            ["local_file:" + identity] if change == "visible" else []
        )
        assert not world.rows("SELECT * FROM wb_agent_calls")
    finally:
        world.client.portal.call(client.aclose)


def test_catalog_project_switches_and_no_project_are_not_bypassed(worlds, monkeypatch):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    _catalog_source(world, CANARY, kind="document")
    world.control.upsert_project_settings(
        matrix.OWNER,
        world.study["id"],
        use_reports=False,
        use_notes=False,
        use_global_memory=False,
        use_public_daily=False,
    )
    _, hidden = run_turn(world, "列举项目资料目录", tool="auto_retrieval")
    assert terminal(hidden) == "completed" and CANARY not in hidden.text
    session = world.new_session(studyId=None)
    _, unbound = run_turn(world, "列举项目资料目录", session=session, tool="auto_retrieval")
    assert terminal(unbound) == "completed" and "请先选择项目" in unbound.text
    assert CANARY not in unbound.text and not world.rows("SELECT * FROM wb_agent_calls")
