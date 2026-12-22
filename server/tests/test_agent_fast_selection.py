"""Offline selection routing, replay-safe scope and bounded search tests."""

import asyncio
import hashlib
import json
import logging
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import httpx
import pytest
import test_agent_public_search as search
import test_agent_public_selection as selection
from test_agent_model_retrieval import stream_response
from test_agent_runtime_and_sse import frames
from test_interactive_sage_wiring import isolated as isolated

from research_workbench import public_content_search
from research_workbench.agent_runtime import engine
from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
)
from research_workbench.agent_runtime.auto_retrieval import direct_selection, plan_retrieval
from research_workbench.agent_runtime.interactive_adapter import ExecutorConfig, InteractiveAdapter
from research_workbench.logging import MetadataOnlyFormatter
from research_workbench.public_content_search import search_publications
from research_workbench.public_content_source import PublicSourceResolver
from research_workbench.request_timing import stage

templates, worlds, sealed = selection.templates, selection.worlds, selection.sealed
publication = search.publication
QUESTION = "请用两句话通俗解释这段选文做了什么优化。"
LIVE_QUESTION = "请用大白话解释这段选文提到的改动解决了什么痛点、核心思路是什么？"
LIVE_SELECTION = (
    "8 请求、输入 2048/输出 512 词元、并发 8。\n\n"
    "完整解码图下，基线 main 6397a8e 与补丁连续对照，rank 0 的 100 步分析窗口中："
    "每步计划调用 14→4 次，元数据设备侧 CPU 时间 1495→601 微秒，节省 894 微秒。"
    "真正省去的是 10 次重复构建"
)
NATURAL_QUESTIONS = [
    LIVE_QUESTION,
    LIVE_QUESTION.replace("、", ""),
    LIVE_QUESTION.replace("、", "，"),
    "请用大白话解释这段选文提到的改动解决了什么痛点？",
    "这段选文讲了什么？",
    "这段内容解决了什么问题或痛点？",
    "这段话的核心思路是什么？",
    "这个改动的原理是什么？",
    "这个补丁的机制是什么？",
    "这段优化为什么这么改？",
    "怎么理解这段选文？",
    "用通俗语言说明这段选文",
    "用大白话说明这段内容",
    "核心思路是什么？",
    "为什么这么做？",
]


@pytest.mark.parametrize("query", NATURAL_QUESTIONS)
def test_natural_direct_request(query):
    assert direct_selection(query)


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_natural_direct_answer(worlds, sealed, monkeypatch, request, kind):
    if kind == "sage":
        request.getfixturevalue("isolated")
    # Keep the real resolver, model request, stream and accounting in both runtimes.
    query = LIVE_QUESTION
    document = json.loads(sealed[2].read_text(encoding="utf-8"))
    excerpt = LIVE_SELECTION if kind == "python" else LIVE_SELECTION.replace("\n", "")
    document["intro"] = [[dict(text=excerpt)]]
    raw = json.dumps(document, ensure_ascii=False).encode()
    sealed[2].write_bytes(raw)
    metadata = next(iter(sealed[3].files.values()))
    metadata.update(sha256=hashlib.sha256(raw).hexdigest(), size=len(raw))
    sealed[1]["anchor"] = selection.public.anchor("/intro/0", 0, len(excerpt))
    world, chip = selection.configured(worlds, sealed, monkeypatch)
    requests = []

    def provider(request):
        payload = json.loads(request.content)
        requests.append(payload)
        data = json.loads(payload["messages"][-1]["content"])
        return stream_response(
            json.dumps(
                dict(
                    paragraphs=[
                        dict(
                            text="offline natural answer",
                            sources=[row["sourceId"] for row in data["sourceCatalog"]],
                        )
                    ]
                )
            )
        )

    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="offline"), transport=httpx.MockTransport(provider)
    )
    answer = Mock(wraps=build_answer_generator(client))
    answer.plan_query = AsyncMock(side_effect=AssertionError("must not plan"))
    world.runtime.answer_generator = answer
    call = AsyncMock(side_effect=AssertionError("must not retrieve"))
    monkeypatch.setattr(world.runtime.skills, "call", call)
    turn = world.reserve(
        query, tool="auto_retrieval", references=[chip], arguments=dict(query=query, automatic=True)
    )
    try:
        response = world.request("GET", turn["eventsUrl"])
    finally:
        asyncio.run(client.aclose())
    assert frames(response.content)[-1]["payload"]["status"] == "completed", response.text
    evidence = answer.call_args.kwargs["evidence"].data
    assert evidence["routingMode"] == "selected_public" and evidence["sources"] == []
    assert evidence["selectedContent"]["items"] == [dict(target=sealed[1], excerpt=excerpt)]
    assert (
        answer.call_count == len(requests) == 1
        and answer.plan_query.await_count == call.await_count == 0
    )
    events = frames(response.content)
    assert events[-1]["payload"] == dict(status="completed", settlementState="settled")
    assert "event: citation.attached" in response.text
    with world.control.connection() as db:
        assert (
            db.execute(
                "SELECT state FROM wb_agent_usage_ledger WHERE turn_id=?", (turn["turnId"],)
            ).fetchone()[0]
            == "settled"
        )


@pytest.mark.parametrize(
    "clause", ["再查笔记", "查论文", "对比一下", "结合历史", "验证一下", "上文", "扩展", "外部来源"]
)
def test_natural_direct_rejects_extra_scope(clause):
    assert not direct_selection(LIVE_QUESTION.rstrip("？") + "，" + clause)


@pytest.mark.parametrize(
    "target", ["这段选文", "这段内容", "这段话", "这个改动", "这个补丁", "这段优化"]
)
@pytest.mark.parametrize(
    "suffix", ["解决了什么痛点", "核心思路是什么", "的原理是什么", "的机制是什么", "为什么这么做"]
)
def test_bounded_natural_variants(target, suffix):
    assert direct_selection("请用大白话解释" + target + suffix + "？")


@pytest.mark.parametrize(
    "boundary",
    ["multiple", "private", "explicit", "manual", "mismatched", "history", "disabled", "anchor"],
)
def test_natural_direct_keeps_runtime_boundaries(worlds, sealed, monkeypatch, boundary):
    world, chip = selection.configured(worlds, sealed, monkeypatch)
    if boundary == "private":
        from test_agent_private_selection import selected

        world, chip = selected(worlds)
    query, arguments, references = LIVE_QUESTION, dict(query=LIVE_QUESTION, automatic=True), [chip]
    if boundary == "multiple":
        references.append(
            dict(chip, id="second-selection", anchor=selection.public.anchor("/intro/0", 0, 1))
        )
    if boundary == "explicit":
        query = "@检索笔记 " + query
        arguments["query"] = query
    if boundary == "manual":
        arguments["automatic"] = False
    if boundary == "mismatched":
        arguments["query"] = "different"
    answer = Mock(return_value="offline boundary answer")
    world.runtime.answer_generator = answer
    if boundary == "history":
        world.run_turn(
            "解释这段选文",
            tool="auto_retrieval",
            references=[chip],
            arguments=dict(query="解释这段选文", automatic=True),
        )
        query = "这个改动的原理是什么？"
        arguments["query"] = query
        answer.reset_mock()
    if boundary == "disabled":
        world.control.upsert_project_settings(
            selection.matrix.OWNER, world.study["id"], use_public_daily=False
        )
    if boundary == "anchor":
        references[0] = dict(chip, anchor=selection.public.anchor("/intro/0", 0, 99999))
    call = AsyncMock(return_value=engine.SkillOutput(dict(sources=[], warnings=[])))
    monkeypatch.setattr(world.runtime.skills, "call", call)
    receipt = world.turn(query, tool="auto_retrieval", references=references, arguments=arguments)
    if boundary == "anchor":
        assert receipt.status_code == 404 and call.await_count == answer.call_count == 0
        return
    assert receipt.status_code == 201, receipt.text
    response = world.request("GET", receipt.json()["eventsUrl"])
    if boundary == "disabled":
        assert (
            answer.call_count == 0
            and frames(response.content)[-1]["payload"]["status"] == "cancelled"
        )
    else:
        assert call.await_count == 1
        assert answer.call_args.kwargs["evidence"].data.get("routingMode") != "selected_public"


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_direct_answer(worlds, sealed, monkeypatch, request, kind):
    if kind == "sage":
        request.getfixturevalue("isolated")
    world, chip = selection.configured(worlds, sealed, monkeypatch)
    answer = Mock(return_value="offline selection answer")
    answer.plan_query = AsyncMock(side_effect=AssertionError)
    world.runtime.answer_generator = answer
    call = AsyncMock(side_effect=AssertionError)
    monkeypatch.setattr(world.runtime.skills, "call", call)
    turn, response = world.run_turn(
        QUESTION,
        tool="auto_retrieval",
        references=[chip],
        arguments=dict(query=QUESTION, automatic=True),
    )
    assert "offline selection answer" in response.text
    assert answer.call_count == 1 and answer.plan_query.await_count == call.await_count == 0
    evidence = answer.call_args.kwargs["evidence"].data
    assert evidence["sources"] == []
    assert evidence["selectedContent"]["items"] == [dict(target=sealed[1], excerpt="😀")]
    assert (
        "offline selection answer"
        in world.request("GET", "/api/agent/sessions/" + turn["sessionId"]).text
    )


@pytest.mark.parametrize(
    "query", ["解释这段话", "总结一下", "翻译成英文", "帮我改写这段文字", "Explain this passage"]
)
def test_clear_intent(query):
    assert direct_selection(query)


@pytest.mark.parametrize(
    "query",
    [
        "怎么样",
        "结合笔记解释这段",
        "对比历史日报",
        "搜索后总结",
        "查证这段选文",
        "@skill 翻译",
        "解释这段并对比论文",
        "translate and verify",
    ],
)
def test_open_intent(query):
    assert not direct_selection(query)


def test_scan_once(publication, monkeypatch):
    resolver = PublicSourceResolver(publication)
    read = Mock(wraps=resolver.read_document)
    monkeypatch.setattr(resolver, "read_document", read)
    result = search_publications(resolver, "absent", expansions=("missing", "重复"))
    assert result["results"] and result["scannedDocuments"] == 2
    assert read.call_count == 4  # two manifests plus two documents


@pytest.mark.parametrize("count,expected", [(0, 3), (3, 1), (None, 1)])
def test_bounded_sources(monkeypatch, count, expected):
    async def check():
        generator = SimpleNamespace(
            plan_query=AsyncMock(return_value='{"queries":["alpha","beta"]}')
        )
        calls = []
        stopped = asyncio.Event()

        async def lookup(state, tool, args):
            calls.append(tool)
            if count is None:
                try:
                    await asyncio.Event().wait()
                finally:
                    stopped.set()
            return engine.SkillOutput(dict(results=[dict(resourceId=str(i)) for i in range(count)]))

        runtime = SimpleNamespace(
            service=SimpleNamespace(answer_generator=generator, public_source_resolver=None),
            settings=lambda _: dict(use_public_daily=True),
            call=lookup,
            reference_arguments=engine.SkillRuntime.reference_arguments,
        )
        ctx = engine.SkillContext(runtime, SimpleNamespace(references=[]))
        ctx.checkpoint = AsyncMock()
        monkeypatch.setattr(engine, "SOURCE_SECONDS", 0.05)
        before = asyncio.all_tasks()
        result = await engine.SkillRuntime.auto_retrieval(runtime, ctx, "公开资料 GPU")
        assert calls == ["public_daily_search"] * expected
        assert before == asyncio.all_tasks()
        if count is None:
            assert stopped.is_set() and "超时" in str(result.data["warnings"])
            assert result.data["sources"][0]["status"] == "unavailable"

    asyncio.run(check())


def test_stage_privacy(caplog, monkeypatch):
    with caplog.at_level(logging.INFO), stage("fts_ms"):
        pass
    record = caplog.records[-1]
    record.query = record.fallback_reason = record.event_write_ms = "secret"
    line = MetadataOnlyFormatter().format(record)
    assert "fts_ms" in line and "secret" not in line
    monkeypatch.setattr(logging.Logger, "info", Mock(side_effect=RuntimeError))
    with stage("ipc_ms"):
        pass


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_slow_delivery_preserves_last_frame(kind, request):
    if kind == "sage":
        request.getfixturevalue("isolated")
    received = []

    async def frames():
        for seq in range(1, 32):
            event = "turn.completed" if seq == 31 else "thinking.delta"
            data = json.dumps(dict(turnId="offline", seq=seq))
            yield f"id: offline:{seq}\nevent: {event}\ndata: {data}\n\n".encode()

    async def deliver(frame):
        await asyncio.sleep(0.002)
        received.append(frame)

    async def check():
        adapter = InteractiveAdapter(ExecutorConfig(executor=kind, max_in_flight=2))
        stream = frames()

        async def native(send):
            async for frame in stream:
                await send(frame)

        await adapter.run(native, deliver, frames=stream)
        assert received == [frame async for frame in frames()]
        assert b"turn.completed" in received[-1]

    asyncio.run(check())


def test_direct_selection_revoked_before_output(worlds, sealed, monkeypatch):
    world, chip = selection.configured(worlds, sealed, monkeypatch)

    def answer(**kwargs):
        sealed[2].write_text("changed", encoding="utf-8")
        return "stale-offline-answer"

    world.runtime.answer_generator = answer
    turn = world.reserve(
        QUESTION,
        tool="auto_retrieval",
        references=[chip],
        arguments=dict(query=QUESTION, automatic=True),
    )
    response = world.request("GET", turn["eventsUrl"])
    assert "stale-offline-answer" not in response.text
    assert '"status":"failed"' in response.text


def test_one_public_tool_for_three_queries(worlds, publication, monkeypatch):
    world = search.configure(worlds, publication, monkeypatch)
    answer = Mock(return_value="offline general answer")
    answer.plan_query = AsyncMock(return_value='{"queries":["absent","重复"]}')
    world.runtime.answer_generator = answer
    scan = Mock(wraps=search_publications)
    monkeypatch.setattr(engine, "search_publications", scan)
    query = "请搜索公开资料 GPU"
    world.run_turn(query, tool="auto_retrieval", arguments=dict(query=query, automatic=True))
    answer.plan_query.assert_awaited_once()
    scan.assert_called_once()
    assert scan.call_args.kwargs["expansions"] == ("absent", "重复")
    source = answer.call_args.kwargs["evidence"].data["sources"][0]
    assert source["status"] == "completed" and source["data"]["results"]


def test_cancelled_scan_joins_reader():
    async def check():
        stop = threading.Event()
        entered = threading.Event()
        exited = threading.Event()

        def read(*, cancelled):
            entered.set()
            cancelled.wait(3)
            exited.set()

        reader = asyncio.create_task(engine._joined_read(read, cancelled=stop))
        while not entered.is_set():
            await asyncio.sleep(0)
        reader.cancel()
        with pytest.raises(asyncio.CancelledError):
            await reader
        assert stop.is_set() and exited.is_set()

    asyncio.run(check())


@pytest.mark.parametrize("kind", ["python", "sage"])
def test_late_version_conflict_aborts_answer(worlds, publication, monkeypatch, request, kind):
    if kind == "sage":
        request.getfixturevalue("isolated")
    world = search.configure(worlds, publication, monkeypatch)
    called = []

    def answer(**kwargs):
        called.append(True)
        return "unexpected"

    world.runtime.answer_generator = answer
    joined = threading.Event()

    joined_read = engine._joined_read

    async def read(function, *args, **kwargs):
        if function is not engine.search_publications:
            return await joined_read(function, *args, **kwargs)

        loop = asyncio.get_running_loop()
        deadline = engine._source_timeout.get()

        def conflict(*, cancelled):
            # Expire the actual source deadline only once the reader has started.
            loop.call_soon_threadsafe(deadline.reschedule, 0)
            if cancelled.wait(10):
                joined.set()
            raise engine.SourceResolutionError("version_mismatch")

        return await joined_read(conflict, cancelled=kwargs["cancelled"])

    monkeypatch.setattr(engine, "_joined_read", read)
    query = "请搜索公开资料 GPU"
    turn = world.reserve(query, tool="auto_retrieval", arguments=dict(query=query, automatic=True))
    response = world.request("GET", turn["eventsUrl"])
    assert joined.is_set() and not called
    assert '"status":"failed"' in response.text


def test_user_cancel_wins_over_late_conflict():
    async def run():
        started = threading.Event()

        def read(*, cancelled):
            started.set()
            cancelled.wait(3)
            raise engine.SourceResolutionError("version_mismatch")

        task = asyncio.create_task(engine._joined_read(read, cancelled=threading.Event()))
        while not started.is_set():
            await asyncio.sleep(0)
        task.cancel()
        with pytest.raises(asyncio.CancelledError):
            await task

    asyncio.run(run())


def test_followup_keeps_previous_messages_until_selection_is_explicit(worlds, sealed, monkeypatch):
    world, chip = selection.configured(worlds, sealed, monkeypatch)
    requests = []

    def provider(request):
        messages = json.loads(request.content)["messages"]
        requests.append(messages)
        return stream_response("GPU_UNIQUE_HISTORY" if len(requests) == 1 else "offline next")

    client = OpenAICompatibleAnswerLLMClient(
        AnswerLLMConfig(api_key="offline"), transport=httpx.MockTransport(provider)
    )
    generator = build_answer_generator(client)
    del generator.plan_query
    world.runtime.answer_generator = generator
    try:
        for query in ("解释这段选文", "请总结上文", "请解释一下上文", "请总结", "解释这段选文"):
            world.run_turn(
                query,
                tool="auto_retrieval",
                arguments=dict(query=query, automatic=True),
                references=[chip],
            )
            messages = requests[-1]
            direct = (
                json.loads(messages[-1]["content"])["evidence"]["routingMode"] == "selected_public"
            )
            assert direct == (query == "解释这段选文")
            assert (
                any(
                    m["role"] == "assistant" and "GPU_UNIQUE_HISTORY" in m["content"]
                    for m in messages[1:-1]
                )
                is not direct
            )
        assert len(requests) == 5
    finally:
        world.client.portal.call(client.aclose)


def test_separate_public_windows_keep_variant_priority(publication):
    text = "literal " + "z " * 400 + "expansion " + "z " * 400 + "third fourth"
    search.add_topic_page(publication, text=text)
    resolver = PublicSourceResolver(publication)
    results = search_publications(resolver, "literal", expansions=("expansion", "third fourth"))[
        "results"
    ]
    assert len(results) == len({r["resourceId"] for r in results}) == 3
    for row, word in zip(results, ("literal", "expansion", "third fourth"), strict=True):
        assert (
            word in row["text"] and resolver.resolve(row["target"])["highlightText"] == row["text"]
        )
    merged = search_publications(resolver, "third", expansions=("fourth",))["results"]
    assert len(merged) == 1 and "third fourth" in merged[0]["text"]


@pytest.mark.parametrize(
    "intent,expected",
    [
        ("结合我的划线摘录", True),
        ("结合我的高亮标注", True),
        ("我的划线", True),
        ("结合摘录", False),
        ("不要查我的划线摘录", False),
        ("排除我的高亮标注", False),
        ("不查笔记", False),
        ("不要看我的划线摘录", False),
        ("不要搜索我的高亮标注", False),
        ("不要参考我的划线", False),
        ("不用我的高亮标注", False),
        ("不要 我的划线摘录", False),
        ("无需 使用 我的 高亮标注", False),
        ("别翻我的划线", False),
        ("不读我的划线", False),
        ("不要引用我的划线", False),
        ("不检索我的划线", False),
        ("别结合我的划线", False),
        ("别用我的划线", False),
    ],
)
def test_explicit_note_scope(intent, expected):
    assert asyncio.run(_source_calls(intent + "讲 GPU", 3)).count("note_lookup") == int(expected)
    if not expected and intent != "结合摘录":
        assert "note_lookup" not in asyncio.run(_source_calls(intent + "讲 GPU", 0))
        assert "note_lookup" not in asyncio.run(_source_calls(intent, 0))


async def _source_calls(query, count):
    calls = []

    async def lookup(state, tool, args):
        calls.append(tool)
        return engine.SkillOutput(dict(results=[dict(resourceId=str(i)) for i in range(count)]))

    runtime = SimpleNamespace(
        service=SimpleNamespace(answer_generator=None, public_source_resolver=None),
        settings=lambda _: dict(
            use_public_daily=True, use_reports=True, use_global_memory=True, use_notes=True
        ),
        call=lookup,
        reference_arguments=engine.SkillRuntime.reference_arguments,
    )
    ctx = engine.SkillContext(runtime, SimpleNamespace(references=[]))
    ctx.checkpoint = AsyncMock()
    await engine.SkillRuntime.auto_retrieval(runtime, ctx, query)
    return calls


NOTES = "note_lookup"
PUBLIC = "public_daily_search"
KB = "kb_decision_search"


@pytest.mark.parametrize("count", [0, 3])
@pytest.mark.parametrize(
    "query,blocked,allowed",
    [
        ("不要看公开资料、我的划线摘录，讲 GPU", {PUBLIC, NOTES}, {KB}),
        ("不要搜索我的高亮标注和公开资料，讲 GPU", {PUBLIC, NOTES}, {KB}),
        ("不要看知识库、公开资料和我的笔记，讲 GPU", {KB, PUBLIC, NOTES}, set()),
        ("分别检索我的笔记和公开资料讲 GPU", set(), {NOTES, PUBLIC}),
        ("分别看我的划线摘录和公开资料讲 GPU", set(), {NOTES, PUBLIC}),
        ("特别参考我的高亮标注讲 GPU", set(), {NOTES}),
        ("这次别看我的笔记，讲 GPU", {NOTES}, {KB, PUBLIC}),
        ("千万别查公开资料和我的笔记，讲 GPU", {NOTES, PUBLIC}, {KB}),
        ("本次别查我的划线摘录", {NOTES}, set()),
        ("请别再看我的笔记", {NOTES}, set()),
        ("别再查我的笔记讲 GPU", {NOTES}, {KB, PUBLIC}),
        ("区别我的笔记和公开资料讲 GPU", set(), {NOTES, PUBLIC}),
        ("别看公开资料，我的笔记里有哪些 GPU 记录？", {PUBLIC}, {NOTES}),
        ("别看公开资料，我的笔记要查一下 GPU", {PUBLIC}, {NOTES}),
        ("不要看公开 资料讲 GPU", {PUBLIC}, {KB}),
        ("不要查我的 划线 摘录讲 GPU", {NOTES}, {KB, PUBLIC}),
        ("不要查我\t的 划\t线 摘录，公\t开 资料，讲 GPU", {NOTES, PUBLIC}, {KB}),
        ("别看我的笔记", {NOTES}, set()),
        ("请别检索我的划线摘录", {NOTES}, set()),
        ("别查公开资料和我的笔记", {NOTES, PUBLIC}, set()),
        ("不要查公开资料，但要参考我的笔记讲 GPU", {PUBLIC}, {NOTES}),
    ],
)
def test_coordinated_source_scope(query, blocked, allowed, count):
    plan = plan_retrieval(query)
    assert set(plan["excluded"]) == blocked
    if NOTES in allowed:
        assert plan["explicit_notes"]
    calls = asyncio.run(_source_calls(query, count))
    assert blocked.isdisjoint(calls)
    assert allowed.issubset(calls)
    if NOTES in allowed:
        assert calls.count(NOTES) == 1


@pytest.mark.parametrize("count", [0, 3])
@pytest.mark.parametrize(
    "query,blocked,expected",
    [
        ("别看公开资料，我的笔记也别查，讲 GPU", {PUBLIC, NOTES}, [KB]),
        ("请不要看公开资料，我的笔记也不要看，讲 GPU", {PUBLIC, NOTES}, [KB]),
        ("我的笔记和知识库都别查，讲 GPU", {NOTES, KB}, [PUBLIC]),
        ("别看公开资料，我的笔记要查一下 GPU", {PUBLIC}, [NOTES]),
        ("别看公开资料，我的笔记和知识库都要查一下 GPU", {PUBLIC}, [NOTES, KB]),
        ("别看公开资料，我的笔记和知识库里有哪些 GPU 记录？", {PUBLIC}, [NOTES, KB]),
        ("不要看知识库、公开资料和我的笔记，讲 GPU", {KB, PUBLIC, NOTES}, []),
        ("不要看公开资料，我的划线摘录，讲 GPU", {PUBLIC, NOTES}, [KB]),
        ("不用公开资料，我的笔记与知识库，讲 GPU", {PUBLIC, NOTES, KB}, []),
        ("别查公开资料，我的笔记和知识库暂时都勿再用，讲 GPU", {PUBLIC, NOTES, KB}, []),
    ],
)
def test_clause_source_polarity(query, blocked, expected, count):
    plan = plan_retrieval(query)
    assert set(plan["excluded"]) == blocked
    assert plan["explicit_notes"] == (NOTES in expected)
    assert sorted(asyncio.run(_source_calls(query, count))) == sorted(expected)


@pytest.mark.parametrize(
    "query,blocked,expected,count",
    [
        ("只看公开资料别查我的笔记", {NOTES}, [PUBLIC], 0),
        ("请查我的笔记 不要查公开资料", {PUBLIC}, [NOTES], 3),
        ("查公开资料和知识库，不要查我的笔记", {NOTES}, [PUBLIC, KB], 3),
        ("别查我的笔记查看公开资料", {NOTES}, [PUBLIC], 3),
        ("别查公开资料 不要查我的笔记", {PUBLIC, NOTES}, [KB], 0),
        ("我的笔记也别查，不要看公开资料", {NOTES, PUBLIC}, [KB], 3),
    ],
)
def test_adjacent_source_commands(query, blocked, expected, count):
    query += "，讲 GPU"
    calls = asyncio.run(_source_calls(query, count))
    assert sorted(calls) == sorted(expected)
    assert set(plan_retrieval(query)["excluded"]) == blocked


@pytest.mark.parametrize("boundary", list("\n。；;！!？?"))
def test_bare_source_inheritance_stops_at_sentence_boundary(boundary):
    plan = plan_retrieval(f"别看公开资料{boundary}我的笔记，讲 GPU")
    assert plan["excluded"] == [PUBLIC] and plan["explicit_notes"]


@pytest.mark.parametrize(
    "negation", ["也别", "都不要", "均不用", "一律无需", "先不", "暂时禁止", "都勿"]
)
def test_postposed_negation_applies_to_entire_subject(negation):
    plan = plan_retrieval(f"我的笔记及知识库{negation}再参考，讲 GPU")
    assert set(plan["excluded"]) == {NOTES, KB}
    assert not plan["explicit_notes"]


@pytest.mark.parametrize("join", ["、", "和", "与", "以及", "及", "或", "或者", "，", ",", " "])
def test_excluded_lists_end_at_positive_actions(join):
    plan = plan_retrieval(f"请别查公开资料{join}我的笔记只看知识库讲 GPU")
    assert set(plan["excluded"]) == {NOTES, PUBLIC}
    assert [source["tool"] for source in plan["sources"]] == [KB]


@pytest.mark.parametrize(
    "suffix",
    [
        "里",
        "中",
        "内",
        "上",
        "下",
        "有",
        "是",
        "要",
        "能",
        "会",
        "怎么",
        "哪些",
        "什么",
        "吗",
        "？",
        "?",
    ],
)
def test_comma_before_a_new_subject(suffix):
    plan = plan_retrieval(f"别看公开资料, 我的笔记 {suffix} GPU")
    assert plan["excluded"] == [PUBLIC] and plan["explicit_notes"]


@pytest.mark.parametrize("separator", ["\n", "\r\n", "。", "；", "，"])
def test_source_alias_cannot_cross_clauses(separator):
    assert PUBLIC not in plan_retrieval(f"不要看公开{separator}资料讲 GPU")["excluded"]
    assert NOTES not in plan_retrieval(f"不要查我的{separator}划线摘录讲 GPU")["excluded"]


@pytest.mark.parametrize(
    "prefix", list("分特个区识鉴判辨告离辞久临类级性国派组系科门宗职种型差有无相话道惜送赠阔永诀")
)
def test_compound_bie_preserves_positive_scope(prefix):
    assert plan_retrieval(prefix + "别检索我的笔记讲 GPU")["explicit_notes"]


@pytest.mark.parametrize(
    "boundary",
    [
        "，只看",
        ",仅查",
        "。",
        "；",
        ";",
        "！",
        "？",
        "!",
        "?",
        "\n",
        "但要",
        "只要",
        "改查",
        "而看",
        "讲",
        "回答",
        "解释",
    ],
)
def test_negative_scope_stops_before_next_clause(boundary):
    plan = plan_retrieval(f"别看公开资料{boundary}我的笔记 GPU")
    assert plan["excluded"] == [PUBLIC]
    assert plan["explicit_notes"]


@pytest.mark.parametrize("first,last", [("literal", "ＧＰＵ"), ("gpucache", "GPU")])
def test_public_windows_use_original_token_offsets(publication, monkeypatch, first, last):
    text = first + " " + "z " * 400 + last
    search.add_topic_page(publication, text=text)
    resolver = PublicSourceResolver(publication)
    spy = Mock(wraps=public_content_search.search_terms)
    monkeypatch.setattr(public_content_search, "search_terms", spy)
    rows = search_publications(resolver, first, expansions=("GPU",))["results"]
    assert (
        sum(call.args[0] == text.replace("ＧＰＵ", "gpu").lower() for call in spy.call_args_list)
        == 1
    )
    assert len(rows) == 2
    assert first in rows[0]["text"]
    assert first not in rows[1]["text"] and rows[1]["text"].endswith(last)
    assert resolver.resolve(rows[1]["target"])["highlightText"] == rows[1]["text"]


def test_normalization_spans_preserve_source_coordinates():
    text = "ﬃ Straße e\u0301 中文 KV-cache"
    terms = public_content_search._term_spans(text, {"ffi", "strasse", "é", "中文", "cache"})
    assert {key: text[i:j] for key, (i, j) in terms.items()} == {
        "ffi": "ﬃ",
        "strasse": "Straße",
        "é": "e\u0301",
        "中文": "中文",
        "cache": "cache",
    }
