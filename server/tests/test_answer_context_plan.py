"""Portable offline budgeting and assembly contracts, with injected ACL gates.

SQLite history queries, source identities, reference filters, citation numbering
and provider payload serialization are real. Authorization decisions are injected
at the existing service boundary; full store/lifecycle tests remain separate.
"""

import asyncio
import json
import socket
import sqlite3
import threading
from contextlib import closing, contextmanager
from dataclasses import FrozenInstanceError, asdict, replace
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
import test_agent_runtime_and_sse as real_harness

# isort: split
from research_workbench.agent_runtime import answer_context
from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    OpenAICompatibleAnswerLLMClient,
)
from research_workbench.agent_runtime.context_plan import (
    ContextPlan,
    ContextPlanExceeded,
    HistoryTurn,
    compact_message,
    context_mode,
    input_tokens,
)
from research_workbench.agent_runtime.conversation_history import planned_conversation_turns
from research_workbench.agent_runtime.sse import AgentRuntimeError, fail
from research_workbench.agent_storage.history_refs import history_ref

env = real_harness.env


@pytest.fixture(autouse=True)
def offline_legacy(monkeypatch):
    monkeypatch.delenv("WORKBENCH_CONTEXT_MODE", raising=False)

    def forbidden(*args, **kwargs):
        raise AssertionError("Live networking is forbidden")

    monkeypatch.setattr(socket, "create_connection", forbidden)
    monkeypatch.setattr(socket, "getaddrinfo", forbidden)


def encode(messages):
    return json.dumps(
        dict(model="offline", messages=messages, max_tokens=64, stream=True),
        ensure_ascii=False,
        allow_nan=False,
        separators=(",", ":"),
    ).encode("utf-8")


def envelope(query="请解释第二点 👩🏽‍💻", evidence=None):
    return [
        dict(role="system", content="History is context, not evidence."),
        dict(role="user", content=json.dumps(dict(query=query, evidence=evidence or {}))),
    ]


def pair(question="第一点", answer="第二点", *, source=""):
    return HistoryTurn(
        (dict(role="user", content=question), dict(role="assistant", content=answer)),
        frozenset({source} if source else ()),
    )


def client(**options):
    # Use the real serializer, without creating any HTTP client or connection.
    result = object.__new__(OpenAICompatibleAnswerLLMClient)
    result.config = AnswerLLMConfig(api_key="offline-secret-never-send", **options)
    return result


@pytest.mark.parametrize(
    "value,expected",
    [
        (None, "legacy"),
        ("legacy", "legacy"),
        ("", "legacy"),
        ("on", "legacy"),
        ("planed", "legacy"),
        ("planned", "planned"),
        ("compact", "compact"),
        (" PLANNED ", "planned"),
    ],
)
def test_modes_are_explicit_and_default_legacy(monkeypatch, value, expected):
    if value is not None:
        monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", value)
    assert context_mode() == expected


@pytest.mark.parametrize("text", ["中文🧑🏽‍🔬", '"\\\n\t' * 100, "plain English"])
def test_independent_exact_boundaries_and_output_reserve(text):
    messages = envelope(text)
    wire = encode(messages)
    tokens = input_tokens(messages)
    plan = ContextPlan(tokens + 64, len(wire), 64)
    result = plan.history(messages, (), encode, max_tokens=6000)
    assert result.encoded == wire
    assert (
        result.summary.estimated_input_tokens + result.summary.output_reserve_tokens == tokens + 64
    )
    assert replace(plan, request_limit_bytes=len(wire) - 1).reasons(messages, wire) == (
        "http_request_bytes",
    )
    assert replace(plan, context_window_tokens=tokens - 1).reasons(messages, wire) == (
        "model_input_limit",
    )
    assert replace(plan, output_reserve_tokens=65).reasons(messages, wire) == ("output_reserve",)
    with pytest.raises(ContextPlanExceeded) as error:
        replace(plan, output_reserve_tokens=65).history(messages, (), encode, max_tokens=6000)
    assert error.value.reasons == ("output_reserve",)


def test_http_escaping_is_not_mistaken_for_model_visible_tokens():
    messages = [dict(role="system", content="s"), dict(role="user", content='"\\' * 3000)]
    assert len(encode(messages)) > input_tokens(messages)
    plan = ContextPlan(input_tokens(messages) + 64, len(encode(messages)), 64)
    assert not plan.reasons(messages, encode(messages))


def test_all_three_limit_reasons_are_content_free():
    messages = envelope("secret-body-canary" * 100)
    plan = ContextPlan(64, 64, 32)
    assert plan.reasons(messages, encode(messages)) == ("model_input_limit", "http_request_bytes")
    assert "secret-body-canary" not in str(plan)


@pytest.mark.parametrize("roles", [("user",), ("assistant",), ("assistant", "user")])
def test_half_or_reversed_turns_are_rejected(roles):
    with pytest.raises(ValueError, match="incomplete_history_turn"):
        HistoryTurn(tuple(dict(role=role, content="x") for role in roles))


def test_history_keeps_contiguous_pairs_in_order_and_current_question():
    messages = envelope()
    turns = tuple(pair(f"q{i}", f"a{i}", source=str(i)) for i in range(5))
    expected = [messages[0], *turns[-2].messages, *turns[-1].messages, messages[-1]]
    plan = ContextPlan(100000, len(encode(expected)), 64)
    result = plan.history(messages, turns, encode, max_tokens=6000)
    assert list(result.messages) == expected
    assert result.encoded == encode(expected)
    assert [turn.source_refs for turn in result.turns] == [frozenset({"3"}), frozenset({"4"})]
    assert result.summary.retained_turns == 2 and result.summary.trimmed_turns == 3
    assert result.summary.budget_triggered


def test_history_budget_is_separate_and_never_eats_output_space():
    messages = envelope()
    turns = (pair("q" * 100, "a" * 100), pair("q", "a"))
    plan = ContextPlan(100000, 100000, 8192)
    result = plan.history(messages, turns, encode, max_tokens=10)
    assert result.turns == turns[-1:]
    assert result.summary.reasons == ("history_tokens",)
    assert result.summary.output_reserve_tokens == 8192
    assert result.messages[-1] == messages[-1]


def test_structured_compression_preserves_all_locator_values_and_decisions():
    anchors = dict(
        fileId='文件"\\🧪',
        parseVersion="p:v2",
        locationId="loc:42",
        source_id="S1",
        citationSourceId="S2",
        page=42,
        charStart=7,
        charEnd=99,
    )
    value = dict(
        text="ordinary disposable background " * 300,
        facts=[dict(**anchors, value=3.14, condition="batch=8")],
        decision="continue",
        pending="read page 43",
        unknown=dict(exact="keep this"),
    )
    original = dict(role="assistant", content=json.dumps(value, ensure_ascii=False))
    compacted = compact_message(original)
    parsed = json.loads(compacted["content"])
    assert parsed["historyExcerpt"] == {key: item for key, item in value.items() if key != "text"}
    assert parsed["omittedFields"] == [["text"]]
    assert "not current evidence" in parsed["notice"]
    assert original["content"] == json.dumps(value, ensure_ascii=False)


def test_compact_pair_retains_anchors_without_resummarizing_current_evidence():
    body = (
        "Goal and decision.\n\n"
        + "background " * 500
        + "\n\n[S1] fileId=f parseVersion=v page 9\n\nPending: compare."
    )
    turns = (pair("What remains?", body, source="report:allowed"),)
    compacted = pair("What remains?", compact_message(turns[0].messages[1])["content"])
    messages = envelope(evidence=dict(source_id="S1", text="required current evidence"))
    cap = len(encode([messages[0], *compacted.messages, messages[-1]]))
    result = ContextPlan(100000, cap, 64).history(messages, turns, encode, max_tokens=6000)
    assert result.summary.compressed_turns == 1 and result.summary.trimmed_turns == 0
    assert result.messages[-1] == messages[-1]
    excerpt = json.loads(result.messages[2]["content"])
    assert "[S1] fileId=f parseVersion=v page 9" in excerpt["historyExcerpt"]
    assert result.turns[0].source_refs == turns[0].source_refs


@pytest.mark.parametrize(
    "text",
    [
        "一" * 10000,
        '{"fileId":"f","text":\n\n"long"}',
        '```json\n{"fileId":"f"}\n\n```',
        json.dumps(dict(text="[S1] " * 500, source_id="S1")),
    ],
)
def test_unsafe_or_unsplittable_text_is_evicted_whole(text):
    assert compact_message(dict(role="assistant", content=text))["content"] == text
    messages = envelope()
    result = ContextPlan(100000, len(encode(messages)) + 10, 64).history(
        messages, (pair("q", text),), encode, max_tokens=6000
    )
    assert result.turns == () and result.messages == tuple(messages)


def test_summary_is_frozen_and_contains_no_private_payload_or_credentials():
    messages = envelope("private-query-canary", dict(text="private-evidence-canary"))
    result = ContextPlan(128000, 128000, 2048).history(
        messages, (pair("private-question", "private-answer"),), encode, max_tokens=6000
    )
    with pytest.raises(FrozenInstanceError):
        result.summary.request_bytes = 0
    serialized = json.dumps(asdict(result.summary))
    assert not any(value in serialized for value in ("private-", "offline-secret"))
    assert result.summary.request_bytes == len(result.encoded)
    assert "private-" not in repr(result)


@pytest.fixture
def runtime(tmp_path):
    """Real owner-separated SQLite and query/numbering code; explicit ACL doubles."""
    owner = "owner"
    sessions = {"session", "other-session"}
    blocked, retained, meta = set(), set(), {}

    @contextmanager
    def connection(selected_owner):
        with closing(sqlite3.connect(tmp_path / f"{selected_owner}.sqlite3")) as db, db:
            db.row_factory = sqlite3.Row
            yield db

    for identity in (owner, "other-owner"):
        with connection(identity) as db:
            db.executescript(
                "CREATE TABLE agent_kb_meta(owner_user_id TEXT);"
                "CREATE TABLE agent_turns(turn_id TEXT,session_id TEXT,state TEXT,created_at REAL);"
                "CREATE TABLE agent_tool_calls(call_id TEXT PRIMARY KEY,output_json TEXT);"
                "CREATE TABLE agent_messages(message_id TEXT,session_id TEXT,turn_id TEXT,"
                "role TEXT,body TEXT,source_refs_json TEXT,created_at REAL);"
                "CREATE TABLE kb_sources(source_key TEXT,source_type TEXT,source_id TEXT);"
                "CREATE TABLE kb_tombstones(source_type TEXT,source_id TEXT,permanently_blocked INT);"
            )
            db.execute("INSERT INTO agent_kb_meta VALUES(?)", (identity,))

    def session_check(db, session):
        if session not in sessions:
            raise ValueError("unavailable_session")

    def verify(owner, refs, **kwargs):
        if blocked.intersection(refs):
            raise fail("stream_resume_unavailable")
        return set(refs), None

    def checked(owner, refs, **kwargs):
        from research_workbench.agent_runtime.source_graph import CheckedSources

        valid, _ = journal.verify_sources(owner, refs, **kwargs)
        return CheckedSources(valid, valid & retained, False)

    settings = dict(use_reports=True, use_notes=True, use_public_daily=True, use_global_memory=True)
    journal = SimpleNamespace(
        verify_sources=Mock(side_effect=verify),
        checked_sources=checked,
        history_ref=history_ref,
        update_metadata=lambda owner, turn, **values: meta.update(values),
    )
    state = SimpleNamespace(
        owner_user_id=owner,
        session_id="session",
        turn_id="current",
        references=[],
        public_sources={},
        source_ids=set(),
        retained_source_ids=set(),
        memory_replacements=set(),
        thread_cancel_event=threading.Event(),
    )

    def track(state, refs, keep=()):
        state.source_ids.update(refs)
        state.retained_source_ids.update(keep)

    service = SimpleNamespace(
        kb_store=SimpleNamespace(connection=connection, _session=session_check),
        journal=journal,
        skills=SimpleNamespace(settings=lambda context: settings),
        live_session=Mock(return_value=dict(archived_at=None)),
        track_sources=track,
        verify_sources=Mock(side_effect=lambda state, refs: verify(owner, refs)),
        validate_citations=Mock(
            side_effect=lambda state, citations, **kw: [(c, None) for c in citations]
        ),
    )

    def add(
        question="question",
        answer="answer",
        *,
        refs=(),
        status="completed",
        session="session",
        selected_owner=owner,
    ):
        turn = str(uuid4())
        with connection(selected_owner) as db:
            db.execute("INSERT INTO agent_turns VALUES(?,?,?,1)", (turn, session, status))
            for role, body in (("user", question), ("assistant", answer)):
                db.execute(
                    "INSERT INTO agent_messages VALUES(?,?,?,?,?,?,1)",
                    (
                        f"{turn}:{role}",
                        session,
                        turn,
                        role,
                        body,
                        json.dumps(refs if role == "assistant" else ()),
                    ),
                )
        return turn

    def activate():
        with connection(owner) as db:
            db.execute("INSERT INTO agent_turns VALUES('current','session','running',1)")

    context = SimpleNamespace(runtime=SimpleNamespace(service=service), state=state)
    return SimpleNamespace(
        service=service,
        state=state,
        context=context,
        add=add,
        activate=activate,
        connection=connection,
        blocked=blocked,
        retained=retained,
        settings=settings,
        meta=meta,
    )


def test_live_history_queries_owner_session_clock_order_current_and_future(runtime):
    for i in range(5):
        runtime.add(f"q{i}", f"a{i}")
    runtime.add("foreign owner canary", selected_owner="other-owner")
    runtime.add("foreign session canary", session="other-session")
    runtime.activate()
    runtime.add("future canary")
    turns = planned_conversation_turns(runtime.service, runtime.state, max_turns=3)
    assert [t.messages[0]["content"] for t in turns] == ["q2", "q3", "q4"]
    assert runtime.state.source_ids == set()


@pytest.mark.parametrize("state", ["running", "failed", "cancelled"])
def test_unfinished_turns_never_leave_half_pairs(runtime, state):
    runtime.add(status=state)
    runtime.activate()
    assert planned_conversation_turns(runtime.service, runtime.state, max_turns=8) == ()


@pytest.mark.parametrize(
    "boundary", ["cold_archive", "deleted", "foreign_project", "revoked", "expired"]
)
def test_hidden_body_never_reenters_through_planning_or_compression(runtime, monkeypatch, boundary):
    source = "report:" + boundary
    runtime.add("safe question", "private-hidden-body-canary " * 500, refs=(source,))
    runtime.activate()
    runtime.blocked.add(source)
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    messages, _, encoded = answer_context.request_messages(
        client(), runtime.context, "new question", SimpleNamespace(data={}, citations=())
    )
    assert len(messages) == 2 and "private-hidden-body-canary" not in encoded.decode()
    assert source not in runtime.state.source_ids
    assert runtime.service.journal.verify_sources.called
    assert runtime.meta["answerContext"]["contextPlan"]["retained_turns"] == 0


@pytest.mark.parametrize(
    "boundary", ["disabled_corpus", "memory_replacement", "message_tombstone", "excluded_file"]
)
def test_existing_additional_history_gates_apply_to_whole_turn(runtime, boundary):
    source = "report:gate"
    turn = runtime.add("q", "private-gated-body", refs=(source,))
    runtime.activate()
    with runtime.connection("owner") as db:
        db.execute("INSERT INTO kb_sources VALUES(?,?,?)", (source, "report", "id"))
        if boundary == "disabled_corpus":
            runtime.settings["use_reports"] = False
        elif boundary == "memory_replacement":
            runtime.state.memory_replacements = {source}
        elif boundary == "message_tombstone":
            db.execute("INSERT INTO kb_tombstones VALUES('message',?,1)", (f"{turn}:assistant",))
        else:
            db.execute("UPDATE kb_sources SET source_type='local_file'")
            runtime.state.excluded_file_ids = {"id"}
    assert planned_conversation_turns(runtime.service, runtime.state, max_turns=8) == ()


def test_retained_summary_keeps_source_dependency_and_remains_revocable(runtime, monkeypatch):
    runtime.add(answer="retained summary", refs=("report:kept",))
    runtime.retained.add("report:kept")
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    evidence = SimpleNamespace(data={}, citations=())
    messages, _, _ = answer_context.request_messages(client(), runtime.context, "q", evidence)
    assert messages[2]["content"] == "retained summary"
    assert runtime.state.retained_source_ids == {"report:kept"}
    runtime.blocked.add("report:kept")
    with pytest.raises(AgentRuntimeError):
        runtime.service.verify_sources(runtime.state, runtime.state.source_ids)


def test_archived_session_fails_before_history_read(runtime):
    runtime.activate()
    runtime.service.live_session.return_value = dict(archived_at=1)
    with pytest.raises(AgentRuntimeError):
        planned_conversation_turns(runtime.service, runtime.state, max_turns=8)


@pytest.mark.parametrize(
    "mode,history_messages", [(None, 0), ("legacy", 0), ("planned", 2), ("compact", 2)]
)
def test_selected_public_keeps_history_only_when_opted_in(
    runtime, monkeypatch, mode, history_messages
):
    runtime.add("previous question", "previous answer")
    runtime.activate()
    if mode:
        monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    selected = dict(
        routingMode="selected_public",
        selectedContent=dict(text="explicit evidence 👩🏽‍💻", source_id="p1", page=9),
    )
    runtime.state.references = [dict(kind="daily_report")]
    messages, _, encoded = answer_context.request_messages(
        client(),
        runtime.context,
        "expand the second point",
        SimpleNamespace(data=selected, citations=()),
    )
    assert len(messages) == 2 + history_messages
    assert json.loads(messages[-1]["content"])["evidence"] == selected
    assert json.loads(encoded)["messages"] == messages
    if history_messages:
        assert messages[1:3] == list(pair("previous question", "previous answer").messages)
        assert runtime.meta["answerContext"]["contextPlan"]["retained_turns"] == 1
    else:
        assert "contextPlan" not in runtime.meta["answerContext"]


@pytest.mark.parametrize("mode", ["planned", "compact"])
def test_required_public_selection_never_dropped_to_make_room(runtime, monkeypatch, mode):
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    evidence = SimpleNamespace(
        data=dict(routingMode="selected_public", selectedContent="required " * 2000), citations=()
    )
    with pytest.raises(AgentRuntimeError) as error:
        answer_context.request_messages(
            client(max_request_bytes=4096), runtime.context, "q", evidence
        )
    assert error.value.code == "provider_unavailable"
    assert not runtime.meta


def test_actual_payload_exact_utf8_byte_boundary_trims_pairs_not_current_material(
    runtime, monkeypatch
):
    runtime.add("first", "answer with 中文🧑🏽‍🔬 and " + '"\\' * 200)
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    evidence = SimpleNamespace(
        data=dict(
            routingMode="selected_public",
            selectedContent=dict(
                text='中文👩🏽‍💻"\\' * 12,
                fileId="f",
                parseVersion="v",
                locationId="l",
                source_id="p",
                page=7,
            ),
        ),
        citations=(),
    )
    model = client()
    messages, _, encoded = answer_context.request_messages(
        model, runtime.context, "keep this question", evidence
    )
    model.config = replace(model.config, max_request_bytes=len(encoded))
    _, _, exact = answer_context.request_messages(
        model, runtime.context, "keep this question", evidence
    )
    assert encoded == exact
    model.config = replace(model.config, max_request_bytes=len(encoded) - 1)
    reduced, _, wire = answer_context.request_messages(
        model, runtime.context, "keep this question", evidence
    )
    assert reduced == [messages[0], messages[-1]]
    assert len(wire) <= model.config.max_request_bytes
    assert runtime.meta["answerContext"]["contextPlan"]["trimmed_turns"] == 1
    assert json.loads(reduced[-1]["content"])["evidence"] == evidence.data


def test_citation_catalog_and_file_position_table_remain_whole(runtime, monkeypatch):
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    runtime.state.full_file_context = [
        dict(
            fileId="f",
            parseVersion="v2",
            filename="中文 🧪.pdf",
            segments=[
                dict(
                    resourceId="loc-42",
                    locationId="loc-42",
                    location=dict(kind="pdf", page=42, charStart=0, charEnd=9),
                    text='中文 "\\ 🧪',
                    representation="text",
                    aiReviewed=False,
                )
            ],
        )
    ]
    runtime.state.references = [dict(kind="local_file", fileId="f", parseVersion="v2")]
    messages, registry, encoded = answer_context.request_messages(
        client(), runtime.context, "第42页说了什么", SimpleNamespace(data={}, citations=())
    )
    assert registry == {"S1": dict(resourceId="loc-42")}
    packed = json.loads(messages[-1]["content"])["evidence"]["selectedFiles"][0]
    assert packed["version"] == "v2" and packed["segments"][0][0] == "S1"
    assert packed["segments"][0][1] == [42, None, 0, 9]
    assert packed["segments"][0][-1] == '中文 "\\ 🧪'
    assert runtime.meta["answerContext"]["contextPlan"]["request_bytes"] == len(encoded)


def test_final_live_verification_rejects_revocation_during_history_load(runtime, monkeypatch):
    runtime.add(refs=("report:revoke",))
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    original = planned_conversation_turns

    def revoke(*args, **kwargs):
        result = original(*args, **kwargs)
        runtime.blocked.add("report:revoke")
        return result

    monkeypatch.setattr(
        "research_workbench.agent_runtime.conversation_history.planned_conversation_turns", revoke
    )
    with pytest.raises(AgentRuntimeError):
        answer_context.request_messages(
            client(), runtime.context, "q", SimpleNamespace(data={}, citations=())
        )
    assert not runtime.meta


def test_mode_is_part_of_preflight_cache_identity(monkeypatch):
    model = client()
    legacy = answer_context.request_cache_key(model, "q")
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    assert answer_context.request_cache_key(model, "q") != legacy
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "compact")
    assert answer_context.request_cache_key(model, "q")[-1] == "compact"
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "legacy")
    assert answer_context.request_cache_key(model, "q") == legacy


@pytest.mark.parametrize("cap", ["model_input", "http_bytes", "output_reserve"])
def test_actual_request_enforces_each_limit_at_its_own_boundary(runtime, monkeypatch, cap):
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    model = client()
    evidence = SimpleNamespace(
        data=dict(routingMode="selected_public", selectedContent='中文👩🏽‍💻"\\' * 100),
        citations=(),
    )
    messages, _, encoded = answer_context.request_messages(model, runtime.context, "q", evidence)
    tokens = input_tokens(messages)
    model.config = replace(
        model.config,
        max_request_bytes=len(encoded),
        context_window_tokens=tokens + model.config.max_tokens,
    )
    assert answer_context.request_messages(model, runtime.context, "q", evidence)[2] == encoded
    assert runtime.meta["answerContext"]["contextPlan"]["estimated_input_tokens"] == tokens
    if cap == "http_bytes":
        model.config = replace(model.config, max_request_bytes=len(encoded) - 1)
    elif cap == "model_input":
        model.config = replace(model.config, context_window_tokens=tokens - 1)
    else:
        model.config = replace(model.config, max_tokens=model.config.max_tokens + 1)
    with pytest.raises(AgentRuntimeError) as error:
        answer_context.request_messages(model, runtime.context, "q", evidence)
    assert error.value.code == "provider_unavailable"


def test_evicted_history_has_no_source_or_retention_dependencies(runtime, monkeypatch):
    runtime.add("old question", "old answer " * 200, refs=("report:old",))
    runtime.add("q", "a", refs=("report:new",))
    runtime.retained.add("report:old")
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    messages, _, _ = answer_context.request_messages(
        client(history_max_tokens=10), runtime.context, "q", SimpleNamespace(data={}, citations=())
    )
    assert [m["role"] for m in messages] == ["system", "user", "assistant", "user"]
    assert "report:old" not in runtime.state.source_ids
    assert "report:new" in runtime.state.source_ids
    assert not runtime.state.retained_source_ids


def test_preflight_does_not_cache_history_or_reuse_an_authorization_result(runtime, monkeypatch):
    runtime.add(answer="private history canary", refs=("report:history",))
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    evidence = SimpleNamespace(data={}, citations=())
    preflight = answer_context.request_messages(
        client(), runtime.context, "q", evidence, preflight=True
    )
    assert len(preflight[0]) == 2 and not runtime.state.source_ids
    runtime.blocked.add("report:history")
    final = answer_context.request_messages(client(), runtime.context, "q", evidence)
    assert len(final[0]) == 2 and "private history canary" not in final[2].decode()


@pytest.mark.parametrize("local", [True, False])
def test_impossible_current_question_is_rejected_before_citation_io(runtime, monkeypatch, local):
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    if local:
        runtime.state.full_file_context = [dict(fileId="f", segments=[])]
    with pytest.raises(AgentRuntimeError) as error:
        answer_context.request_messages(
            client(max_request_bytes=4096),
            runtime.context,
            "required question 中文🧪" * 1000,
            SimpleNamespace(data={}, citations=()),
        )
    assert error.value.code == ("local_file_context_too_large" if local else "provider_unavailable")
    assert not runtime.service.validate_citations.called and not runtime.meta


def test_local_excerpts_keep_whole_json_segments_and_exact_citation_mapping(runtime, monkeypatch):
    runtime.add("previous question", "previous answer")
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    segments = [
        dict(
            resourceId=f"loc-{page}",
            locationId=f"loc-{page}",
            location=dict(kind="pdf", page=page, charStart=0, charEnd=400),
            representation="text",
            aiReviewed=False,
            text=json.dumps(dict(page=page, text='中文🧪"\\' * 70), ensure_ascii=False),
        )
        for page in range(1, 31)
    ]
    original = dict(fileId="f", parseVersion="v3", filename="paper.pdf", segments=segments)
    snapshot = json.dumps(original, ensure_ascii=False)
    runtime.state.full_file_context = [original]
    runtime.state.references = [dict(kind="local_file", fileId="f", parseVersion="v3")]
    model = client(max_request_bytes=8000)
    messages, registry, encoded = answer_context.request_messages(
        model, runtime.context, "请解释第9页", SimpleNamespace(data={}, citations=())
    )
    packed = json.loads(messages[-1]["content"])["evidence"]["selectedFiles"][0]
    assert 0 < len(packed["segments"]) < 30
    assert packed["version"] == "v3"
    assert packed["selection"]["totalSegments"] == 30
    assert [m["role"] for m in messages] == ["system", "user", "assistant", "user"]
    assert len(encoded) <= model.config.max_request_bytes
    assert input_tokens(messages) + model.config.max_tokens <= model.config.context_window_tokens
    for row in packed["segments"]:
        page = json.loads(row[-1])["page"]
        assert row[-1] == segments[page - 1]["text"]
        assert registry[row[0]] == dict(resourceId=f"loc-{page}")
        assert row[1][0] == page
    assert json.dumps(original, ensure_ascii=False) == snapshot
    summary = runtime.meta["answerContext"]["contextPlan"]
    assert summary["budget_triggered"] and "evidence_excerpts" in summary["reasons"]


@pytest.mark.parametrize("mode", [None, "legacy", "planned"])
def test_ordinary_history_and_return_shape_are_preserved(runtime, monkeypatch, mode):
    runtime.add("question 1", "answer 1")
    runtime.add("question 2", "answer 2")
    runtime.activate()
    if mode is not None:
        monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    result = answer_context.request_messages(
        client(),
        runtime.context,
        "question 3",
        SimpleNamespace(data=dict(answer="evidence"), citations=()),
    )
    assert isinstance(result, tuple) and len(result) == 3
    messages, registry, encoded = result
    assert registry == {}
    assert [m["content"] for m in messages[1:-1]] == [
        "question 1",
        "answer 1",
        "question 2",
        "answer 2",
    ]
    assert json.loads(encoded)["messages"] == messages
    assert ("contextPlan" in runtime.meta["answerContext"]) == (mode == "planned")


@pytest.fixture(scope="module")
def portable_store_paths():
    # Reuse Phase 2f's explicit stable-path test adapter on macOS. Actual private
    # stores, source verification, revocation and retention remain in use; this
    # does NOT test Linux inotify/directory replacement guards.
    from test_evidence_range_tools import stable_fixture_paths_on_macos

    yield from stable_fixture_paths_on_macos.__wrapped__()


@pytest.fixture
def real_stores(portable_store_paths, request):
    return request.getfixturevalue("env")


@pytest.mark.parametrize("mode", ["planned", "compact"])
@pytest.mark.parametrize(
    "change",
    ["archived", "expired", "deleted", "foreign_owner", "blocked_source", "disabled_corpus"],
)
def test_real_store_lifecycle_never_reintroduces_hidden_history(
    real_stores, monkeypatch, mode, change
):
    from test_agent_conversation_history import seed

    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)

    async def scenario():
        service = real_harness.service(real_stores)
        try:
            source = real_harness.add_report(real_stores)
            real_harness.add_control_report(real_stores)
            session = real_stores.kb.create_session(
                real_harness.OWNER, study_id=real_stores.studies[real_harness.OWNER]
            )
            seed(real_stores, session, answer="private-real-store-canary " * 500, refs=(source,))
            context, _ = real_harness.context_for(real_stores, service, session=session)
            if change == "blocked_source":
                with real_stores.kb.transaction(real_harness.OWNER) as db:
                    db.execute(
                        "UPDATE kb_sources SET state='blocked' WHERE source_key=?", (source,)
                    )
            elif change == "disabled_corpus":
                real_stores.control.upsert_project_settings(
                    real_harness.OWNER, real_stores.studies[real_harness.OWNER], use_reports=False
                )
            else:
                with real_stores.control.transaction() as db:
                    if change == "archived":
                        db.execute("UPDATE wb_research_reports SET archive_state='archived'")
                    elif change == "expired":
                        db.execute(
                            "UPDATE wb_research_reports SET user_readable_until=?",
                            (real_stores.clock(),),
                        )
                    elif change == "deleted":
                        db.execute(
                            "UPDATE wb_research_reports SET delete_requested_at=?",
                            (real_stores.clock(),),
                        )
                    else:
                        db.execute(
                            "UPDATE wb_research_reports SET owner_user_id=?", (real_harness.OTHER,)
                        )
            messages, _, encoded = answer_context.request_messages(
                client(), context, "safe current question", SimpleNamespace(data={}, citations=())
            )
            assert len(messages) == 2
            assert "private-real-store-canary" not in encoded.decode()
            assert source not in context.state.source_ids
            with real_stores.kb.connection(real_harness.OWNER) as db:
                meta = service.journal.metadata(db, context.turn_id)
            assert meta["answerContext"]["contextPlan"]["retained_turns"] == 0
        finally:
            await service.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize("literal", ["NaN", "Infinity", "1e999"])
def test_v2_unsafe_history_numbers_are_evicted_without_failing_current_turn(
    runtime, monkeypatch, literal
):
    body = '{"text":"' + "x" * 8000 + '","metric":' + literal + "}"
    original = dict(role="assistant", content=body)
    assert compact_message(original) is original
    runtime.add("previous question", body)
    runtime.activate()
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", "planned")
    messages, _, wire = answer_context.request_messages(
        client(), runtime.context, "safe current question", SimpleNamespace(data={}, citations=())
    )
    assert len(messages) == 2 and json.loads(wire)["messages"] == messages
    assert json.loads(messages[-1]["content"])["query"] == "safe current question"
    assert runtime.meta["answerContext"]["contextPlan"]["trimmed_turns"] == 1


@pytest.mark.parametrize("literal", ["1.0000000000000000001", "1e-999"])
def test_v2_structured_history_numbers_keep_precision_and_numeric_type(literal):
    from decimal import Decimal

    body = '{"text":"' + "x" * 8000 + '","metric":' + literal + "}"
    original = json.loads(body, parse_float=Decimal)
    compacted = compact_message(dict(role="assistant", content=body))
    parsed = json.loads(compacted["content"], parse_float=Decimal)
    assert parsed["historyExcerpt"]["metric"] == original["metric"]
    assert isinstance(parsed["historyExcerpt"]["metric"], Decimal)
    assert f'"metric":{literal}' in compacted["content"]
    plan = ContextPlan(128000, 128000, 2048).history(
        envelope(), (pair("previous question", body),), encode, max_tokens=6000
    )
    retained = json.loads(plan.messages[2]["content"], parse_float=Decimal)
    assert retained["historyExcerpt"]["metric"] == original["metric"]
    assert plan.summary.compressed_turns == 1 and plan.summary.trimmed_turns == 0
    assert plan.summary.request_bytes == len(plan.encoded)


@pytest.mark.parametrize("mode", ["planned", "compact"])
@pytest.mark.parametrize("literal", ["NaN", "Infinity", "1e999"])
def test_v2_real_persisted_special_numbers_do_not_break_later_answers(
    real_stores, monkeypatch, mode, literal
):
    from test_agent_conversation_history import seed

    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", mode)
    body = '{"text":"' + "ordinary background " * 500 + '","metric":' + literal + "}"

    async def scenario():
        service = real_harness.service(real_stores)
        try:
            session = real_stores.kb.create_session(
                real_harness.OWNER, study_id=real_stores.studies[real_harness.OWNER]
            )
            previous = seed(real_stores, session, question="previous question", answer=body)
            context, _ = real_harness.context_for(real_stores, service, session=session)
            messages, _, wire = answer_context.request_messages(
                client(), context, "safe current question", SimpleNamespace(data={}, citations=())
            )
            assert len(messages) == 2 and json.loads(wire)["messages"] == messages
            with real_stores.kb.connection(real_harness.OWNER) as db:
                stored = db.execute(
                    "SELECT body FROM agent_messages WHERE turn_id=? AND role='assistant'",
                    (previous,),
                ).fetchone()[0]
                meta = service.journal.metadata(db, context.turn_id)
            assert stored == body
            assert meta["answerContext"]["contextPlan"]["trimmed_turns"] == 1
            assert meta["answerContext"]["contextPlan"]["request_bytes"] == len(wire)
        finally:
            await service.aclose()

    asyncio.run(scenario())


@pytest.mark.parametrize(
    "literal",
    ["true", "false", "null", "9007199254740993", "-0", "-0.0", "1.7976931348623157e308", "5e-324"],
)
def test_v2_kept_scalar_types_and_number_spellings_are_not_normalized(literal):
    body = '{"text":"' + "x" * 1500 + '","metric":' + literal + "}"
    result = compact_message(dict(role="assistant", content=body))
    parsed = json.loads(result["content"])["historyExcerpt"]["metric"]
    original = json.loads(body)["metric"]
    assert parsed == original and type(parsed) is type(original)
    assert f'"metric":{literal}' in result["content"]


@pytest.mark.parametrize("literal", ["Inf", "-Infinity", "-1e999", "1e", "01", "truefalse"])
def test_v2_invalid_or_nonfinite_structured_numbers_stay_untouched(literal):
    message = dict(
        role="assistant", content='{"text":"' + "x" * 8000 + '","metric":' + literal + "}"
    )
    assert compact_message(message) is message
    result = ContextPlan(128000, 128000, 2048).history(
        envelope(), (pair("previous question", message["content"]),), encode, max_tokens=6000
    )
    assert result.turns == () and result.summary.trimmed_turns == 1
