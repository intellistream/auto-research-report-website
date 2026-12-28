"""Three-source regressions with sealed files, real events and offline metering."""
# ruff: noqa: F811 -- imported application fixtures

import asyncio
import json
import threading
from types import SimpleNamespace
from unittest.mock import AsyncMock, Mock

import pytest
import test_phase2b_fault_matrix_e2e as matrix
import test_turn_loop_unified as unified
from test_agent_auto_retrieval import auto_data
from test_agent_model_retrieval import stream_response
from test_agent_public_search import configure, publication  # noqa: F401
from test_phase2b_fault_matrix_e2e import templates, worlds  # noqa: F401

from research_workbench.agent_runtime import answer_policy, engine, execution, skills, turn_loop
from research_workbench.agent_runtime import retrieval_round as rr
from research_workbench.agent_runtime.turn_loop import LoopPolicy
from research_workbench.public_content_search import search_publications
from research_workbench.public_content_source import PublicSourceResolver, SourceResolutionError


@pytest.fixture(params=["legacy", "unified"])
def mode(request, monkeypatch):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", request.param)
    return request.param


KB, PUBLIC, NOTES = "kb_decision_search", "public_daily_search", "note_lookup"


def test_cancelled_scan_keeps_timeout(publication):
    stop = threading.Event()
    stop.set()
    with pytest.raises(TimeoutError):
        asyncio.run(
            skills._joined_read(
                search_publications, PublicSourceResolver(publication), "重复", cancelled=stop
            )
        )


def seed_note(world, key="local", text="GPU note"):
    world.kb.upsert_kb_source(matrix.OWNER, key, readable_until=world.clock() + 86400)
    world.kb.upsert_highlight_note(
        matrix.OWNER,
        source_app="offline",
        external_note_id=key,
        source_id=key,
        version=1,
        note_markdown=text,
    )


def test_inflight_planning_is_not_stale_debt(worlds, publication, mode, monkeypatch):
    world = configure(worlds, publication, monkeypatch)
    world.seed_evidence("GPU throughput")
    seed_note(world)
    started, finished = asyncio.Event(), asyncio.Event()
    tools, order = set(), []
    original = skills.SkillRuntime.call

    async def observe(self, state, name, arguments):
        if name != "auto_retrieval" and not finished.is_set():
            await started.wait()
            output = await original(self, state, name, arguments)
            tools.add(name)
            if tools == {KB, PUBLIC, NOTES}:
                finished.set()
            return output
        return await original(self, state, name, arguments)

    monkeypatch.setattr(skills.SkillRuntime, "call", observe)

    async def provider(request):
        if "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]:
            order.append("start")
            started.set()
            # Synchronize on actual persistence, not the local disk's speed.
            await finished.wait()
            order.append("finish")
            return stream_response('{"queries":["重复","注意力"]}')
        order.append("answer")
        return stream_response(unified.answer_payload(request))

    client = unified.install_model(world, provider)
    try:
        turn, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
        assert order == ["start", "finish", "answer"]
        assert unified.terminal(response) == "completed", response.text
        assert [s["tool"] for s in auto_data(response)["sources"]] == [KB, PUBLIC, NOTES]
        assert [
            row["state"]
            for row in world.rows(
                "SELECT state FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],)
            )
        ] == ["completed", "completed"]
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize("ordinary", [False, True])
def test_supplement_loses_progress_during_authorization(worlds, monkeypatch, ordinary):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    world.seed_evidence("GPU throughput")
    world.runtime.public_source_resolver = None
    world.runtime.public_daily_provider = lambda query: []
    monkeypatch.setattr(
        answer_policy,
        "classify",
        AsyncMock(return_value=answer_policy.AnswerPolicy(answer_policy.GROUNDED)),
    )
    answer = Mock(return_value="offline")
    answer.plan_query = AsyncMock(return_value='{"queries":["nomatch"]}')
    world.runtime.answer_generator = answer

    # Hold the KB supplement at authorization until both other lanes finish
    # without new evidence. Neither the loop counters nor the clock are mocked.
    waiting, finished = asyncio.Event(), asyncio.Event()
    checkpoint, tool = skills.SkillContext.checkpoint, turn_loop.TurnLoop.tool
    attempts = []

    async def delayed(context):
        await checkpoint(context)
        step = rr.current_read.get()
        if step and step.phase == "supplement":
            if step.lane.tool == KB:
                waiting.set()
                await finished.wait()
            else:
                await waiting.wait()

    async def observe(loop, runtime, state, name, arguments):
        step = rr.current_read.get()
        if step and step.phase == "supplement":
            attempts.append(name)
        output = await tool(loop, runtime, state, name, arguments)
        if loop.no_progress == loop.policy.no_progress_limit:
            finished.set()
        return output

    monkeypatch.setattr(skills.SkillContext, "checkpoint", delayed)
    monkeypatch.setattr(turn_loop.TurnLoop, "tool", observe)
    if ordinary:
        _, response = automatic(world, "GPU")
    else:
        _, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert waiting.is_set() and finished.is_set()
    assert sorted(attempts) == sorted([PUBLIC, NOTES])
    assert unified.terminal(response) == "completed", response.text
    answer.assert_called_once()
    kb = next(item for item in auto_data(response)["sources"] if item["tool"] == KB)
    assert kb["status"] == "completed" and kb["matchCount"] > 0
    assert kb["partialReason"] == "skipped" and kb["partialPhase"] == "supplement"


def test_supplement_timeout_preserves_original_and_closes_events(
    worlds, publication, mode, monkeypatch
):
    world = configure(worlds, publication, monkeypatch)
    scans = []

    def scan(resolver, query, *, cancelled, expansions):
        scans.append((query, expansions))
        if len(scans) > 1:
            with resolver.snapshot():
                raise TimeoutError
        return search_publications(resolver, query, cancelled=cancelled)

    monkeypatch.setattr(skills, "search_publications", scan)
    seen = []

    def provider(request):
        messages = json.loads(request.content)["messages"]
        if "rewrite keywords" in messages[0]["content"]:
            return stream_response('{"queries":["alpha","beta"]}')
        seen.append(json.loads(messages[-1]["content"]))
        return stream_response(unified.answer_payload(request))

    client = unified.install_model(world, provider)
    try:
        turn, response = unified.run_turn(world, "公开资料 重复", tool="auto_retrieval")
        assert scans == [("重复", ()), ("alpha", ("beta",))]
        assert unified.terminal(response) == "completed", response.text
        result = auto_data(response)
        source = result["sources"][0]
        assert source["status"] == "completed" and source["partialFailure"]
        assert source["data"]["results"] and "补充检索超时" in result["summary"]
        assert "补充检索超时" in str(seen[0]["evidence"]) and seen[0]["sourceCatalog"]
        for replay in (response, world.request("GET", turn["eventsUrl"])):
            frames = unified.events(replay)
            assert {f["payload"]["callId"] for f in frames if f["eventType"] == "tool.called"} == {
                f["payload"]["callId"] for f in frames if f["eventType"] == "tool.result"
            }
            assert any(f["eventType"] == "citation.attached" for f in frames)
    finally:
        world.client.portal.call(client.aclose)


def test_no_project_and_failed_public_source(worlds, publication, mode, monkeypatch):
    world = configure(worlds, publication, monkeypatch)
    world.session = world.new_session(studyId=None)
    seed_note(world, text="重复 local")
    _, response = world.run_turn("重复", tool="auto_retrieval")
    sources = {s["tool"]: s for s in auto_data(response)["sources"]}
    assert sources[PUBLIC]["data"]["results"]
    assert sources[NOTES]["data"]["notes"]

    def broken(*args, **kwargs):
        raise TimeoutError

    monkeypatch.setattr(skills, "search_publications", broken)
    _, response = world.run_turn("重复", tool="auto_retrieval")
    sources = {s["tool"]: s for s in auto_data(response)["sources"]}
    assert sources[PUBLIC]["status"] == "timeout"
    assert sources[NOTES]["data"]["notes"]
    assert "公开资料检索超时" in response.text


@pytest.mark.parametrize("tool", [KB, NOTES, PUBLIC])
@pytest.mark.parametrize(
    "error,status",
    [(FileNotFoundError, "unavailable"), (TimeoutError, "timeout"), (None, "skipped")],
)
def test_each_local_reader_isolated(worlds, publication, mode, monkeypatch, tool, error, status):
    from test_agent_public_search import add_topic_page

    add_topic_page(publication, text="GPU throughput")
    world = configure(worlds, publication, monkeypatch)
    world.seed_evidence("GPU benchmark")
    seed_note(world)

    def broken(*args, **kwargs):
        raise error("NEVER_EXPOSE_PRIVATE_QUERY")

    if error is None:
        # Only this lane exhausts its start window while queued for admission.
        original = skills.SkillRuntime.call

        async def delayed(self, state, name, arguments):
            if name == tool:
                rr.current_read.get().deadline = rr.monotonic()
            return await original(self, state, name, arguments)

        monkeypatch.setattr(skills.SkillRuntime, "call", delayed)
    elif tool == PUBLIC:
        monkeypatch.setattr(skills, "search_publications", broken)
    else:
        monkeypatch.setattr(
            skills.SkillRuntime, "_owner_fts" if tool == KB else "_read_notes", broken
        )
    turn, response = world.run_turn("GPU", tool="auto_retrieval")
    data = auto_data(response)
    assert [(s["tool"], s["status"]) for s in data["sources"]] == [
        (name, status if name == tool else "completed") for name in (KB, PUBLIC, NOTES)
    ]
    for item in data["sources"]:
        if item["tool"] != tool:
            assert item["matchCount"] > 0
        else:
            assert "data" not in item
    saved = world.request("GET", f"/api/agent/turns/{turn['turnId']}/sources").json()
    assert saved["status"] == "ready" and saved["unavailableCount"] == 0
    assert saved["summary"] == data["summary"]
    assert "NEVER_EXPOSE" not in response.text


def test_public_provider_failure_isolated_only_for_declared_outage(worlds, mode):
    world = worlds()
    seed_note(world)
    world.runtime.public_source_resolver = None

    def unavailable(query):
        raise skills.PublicSearchUnavailable()

    world.runtime.public_daily_provider = unavailable
    _, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert unified.terminal(response) == "completed", response.text
    _, public, notes = auto_data(response)["sources"]
    assert public["status"] == "unavailable" and "data" not in public
    assert notes["status"] == "completed" and "GPU note" in str(notes["data"])


def test_early_terms_do_not_wait_for_slow_sibling(worlds, publication, mode, monkeypatch):
    world = configure(worlds, publication, monkeypatch)
    seed_note(world, text="KV Cache saves memory")
    wait_for_notes = threading.Event()
    order = []

    def scan(resolver, query, **kwargs):
        if query == "GPU":
            # Use the real lane's cancellation signal rather than a second,
            # shorter wall-clock deadline that races authorization on slow CI.
            while not wait_for_notes.wait(0.025):
                if kwargs["cancelled"].is_set():
                    raise TimeoutError
            order.append("public original")
        return search_publications(resolver, query, **kwargs)

    original = skills.SkillRuntime._read_notes

    def notes(self, context, query, *args):
        output = original(self, context, query, *args)
        order.append(query)
        if query == "KV Cache":
            wait_for_notes.set()
        return output

    monkeypatch.setattr(skills.SkillRuntime, "_read_notes", notes)
    monkeypatch.setattr(skills, "search_publications", scan)

    def provider(request):
        if "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]:
            return stream_response('{"queries":["KV Cache","kv cache"]}')
        return stream_response(unified.answer_payload(request))

    client = unified.install_model(world, provider)
    try:
        _, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
        assert order == ["GPU", "KV Cache", "public original"]
        assert unified.terminal(response) == "completed"
        data = auto_data(response)
        assert data["expandedQueries"] == ["KV Cache"]
        assert data["sources"][2]["data"]["notes"][0]["note_markdown"].startswith("KV Cache")
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize(
    "error", ["forbidden", "tool_failed", "provider_unavailable", "not_found", "quota_exceeded"]
)
def test_unknown_tool_or_authorization_failure_stops_siblings(worlds, mode, monkeypatch, error):
    world = worlds()
    calls = []

    def fail_read(*args):
        raise engine.fail(error)

    monkeypatch.setattr(skills.SkillRuntime, "_owner_fts", fail_read)
    world.runtime.answer_generator = lambda **kwargs: calls.append("answer")
    _, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert unified.terminal(response) in {"failed", "cancelled"}
    assert not calls and not world.rows("SELECT * FROM wb_agent_calls")


@pytest.fixture
def ordered_notice_io(monkeypatch):
    """Order storage only when asserting delivery of an optional live notice.

    Leave admission, actual sends and cancellation concurrent. The busy-store
    case must remain safe even when the notice cannot be appended.
    """
    from research_workbench.agent_runtime import sse

    gate = asyncio.Lock()
    notice, stream = execution.notify_unified_failure, sse.stream_work

    async def notify(*args, **kwargs):
        async with gate:
            return await notice(*args, **kwargs)

    async def read(*args, **kwargs):
        async with gate:
            return await stream(*args, **kwargs)

    monkeypatch.setattr(execution, "notify_unified_failure", notify)
    monkeypatch.setattr(sse, "stream_work", read)


@pytest.mark.parametrize("busy", [False, True])
def test_inflight_exception_does_not_cover_another_call(worlds, monkeypatch, busy, request):
    if busy:
        emit = engine.AgentRuntimeService._emit_checked

        def reject_notice(self, state, event_type, payload, *args, **kwargs):
            if event_type == "message.delta" and payload.get("text") == unified.UNKNOWN_MESSAGE:
                raise TimeoutError("revocation_lock_busy")
            return emit(self, state, event_type, payload, *args, **kwargs)

        monkeypatch.setattr(engine.AgentRuntimeService, "_emit_checked", reject_notice)
    else:
        request.getfixturevalue("ordered_notice_io")
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    world = worlds()
    turn = world.reserve("GPU", tool="auto_retrieval")
    sends = []
    inserted, cancelled = asyncio.Event(), asyncio.Event()
    original = skills.SkillRuntime.call

    async def after_insertion(self, state, name, arguments):
        if name != "auto_retrieval":
            await inserted.wait()
        return await original(self, state, name, arguments)

    monkeypatch.setattr(skills.SkillRuntime, "call", after_insertion)

    async def provider(request):
        sends.append(1)
        # A second, unrelated durable prepared row must stop local admission,
        # even while the planner's own sent_unknown is legitimate.
        world.ledger.prepare_call(turn["turnId"], 77, site_tokens=1, site_cost_nusd=1)
        inserted.set()
        try:
            await asyncio.Event().wait()
        except asyncio.CancelledError:
            cancelled.set()
            raise

    client = unified.install_model(world, provider)
    try:
        response = world.request("GET", turn["eventsUrl"])
        assert unified.terminal(response) == "failed"
        assert (unified.UNKNOWN_MESSAGE in response.text) == (not busy)
        assert sends == [1] and cancelled.is_set()
        calls = world.rows("SELECT state FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],))
        assert sorted(row["state"] for row in calls) == ["not_started", "sent_unknown"]
        saved = world.request("GET", f"/api/agent/turns/{turn['turnId']}").json()
        assert saved["settlementState"] == "pending" and not saved.get("retryInput")
        world.request("GET", turn["eventsUrl"])
        assert sends == [1]
    finally:
        world.client.portal.call(client.aclose)


def test_retrieval_logging_is_closed(caplog):
    import logging

    from research_workbench.logging import MetadataOnlyFormatter
    from research_workbench.request_timing import retrieval_sample

    secret = "PRIVATE_SQL_QUERY_OR_TOKEN"
    with caplog.at_level(logging.INFO):
        retrieval_sample(PUBLIC, "supplement", "timeout", True, 2, 1.5, 2.5, 17)
        retrieval_sample(secret, secret, secret, secret, secret, 1, 1, 1)
    caplog.records[-2].query = secret
    safe, injected = map(MetadataOnlyFormatter().format, caplog.records[-2:])
    assert secret not in safe + injected
    assert all(
        k in safe
        for k in (
            PUBLIC,
            "supplement",
            "timeout",
            "match_count",
            "read_ms",
            "queue_ms",
            "drain_ms",
            "prepare_ms",
            "persist_ms",
            "retrieval_started",
        )
    )
    assert "retrieval_source" not in injected


def test_candidate_identity_is_not_a_claim_about_support():
    from research_workbench.agent_runtime.retrieval_round import Lane

    lane = Lane(dict(tool=KB), 10)
    lane.pages.append(skills.SkillOutput(dict(hits=[dict(resourceId="old", sourceType="history")])))
    assert not lane.has_candidates()
    lane.pages.append(
        skills.SkillOutput(dict(hits=[dict(resourceId="note:one:note"), dict(noteId="one")]))
    )
    assert lane.has_candidates()
    assert lane.result(False)["matchCount"] == 2  # History + one deduplicated note.


@pytest.mark.parametrize(
    "case", ["one", "several", "other_number", "alias", "no_hit", "settled_failure", "no_funds"]
)
def test_jev_fallback_only_on_local_miss(worlds, mode, monkeypatch, case):
    from test_agent_runtime_and_sse import FakeSystemOne

    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    world = worlds()
    order = []
    original = skills.SkillRuntime._owner_fts

    def read(self, context, query):
        order.append(("fts", query))
        return original(self, context, query)

    monkeypatch.setattr(skills.SkillRuntime, "_owner_fts", read)
    for i in range(3 if case == "several" else 1):
        text = {
            "one": "GPU PR #19",
            "several": "GPU",
            "other_number": "GPU PR #999",
            "alias": "PagedAttention",
        }.get(case, "unrelated")
        world.seed_evidence(f"{text} source {i}")

    class Jev(FakeSystemOne):
        async def _before(self):
            order.append(("jev", None))
            if case == "settled_failure":
                raise SystemOneTransportError("timeout", delivery_state="not_sent")
            await super()._before()

    jev = Jev()
    world.runtime.systemone_client = jev
    if case == "no_funds":
        world.runtime.turn_loop_policy = LoopPolicy(max_paid_sends=2)

    def provider(request):
        if "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]:
            order.append(("expand", None))
            return stream_response('{"queries":["PagedAttention"]}')
        order.append(("answer", None))
        payload = json.loads(json.loads(request.content)["messages"][-1]["content"])
        return stream_response(
            unified.answer_payload(request) if payload.get("sourceCatalog") else "offline"
        )

    client = unified.install_model(world, provider)
    try:
        query = "查知识库“GPU” PR #19"
        turn, response = unified.run_turn(world, query, tool="auto_retrieval")
        assert unified.terminal(response) == "completed", (order, response.text)
        assert order[-1][0] == "answer"
        steps = [s for s, _ in order]
        if case in {"no_hit", "settled_failure"}:
            assert steps.index("jev") > order.index(("fts", "PagedAttention"))
        else:
            assert "jev" not in steps
        states = [
            row["state"]
            for row in world.rows(
                "SELECT state FROM wb_agent_calls WHERE turn_id=? ORDER BY rowid", (turn["turnId"],)
            )
        ]
        assert states[-1] == "completed"
        if case == "settled_failure":
            assert states == ["completed", "not_started", "completed"]
            assert "辅助检索超时" in auto_data(response)["summary"]
        if case == "no_funds":
            assert states == ["completed", "completed"]
    finally:
        world.client.portal.call(client.aclose)
        world.client.portal.call(jev.aclose)


def test_retrieval_cutoff_skips_without_sending(worlds, mode, monkeypatch):
    world = worlds()
    monkeypatch.setattr(skills, "RETRIEVAL_SECONDS", 0)
    calls = []

    def answer(**kwargs):
        calls.append("answer")
        return "offline summary"

    async def forbidden(**kwargs):
        pytest.fail("must not plan")

    answer.plan_query = forbidden
    world.runtime.answer_generator = answer
    _, response = world.run_turn("GPU", tool="auto_retrieval")
    data = auto_data(response)
    assert [s["status"] for s in data["sources"]] == ["skipped"] * 3
    assert "未执行" in data["summary"] and "不可用" not in data["summary"]
    assert calls == ["answer"]


def test_deadline_includes_answer(worlds, mode):
    closed = []

    async def answer(**kwargs):
        try:
            await asyncio.Event().wait()
        finally:
            closed.append(True)

    world = worlds(agent_answer_generator=answer)
    world.runtime.turn_loop_policy = LoopPolicy(deadline_seconds=3)
    _, response = unified.run_turn(world, "GPU", tool="note_lookup")
    assert unified.terminal(response) == "failed" and closed == [True]
    assert not world.rows("SELECT * FROM wb_agent_calls")


@pytest.mark.parametrize("damage", ["missing", "digest"])
def test_real_sealed_failure_refuses_bad_file(worlds, publication, mode, monkeypatch, damage):
    world = configure(worlds, publication, monkeypatch)
    seed_note(world, text="重复 authorized")
    catalog = publication.directory / "word-reports/catalog.json"
    if damage == "missing":
        catalog.unlink()
    else:
        body = catalog.read_bytes()
        catalog.write_bytes(b"!" + body[1:])
    answers = []
    world.runtime.answer_generator = lambda **kw: answers.append(kw) or "verified only"
    _, response = unified.run_turn(world, "重复", tool="auto_retrieval")
    assert unified.terminal(response) == "completed", response.text
    kb, public, notes = auto_data(response)["sources"]
    assert public["status"] == "unavailable" and "data" not in public
    assert notes["data"]["notes"] and answers


@pytest.mark.parametrize("only_public", [False, True])
@pytest.mark.parametrize("error", ["source_unavailable", "artifact_mismatch", "version_mismatch"])
def test_ordinary_question_survives_public_scan_failure_and_session_remains_usable(
    worlds, publication, mode, monkeypatch, only_public, error
):
    world = configure(worlds, publication, monkeypatch)
    world.request(
        "PATCH",
        f"/api/agent/projects/{world.study['id']}/settings",
        json=dict(
            use_public_daily=True,
            use_reports=not only_public,
            use_notes=not only_public,
            use_global_memory=not only_public,
        ),
    ).raise_for_status()
    monkeypatch.setattr(
        answer_policy,
        "classify",
        AsyncMock(return_value=answer_policy.AnswerPolicy(answer_policy.HYBRID)),
    )

    def broken(*args, **kwargs):
        raise SourceResolutionError(error)

    monkeypatch.setattr(skills, "search_publications", broken)
    world.runtime.answer_generator = lambda **kw: "KV cache 保存已计算的键和值。"
    for query in (
        "用一句话解释 KV cache 是什么。",
        "对比 PagedAttention 与 RadixAttention 在 KV cache 管理上的机制差异、适用场景和已知局限，"
        "请给出可核查的引用来源，并区分论文事实与你的推测。",
    ):
        turn, response = unified.run_turn(
            world, query, tool="auto_retrieval", arguments=dict(query=query, automatic=True)
        )
        assert unified.terminal(response) == "completed", response.text
        public = next(s for s in auto_data(response)["sources"] if s["tool"] == PUBLIC)
        assert public["status"] == "unavailable" and "data" not in public
        assert "公开资料暂不可用" in response.text
        saved = world.request("GET", f"/api/agent/turns/{turn['turnId']}").json()
        assert saved["settlementState"] == "settled"
        assert not saved["referencesUnavailable"] and saved["errorCode"] is None
        detail = world.request("GET", f"/api/agent/sessions/{turn['sessionId']}").json()
        question = next(m for m in detail["messages"] if m["messageId"] == saved["userMessageId"])
        assert question["body"] == query and not question.get("sourceRedacted")
        evidence = world.request("GET", f"/api/agent/turns/{turn['turnId']}/sources").json()
        assert evidence["status"] == "ready" and "公开资料暂不可用" in evidence["summary"]
    assert not world.rows("SELECT * FROM wb_agent_calls WHERE state='sent_unknown'")


def test_legacy_daily_provider_discards_corrupt_scan_without_hiding_other_evidence(
    worlds, publication, mode
):
    from research_workbench.agent_runtime.public_daily import PublishedDailySearch

    world = worlds()
    seed_note(world)
    world.runtime.public_source_resolver = None
    world.runtime.public_daily_provider = PublishedDailySearch(
        SimpleNamespace(directory=publication.directory, files=publication.files, live_reports=None)
    )
    catalog = publication.directory / "word-reports/catalog.json"
    body = catalog.read_bytes()
    catalog.write_bytes(b"!" + body[1:])
    _, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert unified.terminal(response) == "completed", response.text
    _, public, notes = auto_data(response)["sources"]
    assert public["status"] == "unavailable" and "data" not in public
    assert notes["data"]["notes"]


def test_explicit_exclusion_also_filters_note_nodes(worlds, mode):
    world = worlds()
    seed_note(world, text="GPU private-notebook")
    world.seed_evidence("GPU allowed material")
    _, response = world.run_turn("别看笔记和公开资料，讲 GPU", tool="auto_retrieval")
    data = auto_data(response)
    assert [s["tool"] for s in data["sources"]] == [KB]
    assert "allowed material" in response.text and "private-notebook" not in response.text


def test_reader_only_charges_scan_and_shares_remaining(monkeypatch):
    clock = [100.0]
    monkeypatch.setattr(rr, "monotonic", lambda: clock[0])
    lane = rr.Lane(dict(tool=PUBLIC), 10)

    async def reader(context, duration):
        clock[0] += 4  # settings

        def scan():
            clock[0] += duration
            return "page"

        output = await rr.read_source(scan)
        clock[0] += 5  # publication registration
        return output

    ctx = SimpleNamespace(
        runtime=SimpleNamespace(
            public_daily_search=reader, kb_decision_search=None, note_lookup=None
        )
    )

    async def lookup(phase, duration):
        step = rr.Step(lane, phase, 130.0, False)
        token = rr.current_read.set(step)
        try:
            clock[0] += 2  # tool.called receipt
            step.prepared()
            return await step.run(reader, ctx, dict(duration=duration))
        finally:
            rr.current_read.reset(token)

    assert asyncio.run(lookup("original", 7)) == "page"
    assert lane.remaining == 3
    with pytest.raises(rr.ReadFailure) as error:
        asyncio.run(lookup("supplement", 4))
    assert error.value.status == "timeout" and lane.remaining <= 0


def test_turn_cutoff_accounts_for_setup(monkeypatch, mode, worlds):
    original = (
        skills.SkillRuntime.auto_retrieval
        if mode == "legacy"
        else turn_loop._LoopSkills.auto_retrieval
    )

    async def auto_retrieval(self, context, *args, **kwargs):
        # Nine seconds used by classification / setup, only the answer reserve remains.
        context.state.turn_deadline -= 9
        if mode == "unified":
            self.loop.deadline -= 9
        return await original(self, context, *args, **kwargs)

    monkeypatch.setattr(
        skills.SkillRuntime if mode == "legacy" else turn_loop._LoopSkills,
        "auto_retrieval",
        auto_retrieval,
    )
    # The default registry is bound at construction.
    world = worlds()
    world.runtime.turn_loop_policy = LoopPolicy(deadline_seconds=12)
    _, response = world.run_turn("GPU", tool="auto_retrieval")
    assert [s["status"] for s in auto_data(response)["sources"]] == ["skipped"] * 3


@pytest.mark.parametrize("cap,total", [(12, 12), (70, 70), (120, 120), (240, 120)])
def test_ordinary_deadline_counts_preparation_and_honors_host_cap(monkeypatch, cap, total):
    policy = LoopPolicy(deadline_seconds=cap)
    state = SimpleNamespace(turn_deadline=policy.initial_seconds)
    now = 0

    def clock():
        return now

    monkeypatch.setattr(execution, "monotonic", clock)
    loop = turn_loop.TurnLoop(None, state, policy, clock=clock)
    host = SimpleNamespace(turn_loop_policy=policy, skills=SimpleNamespace(loop=loop))
    now = 5

    async def exercise():
        started = asyncio.get_running_loop().time() - now
        async with asyncio.timeout_at(started + policy.initial_seconds) as timer:
            execution._allow_ordinary_answer_time(host, state, timer)
            assert timer.when() - started == pytest.approx(total)
            assert state.turn_deadline == loop.deadline == total

    asyncio.run(exercise())
    now = total
    with pytest.raises(execution.AgentRuntimeError):
        loop.boundary()
    assert loop.reason == "deadline"


def test_expired_preparation_cannot_be_extended(monkeypatch):
    monkeypatch.setattr(execution, "monotonic", lambda: 45)
    state, timer = SimpleNamespace(turn_deadline=45), Mock()
    with pytest.raises(execution.AgentRuntimeError) as error:
        execution._allow_ordinary_answer_time(SimpleNamespace(), state, timer)
    assert error.value.code == "answer_timeout"
    timer.reschedule.assert_not_called()


def test_search_enforces_node_scope_below_shared_source(worlds, mode):
    world = worlds()
    key = world.seed_evidence("GPU shared")
    other = world.new_session()
    for field, value in (("session_id", other), ("study_id", "elsewhere")):
        world.kb.upsert_kb_node(
            matrix.OWNER,
            key + ":" + field,
            key,
            source_version=1,
            level=3,
            body="GPU PRIVATE_FOREIGN_NODE",
            **{field: value},
        )
    _, response = world.run_turn("查知识库 GPU", tool="auto_retrieval")
    assert "GPU shared" in response.text and "PRIVATE_FOREIGN_NODE" not in response.text


def test_partial_scope_survives_request_compaction(worlds, mode, monkeypatch):
    from research_workbench.agent_runtime import answer_context

    world = worlds()
    world.seed_evidence("GPU verified")
    actual = []
    encode = answer_context.encode_request

    def constrained(client, messages):
        # Only the envelope without optional candidates fits.
        encoded = encode(client, messages)
        return b"" if '"sources":[' in messages[-1]["content"] else encoded

    monkeypatch.setattr(answer_context, "encode_request", constrained)

    def timeout(*args, **kwargs):
        raise TimeoutError

    monkeypatch.setattr(skills, "search_publications", timeout)

    def provider(request):
        messages = json.loads(request.content)["messages"]
        if "rewrite keywords" in messages[0]["content"]:
            return stream_response("{invalid")
        actual.append(json.loads(messages[-1]["content"]))
        return stream_response("offline")

    client = unified.install_model(world, provider)
    try:
        _, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
        assert unified.terminal(response) == "completed", response.text
        body = actual[0]["evidence"]
        assert "sources" not in body and body["truncated"] and not actual[0]["sourceCatalog"]
        assert "本人知识库找到 1 条" in body["summary"]
        assert all(
            word in str(body["routingWarnings"])
            for word in ("检索超时", "扩词未完成", "未纳入候选")
        )
    finally:
        world.client.portal.call(client.aclose)


def test_empty_original_and_failed_supplement_are_distinct(worlds, mode, monkeypatch):
    world = worlds()
    original = skills.SkillRuntime._read_notes

    def lookup(self, ctx, query, *args):
        if query == "alias":
            raise ConnectionError
        return original(self, ctx, query, *args)

    monkeypatch.setattr(skills.SkillRuntime, "_read_notes", lookup)
    answer = Mock(return_value="offline")
    answer.plan_query = AsyncMock(return_value='{"queries":["alias"]}')
    world.runtime.answer_generator = answer
    _, response = world.run_turn("只查笔记 GPU", tool="auto_retrieval")
    result = auto_data(response)
    (source,) = result["sources"]
    assert source["status"] == "completed" and source["matchCount"] == 0
    assert source["partialFailure"] and source["partialReason"] == "unavailable"
    assert "未找到匹配" in result["summary"] and "补充检索暂不可用" in result["summary"]


@pytest.mark.parametrize("cause", ["write", "authentication"])
def test_expansion_admission_failure_is_fatal_even_when_unsent(worlds, mode, monkeypatch, cause):
    from research_workbench.agent_runtime import answer_llm

    world = worlds()
    sends = []

    def provider(request):
        sends.append(request)
        return stream_response("unauthorized")

    client = unified.install_model(world, provider)
    if cause == "write":

        def broken(*args):
            raise TimeoutError("private persistence detail")

        monkeypatch.setattr(answer_llm, "authorize_answer_send", broken)
    else:

        async def denied(*args, **kwargs):
            raise answer_llm.AnswerLLMError("auth_failed", delivery_state="not_sent")
            yield

        monkeypatch.setattr(client, "stream", denied)
    try:
        turn, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
        assert unified.terminal(response) == "failed" and not sends
        assert "private persistence detail" not in response.text
        states = world.rows("SELECT state FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],))
        assert [row["state"] for row in states] == ["not_started"]
    finally:
        world.client.portal.call(client.aclose)


def automatic(world, query, **kwargs):
    return unified.run_turn(
        world, query, tool="auto_retrieval", arguments=dict(query=query, automatic=True), **kwargs
    )


@pytest.fixture
def notes_policy(monkeypatch):
    async def classify(context, query):
        context.state.retrieval_excluded = (KB, PUBLIC)
        return answer_policy.AnswerPolicy(answer_policy.GROUNDED)

    monkeypatch.setattr(answer_policy, "classify", classify)


@pytest.mark.parametrize("prepare,persist,reads", [(16, 0, 1), (0, 16, 1), (2, 3, 2)])
def test_slow_tool_receipt_overlaps_expansion_and_reserves_answer(
    worlds, mode, monkeypatch, notes_policy, prepare, persist, reads
):
    world = worlds()
    seed_note(world)
    now = [100.0]
    reserved, times, phases, sent = [], [], [], []
    started, saved = asyncio.Event(), asyncio.Event()
    emit = engine.AgentRuntimeService.emit
    init = turn_loop.TurnLoop.__init__

    def clock():
        return now[0]

    def with_clock(self, *args, **kwargs):
        init(self, *args, clock=clock, **kwargs)

    async def delayed(self, state, event, payload, **kwargs):
        step = rr.current_read.get()
        if step and event == "tool.called":
            await asyncio.wait_for(started.wait(), 10)
            phases.append(step.phase)
            now[0] += prepare
        await emit(self, state, event, payload, **kwargs)
        if step and event == "tool.result":
            now[0] += persist
            reserved.append(state.turn_deadline - clock())
            saved.set()
        if event == "message.delta" and payload.get("text"):
            times.append(state.turn_deadline - clock())

    async def provider(request):
        if "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]:
            sent.append("expand")
            started.set()
            await asyncio.wait_for(saved.wait(), 10)
            return stream_response('{"queries":["GPU2"]}')
        sent.append("answer")
        return stream_response(unified.answer_payload(request))

    monkeypatch.setattr(rr, "monotonic", clock)
    monkeypatch.setattr(engine, "monotonic", clock)
    monkeypatch.setattr(execution, "monotonic", clock)
    monkeypatch.setattr(turn_loop.TurnLoop, "__init__", with_clock)
    monkeypatch.setattr(engine.AgentRuntimeService, "emit", delayed)
    client = unified.install_model(world, provider)
    try:
        turn, response = automatic(world, "只查笔记中的“GPU”")
        assert unified.terminal(response) == "completed", response.text
        assert sent == ["expand", "answer"]
        assert phases == ["original", "supplement"][:reads]
        assert reserved[-1] == 45 - reads * (prepare + persist) >= 15
        assert times[0] == 120 - reads * (prepare + persist)
        (item,) = auto_data(response)["sources"]
        assert item["status"] == "completed" and item["matchCount"] == 1
        assert item.get("partialReason") == ("skipped" if reads == 1 else None)
        assert "GPU note" in response.text
        assert [
            r["state"]
            for r in world.rows(
                "SELECT state FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],)
            )
        ] == ["completed", "completed"]
    finally:
        world.client.portal.call(client.aclose)


def test_unknown_expansion_is_not_replayed_and_late_receipt_allows_new_turn(
    worlds, mode, ordered_notice_io
):
    import httpx

    world = worlds()
    # The original query must miss. Otherwise finishing the note lookup
    # first can legitimately skip expansion and send the answer instead.
    seed_note(world, text="KV Cache saves memory")
    sent = []

    def provider(request):
        planning = "rewrite keywords" in json.loads(request.content)["messages"][0]["content"]
        sent.append("expand" if planning else "answer")
        if len(sent) == 1:
            assert planning
            return httpx.Response(503, json={"error": "unavailable"})
        return stream_response(
            '{"queries":["KV Cache"]}' if planning else unified.answer_payload(request)
        )

    client = unified.install_model(world, provider)
    try:
        turn, response = unified.run_turn(world, "笔记 GPU", tool="auto_retrieval")
        tid = turn["turnId"]
        assert unified.terminal(response) == "failed"
        assert unified.UNKNOWN_MESSAGE in response.text and "手动重试" in response.text
        assert (
            world.request("GET", f"/api/agent/turns/{tid}").json()["settlementState"] == "pending"
        )
        (call,) = world.rows("SELECT * FROM wb_agent_calls WHERE turn_id=?", (tid,))
        assert call["state"] == "sent_unknown"
        world.request("GET", turn["eventsUrl"])
        assert sent == ["expand"]
        for _ in range(2):
            result = world.ledger.reconcile_call_usage(
                call["call_id"], input_tokens=30, output_tokens=20, cost_nusd=100000
            )
            assert result["settlement_state"] == "settled"
        assert world.ledger.turn(tid)["actual_cost_nusd"] == 100000
        assert (
            world.request("GET", f"/api/agent/turns/{tid}").json()["settlementState"] == "settled"
        )
        assert unified.terminal(world.request("GET", turn["eventsUrl"])) == "failed"
        assert sent == ["expand"]
        retry, answer = unified.run_turn(world, "笔记 GPU", tool="auto_retrieval")
        assert retry["turnId"] != tid and unified.terminal(answer) == "completed", answer.text
        assert sent[-1] == "answer" and sent.count("answer") == 1
        assert "citation.attached" in answer.text
    finally:
        world.client.portal.call(client.aclose)


def test_cancel_during_sent_expansion_drains_without_retry(worlds, mode):
    world = worlds()
    started, drained = asyncio.Event(), asyncio.Event()
    sends = []

    async def provider(request):
        sends.append("rewrite keywords" in json.loads(request.content)["messages"][0]["content"])
        started.set()
        try:
            await asyncio.Event().wait()
        finally:
            drained.set()

    client = unified.install_model(world, provider)
    turn = world.reserve("GPU", tool="auto_retrieval")

    async def scenario():
        async with matrix.Browser(world, turn) as stream:
            await asyncio.wait_for(started.wait(), 10)
            assert await world.runtime.cancel_turn(turn["turnId"])
            await asyncio.wait_for(drained.wait(), 10)
            return matrix.frames(await stream.finish())[-1]["payload"]

    try:
        result = world.client.portal.call(scenario)
        assert result == dict(status="cancelled", settlementState="pending")
        saved = assert_terminal_history(world, turn, result)
        assert "sources" not in saved and "summary" not in saved
        assert sends == [True]
        (call,) = world.rows("SELECT * FROM wb_agent_calls WHERE turn_id=?", (turn["turnId"],))
        assert call["state"] == "sent_unknown"
    finally:
        world.client.portal.call(client.aclose)


@pytest.mark.parametrize("kind", [answer_policy.GROUNDED, answer_policy.HYBRID])
@pytest.mark.parametrize("failed", [False, True])
def test_all_original_readers_finish_before_expansion_returns(
    worlds, mode, monkeypatch, kind, failed
):
    world = worlds()
    world.seed_evidence("GPU match")
    seed_note(world, text="alias B")
    world.runtime.public_source_resolver = None
    world.runtime.public_daily_provider = lambda q: [
        dict(text="GPU public", url="https://example.test/source")
    ]
    complete = asyncio.Event()
    calls = []
    original = skills.SkillRuntime.call

    async def observe(self, state, name, arguments):
        output = await original(self, state, name, arguments)
        if name != "auto_retrieval":
            calls.append((name, arguments["query"]))
            if len(calls) == 3:
                complete.set()
        return output

    async def expand(**kwargs):
        await asyncio.wait_for(complete.wait(), 10)
        assert sorted(calls) == sorted((name, "GPU") for name in (KB, PUBLIC, NOTES))
        return "invalid" if failed else '{"queries":["alias"]}'

    monkeypatch.setattr(
        answer_policy, "classify", AsyncMock(return_value=answer_policy.AnswerPolicy(kind))
    )
    monkeypatch.setattr(
        rr, "plan_retrieval", Mock(side_effect=AssertionError("second intent parser"))
    )
    monkeypatch.setattr(skills.SkillRuntime, "call", observe)
    answer = Mock(return_value="offline")
    answer.plan_query = AsyncMock(side_effect=expand)
    world.runtime.answer_generator = answer
    _, response = automatic(world, "核对论文“GPU”与 PR #19 的结果")
    assert unified.terminal(response) == "completed", response.text
    answer.plan_query.assert_awaited_once()
    assert answer.call_count == 1
    data = auto_data(response)
    assert data["modelPlanningFailed"] == failed
    assert [s["tool"] for s in data["sources"]] == [KB, PUBLIC, NOTES]
    assert "GPU match" in response.text and "GPU public" in response.text
    if failed:
        assert len(calls) == 3 and "扩词未完成" in data["summary"]
    else:
        assert (NOTES, "alias") in calls and "alias B" in response.text


@pytest.mark.parametrize("case", ["general", "priority", "wording", "denied"])
def test_ordinary_scope_bounds_all_search_phases(worlds, mode, monkeypatch, case):
    """Supply resolved restrictions, never infer a scope from the question."""
    world = worlds()
    query = "“GPU”降幅是多少，预热了几轮？"
    references = []
    if case == "general":
        query = "按 100 和 80 两个数计算降幅"
    elif case == "denied":
        seed_note(world, key="B", text="GPU result B")
    else:
        note = world.kb.upsert_highlight_note(
            matrix.OWNER,
            source_app="offline",
            external_note_id="A",
            source_id=world.seed_evidence("input"),
            version=1,
            note_markdown="selected A",
        )
        references.append(dict(id=note["note_id"], kind="note", label="A", noteId=note["note_id"]))
        seed_note(world, key="B", text="GPU result B 降幅 20%，预热 5 轮")
        if case == "wording":
            query = "只看 A。" + query

    async def classify(context, question):
        assert question == query
        if case == "denied":
            context.state.retrieval_excluded = (NOTES, KB)
        return answer_policy.AnswerPolicy(
            answer_policy.GENERAL if case == "general" else answer_policy.GROUNDED
        )

    monkeypatch.setattr(answer_policy, "classify", classify)
    answer = Mock(return_value="offline")
    answer.plan_query = AsyncMock(return_value='{"queries":["alias"]}')
    world.runtime.answer_generator = answer
    _, response = automatic(world, query, references=references)
    assert unified.terminal(response) == "completed", response.text
    assert answer.call_count == 1
    if case == "general":
        answer.plan_query.assert_not_awaited()
        assert "tool.called" not in response.text and "retrieving" not in response.text
        return
    sources = auto_data(response)["sources"]
    assert answer.call_args.kwargs["query"] == query
    if case in {"priority", "wording"}:
        assert [s["tool"] for s in sources] == [KB, PUBLIC, NOTES]
        assert "GPU result B" in str(sources[2]["data"])
    else:
        assert [s["tool"] for s in sources] == [PUBLIC]
    assert ("GPU result B" in response.text) == (case in {"priority", "wording"})


def test_exact_selection_does_not_reopen_whole_section(worlds, mode, monkeypatch):
    from test_agent_private_selection import selected

    world, chip = selected(worlds)
    seed_note(world, key="B", text="GPU result B 预热 5 轮")
    answer = Mock(return_value="offline")
    answer.plan_query = AsyncMock(return_value='{"queries":["可信内容"]}')
    world.runtime.answer_generator = answer
    monkeypatch.setattr(
        answer_policy,
        "classify",
        AsyncMock(return_value=answer_policy.AnswerPolicy(answer_policy.HYBRID)),
    )
    _, response = automatic(world, "“GPU”降幅是多少，预热几轮？", references=[chip])
    assert unified.terminal(response) == "completed", response.text
    data = answer.call_args.kwargs["evidence"].data
    assert data["selectedContent"]["items"][0]["excerpt"] == "😀"
    assert "前😀后" not in str(data) and "前😀后" not in response.text
    assert "GPU result B" in str(data)
    assert [s["tool"] for s in data["sources"]] == [KB, PUBLIC, NOTES]


def test_ordinary_expansion_keeps_last_paid_send_for_answer(worlds, mode, notes_policy):
    world = worlds()
    seed_note(world)
    world.runtime.turn_loop_policy = LoopPolicy(max_paid_sends=1)
    calls = []

    def provider(request):
        calls.append("rewrite keywords" in json.loads(request.content)["messages"][0]["content"])
        # Synthetic new-protocol answer. Independent tool fixtures keep JSON.
        data = json.loads(json.loads(request.content)["messages"][-1]["content"])
        source = data["sourceCatalog"][0]["sourceId"]
        return stream_response("综合结论。{{cite:" + source + "}}")

    client = unified.install_model(world, provider)
    try:
        _, response = automatic(world, "笔记“GPU”")
        assert unified.terminal(response) == "completed", response.text
        assert calls == [False] and "citation.attached" in response.text
    finally:
        world.client.portal.call(client.aclose)


def test_unrelated_prepared_call_blocks_expansion_until_proven_unsent(worlds, mode, monkeypatch):
    world = worlds()
    calls = []
    original = rr.routing_inputs

    def prepare(context):
        intent = context.runtime.service.ledger.prepare_call(
            context.turn_id, 77, site_tokens=1, site_cost_nusd=1
        )
        calls.append(intent["call_id"])
        return original(context)

    monkeypatch.setattr(rr, "routing_inputs", prepare)
    answer = Mock(return_value="must not answer")
    answer.plan_query = AsyncMock(return_value='{"queries":["alias"]}')
    world.runtime.answer_generator = answer
    turn, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert unified.terminal(response) == "failed"
    answer.plan_query.assert_not_awaited()
    answer.assert_not_called()
    (identity,) = calls
    assert world.ledger.get_call(identity)["state"] == "not_started"
    assert unified.UNKNOWN_MESSAGE not in response.text
    assert world.ledger.turn(turn["turnId"])["actual_cost_nusd"] == 0
    assert unified.events(response)[-1]["payload"]["settlementState"] == "settled"


def assert_terminal_history(world, turn, live):
    path = f"/api/agent/turns/{turn['turnId']}"
    status = world.request("GET", path).json()
    assert (status["state"], status["settlementState"]) == (live["status"], live["settlementState"])
    response = world.request("GET", path + "/sources")
    assert response.status_code == 200
    return response.json()


@pytest.mark.parametrize("status", ["completed", "timeout", "unavailable", "skipped"])
def test_public_provider_coverage_matches_history(worlds, mode, status):
    world = worlds()
    world.session = world.new_session(studyId=None)
    seed_note(world)
    world.runtime.public_source_resolver = None
    world.runtime.public_daily_provider = lambda q: {
        "results": [],
        "coverage": {"status": "ready"}
        if status == "completed"
        else {"status": status, "message": "PRIVATE_PROVIDER_DETAILS"},
    }
    turn, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert unified.terminal(response) == "completed"
    result = auto_data(response)
    _, public, notes = result["sources"]
    assert public["status"] == status
    if status == "completed":
        assert public["matchCount"] == 0
    else:
        assert "data" not in public and "matchCount" not in public
    assert notes["status"] == "completed" and notes["matchCount"] > 0
    saved = assert_terminal_history(world, turn, unified.events(response)[-1]["payload"])
    assert saved["summary"] == result["summary"]
    expected = []
    for source in result["sources"]:
        state = {k: v for k, v in source.items() if k != "data"}
        if source.get("data", {}).get("truncated"):
            state["truncated"] = True
        expected.append(state)
    assert saved["sources"] == expected
    assert "PRIVATE_PROVIDER_DETAILS" not in response.text + str(saved)


def test_report_revocation_terminates_round_and_hides_receipt(worlds, mode, monkeypatch):
    world = worlds()
    world.seed_evidence("GPU REVOKED_ORIGINAL")
    original = skills.SkillRuntime.call
    revoked = []

    async def revoke(self, state, name, arguments):
        output = await original(self, state, name, arguments)
        if name == KB and not revoked:
            assert output.source_refs
            world.control.upsert_project_settings(
                matrix.OWNER, world.study["id"], use_reports=False
            )
            revoked.append(True)
        return output

    monkeypatch.setattr(skills.SkillRuntime, "call", revoke)
    turn, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert revoked
    assert not any(
        e["payload"].get("result", {}).get("mode") == "auto_retrieval"
        for e in unified.events(response)
    )

    # Revocation closes SSE immediately. The last frame may still be a child
    # tool, so compare the producer's actual terminal event after it drains.
    async def join():
        await asyncio.wait_for(asyncio.shield(world.runtime.states[turn["turnId"]].task), 10)

    world.client.portal.call(join)
    terminal = world.runtime.journal.page(matrix.OWNER, turn["turnId"], 0)[-1]
    assert terminal["event_type"] == "turn.completed"
    payload = json.loads(terminal["payload_json"])
    assert payload["status"] in ("failed", "cancelled")
    saved = assert_terminal_history(world, turn, payload)
    assert not saved["hits"] and "REVOKED_ORIGINAL" not in str(saved)
    assert "sources" not in saved and "summary" not in saved
    assert not world.rows("SELECT * FROM wb_agent_calls")


@pytest.mark.parametrize("delay", [4, 11])
def test_executor_queue_uses_round_deadline_not_source_read_budget(monkeypatch, delay):
    now = [100.0]
    monkeypatch.setattr(rr, "monotonic", lambda: now[0])
    lane = rr.Lane(dict(tool=PUBLIC), 2)
    called = []

    def scan():
        called.append(True)
        now[0] += 1
        return "page"

    async def reader(context):
        return await rr.read_source(skills._joined_read, scan)

    async def run():
        loop = asyncio.get_running_loop()
        submit = loop.run_in_executor

        def delayed(executor, callback, *args):
            now[0] += delay
            return submit(executor, callback, *args)

        monkeypatch.setattr(loop, "run_in_executor", delayed)
        ctx = SimpleNamespace(
            runtime=SimpleNamespace(
                public_daily_search=reader, kb_decision_search=None, note_lookup=None
            )
        )
        step = rr.Step(lane, "original", 110.0, False)
        token = rr.current_read.set(step)
        try:
            if delay < 10:
                assert await step.run(reader, ctx, {}) == "page"
                assert step.read_ms == 1000 and step.prepare_ms == delay * 1000
                assert lane.remaining == 1
            else:
                with pytest.raises(rr.ReadFailure) as error:
                    await step.run(reader, ctx, {})
                assert error.value.status == "skipped"
                assert not called and not step.started and lane.remaining == 2
        finally:
            rr.current_read.reset(token)

    asyncio.run(run())


def test_unknown_provider_coverage_cannot_authorize_synthesis(worlds, mode):
    world = worlds()
    world.runtime.public_source_resolver = None
    world.runtime.public_daily_provider = lambda q: {
        "results": [],
        "coverage": {"status": "integrity_failed"},
    }
    calls = []
    world.runtime.answer_generator = lambda **kwargs: calls.append("answer")
    _, response = unified.run_turn(world, "GPU", tool="auto_retrieval")
    assert unified.terminal(response) == "failed"
    assert not calls and not world.rows("SELECT * FROM wb_agent_calls")


@pytest.mark.parametrize("cancel_in_queue", [False, True])
def test_real_executor_stops_admission_and_joins_before_release(cancel_in_queue):
    from concurrent.futures import ThreadPoolExecutor

    async def run():
        loop = asyncio.get_running_loop()
        pool = ThreadPoolExecutor(max_workers=1)
        loop.set_default_executor(pool)
        release = threading.Event()
        stop = threading.Event()
        started = asyncio.Event()
        counts = []
        if cancel_in_queue:
            blocker = loop.run_in_executor(pool, release.wait, 10)

        def scan(*, cancelled):
            counts.append("start")
            loop.call_soon_threadsafe(started.set)
            try:
                assert cancelled.wait(10)
                assert release.wait(10)
                return "late page"
            finally:
                counts.append("exit")

        async def reader(context):
            return await rr.read_source(skills._joined_read, scan, cancelled=stop)

        ctx = SimpleNamespace(
            runtime=SimpleNamespace(
                public_daily_search=reader, kb_decision_search=None, note_lookup=None
            )
        )
        step = rr.Step(rr.Lane(dict(tool=PUBLIC), 0.02), "original", rr.monotonic() + 10, False)
        token = rr.current_read.set(step)
        task = asyncio.create_task(step.run(reader, ctx, {}))
        try:
            async with asyncio.timeout(5):
                if cancel_in_queue:
                    while step.waiting_since is None:
                        await asyncio.sleep(0)
                    await asyncio.sleep(0)
                    task.cancel()
                else:
                    await started.wait()
                while not stop.is_set():
                    await asyncio.sleep(0.001)
                assert not task.done()
                await asyncio.sleep(0.01)
                release.set()
                if cancel_in_queue:
                    await blocker
                    with pytest.raises(asyncio.CancelledError):
                        await task
                    assert not counts and step.read_ms == 0
                else:
                    with pytest.raises(rr.ReadFailure) as exc:
                        await task
                    assert exc.value.status == "timeout"
                    assert counts == ["start", "exit"] and step.read_ms > 0
                assert step.queue_ms > 0 and step.drain_ms > 0
                assert (await loop.run_in_executor(pool, lambda: "available")) == "available"
        finally:
            release.set()
            rr.current_read.reset(token)

    asyncio.run(run())
