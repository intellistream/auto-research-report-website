"""Website #388. Real application, ledger, SSE and request encoding, no network."""

import asyncio
import json
from types import SimpleNamespace
from unittest.mock import patch

import httpx
import pytest
import test_agent_private_selection as private
import test_agent_public_search as search
import test_agent_public_selection as selection
import test_answer_context_plan as plan_tests
import test_fulltext_paragraph_answers as full
import test_local_files as local
import test_phase2b_fault_matrix_e2e as matrix
from test_agent_model_retrieval import stream_response
from test_agent_runtime_and_sse import frames

from research_workbench.agent_runtime import answer_policy as policy
from research_workbench.agent_runtime import research_guidance as guide
from research_workbench.agent_runtime.answer_llm import (
    AnswerLLMConfig,
    OpenAICompatibleAnswerLLMClient,
    build_answer_generator,
)
from research_workbench.agent_runtime.answer_markdown import MARKDOWN_INSTRUCTION, NO_SOURCE_NOTICE
from research_workbench.retrieval.systemone_client import NoulResult, SystemOneUsage

templates, worlds = matrix.templates, matrix.worlds
runtime = plan_tests.runtime
sealed, publication = selection.sealed, search.publication
env, files, no_network = local.env, local.files, local.no_network
QUESTION = "如何把一个研究方向拆成可验证的问题？"
EXAMPLE = "示例：拆题先问现象和原因。假设缓存有效，变量为缓存开关，以关闭为基线，指标取延迟，稳定更慢即可否证。"
SCORES = dict(A=0.05, B=0.96, C=0.91, D=0.26, E=0.08)


def paragraphs(*items):
    """Synthetic new-protocol fixture; never an unchanged historical replay."""
    return "\n\n".join(
        text + "".join("{{cite:" + source + "}}" for source in ids) for text, ids in items
    )


@pytest.mark.parametrize(
    "a,b,kind,guidance",
    [
        (0.2, 0.5, policy.GENERAL, ("C", "D", "E")),
        (0.2001, 0.5, policy.HYBRID, ("C", "D", "E")),
        (0.01, 0.4999, policy.GROUNDED, ()),
    ],
)
def test_thresholds(a, b, kind, guidance):
    result = policy.from_scores(dict(A=a, B=b, C=0.5, D=0.5, E=1), must_ground=False)
    assert (result.kind, result.guidance) == (kind, guidance)


# Recorded once with the v2 questions, jev-1.14, no selection or history.
# Keep the observed extra retrieval in cases 4/5 and extra D in case 7.
# Query, A-E, input tokens (84 output tokens each), actual route, guidance.
RECORDED = [
    (
        "解释一下 arXiv:2401.12345 的实验结果",
        (0.94, 0.04, 0.06, 0.04, 0.53),
        1004,
        policy.GROUNDED,
        "",
    ),
    ("解释一下 A.pdf 的实验结果", (0.95, 0.05, 0.08, 0.04, 0.40), 992, policy.GROUNDED, ""),
    (
        "解释一下 FlashAttention-2 在 A100 上的峰值吞吐量",
        (0.97, 0.30, 0.04, 0.03, 0.34),
        1006,
        policy.GROUNDED,
        "",
    ),
    (
        "以 FlashAttention-2 在 A100 上运行为例，峰值吞吐量这个指标是什么意思？",
        (0.35, 0.97, 0.04, 0.03, 0.25),
        1017,
        policy.HYBRID,
        "",
    ),
    (
        "如何测量 FlashAttention-2 在 A100 上的峰值吞吐量？请设计实验。",
        (0.40, 0.99, 0.23, 0.98, 0.44),
        1013,
        policy.HYBRID,
        "D",
    ),
    (
        "假设某项吞吐量从每秒 100 个请求变为 125 个，提升了百分之几？",
        (0.03, 0.98, 0.02, 0.02, 0.20),
        1015,
        policy.GENERAL,
        "",
    ),
    (
        "如何把一个研究方向拆成可验证的问题？",
        (0.02, 0.99, 0.98, 0.66, 0.35),
        998,
        policy.GENERAL,
        "CD",
    ),
    (
        "解释一下 vLLM 在 H100 上的首个 token 延迟表现。",
        (0.97, 0.18, 0.09, 0.06, 0.39),
        1007,
        policy.GROUNDED,
        "",
    ),
    ("A.pdf 里是怎么测吞吐量的？", (0.97, 0.04, 0.03, 0.03, 0.20), 993, policy.GROUNDED, ""),
    (
        "FlashAttention-2 在 A100 上的峰值吞吐量是多少？再帮我设计一套复测方案。",
        (0.98, 0.99, 0.24, 0.98, 0.26),
        1018,
        policy.HYBRID,
        "D",
    ),
    (
        "解释一下 A.pdf 的实验结果，再建议一个消融实验。",
        (0.95, 0.98, 0.46, 0.97, 0.41),
        1003,
        policy.HYBRID,
        "D",
    ),
]


def general(*texts):
    return "\n\n".join(texts)


def test_selected_material_cannot_take_general_path():
    assert policy.from_scores(SCORES, must_ground=True) == policy.AnswerPolicy(
        policy.HYBRID, ("C",)
    )
    assert policy.from_scores(dict(SCORES, B=0), must_ground=True) == policy.AnswerPolicy(
        policy.GROUNDED
    )


@pytest.fixture(params=["legacy", "unified"])
def mode(monkeypatch, request):
    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", request.param)
    return request.param


class Offline:
    model = "jev-1.14"

    def __init__(self, world, **options):
        self.world = world
        self.calls = []
        self.scores = SCORES.copy()
        self.result = general(EXAMPLE)
        self.client = OpenAICompatibleAnswerLLMClient(
            AnswerLLMConfig(api_key="offline", **options),
            transport=httpx.MockTransport(self.answer),
        )
        world.runtime.answer_generator = build_answer_generator(self.client)
        world.runtime.systemone_client = self

    async def noul(self, state, questions, **kwargs):
        self.calls.append(
            ("classify" if questions == policy.QUESTIONS else "retrieve", (state, questions))
        )
        if isinstance(self.scores, Exception):
            raise self.scores
        return NoulResult(self.model, self.scores, SystemOneUsage(7, 0, 294))

    def answer(self, request):
        messages = json.loads(request.content)["messages"]
        if "rewrite keywords" in messages[0]["content"]:
            self.calls.append(("expand", messages))
            return stream_response('{"queries":["KV cache"]}')
        self.calls.append(("answer", messages))
        if callable(self.result):
            return self.result(json.loads(messages[-1]["content"]))
        return stream_response(self.result)

    def send(self, query=QUESTION, **body):
        opts = dict(tool="auto_retrieval", arguments=dict(query=query, automatic=True))
        self.turn = self.world.reserve(query, **(opts | body))
        self.response = self.world.request("GET", self.turn["eventsUrl"])
        self.events = frames(self.response.content)
        self.body = "".join(e["payload"].get("text", "") for e in self.events)
        with self.world.control.connection() as db:
            self.ledger = [
                tuple(row)
                for row in db.execute(
                    "SELECT model_id,state,cost_nusd FROM wb_agent_calls WHERE turn_id=? ORDER BY rowid",
                    (self.turn["turnId"],),
                )
            ]
        return self.events[-1]["payload"]["status"]

    @property
    def order(self):
        return [name for name, _ in self.calls]


@pytest.fixture
def offline(mode, worlds):
    client = Offline(worlds())
    try:
        yield client
    finally:
        asyncio.run(client.client.aclose())


@pytest.mark.parametrize("project", [True, False])
def test_original_question(offline, project, monkeypatch):
    site = offline
    session = site.world.session if project else site.world.new_session(studyId=None)
    from unittest.mock import AsyncMock

    tools = AsyncMock(side_effect=AssertionError("no retrieval"))
    monkeypatch.setattr(site.world.runtime.skills, "call", tools)
    assert site.send(session=session) == "completed", site.response.text
    assert site.order == ["classify", "answer"]
    tools.assert_not_awaited()
    state, questions = site.calls[0][1]
    assert questions == policy.QUESTIONS and tuple(questions) == tuple("ABCDE")
    assert json.loads(state.splitlines()[-1]) == dict(
        query=QUESTION, references=dict(selected=False, kinds=[]), context=[]
    )
    system, user = site.calls[1][1]
    assert json.loads(user["content"]) == dict(query=QUESTION, evidence={}, sourceCatalog=[])
    assert all(
        part in system["content"]
        for part in [guide.GENERAL, guide.COLLABORATION, guide.PROBLEM, MARKDOWN_INSTRUCTION]
    )
    assert site.body == EXAMPLE
    assert not any(
        s in site.response.text for s in ["citation.attached", "tool.called", "retrieving"]
    )
    assert site.ledger == [
        ("jev-1.14", "completed", 294),
        ("deepseek-v4.1-flash", "completed", 100000),
    ]
    assert site.response.text.count("event: usage.recorded") == 2
    site.world.request("GET", site.turn["eventsUrl"])
    assert site.order == ["classify", "answer"]


@pytest.mark.parametrize("bad", [None, "0.75", True, float("nan"), float("inf"), -0.001, 1.001])
def test_invalid_scores(bad):
    assert policy.from_scores(dict(SCORES, D=bad), must_ground=False) is None
    assert policy.from_scores(dict(SCORES, extra=0), must_ground=False) is None
    assert policy.from_scores({"A": 0, "B": 1}, must_ground=False) is None


@pytest.mark.parametrize(
    "query,keys",
    [
        ("什么是 KV Cache？", ""),
        ("如何设计消融实验？", "D"),
        ("想做推理优化，先补哪些基础知识？", "E"),
        ("帮我确定研究问题并设计验证实验", "CD"),
        ("头脑风暴：研究问题、实验和前置知识", "CDE"),
    ],
)
def test_guidance_at_boundary(offline, query, keys):
    site = offline
    site.scores = dict(A=0.2, B=0.5, **{k: 0.5 if k in keys else 0.4999 for k in "CDE"})
    site.result = general(EXAMPLE + guide.NOTICE, guide.NOTICE)
    assert site.send(query) == "completed", site.response.text
    assert site.order == ["classify", "answer"]
    system = site.calls[-1][1][0]["content"]
    assert system.count(guide.COLLABORATION) == int(bool(keys))
    assert "".join(k for k, v in guide.GUIDANCE.items() if v in system) == keys
    assert [system.index(guide.GUIDANCE[k]) for k in keys] == sorted(
        system.index(guide.GUIDANCE[k]) for k in keys
    )
    assert site.body == site.result  # Never strip or append model prose.


def public(site):
    site.world.runtime.public_source_resolver = None
    site.world.runtime.public_daily_provider = lambda query: [
        dict(text="同一基线下延迟 80 ms。", url="https://example.test/real")
    ]


@pytest.mark.parametrize("mixed", [False, True])
def test_grounding_gap(offline, mixed):
    site = offline
    site.world.runtime.public_source_resolver = None
    site.world.runtime.public_daily_provider = lambda query: []
    site.scores = dict(A=0.9, B=int(mixed), C=0, D=1, E=0)
    site.result = paragraphs(
        ("论文证实了 20%", ["S999"]),
        ("通用建议：固定模型做对照。", []),
        ("待验证假设：缓存有效。", []),
    )
    query = "这篇论文表 3 真的降了 20% 吗？" + ("我该怎么验证缓存效果？" if mixed else "")
    assert site.send(query) == "completed", site.response.text
    assert site.order == ["classify", "expand"] + (["answer"] if mixed else [])
    assert "尚无法核实" in site.body and "20%" not in site.body
    assert ("通用建议" in site.body and "待验证假设" in site.body) == mixed
    assert "citation.attached" not in site.response.text
    if mixed:
        assert guide.HYBRID in site.calls[-1][1][0]["content"]
        assert guide.DESIGN in site.calls[-1][1][0]["content"]


def check_saved_and_replayed(site, *, forbidden=()):
    order = site.order.copy()
    detail = site.world.request("GET", "/api/agent/sessions/" + site.turn["sessionId"]).json()
    message = next(
        m
        for m in detail["messages"]
        if m["role"] == "assistant" and m["turnId"] == site.turn["turnId"]
    )
    assert message["body"] == site.body == "\n\n".join(p["text"] for p in message["paragraphs"])
    replay = site.world.request("GET", site.turn["eventsUrl"])
    for response in (site.response, replay):
        assert response.status_code == 200
        assert "".join(e["payload"].get("text", "") for e in frames(response.content)) == site.body
        assert all(word not in response.text for word in forbidden)
        assert response.text.count("event: citation.attached") == len(message["citations"])
    assert site.order == order
    return message


@pytest.mark.parametrize("query,scores,tokens,route,keys", RECORDED)
def test_recorded_jev_routes(offline, query, scores, tokens, route, keys):
    from test_decision_rag_and_systemone import wire_response

    from research_workbench.retrieval.systemone_client import AsyncSystemOneDecisionClient

    site = offline
    site.world.runtime.public_source_resolver = None
    site.world.runtime.public_daily_provider = lambda query: []
    requests = []

    def reply(request):
        requests.append(json.loads(request.content))
        return wire_response(
            dict(
                model=site.model,
                answers={
                    k: dict(type="noul", noul=score)
                    for k, score in zip("ABCDE", scores, strict=True)
                },
                usage=dict(input_tokens=tokens, output_tokens=84),
            )
        )

    client = AsyncSystemOneDecisionClient("offline", transport=httpx.MockTransport(reply))
    site.world.runtime.systemone_client = client
    pure = query in [row[0] for row in RECORDED[3:7]]
    if pure:
        site.result = general("可独立解答的内容。")
    else:
        site.result = paragraphs(("HIDDEN_GAP", ["S999"]), ("通用建议：固定基线。", []))
    try:
        assert site.send(query, session=site.world.new_session(studyId=None)) == "completed", (
            site.response.text
        )
        assert len(requests) == 1
        req = requests[0]
        assert req["model"] == site.model
        assert req["questions"] == {
            k: dict(type="noul", instructions=v) for k, v in policy.QUESTIONS.items()
        }
        assert json.loads(req["state"].removeprefix(policy.BACKGROUND + "\n")) == dict(
            query=query, references=dict(selected=False, kinds=[]), context=[]
        )
        retrieve = route != policy.GENERAL
        generate = route != policy.GROUNDED
        assert site.order == (["expand"] if retrieve else []) + (["answer"] if generate else [])
        assert site.ledger == [(site.model, "completed", tokens * 42)] + [
            ("deepseek-v4.1-flash", "completed", 100000)
        ] * len(site.order)
        assert site.response.text.count("event: usage.recorded") == len(site.ledger)
        tools = {
            e["payload"]["tool"]
            for e in site.events
            if e["payload"].get("tool") and e["payload"].get("status") == "started"
        }
        assert tools == (
            {"auto_retrieval", "kb_decision_search", "public_daily_search", "note_lookup"}
            if retrieve
            else set()
        )
        if generate:
            system, user = site.calls[-1][1]
            text = system["content"]
            assert (
                guide.GENERAL
                if route == policy.GENERAL
                else guide.GROUNDED
                if route == policy.GROUNDED
                else guide.HYBRID
            ) in text
            assert (MARKDOWN_INSTRUCTION) in text
            assert "".join(k for k, v in guide.GUIDANCE.items() if v in text) == keys
            assert text.count(guide.COLLABORATION) == int(bool(keys))
            data = json.loads(user["content"])
            assert data["query"] == query and data["sourceCatalog"] == []
        if pure:
            assert site.body.startswith("可独立解答的内容。")
            assert (NO_SOURCE_NOTICE in site.body) == (route != policy.GENERAL)
        else:
            assert site.body.count("尚无法核实") == 1
            assert ("通用建议" in site.body) == generate
        assert not check_saved_and_replayed(site, forbidden=["HIDDEN_GAP"])["citations"]
        assert len(requests) == 1
    finally:
        asyncio.run(client.aclose())


@pytest.mark.parametrize(
    "query",
    [r[0] for r in RECORDED[:3]]
    + [
        "请解释一下 FlashAttention 论文的实验结果",
        "这篇论文表 3 真的降了 20% 吗？我该怎么验证缓存效果？",
    ],
)
@pytest.mark.parametrize("case", ["absent", "unsent", "settled_invalid", "low_a", "unknown"])
def test_unverified_facts(offline, query, case):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    site = offline
    site.world.runtime.public_source_resolver = None
    site.world.runtime.public_daily_provider = lambda query: []
    if case == "absent":
        site.world.runtime.systemone_client = None
    elif case == "unsent":
        site.scores = SystemOneTransportError("transport_error", delivery_state="not_sent")
    elif case == "settled_invalid":
        site.scores = {}
    elif case == "unknown":
        site.scores = SystemOneTransportError("timeout", delivery_state="sent_unknown")
    else:
        site.scores = dict(A=0.11, B=0.93, C=0.04, D=0.04, E=0.32)
    site.result = paragraphs(
        ("UNVERIFIED_RESULT", ["S999"]),
        ("SECOND_UNVERIFIED", ["S998"]),
        ("通用建议：比较基线。", []),
    )
    status = site.send(query)
    if case == "unknown":
        # The optional classifier failed after sending; its held accounting row
        # remains pending, but it degrades to HYBRID and does not block answer.
        assert status == "completed", site.response.text
        assert site.order[0] == "classify" and site.order[-1] == "answer"
        assert site.ledger[0][1] == "sent_unknown" and site.ledger[-1][1] == "completed"
        assert site.events[-1]["payload"]["settlementState"] == "pending"
        assert "通用建议" in site.body
        return
    assert status == "completed", site.response.text
    general_route = case == "low_a"
    assert site.order == ([] if case == "absent" else ["classify"]) + (
        [] if general_route else ["expand"]
    ) + ["answer"]
    assert site.ledger[0][1] == ("not_started" if case == "unsent" else "completed")
    assert len(site.ledger) == len(site.order)
    assert ("retrieving" in site.response.text) == (not general_route)
    system, user = site.calls[-1][1]
    assert (guide.GENERAL if general_route else guide.HYBRID) in system["content"]
    assert not any(g in system["content"] for g in guide.GUIDANCE.values())
    assert json.loads(user["content"])["sourceCatalog"] == []
    assert site.body.count("尚无法核实") == 1 and "通用建议" in site.body
    assert not check_saved_and_replayed(site, forbidden=["UNVERIFIED_RESULT", "SECOND_UNVERIFIED"])[
        "citations"
    ]


@pytest.mark.parametrize("mixed", [False, True])
def test_current_sources_and_replay(offline, mixed):
    site = offline
    public(site)
    site.scores = dict(A=0.2001, B=0.5 if mixed else 0.4999, C=1, D=1, E=1)

    def answer(data):
        identity = data["sourceCatalog"][0]["sourceId"]
        return stream_response(
            paragraphs(
                ("延迟 80 ms。", [identity, identity]),
                ("LEAK_20%", [identity, "S999"]),
                ("LEAK_PLAIN", ["S998"]),
                ("尚无法核实：LEAK", ["S997"]),
                ("通用建议：做对照。", []),
                ("待验证假设：可能有效。", []),
            )
        )

    site.result = answer
    assert site.send("这篇论文表 3 的延迟？") == "completed", site.response.text
    assert site.order == ["classify", "expand", "answer"]
    system = site.calls[-1][1][0]["content"]
    assert (guide.HYBRID if mixed else guide.GROUNDED) in system
    assert "Answer using only" not in system
    assert (guide.COLLABORATION in system) == mixed
    assert site.body.startswith("延迟 80 ms。")
    assert "LEAK" not in site.response.text and "{{cite:S999}}" not in site.body
    assert site.body.count("尚无法核实") == 1
    assert "通用建议" in site.body
    detail = site.world.request("GET", "/api/agent/sessions/" + site.turn["sessionId"]).json()
    message = next(m for m in detail["messages"] if m["role"] == "assistant")
    assert message["body"] == site.body
    assert len(message["citations"]) == 1
    assert message["answerFormat"] == "markdown-citations-v1"
    assert message["paragraphs"][0]["citations"][0]["url"] == "https://example.test/real"
    replay = site.world.request("GET", site.turn["eventsUrl"])
    assert "LEAK" not in replay.text
    for response in (site.response, replay):
        assert [
            e["payload"]["paragraphIndex"]
            for e in frames(response.content)
            if "citationId" in e["payload"]
        ] == [0]
        assert "".join(e["payload"].get("text", "") for e in frames(response.content)) == site.body


@pytest.mark.parametrize("route", ["mixed", "selected", "unavailable"])
@pytest.mark.parametrize("interrupted", [True, False])
def test_mixed_rows_stream_store_and_replay(files, mode, route, interrupted):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    selected = local.ready(files, text="延迟下降。吞吐不变。")
    site = Offline(SimpleNamespace(runtime=files[3]))
    site.scores = dict(A=int(route == "mixed"), B=1, C=0, D=0, E=0)
    if route == "unavailable":
        site.scores = SystemOneTransportError("transport_error", delivery_state="not_sent")

    def answer(data):
        ref = "{{cite:" + full.first_source(data) + "}}"
        response = full.response(
            f"延迟下降{ref}，吞吐不变{ref}。\n\n- 下降{ref}\n- 未知\n- BAD [S999]\n\n"
            "建议先固定基线。 Check the baseline first."
        )
        if interrupted:
            return httpx.Response(
                200,
                headers=response.headers,
                content=response.content.replace(b'"stop"', b'"length"'),
            )
        return response

    site.result = answer
    try:
        live, status, messages = full.ask(files, [selected], "论文结论是什么，如何复测？")
        assert status["state"] == ("failed" if interrupted else "completed"), live.text
        assert status["settlementState"] == "settled"
        prompt = site.calls[-1][1][0]["content"]
        assert "逐条对照本轮原文" in prompt and "继续回答可独立成立的建议" in prompt
        replay = files[0].get("/api/agent/turns/" + status["turnId"] + "/events")

        def text(response):
            return "".join(e["payload"].get("text", "") for e in frames(response.content))

        visible = text(live)
        assert visible == text(replay)
        assert "BAD" not in live.text + replay.text and "S999" not in visible
        assert "未知（此项未附来源）" in visible and "尚无法核实" in visible
        assert "建议先固定基线。 Check the baseline first." in visible
        (saved,) = messages
        assert (
            saved["body"].endswith(visible)
            and saved["body"].startswith("未完成草稿") == interrupted
        )
        (citation,) = saved["citations"]
        assert citation["fileId"] == selected["fileId"]
        assert visible.count("{{cite:" + citation["citationSourceId"] + "}}") == 3
    finally:
        files[0].portal.call(site.client.aclose)


@pytest.mark.parametrize("catalog", [False, True])
def test_mixed_advice_alone_cannot_hide_an_unanswered_fact(offline, catalog):
    site = offline
    if catalog:
        public(site)
    else:
        site.world.runtime.public_source_resolver = None
        site.world.runtime.public_daily_provider = lambda q: []
    query, scores, *_ = RECORDED[9]
    site.scores = dict(zip("ABCDE", scores, strict=True))
    site.result = paragraphs(("通用建议：使用同一输入。", []))
    assert site.send(query) == "completed"
    system, user = site.calls[-1][1]
    assert MARKDOWN_INSTRUCTION in system["content"]
    assert bool(json.loads(user["content"])["sourceCatalog"]) == catalog
    assert site.body.count(NO_SOURCE_NOTICE) == 1 and "通用建议" in site.body
    assert not check_saved_and_replayed(site)["citations"]


def test_fallback_uses_valid_source_and_drops_invented_reference(offline):
    site = offline
    public(site)
    site.world.runtime.systemone_client = None

    def answer(data):
        sid = data["sourceCatalog"][0]["sourceId"]
        return stream_response(
            paragraphs(
                ("延迟 80 ms。", [sid]), ("LEAK", [sid, "S999"]), ("通用建议：重复测试。", [])
            )
        )

    site.result = answer
    assert site.send("解释一下 A.pdf 的实验结果，再建议一个消融实验。") == "completed"
    assert site.order == ["expand", "answer"]
    assert guide.HYBRID in site.calls[-1][1][0]["content"]
    assert guide.COLLABORATION not in site.calls[-1][1][0]["content"]
    assert site.body.count("尚无法核实") == 1 and "通用建议" in site.body
    message = check_saved_and_replayed(site, forbidden=["LEAK"])
    assert len(message["citations"]) == 1
    assert message["citations"][0]["url"] == "https://example.test/real"


@pytest.mark.parametrize("case", ["absent", "unsent", "settled_invalid", "missing"])
def test_safe_fallback(offline, case):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    site = offline
    if case == "absent":
        site.world.runtime.systemone_client = None
    elif case == "unsent":
        site.scores = SystemOneTransportError("transport_error", delivery_state="not_sent")
    elif case == "missing":
        site.scores.pop("E")
    else:
        site.scores = dict(SCORES, A=True)
    site.world.runtime.public_source_resolver = None
    site.world.runtime.public_daily_provider = lambda q: []
    site.result = general("先确认观察到的现象。", "通用建议：明确对照。" + guide.NOTICE)
    assert site.send() == "completed", site.response.text
    assert site.order == ([] if case == "absent" else ["classify"]) + ["expand", "answer"]
    if case == "unsent":
        assert site.ledger[0][1] == "not_started"
    elif case != "absent":
        assert site.ledger[0] == ("jev-1.14", "completed", 294)
    system = site.calls[-1][1][0]["content"]
    assert guide.HYBRID in system and MARKDOWN_INSTRUCTION in system
    assert not any(x in system for x in (guide.COLLABORATION, *guide.GUIDANCE.values()))
    assert site.body == site.result + "\n\n" + NO_SOURCE_NOTICE
    assert not check_saved_and_replayed(site)["citations"]


@pytest.mark.parametrize(
    "case", ["unknown", "bad_decode", "bad_usage", "zdr", "model", "quota", "provider_error"]
)
def test_classification_failures_degrade_or_fail_closed(offline, case, monkeypatch):
    from research_workbench.agent_runtime.sse import fail
    from research_workbench.retrieval.systemone_client import (
        SystemOneTransportError,
        SystemOneValidationError,
    )

    site = offline
    if case == "unknown":
        site.scores = SystemOneTransportError("timeout", delivery_state="sent_unknown")
    if case == "bad_decode":
        site.scores = SystemOneValidationError("invalid_response", delivery_state="completed")
    if case == "provider_error":
        site.scores = ValueError("PRIVATE")
    if case == "bad_usage":

        async def bad(**kwargs):
            site.calls.append(("classify", kwargs))
            return NoulResult(site.model, SCORES, SystemOneUsage(7, 0, 1))

        site.noul = bad
    if case == "zdr":
        site.config = SimpleNamespace(
            strict_zdr=True, allow_non_zdr_models=False, endpoint="https://example.test/denied"
        )
    if case == "model":
        site.model = "unauthorized"
    if case == "quota":

        def deny(*args, **kwargs):
            raise fail("quota_exceeded")

        monkeypatch.setattr(type(site.world.ledger), "extend_turn_reservation", deny)
    status = site.send()
    if case in {"zdr", "quota", "model"}:
        assert status == "failed" and not site.body
        assert not site.order and not site.ledger
    else:
        assert status == "completed", site.response.text
        assert site.order[0] == "classify" and site.order[-1] == "answer"
        assert site.ledger[0][1] == "sent_unknown" and site.ledger[-1][1] == "completed"
        assert site.events[-1]["payload"]["settlementState"] == "pending"
    assert "PRIVATE" not in site.response.text


@pytest.mark.parametrize("case", ["plain", "truncated", "empty", "service"])
def test_malformed_or_failed_answer(offline, case):
    site = offline
    public(site)
    site.scores["B"] = 0
    site.result = {
        "plain": "LEAK",
        "truncated": '{"paragraphs":[{"text":"LEAK","sources":["S1"',
        "empty": "",
        "service": lambda _: httpx.Response(503),
    }[case]
    assert site.send("论文表 3 “KV”") == (
        "completed" if case in {"plain", "truncated"} else "failed"
    ), site.response.text
    assert site.order == ["classify", "expand", "answer"]
    if case in {"plain", "truncated"}:
        assert site.body == site.result + "\n\n" + policy.evidence_gap({}, has_sources=True)
        assert site.body.count("尚无法核实") == 1
    else:
        assert "LEAK" not in site.response.text and "尚无法核实" not in site.body
    assert guide.NOTICE not in site.body


@pytest.mark.parametrize(
    "raw",
    [
        '{"text":"LEAK"}',
        '{"text":"LEAK","sources":"S1"}',
        '{"text":"LEAK","sources":null}',
        '{"text":"LEAK","sources":[true]}',
        '{"text":"LEAK","sources":["S1","S999"]}',
    ],
)
def test_stream_waits_for_complete_validated_paragraph(raw):
    from research_workbench.agent_runtime.answer_paragraphs import PolicyDecoder

    decoder = PolicyDecoder(
        policy.AnswerPolicy(policy.GROUNDED), {"S1": {"resourceId": "current"}}, "gap"
    )
    output = []
    for c in '{"paragraphs":[' + raw + ',{"text":"OK","sources":["S1","S1"]}]}':
        output.extend(decoder.feed(c))
    output.extend(decoder.feed("", final=True))
    assert output == [
        dict(text="gap", paragraphIndex=0, citations=[]),
        dict(text="OK", paragraphIndex=1, citations=[dict(resourceId="current")]),
    ]


@pytest.mark.parametrize("reverse", [False, True])
@pytest.mark.parametrize("chunk_size", [1, 4096])
@pytest.mark.parametrize(
    "other,kept",
    [
        (dict(text="FACT", sources=["S1"]), ["FACT", "gap"]),
        (dict(text="LEAK", sources=[], kind="gap"), ["gap"]),
        (dict(text="LEAK", sources=[]), ["gap"]),
        (dict(text="LEAK", sources=["S1", "S999"]), ["gap"]),
        (dict(text="通用建议：控制变量。", sources=[]), ["通用建议：控制变量。", "gap"]),
    ],
)
def test_hybrid_disallows_mixing_general_and_evidence(other, kept, reverse, chunk_size):
    from research_workbench.agent_runtime.answer_paragraphs import PolicyDecoder

    decoder = PolicyDecoder(
        policy.AnswerPolicy(policy.HYBRID), {"S1": {"resourceId": "current"}}, "gap"
    )
    items = [dict(text="UNSOURCED", sources=[], kind="general"), other]
    raw = json.dumps(dict(paragraphs=items[::-1] if reverse else items), ensure_ascii=False)
    output = []
    for offset in range(0, len(raw), chunk_size):
        output.extend(decoder.feed(raw[offset : offset + chunk_size]))
    output.extend(decoder.feed("", final=True))
    assert [p["text"] for p in output] == kept
    assert [p["paragraphIndex"] for p in output] == list(range(len(kept)))
    assert output[0]["citations"] == ([{"resourceId": "current"}] if "FACT" in kept else [])


@pytest.mark.parametrize("kind", [policy.GENERAL, policy.HYBRID])
def test_only_explicit_general_content_can_be_unsourced(kind):
    from research_workbench.agent_runtime.answer_paragraphs import PolicyDecoder

    decoder = PolicyDecoder(policy.AnswerPolicy(kind), {}, "gap")
    output = decoder.feed(
        json.dumps(
            dict(
                paragraphs=[
                    dict(text=t, sources=[], kind="general") for t in ("概念解释", "按假设计算")
                ]
            )
        )
    )
    assert bool(output) == (kind == policy.GENERAL)
    output.extend(decoder.feed("", final=True))
    assert [p["text"] for p in output] == ["概念解释", "按假设计算", guide.NOTICE]
    assert not any(p["citations"] for p in output)


@pytest.mark.parametrize("kind", [policy.GENERAL, policy.HYBRID, policy.GROUNDED])
def test_invalid_general_markers_never_override_evidence_checks(kind):
    from research_workbench.agent_runtime.answer_paragraphs import PolicyDecoder

    decoder = PolicyDecoder(policy.AnswerPolicy(kind), {"S1": {"resourceId": "current"}}, "gap")
    data = [
        dict(text="LEAK", kind="general", sources=["S1"]),
        dict(text="LEAK", kind="general", sources=["S999"]),
        dict(text="LEAK", kind="general", sources=[], fact=True),
        dict(text="LEAK", kind="other", sources=[]),
        dict(text="LEAK", kind="general"),
        dict(text="LEAK", sources=[]),
    ]
    if kind == policy.GROUNDED:
        data.append(dict(text="LEAK", kind="general", sources=[]))
    assert decoder.feed(json.dumps(dict(paragraphs=data)), final=True) == [
        dict(text="gap", paragraphIndex=0, citations=[])
    ]


@pytest.mark.parametrize("reverse", [False, True])
def test_conflicting_general_marker_cannot_escape_via_sse(offline, reverse):
    site = offline
    site.scores = dict(SCORES, A=0.95)
    public(site)

    def answer(data):
        sid = data["sourceCatalog"][0]["sourceId"]
        items = [
            dict(text="LEAK", sources=[], kind="general"),
            dict(text="延迟 80 ms。", sources=[sid]),
            dict(text="通用建议：固定基线。", sources=[]),
        ]
        return stream_response(
            json.dumps(dict(paragraphs=items[::-1] if reverse else items), ensure_ascii=False)
        )

    site.result = answer
    assert site.send(RECORDED[9][0]) == "completed"
    assert site.body.startswith("{") and "paragraphs" in site.body
    assert "延迟 80 ms。" in site.body and "通用建议" in site.body
    message = check_saved_and_replayed(site)
    assert message["citations"] == []  # Old JSON is literal content, never a source protocol.
    assert "LEAK" in message["body"]


@pytest.mark.parametrize("reverse", [False, True])
def test_general_can_answer_independent_part_with_one_controlled_gap(offline, reverse):
    site = offline
    items = [
        dict(text="HIDDEN", kind="gap", sources=[]),
        dict(text="UNVERIFIED", sources=[]),
        dict(text="可用同一基线复测。", kind="general", sources=[]),
    ]
    site.result = json.dumps(dict(paragraphs=items[::-1] if reverse else items), ensure_ascii=False)
    assert site.send(RECORDED[9][0]) == "completed"
    assert site.order == ["classify", "answer"]
    assert site.body == site.result
    assert not check_saved_and_replayed(site)["citations"]


def test_incomplete_hybrid_declaration_never_streams_general_text():
    from research_workbench.agent_runtime.answer_paragraphs import PolicyDecoder
    from research_workbench.agent_runtime.sse import AgentRuntimeError

    decoder = PolicyDecoder(policy.AnswerPolicy(policy.HYBRID), {}, "gap")
    assert not decoder.feed(general("UNFINISHED")[:-1])
    with pytest.raises(AgentRuntimeError, match="answer_invalid_response"):
        decoder.feed("", final=True)


def test_only_latest_question_reaches_classifier_regardless_of_wording(offline):
    site = offline
    public(site)
    site.scores["B"] = 0
    site.result = paragraphs(("PRIVATE_ANSWER", ["S1"]))
    assert site.send("这篇论文“KV”使用什么基线？不转发下一句。") == "completed", site.response.text
    site.scores = dict(SCORES, A=0.9)
    site.result = paragraphs(("通用建议：请核对。", []))
    assert site.send("那它提高了多少？") == "completed", site.response.text
    previous = [v for k, v in site.calls if k == "classify"][-1][0]
    assert json.loads(previous.splitlines()[-1])["context"] == ["这篇论文“KV”使用什么基线"]
    assert "PRIVATE_ANSWER" not in previous
    assert guide.HYBRID in site.calls[-1][1][0]["content"]
    site.scores = SCORES.copy()
    site.result = general("概念解释")
    assert site.send("什么是 KV Cache？") == "completed", site.response.text
    current = site.calls[-2][1][0]
    assert json.loads(current.splitlines()[-1])["context"] == ["那它提高了多少"]
    assert all(
        x not in current for x in ("PRIVATE_ANSWER", "请核对", "不转发下一句", "这篇论文“KV”")
    )
    assert json.loads(site.calls[-1][1][-1]["content"])["sourceCatalog"] == []
    assert guide.GENERAL in site.calls[-1][1][0]["content"]


@pytest.mark.parametrize("context_mode", ["legacy", "planned", "compact"])
def test_policy_preflight_uses_original_segments_and_exact_bytes(
    runtime, monkeypatch, context_mode
):
    from dataclasses import replace

    from research_workbench.agent_runtime import answer_context
    from research_workbench.agent_runtime.sse import AgentRuntimeError

    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", context_mode)
    runtime.activate()
    segments = [
        dict(
            resourceId=f"loc-{page}",
            locationId=f"loc-{page}",
            location=dict(kind="pdf", page=page),
            representation="native",
            aiReviewed=False,
            text="原文" * 160,
        )
        for page in range(1, 31)
    ]
    runtime.state.full_file_context = [
        dict(fileId="f", parseVersion="v3", filename="paper.pdf", segments=segments)
    ]
    runtime.state.references = [dict(kind="local_file", fileId="f", parseVersion="v3")]
    client = plan_tests.client(max_request_bytes=17500)

    def assemble(preflight):
        return answer_context.request_messages(
            client,
            runtime.context,
            QUESTION,
            SimpleNamespace(data={}, citations=()),
            preflight=preflight,
        )

    keys = []
    counts = []
    for choice in [
        None,
        policy.AnswerPolicy(policy.HYBRID, tuple("CDE")),
        policy.AnswerPolicy(policy.HYBRID, ("D",)),
        policy.AnswerPolicy(policy.GROUNDED),
    ]:
        runtime.state.answer_policy = choice
        messages, _, encoded = assemble(True)
        keys.append(runtime.state.prepared_local_context[0])
        assert messages[0]["content"] == answer_context.answer_system(choice)
        actual, registry, final = assemble(False)
        assert final == encoded and len(final) <= 17500 and actual == messages
        file = json.loads(messages[-1]["content"])["evidence"]["selectedFiles"][0]
        counts.append(len(file["segments"]))
        assert len(registry) == counts[-1] and file["selection"]["totalSegments"] == 30
    assert len(set(keys)) == len(keys)
    assert 0 < counts[1] < counts[2] and counts[1] < counts[0]
    runtime.blocked.add("report:revoked")
    runtime.state.source_ids.add("report:revoked")
    with pytest.raises(AgentRuntimeError, match="stream_resume_unavailable"):
        assemble(False)
    client.config = replace(client.config, max_request_bytes=512)
    with pytest.raises(AgentRuntimeError, match="local_file_context_too_large"):
        assemble(True)


@pytest.mark.parametrize(
    "condition",
    [
        "foreign",
        "owner",
        "hidden",
        "unfinished",
        "off",
        "no_tokens",
        "too_long",
        "disabled",
        "revoked",
        "excluded",
        "replaced",
    ],
)
def test_classification_history_scope(runtime, condition):
    runtime.service.answer_generator = SimpleNamespace(
        config=AnswerLLMConfig(
            api_key="offline",
            history_max_turns=0 if condition == "off" else 2,
            history_max_tokens=0 if condition == "no_tokens" else 6000,
        )
    )
    if condition not in {"owner", "foreign"}:
        # Do not silently skip a denied or unfinished latest turn to use an older one.
        runtime.add("OLD_QUESTION", "OLD_ANSWER")
    turn = runtime.add(
        "问" * 2000 if condition == "too_long" else "先前的论文",
        "secret",
        session="other-session" if condition == "foreign" else "session",
        status="running" if condition == "unfinished" else "completed",
        refs=("report:old",),
        selected_owner="other-owner" if condition == "owner" else "owner",
    )
    with runtime.connection("owner") as db:
        db.execute("INSERT INTO kb_sources VALUES('report:old','report','id')")
        if condition == "hidden":
            runtime.blocked.add("report:old")
        elif condition == "disabled":
            runtime.settings["use_reports"] = False
        elif condition == "revoked":
            db.execute("INSERT INTO kb_tombstones VALUES('message',?,1)", (f"{turn}:user",))
        elif condition == "excluded":
            db.execute("UPDATE kb_sources SET source_type='local_file'")
            runtime.state.excluded_file_ids = {"id"}
        elif condition == "replaced":
            runtime.state.memory_replacements.add("report:old")
    runtime.activate()
    assert policy._previous_question(runtime.context) is None
    assert not runtime.state.source_ids


def test_history_lineage_is_user_only_and_budgeted(runtime):
    runtime.service.answer_generator = SimpleNamespace(config=AnswerLLMConfig(api_key="offline"))
    turn = runtime.add(
        "Compare A.pdf and arXiv:2401.12345. Private second sentence.",
        "PRIVATE_ANSWER",
        refs=("report:answer",),
    )
    with runtime.connection("owner") as db:
        db.execute(
            "UPDATE agent_messages SET source_refs_json=? WHERE role='user'",
            (json.dumps(["note:question"]),),
        )
    runtime.activate()
    text, refs, kept = policy._previous_question(runtime.context)
    assert text == "Compare A.pdf and arXiv:2401.12345"
    assert not kept and not runtime.state.source_ids
    assert "note:question" in refs and "report:answer" not in refs
    assert len(refs) == 2 and any(f"{turn}:user" in ref for ref in refs)
    runtime.settings["use_notes"] = False
    assert policy._previous_question(runtime.context) is None


@pytest.mark.parametrize("condition", ["fits", "drop_history", "revoked_before", "revoked_during"])
def test_history_at_send_and_settlement(offline, condition, monkeypatch):
    from research_workbench.retrieval.systemone_client import validate_model

    site = offline
    prior = "问" * 400
    assert site.send(prior + "。不要转发这一句。") == "completed"
    first = site.turn["turnId"]
    site.calls.clear()
    actual = site.noul
    query = "什么是吞吐量？"
    if condition == "drop_history":
        model = validate_model(site.model)
        query = "“KV”" + "问" * 19000 + "末尾"
        while policy._input(query, [], [prior], model) is not None:
            query += "问" * 100
        assert policy._input(query, [], [prior], model) is None
        assert policy._input(query, [], [], model) is not None

    def revoke():
        with site.world.kb.transaction(matrix.OWNER) as db:
            db.execute(
                "INSERT INTO kb_tombstones VALUES('turn',?,1,1,?)", (first, site.world.clock())
            )

    if condition == "revoked_before":
        revoke()

    tracked = []

    async def observe(state, questions, **kwargs):
        active = site.world.runtime.states[site.turn["turnId"]]
        tracked.extend(key for key in active.source_ids if key.startswith("history:"))
        result = await actual(state, questions, **kwargs)
        if condition == "revoked_during":
            revoke()
        return result

    monkeypatch.setattr(site, "noul", observe)
    status = site.send(query)
    sent = json.loads(site.calls[0][1][0].splitlines()[-1])
    assert sent["query"] == query
    assert sent["context"] == ([prior] if condition in {"fits", "revoked_during"} else [])
    assert len(tracked) == len(sent["context"])
    if tracked:
        assert json.loads(tracked[0].removeprefix("history:"))[2] == first
    assert site.ledger[0] == (site.model, "completed", 294)
    if condition == "revoked_during":
        assert status != "completed" and site.order == ["classify"]
        assert EXAMPLE not in site.response.text
    else:
        assert status == "completed" and site.order == ["classify", "answer"]
        assert json.loads(site.calls[-1][1][-1]["content"])["query"] == query


@pytest.mark.parametrize("valid", [True, False])
def test_systemone_wire_and_decode(offline, valid):
    from test_decision_rag_and_systemone import wire_response

    from research_workbench.retrieval.systemone_client import AsyncSystemOneDecisionClient

    site = offline
    requests = []

    def jev(request):
        requests.append(json.loads(request.content))
        answers = {k: dict(type="noul", noul=v) for k, v in SCORES.items()}
        if not valid:
            answers.pop("C")
        return wire_response(
            dict(model=site.model, answers=answers, usage=dict(input_tokens=7, output_tokens=0))
        )

    client = AsyncSystemOneDecisionClient("offline", transport=httpx.MockTransport(jev))
    site.world.runtime.systemone_client = client
    try:
        status = site.send()
        assert len(requests) == 1
        assert requests[0]["questions"] == {
            k: dict(type="noul", instructions=v) for k, v in policy.QUESTIONS.items()
        }
        if valid:
            assert status == "completed" and site.order == ["answer"]
        else:
            assert status == "completed" and site.order == ["answer"]
            assert site.ledger[0][1] == "sent_unknown" and site.ledger[-1][1] == "completed"
            assert site.events[-1]["payload"]["settlementState"] == "pending"
    finally:
        asyncio.run(client.aclose())


def test_unified_limits(offline, mode):
    from research_workbench.agent_runtime.turn_loop import LoopPolicy

    site = offline
    site.world.runtime.turn_loop_policy = LoopPolicy(max_paid_sends=1)
    assert site.send() == ("failed" if mode == "unified" else "completed")
    assert site.order == (["classify"] if mode == "unified" else ["classify", "answer"])
    assert len(site.ledger) == len(site.calls)


def test_unified_deadline_includes_classification(worlds, monkeypatch):
    from research_workbench.agent_runtime.turn_loop import LoopPolicy

    monkeypatch.setenv("WORKBENCH_TURN_LOOP_MODE", "unified")
    site = Offline(worlds())
    site.world.runtime.turn_loop_policy = LoopPolicy(deadline_seconds=2)

    async def stall(**kwargs):
        site.calls.append(("classify", kwargs))
        await asyncio.Event().wait()

    site.noul = stall
    try:
        assert site.send() == "failed"
        assert site.order == ["classify"] and site.ledger[0][1] == "sent_unknown"
    finally:
        asyncio.run(site.client.aclose())


@pytest.mark.parametrize("stage", ["expand", "retrieve", "answer"])
def test_no_more_paid_sends_after_unknown(offline, stage):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    site = offline
    site.scores["B"] = 0
    public(site)
    query = "解释公开资料中的 PagedAttention 原理"
    if stage == "retrieve":
        # Keep the expansion a miss so the metered KB fallback is actually exercised.
        site.world.seed_evidence("Offline allocation results.")
        site.world.control.upsert_project_settings(
            matrix.OWNER, site.world.study["id"], use_public_daily=False, use_notes=False
        )
        query = "解释项目知识库的显存优化"
        original = site.noul

        async def fail_retrieval(state, questions, **kwargs):
            if questions == policy.QUESTIONS:
                return await original(state, questions, **kwargs)
            site.calls.append(("retrieve", None))
            raise SystemOneTransportError("timeout", delivery_state="sent_unknown")

        site.noul = fail_retrieval
    else:
        original = site.answer

        def interrupted(request):
            messages = json.loads(request.content)["messages"]
            if ("rewrite keywords" in messages[0]["content"]) == (stage == "expand"):
                site.calls.append((stage, messages))
                return httpx.Response(
                    200,
                    headers={"content-type": "text/event-stream"},
                    content='data: {"choices":[{"delta":{"content":"broken"}}]}\n\n',
                )
            return original(request)

        site.client._http._transport = httpx.MockTransport(interrupted)
    assert site.send(query) == "failed", site.response.text
    assert site.order[0] == "classify" and site.order[-1] == stage and site.order.count(stage) == 1
    assert site.ledger[-1][1] == "sent_unknown"
    assert site.events[-1]["payload"]["settlementState"] == "pending"
    assert "尚无法核实" not in site.body


@pytest.mark.parametrize("case", ["selected", "disabled", "revoked", "revoked_at_output"])
def test_selection_permission_and_privacy(worlds, sealed, mode, monkeypatch, case):
    world, chip = selection.configured(worlds, sealed, monkeypatch)
    site = Offline(world)
    if case == "disabled":
        world.control.upsert_project_settings(
            matrix.OWNER, world.study["id"], use_public_daily=False
        )
    if case == "revoked":
        original = site.noul

        async def revoke(**kwargs):
            result = await original(**kwargs)
            sealed[2].write_text("revoked", encoding="utf-8")
            return result

        site.noul = revoke

    def answer(data):
        if case == "revoked_at_output":
            sealed[2].write_text("revoked", encoding="utf-8")
        assert data["evidence"]["selectedContent"]["items"][0]["excerpt"] == "😀"
        assert data["evidence"]["routingMode"] != "selected_public"
        return stream_response(
            paragraphs(
                ("AUTHORIZED_TEXT", [data["sourceCatalog"][0]["sourceId"]]),
                ("通用建议：核对。", []),
            )
        )

    site.result = answer
    try:
        status = site.send("解释这段选文", references=[chip])
        if case == "disabled":
            assert not site.order and not site.ledger and status != "completed"
            return
        request = site.calls[0][1][0]
        assert json.loads(request.splitlines()[-1])["references"] == dict(
            selected=True, kinds=["public_selection"]
        )
        assert "😀" not in request and chip["dailyReportId"] not in request
        if case.startswith("revoked"):
            assert status != "completed" and "AUTHORIZED_TEXT" not in site.response.text
            assert site.order == (
                ["classify"] if case == "revoked" else ["classify", "expand", "answer"]
            )
        else:
            assert status == "completed", site.response.text
            assert (
                site.order == ["classify", "expand", "answer"]
                and guide.HYBRID in site.calls[-1][1][0]["content"]
            )
            assert "AUTHORIZED_TEXT" in site.body and "citation.attached" in site.response.text
    finally:
        asyncio.run(site.client.aclose())


@pytest.mark.parametrize("query", ["@检索笔记 KV", "@检索公开资料 KV", "@查询我的反馈"])
def test_special_flows_skip_classifier(offline, query):
    offline.send(query)
    assert "classify" not in offline.order


@pytest.mark.parametrize(
    "query",
    ["它们怎么样", "这些结果", "那一条", "我的反馈哪些已采纳", "列举项目资料目录", "删除我的笔记"],
)
def test_composer_does_not_guess_a_command_before_classification(offline, query, monkeypatch):
    # Deliberately force general even for strings formerly treated as commands.
    # Only the structured tool and the returned decision should control routing.
    from unittest.mock import Mock

    from research_workbench.agent_runtime import retrieval_round, turn_loop

    parser = Mock(side_effect=AssertionError("manual retrieval parser"))
    monkeypatch.setattr(retrieval_round, "plan_retrieval", parser)
    monkeypatch.setattr(turn_loop, "_catalog", parser)
    assert offline.send(query) == "completed", offline.response.text
    assert offline.order == ["classify", "answer"]
    assert json.loads(offline.calls[0][1][0].splitlines()[-1])["query"] == query
    parser.assert_not_called()


@pytest.mark.parametrize("tool", ["note_lookup", "public_daily_search", "feedback_lookup"])
def test_explicit_readers_are_independent_of_composer_classification(offline, tool):
    offline.send("只调用所选工具", tool=tool, arguments=dict(query="KV"))
    assert "classify" not in offline.order and "expand" not in offline.order
    assert called_tools(offline) == {tool}


def test_invalid_arguments_and_no_generator_skip_classification(offline):
    site = offline
    receipt = site.world.turn(
        QUESTION,
        tool="auto_retrieval",
        arguments=dict(query=QUESTION, automatic=True, policy="general"),
    )
    if receipt.status_code == 201:
        site.world.request("GET", receipt.json()["eventsUrl"])
    else:
        assert receipt.status_code in {400, 403, 422}
    assert not site.calls
    site.world.runtime.answer_generator = None
    site.send("查询公开资料“example”")
    assert not site.calls


def test_oversize_is_not_truncated_and_not_sent(offline):
    from research_workbench.retrieval.systemone_client import validate_model

    site = offline
    site.world.runtime.public_source_resolver = None
    site.world.runtime.public_daily_provider = lambda q: []
    # Fits the turn API (query appears twice) and the answer model but not Jev.
    query = "请解释“KV”" + "原文" * 10300 + "核对 PR #123"
    assert policy._input(query, [], [], validate_model("jev-1.14")) is None
    site.result = paragraphs(("NO_SOURCE", ["S999"]), ("通用建议：固定基线。", []))
    assert site.send(query) == "completed", site.response.text[-1000:]
    # Only Jev's framing limit was exceeded. The mixed fallback can expand
    # a quoted search, and neither authorized request may lose the query tail.
    assert site.order == ["expand", "answer"]
    assert site.ledger == [("deepseek-v4.1-flash", "completed", 100000)] * 2
    assert json.loads(site.calls[0][1][-1]["content"]) == {"query": query}
    system, user = site.calls[-1][1]
    assert guide.HYBRID in system["content"] and guide.COLLABORATION not in system["content"]
    assert json.loads(user["content"])["query"] == query
    assert "retrieving" in site.response.text and site.body.count("尚无法核实") == 1
    assert "通用建议" in site.body
    check_saved_and_replayed(site, forbidden=["NO_SOURCE"])


def test_unsent_error_without_not_started_receipt_is_not_safe(offline, monkeypatch):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    site = offline
    site.scores = SystemOneTransportError("transport_error", delivery_state="not_sent")
    monkeypatch.setattr(
        type(site.world.ledger), "mark_call_provably_unsent", lambda *args, **kwargs: None
    )
    assert site.send() == "failed"
    assert site.order == ["classify"] and site.ledger[0][1] == "sent_unknown"
    assert site.events[-1]["payload"]["settlementState"] == "pending"


@pytest.mark.parametrize("case", ["cancel", "event_failure", "unresolved"])
def test_admission_and_settlement_failures_stop(offline, case, monkeypatch):
    from research_workbench.agent_runtime.sse import fail

    site = offline
    runtime = site.world.runtime
    if case == "event_failure":
        original = runtime.emit

        async def reject(state, event, *args, **kwargs):
            if event == "usage.recorded":
                raise fail("tool_failed")
            await original(state, event, *args, **kwargs)

        monkeypatch.setattr(runtime, "emit", reject)
    elif case == "cancel":

        async def cancel(**kwargs):
            site.calls.append(("classify", kwargs))
            raise asyncio.CancelledError

        site.noul = cancel
    else:
        # Simulate a lost completion write after a valid response. A returned
        # object alone is insufficient proof that the call is reconciled.
        def not_stored(self, call_id, **kwargs):
            return dict(usage_identity=call_id, cached_tokens=0, price_version="offline")

        monkeypatch.setattr(type(site.world.ledger), "complete_call", not_stored)
    assert site.send() != "completed"
    assert site.order == ["classify"]
    assert site.ledger[0][1] == ("completed" if case == "event_failure" else "sent_unknown")
    assert guide.NOTICE not in site.body


@pytest.mark.parametrize("context_mode", ["legacy", "planned", "compact"])
def test_file_policy_actual_request(files, mode, context_mode, monkeypatch):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", context_mode)
    file = local.ready(
        files, text="\n\n".join(f"PRIVATE_DOC_{i} " + "测试" * 220 for i in range(24))
    )
    site = Offline(SimpleNamespace(runtime=files[3]), max_request_bytes=17500)
    site.scores = dict(A=0, B=1, C=1, D=1, E=1)

    def answer(data):
        assert data["sourceCatalog"] == []
        assert data["query"] == "结合这篇论文帮我设计实验"
        item = data["evidence"]["selectedFiles"][0]
        assert len(item["segments"]) < item["selection"]["totalSegments"]
        return full.response(
            paragraphs(("只核对了摘录。", [item["segments"][0][0]]), ("通用建议：做对照。", []))
        )

    site.result = answer
    try:
        events, status, messages = full.ask(files, [file], "结合这篇论文帮我设计实验")
        assert status["state"] == "completed", events.text
        assert site.order == ["classify", "expand", "answer"]
        assert "结合这篇论文帮我设计实验" in site.calls[1][1][-1]["content"]
        with files[3].control_store.connection() as db:
            calls = db.execute(
                "SELECT state FROM wb_agent_calls WHERE turn_id=?", (status["turnId"],)
            ).fetchall()
        assert len(calls) == 3 and all(row[0] == "completed" for row in calls)
        state = site.calls[0][1][0]
        assert (
            "PRIVATE_DOC" not in state
            and file["fileId"] not in state
            and file["filename"] not in state
        )
        assert json.loads(state.splitlines()[-1])["references"] == dict(
            selected=True, kinds=["local_file"]
        )
        system = site.calls[-1][1][0]["content"]
        assert all(
            x in system for x in (guide.HYBRID, *guide.GUIDANCE.values(), "bounded local excerpts")
        )
        assert len(messages[0]["citations"]) == 1
        with files[1].kb.connection(local.OWNER) as db:
            meta = files[3].journal.metadata(db, status["turnId"])["answerContext"]
        assert meta["inputBytes"] <= 17500 and meta["selectionMode"] != "full"
    finally:
        files[0].portal.call(site.client.aclose)


@pytest.mark.parametrize("kind", ["note", "section", "anchor"])
def test_mandatory_selected_material_independent_of_lexical_match(worlds, mode, kind):
    if kind == "note":
        world = worlds()
        source = world.seed_evidence("test note")
        note = world.kb.upsert_highlight_note(
            matrix.OWNER,
            source_app="ordinary",
            external_note_id="a",
            source_id=source,
            version=1,
            note_markdown="MUST_READ_EXPLICIT_NOTE",
        )
        chip = dict(id=note["note_id"], kind="note", label="note", noteId=note["note_id"])
        expected = "MUST_READ_EXPLICIT_NOTE"
    else:
        world, chip = private.selected(worlds)
        if kind == "section":
            chip.pop("anchor")
        expected = "😀" if kind == "anchor" else "可信内容"
    site = Offline(world)
    site.scores["B"] = 0
    site.result = paragraphs(("核查材料。", ["S1"]))
    try:
        assert site.send("这篇论文“unmatched”提到什么？", references=[chip]) == "completed", (
            site.response.text
        )
        assert site.order == ["classify", "expand", "answer"], site.body
        assert expected not in site.calls[0][1][0]
        assert expected not in site.calls[1][1][-1]["content"]
        assert expected in site.calls[-1][1][-1]["content"]
        if kind == "anchor":
            assert "可信内容" not in site.calls[-1][1][-1]["content"]
            assert "可信内容" not in site.response.text
        assert "citation.attached" in site.response.text
    finally:
        asyncio.run(site.client.aclose())


@pytest.mark.parametrize("case", ["disabled", "unavailable", "empty"])
def test_public_scope_in_no_evidence_answer(offline, case):
    site = offline
    site.scores["B"] = 0
    if case == "disabled":
        site.world.control.upsert_project_settings(
            matrix.OWNER, site.world.study["id"], use_public_daily=False
        )
    elif case == "empty":
        site.world.runtime.public_source_resolver = None
        site.world.runtime.public_daily_provider = lambda query: []
    else:
        from unittest.mock import patch

        from research_workbench.public_content_source import SourceResolutionError

        reader = patch(
            "research_workbench.agent_runtime.skills.search_publications",
            side_effect=SourceResolutionError("source_unavailable"),
        )
        reader.start()
    try:
        assert site.send("这篇论文表 3 中的“KV”有多少？") == "completed", site.response.text
        assert site.order == ["classify", "expand"]
        assert {
            "disabled": "已关闭，未检索",
            "unavailable": "暂不可用",
            "empty": "未取得可引用的依据",
        }[case] in site.body
        assert [
            e["payload"]["status"] for e in site.events if e["payload"].get("phase") == "retrieving"
        ] == ["started", "completed"]
    finally:
        if case == "unavailable":
            reader.stop()


@pytest.mark.parametrize("error", ["usage_unknown", "usage_unreconciled", "invalid_response"])
def test_ambiguous_decode_does_not_clear_send_intent(offline, error):
    from research_workbench.retrieval.systemone_client import SystemOneError

    site = offline
    site.scores = SystemOneError(error)
    assert site.send() == "completed", site.response.text
    assert site.order[0] == "classify" and site.order[-1] == "answer"
    assert site.ledger[0][1] == "sent_unknown" and site.ledger[-1][1] == "completed"
    assert site.events[-1]["payload"]["settlementState"] == "pending"


def test_invalid_answer_endpoint_denied_before_classification(offline):
    site = offline
    site.world.runtime.answer_generator.config = AnswerLLMConfig(
        api_key="offline", strict_zdr=False, base_url="https://example.test/v1"
    )
    assert site.send() == "failed"
    assert not site.calls and not site.ledger


def test_no_admission_past_pending_call():
    import sqlite3
    from contextlib import closing

    from research_workbench.agent_runtime.sse import AgentRuntimeError

    with closing(sqlite3.connect(":memory:")) as db:
        db.execute("CREATE TABLE wb_agent_calls(call_id TEXT, turn_id TEXT, state TEXT)")
        db.execute("CREATE TABLE wb_runtime_meta(key TEXT, value TEXT)")
        db.execute("INSERT INTO wb_agent_calls VALUES('prior', 'turn', 'prepared')")
        store = SimpleNamespace(connection=lambda: db)
        ctx = SimpleNamespace(
            turn_id="turn", runtime=SimpleNamespace(service=SimpleNamespace(control_store=store))
        )
        with pytest.raises(AgentRuntimeError, match="provider_unavailable"):
            policy.check_accounting(ctx)


@pytest.mark.parametrize(
    "args",
    [
        {"tool": "research_query", "arguments": {"query": QUESTION, "days": 30}},
        {"tool": "note_lookup", "arguments": {"query": QUESTION}},
        {"tool": "auto_retrieval", "arguments": {"query": QUESTION, "automatic": False}},
        {"tool": "auto_retrieval", "arguments": {"query": "other", "automatic": True}},
        {"tool": "auto_retrieval", "arguments": {"query": QUESTION, "automatic": 1}},
    ],
)
def test_only_composer_payload_is_eligible(args):
    assert not policy.ordinary_request(dict(message=QUESTION, **args))


# #414: synthetic Jev and DeepSeek outputs. Verify the actual request, budget,
# persisted message and replay, not the arithmetic abilities of either model.
KV_SIZE = "KV Cache: L=32 Hkv=8 d=128 T=2048 FP16"
# Keep the original provider/ledger checks for requests beyond pure arithmetic.
CALCULATION = (
    "只用给定参数计算单条序列的 KV Cache。L=32、Hkv=8、d=128、序列长度=2048、FP16。请展示算式和单位。",
    "请继续回答上一条，只根据给定参数计算并展示算式和单位",
    "只把序列长度改成 4096，其他不变呢？",
)


@pytest.mark.parametrize("context_mode", ["legacy", "planned", "compact"])
def test_414_three_turn_calculation(offline, monkeypatch, context_mode):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", context_mode)
    site = offline
    session = site.world.new_session(studyId=None)
    history = []
    for index, (query, length, mib) in enumerate(
        zip(CALCULATION, (2048, 2048, 4096), (256, 256, 512), strict=True)
    ):
        site.scores = dict(A=(0.03, 0.06, 0.09)[index], B=0.98, C=0.02, D=0.04, E=0.16)
        size = 2 * 32 * 8 * 128 * length * 2
        assert size == mib * 1024**2
        formula = f"2 × 32 × 8 × 128 × {length} × 2 = {size:,} 字节 = {mib} MiB"
        text = f"单条序列只计 K、V 两份数据，每个 FP16 数占 2 字节。{formula}。"
        site.result = general(text)
        assert site.send(query, session=session) == "completed", site.response.text
        assert site.order == ["classify", "answer"] * (index + 1)
        state, questions = site.calls[-2][1]
        decision_input = json.loads(state.splitlines()[-1])
        assert questions == policy.QUESTIONS and tuple(questions) == tuple("ABCDE")
        assert decision_input["query"] == query
        assert decision_input["context"] == (
            [CALCULATION[index - 1].split("。")[0]] if index else []
        )
        assert "MiB" not in state
        messages = site.calls[-1][1]
        assert guide.GENERAL in messages[0]["content"]
        assert "公式" in messages[0]["content"] and "单位" in messages[0]["content"]
        assert messages[1:-1] == history
        data = json.loads(messages[-1]["content"])
        assert data == dict(query=query, evidence={}, sourceCatalog=[])
        assert site.body == text
        assert formula in site.body and "尚无法核实" not in site.body
        assert not any(
            s in site.response.text for s in ("retrieving", "tool.called", "citation.attached")
        )
        assert site.ledger == [
            ("jev-1.14", "completed", 294),
            ("deepseek-v4.1-flash", "completed", 100000),
        ]
        assert site.events[-1]["payload"]["settlementState"] == "settled"
        assert not check_saved_and_replayed(site)["citations"]
        history.extend(
            [dict(role="user", content=query), dict(role="assistant", content=site.body)]
        )


def test_414_no_invented_inputs_in_fresh_session(offline):
    site = offline
    site.scores = dict(A=0.07, B=0.95, C=0.01, D=0.01, E=0.11)
    site.result = general("请补充层数、KV 头数、头维度和数据类型。")
    session = site.world.new_session(studyId=None)
    assert site.send(CALCULATION[2], session=session) == "completed"
    assert site.order == ["classify", "answer"]
    assert len(site.calls[-1][1]) == 2 and "Hkv=8" not in str(site.calls)
    assert "请补充" in site.body and "MiB" not in site.body


@pytest.mark.parametrize("delivery", ["not_sent", "sent_unknown"])
def test_414_timeout_degrades_classifier_and_keeps_answer_available(offline, delivery):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    site = offline
    site.scores = SystemOneTransportError("timeout", delivery_state=delivery)
    session = site.world.new_session(studyId=None)
    assert site.send(CALCULATION[0], session=session) == "completed", site.response.text
    assert site.order[0] == "classify" and site.order[-1] == "answer"
    assert len(site.ledger) == 2
    assert site.ledger[0][1] == ("sent_unknown" if delivery == "sent_unknown" else "not_started")
    assert site.ledger[1][1] == "completed"
    if delivery == "sent_unknown":
        assert site.events[-1]["payload"]["settlementState"] == "pending"
    else:
        assert site.events[-1]["payload"]["settlementState"] == "settled"
    assert "费用待核对" not in site.body and "MiB" not in site.body
    tid = site.turn["turnId"]
    site.world.request("GET", site.turn["eventsUrl"])
    assert site.order[0] == "classify" and site.order[-1] == "answer"
    if delivery == "sent_unknown":
        # The classifier receipt can still be reconciled later, idempotently.
        rows = site.world.rows("SELECT call_id FROM wb_agent_calls WHERE turn_id=?", (tid,))
        for _ in range(2):
            settled = site.world.ledger.reconcile_call_usage(
                rows[0]["call_id"], input_tokens=7, output_tokens=0, cost_nusd=294
            )
            assert settled["settlement_state"] == "settled"
        assert site.world.ledger.turn(tid)["actual_cost_nusd"] == 100294
        assert (
            site.world.request("GET", f"/api/agent/turns/{tid}").json()["settlementState"]
            == "settled"
        )
    # During the cooldown, the next turn skips the classifier and answers.
    site.calls.clear()
    site.scores = AssertionError("classifier cooldown must skip SystemOne")
    site.result = general("2 × 32 × 8 × 128 × 2048 × 2 = 268,435,456 字节 = 256 MiB。")
    assert site.send(CALCULATION[0], session=site.turn["sessionId"]) == "completed"
    assert site.order == ["answer"] and "256 MiB" in site.body


def test_classifier_cooldown_expires_and_retries_classification(offline):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    site = offline
    session = site.world.new_session(studyId=None)
    site.scores = SystemOneTransportError("timeout", delivery_state="sent_unknown")
    assert site.send(CALCULATION[0], session=session) == "completed"
    assert site.order == ["classify", "answer"]
    site.calls.clear()
    site.scores = AssertionError("classifier cooldown must skip SystemOne")
    site.result = general("cooldown answer")
    # A marked optional classification is still unsettled, but the answer succeeded.
    original = f"/api/agent/turns/{site.turn['turnId']}"
    assert site.world.request("GET", original).json()["settlementState"] == "pending"
    assert site.send(CALCULATION[1], session=session) == "completed"
    assert site.world.request("GET", original).json()["settlementState"] == "pending"
    assert site.order == ["answer"] and "cooldown answer" in site.body
    site.world.clock.value += 301
    site.calls.clear()
    site.scores = SCORES
    site.result = general("after cooldown")
    assert site.send(CALCULATION[0], session=session) == "completed"
    assert site.order == ["classify", "answer"] and "after cooldown" in site.body


def test_414_generation_timeout_preserves_the_classification_receipt(offline):
    site = offline
    site.scores = dict(A=0.04, B=0.97, C=0.03, D=0.08, E=0.13)

    def timeout(data):
        assert data["query"] == CALCULATION[0] and not data["evidence"]
        raise httpx.ReadTimeout("offline answer timeout")

    site.result = timeout
    assert site.send(CALCULATION[0], session=site.world.new_session(studyId=None)) == "failed"
    assert site.order == ["classify", "answer"] and not called_tools(site)
    assert len(site.ledger) == 2 and site.ledger[0] == ("jev-1.14", "completed", 294)
    assert site.ledger[1][1] == "sent_unknown"
    assert site.events[-1]["payload"]["settlementState"] == "pending"
    assert site.body.count("费用待核对") == 1 and "手动重试" in site.body
    site.world.request("GET", site.turn["eventsUrl"])
    assert site.order == ["classify", "answer"]


def test_414_disabled_history_omits_previous_parameters(offline):
    from dataclasses import replace

    site = offline
    session = site.world.new_session(studyId=None)
    site.result = general("256 MiB。")
    assert site.send(CALCULATION[0], session=session) == "completed"
    config = replace(site.client.config, history_max_turns=0)
    site.client.config = site.world.runtime.answer_generator.config = config
    site.result = general("请补充层数、KV 头数、头维度和数据类型。")
    assert site.send(CALCULATION[2], session=session) == "completed"
    assert site.order == ["classify", "answer"] * 2
    assert json.loads(site.calls[-2][1][0].splitlines()[-1])["context"] == []
    assert len(site.calls[-1][1]) == 2
    assert "Hkv=8" not in str(site.calls[-2:]) and "256 MiB" not in str(site.calls[-2:])


def called_tools(site):
    return {
        e["payload"]["tool"]
        for e in site.events
        if e["payload"].get("tool") and e["payload"].get("status") == "started"
    }


@pytest.mark.parametrize("mixed", [False, True])
@pytest.mark.parametrize("reader", ["enabled", "disabled", "unavailable"])
def test_selected_file_and_optional_public_evidence(files, env, mode, mixed, reader):
    """Selection supplies A. Structured project switches govern the public reader."""
    enabled = reader != "disabled"
    found = reader == "enabled"
    file = local.ready(files, text="相对同一基线，延迟下降 20%。", filename="A.txt")
    full.project_with_switches(files, env, enabled)
    site = Offline(SimpleNamespace(runtime=files[3]))
    site.scores = dict(A=0.95, B=0.92 if mixed else 0.04, C=0.07, D=0.11, E=0.06)
    url = "https://example.test/b"
    searches = []

    def public_reader(query):
        searches.append(query)
        if reader == "unavailable":
            from research_workbench.agent_runtime.skill_contract import PublicSearchUnavailable

            raise PublicSearchUnavailable()
        return [dict(text="B 记录预热 5 分钟。", url=url)]

    files[3].public_source_resolver = None
    files[3].public_daily_provider = public_reader

    def answer(data):
        selected = data["evidence"]["selectedFiles"]
        assert len(selected) == 1 and selected[0]["name"] == "A.txt"
        assert "下降 20%" in selected[0]["segments"][0][-1]
        rows = [("延迟下降 20%。", [full.first_source(data)])]
        other = [s["sourceId"] for s in data["sourceCatalog"] if s.get("url") == url]
        if reader == "unavailable":
            assert any(
                s["tool"] == "public_daily_search" and s["status"] == "unavailable"
                for s in data["evidence"]["sources"]
            )
        if found:
            assert other and "预热 5 分钟" in str(data["evidence"])
            rows.append(("预热 5 分钟。", other))
        else:
            assert not other and "预热 5 分钟" not in str(data)
            rows.append(("UNSUPPORTED_WARMUP", ["S999"]))
        if mixed:
            rows.append(("通用建议：固定预热时长。", []))
        return full.response(paragraphs(*rows))

    site.result = answer
    query = "请核对延迟降幅和预热时长。"
    if mixed:
        query += "再给出复测建议。"
    try:
        events, status, messages = full.ask(files, [file], query)
        assert status["state"] == "completed", events.text
        assert site.order == ["classify", "answer"]
        assert tuple(site.calls[0][1][1]) == tuple("ABCDE")
        assert bool(searches) == enabled
        system = site.calls[-1][1][0]["content"]
        assert (guide.HYBRID if mixed else guide.GROUNDED) in system
        message = messages[0]
        assert "UNSUPPORTED_WARMUP" not in events.text
        assert ("通用建议" in message["body"]) == mixed
        assert ("尚无法核实" in message["body"]) != found
        replay = files[0].get("/api/agent/turns/" + status["turnId"] + "/events")
        restored = files[0].get("/api/agent/sessions/" + files[4]).json()
        assert "UNSUPPORTED_WARMUP" not in replay.text
        assert "UNSUPPORTED_WARMUP" not in str(restored)
        assert "{{cite:S999}}" not in events.text + replay.text + str(restored)
        assert ("预热 5 分钟" in message["body"]) == found
        data = json.loads(site.calls[-1][1][-1]["content"])
        bindings = {c["citationSourceId"]: c for c in message["citations"]}
        first = bindings[full.first_source(data)]
        assert first["fileId"] == file["fileId"] and first["location"]["lineStart"] == 1
        if found:
            public_id = next(
                row["sourceId"] for row in data["sourceCatalog"] if row.get("url") == url
            )
            assert bindings[public_id]["url"] == url
    finally:
        files[0].portal.call(site.client.aclose)


@pytest.mark.parametrize("kind", ["public", "private"])
def test_selected_range_does_not_admit_sibling_text_or_hide_another_source(
    worlds, mode, kind, publication, monkeypatch
):
    if kind == "private":
        world, chip = private.selected(worlds)
        world.seed_evidence("可信内容来自另一份报告。")
        query, outside, allowed = "请核对“可信内容”。", "前😀后", "可信内容来自另一份报告。"
    else:
        world = search.configure(worlds, publication, monkeypatch)
        chip = dict(
            id="only-one-character",
            kind="public_selection",
            label="选文",
            dailyReportId=selection.public.identity("daily"),
            anchor=selection.public.anchor("/sections/0/blocks/1/paragraphs/0", 1, 2),
        )
        query, outside, allowed = "请核对“重复”。", "甲😀", selection.public.identity("topic")
    site = Offline(world)
    site.scores = dict(A=0.97, B=0.05, C=0.08, D=0.07, E=0.12)

    def answer(data):
        assert data["evidence"]["selectedContent"]["items"][0]["excerpt"] == "😀"
        assert outside not in str(data) and allowed in str(data)
        return stream_response(
            paragraphs(("两处依据。", [s["sourceId"] for s in data["sourceCatalog"]]))
        )

    site.result = answer
    try:
        assert site.send(query, references=[chip]) == "completed", site.response.text
        assert site.order == ["classify", "expand", "answer"]
        assert outside not in site.response.text
        assert len(check_saved_and_replayed(site)["citations"]) >= 2
    finally:
        asyncio.run(site.client.aclose())


@pytest.mark.parametrize("mixed", [False, True])
def test_selected_daily_finds_warmup_in_authorized_topic(
    worlds, mode, publication, monkeypatch, mixed
):
    # Exercise the actual sealed-document keyword index. Only A is selected.
    # No planner-supplied keyword matches B, and a different part of A also
    # mentions warmup. It must never become evidence or a result card.
    daily, topic = (selection.public.GOLDEN[name] for name in ("daily", "topic"))
    excerpt = "相同基线下延迟下降 20%。"
    search.write_publication(
        publication,
        f"word-reports/{daily['day']}/{daily['sha256']}/report.json",
        dict(daily, intro=[[dict(text=excerpt + "预热 77 分钟。")]]),
    )
    search.write_publication(
        publication,
        f"word-reports/topic-reports/sample/{topic['version']}/report.json",
        dict(topic, abstract="预热时长为 5 分钟。"),
    )
    site = Offline(search.configure(worlds, publication, monkeypatch))
    site.scores = dict(A=0.97, B=0.94 if mixed else 0.03, C=0.02, D=0.08, E=0.13)
    a, b = (selection.public.identity(name) for name in ("daily", "topic"))
    chip = dict(
        id="daily-range",
        kind="public_selection",
        label="A",
        dailyReportId=a,
        anchor=selection.public.anchor("/intro/0", 0, len(excerpt)),
    )

    def answer(data):
        evidence = data["evidence"]
        first = evidence["selectedContent"]["items"][0]
        assert first["excerpt"] == excerpt
        public_data = next(
            s["data"] for s in evidence["sources"] if s["tool"] == "public_daily_search"
        )
        other = next(r for r in public_data["results"] if r["target"]["dailyReportId"] == b)
        assert "预热时长为 5 分钟" in other["text"] and "77 分钟" not in str(data)
        rows = [
            ("延迟下降 20%。", [first["citationSourceId"]]),
            ("预热 5 分钟。", [other["citationSourceId"]]),
        ]
        if mixed:
            rows.append(("通用建议：保持相同负载。", []))
        return stream_response(paragraphs(*rows))

    site.result = answer
    try:
        query = "请核对延迟降幅和预热时长。" + ("另请给出复测建议。" if mixed else "")
        assert site.send(query, references=[chip]) == "completed", site.response.text
        assert site.order == ["classify", "expand", "answer"]
        assert called_tools(site) == {
            "auto_retrieval",
            "kb_decision_search",
            "public_daily_search",
            "note_lookup",
        }
        message = check_saved_and_replayed(site, forbidden=["77 分钟"])
        assert ("通用建议" in message["body"]) == mixed
        assert [row["publicTarget"]["dailyReportId"] for row in message["citations"][:2]] == [a, b]
    finally:
        asyncio.run(site.client.aclose())


@pytest.mark.parametrize("history", ["legacy", "planned", "compact"])
def test_local_kv_size_is_computed_before_any_provider(offline, monkeypatch, history):
    monkeypatch.setenv("WORKBENCH_CONTEXT_MODE", history)
    site = offline
    session = site.world.new_session(studyId=None)
    site.scores = AssertionError("a self-contained calculation must not be classified")
    for question, expected in [
        (KV_SIZE, "256 MiB"),
        (KV_SIZE.replace("FP16", "FP8"), "128 MiB"),
        (KV_SIZE.replace("2048", "4096 tokens"), "512 MiB"),
    ]:
        assert site.send(question, session=session) == "completed"
        assert expected in site.body and "×" in site.body and "bytes" in site.body
        assert not site.calls and not site.ledger and not called_tools(site)
        assert not check_saved_and_replayed(site)["citations"]
        assert site.events[-1]["payload"]["settlementState"] == "settled"


def assert_paused(site, session, prompt):
    world = site.world

    def counts():
        return [
            len(world.rows("SELECT turn_id FROM " + table))
            for table in ("wb_agent_usage_ledger", "wb_agent_calls", "wb_agent_stream_leases")
        ]

    before, models = counts(), site.order
    with patch.object(world.ledger, "reserve_turn", wraps=world.ledger.reserve_turn) as reserve:
        response = world.turn(
            prompt,
            session=session,
            tool="auto_retrieval",
            arguments=dict(query=prompt, automatic=True),
        )
        assert response.status_code == 409, response.text
        detail = response.json()["detail"]
        assert detail["code"] == "usage_pending" and not detail["retryable"]
        assert "eventsUrl" not in response.text
        reserve.assert_not_called()
    assert counts() == before and site.order == models


@pytest.mark.parametrize("optional_only", [False, True])
def test_session_usage_blocked_is_independent_of_visible_settlement(offline, optional_only, mode):
    from research_workbench.retrieval.systemone_client import SystemOneTransportError

    site, world = offline, offline.world
    query = CALCULATION[0]
    if optional_only:
        site.scores = SystemOneTransportError("timeout", delivery_state="sent_unknown")
    site.result = lambda _: (_ for _ in ()).throw(httpx.ReadTimeout("offline"))
    assert site.send(query, key="first") == "failed"
    original = site.turn["turnId"]
    url = f"/api/agent/sessions/{world.session}"
    assert world.request("GET", url).json()["usageBlocked"] is True
    if optional_only:
        call = world.rows(
            "SELECT call_id FROM wb_agent_calls WHERE turn_id=? ORDER BY rowid", (original,)
        )[-1]
        world.ledger.reconcile_call_usage(
            call["call_id"], input_tokens=30, output_tokens=20, cost_nusd=100000
        )
    detail = world.request("GET", url).json()
    turn = detail["turns"][0]
    assert (turn["state"], turn["settlementState"], turn["errorCode"]) == (
        "failed",
        "pending",
        "provider_unavailable" if mode == "unified" else "answer_timeout",
    )
    assert not turn["retryable"] and not turn.get("retryInput")
    assert detail["usageBlocked"] is not optional_only
    assert world.request("GET", url, owner=matrix.OTHER).status_code == 404
    other = world.new_session()
    assert world.request("GET", f"/api/agent/sessions/{other}").json()["usageBlocked"] is False
    body = dict(message=query, tool="auto_retrieval", arguments=dict(query=query, automatic=True))
    receipt = world.request(
        "POST", url + "/turn-receipt", json=body, headers={"Idempotency-Key": "first"}
    )
    assert receipt.json()["turnId"] == world.turn(**body, key="first").json()["turnId"] == original
    if optional_only:
        assert world.turn(**body).status_code == 201
    else:
        assert_paused(site, world.session, query)
    # A pinned active turn occupies the whole first page. The old call still counts.
    if not optional_only:
        world.reserve("manual")
    page = world.request("GET", url, params={"turns_limit": 1}).json()
    assert page["turnsNextCursor"] and original not in [t["turnId"] for t in page["turns"]]
    assert page["usageBlocked"] is not optional_only


def test_pending_after_reservation_still_fails_on_stream(offline):
    site = offline
    world = site.world
    query = "already admitted"
    held = world.reserve(query, tool="auto_retrieval", arguments=dict(query=query, automatic=True))
    site.result = lambda data: (_ for _ in ()).throw(httpx.ReadTimeout("offline answer timeout"))
    assert site.send(CALCULATION[0], key="original") == "failed"
    original = site.turn["turnId"]
    body = dict(
        message=CALCULATION[0],
        tool="auto_retrieval",
        arguments=dict(query=CALCULATION[0], automatic=True),
    )
    url = f"/api/agent/sessions/{world.session}/turn-receipt"
    headers = {"Idempotency-Key": "original"}
    before_lookup = world.ledger.turn(original)
    with patch.object(world.ledger, "reserve_turn", wraps=world.ledger.reserve_turn) as reserve:
        current = world.request("POST", url, json=body, headers=headers)
        legacy = world.request(
            "POST",
            f"/api/agent/sessions/{world.session}/turns",
            json=body,
            headers=headers | {"X-Turn-Receipt-Only": "1"},
        )
        assert current.status_code == 200 and legacy.status_code == 201
        assert current.json() == legacy.json()
        assert current.json()["turnId"] == original
        assert current.json()["settlementState"] == "pending"
        assert world.turn(**body, key="original").json()["turnId"] == original
        reserve.assert_not_called()
    assert world.ledger.turn(original) == before_lookup
    mismatch = world.turn(**body, key="original", references=[])
    assert (
        mismatch.status_code == 409 and mismatch.json()["detail"]["code"] == "idempotency_conflict"
    )
    assert world.turn(**body, owner=matrix.OTHER, session=world.session).status_code == 404
    # An outstanding send can appear after the optimistic read. Let only
    # that first read miss it, then use the real ledger inside the writer.
    pending = policy.pending_session_usage
    reads = []

    def delayed(db, *args):
        reads.append(db.in_transaction)
        return len(reads) > 1 and pending(db, *args)

    before = world.rows("SELECT turn_id FROM wb_agent_usage_ledger ORDER BY turn_id")
    with patch.object(policy, "pending_session_usage", delayed):
        raced = world.turn(**body)
    assert raced.status_code == 409 and raced.json()["detail"]["code"] == "usage_pending"
    assert len(reads) == 2 and reads[-1]
    assert world.rows("SELECT turn_id FROM wb_agent_usage_ledger ORDER BY turn_id") == before
    assert_paused(site, world.session, CALCULATION[0])
    events = frames(world.request("GET", held["eventsUrl"]).content)
    assert any(e["payload"].get("code") == "usage_pending" for e in events)
    assert events[-1]["payload"]["status"] == "failed"
    assert not any(e["payload"].get("text") for e in events)
    assert not world.rows("SELECT * FROM wb_agent_calls WHERE turn_id=?", (held["turnId"],))
    assert site.order == ["classify", "answer"]
    assert world.turn(**body, session=world.new_session()).status_code == 201


@pytest.mark.parametrize("history", [True, False])
def test_pending_answer_continuations_and_explicit_retry_charge_once(offline, history):
    from dataclasses import replace

    site = offline
    session = site.world.new_session(studyId=None)
    if not history:
        site.client.config = site.world.runtime.answer_generator.config = replace(
            site.client.config, history_max_turns=0
        )

    def timeout(data):
        raise httpx.ReadTimeout("offline answer timeout")

    site.result = timeout
    assert site.send(CALCULATION[0], session=session) == "failed"
    tid = site.turn["turnId"]
    url = f"/api/agent/turns/{tid}"
    rows = site.world.rows(
        "SELECT call_id,model_id FROM wb_agent_calls WHERE turn_id=? ORDER BY rowid", (tid,)
    )
    assert [row["model_id"] for row in rows] == ["jev-1.14", "deepseek-v4.1-flash"]
    answer_call_id = rows[1]["call_id"]
    site.result = general("256 MiB。")
    for prompt in ("继续", CALCULATION[1]):
        assert_paused(site, session, prompt)
        assert site.order == ["classify", "answer"]
        pending = site.world.request("GET", url).json()
        assert pending["settlementState"] == "pending" and not pending.get("retryInput")
    for _ in range(2):
        result = site.world.ledger.reconcile_call_usage(
            answer_call_id, input_tokens=30, output_tokens=20, cost_nusd=100000
        )
        assert result["settlement_state"] == "settled"
        assert site.world.ledger.turn(tid)["actual_cost_nusd"] == 100294
    retry = site.world.request("GET", url).json()["retryInput"]
    assert retry and retry["message"] == CALCULATION[0]
    assert site.order == ["classify", "answer"]
    site.result = general("256 MiB。")
    assert site.send(retry.pop("message"), session=session, **retry) == "completed"
    assert site.order == ["classify", "answer", "classify", "answer"]
    assert site.turn["turnId"] != tid
    assert site.events[-1]["payload"]["settlementState"] == "settled"
    assert site.world.ledger.turn(site.turn["turnId"])["actual_cost_nusd"] == 100294
    assert site.world.ledger.turn(tid)["actual_cost_nusd"] == 100294


def test_settled_retry_does_not_revive_a_removed_question(offline):
    site = offline
    site.result = lambda data: (_ for _ in ()).throw(httpx.ReadTimeout("offline answer timeout"))
    assert site.send(CALCULATION[0]) == "failed"
    tid = site.turn["turnId"]
    with site.world.kb.transaction(matrix.OWNER) as db:
        db.execute("DELETE FROM agent_messages WHERE turn_id=? AND role='user'", (tid,))
        db.execute(
            "INSERT INTO kb_tombstones VALUES('message',?,1,1,?)",
            (tid + ":user", site.world.clock()),
        )
    (row,) = site.world.rows(
        "SELECT call_id FROM wb_agent_calls WHERE turn_id=? AND model_id='deepseek-v4.1-flash'",
        (tid,),
    )
    result = site.world.ledger.reconcile_call_usage(
        row["call_id"], input_tokens=30, output_tokens=20, cost_nusd=100000
    )
    assert result["settlement_state"] == "settled"
    status = site.world.request("GET", f"/api/agent/turns/{tid}").json()
    assert not status.get("retryable") and status.get("retryInput") is None
    assert site.order == ["classify", "answer"]


def test_formula_only_is_classified(offline):
    query = KV_SIZE + " 只给出公式"
    offline.result = "2 × L × Hkv × d × T × 元素字节数"
    assert offline.send(query) == "completed"
    assert offline.order == ["classify", "answer"]
    assert query in str(offline.calls[0]) and "256 MiB" not in offline.body


def test_kv_input_contract():
    from research_workbench.agent_runtime.parameter_math import kv_size

    assert "0.5 MiB" in kv_size("KV Cache: L=8, Hkv=2, d=64, T=128, BF16")
    assert "1 MiB" in kv_size("KV cache：层数=8，KV头数=2，头维度=64，序列长度=128，FP32")
    for q in [
        KV_SIZE + " 只给出公式",
        KV_SIZE.replace("L=32", "L=32 tokens"),
        KV_SIZE.replace("d=128", "d=128 tokens"),
        KV_SIZE.replace("Hkv=8", "Hkv=8 token"),
        KV_SIZE.replace("2048", "2048 bytes"),
        KV_SIZE.replace("FP16", "FP16FP32"),
        KV_SIZE.replace("KV Cache", "内存"),
        "计算 " + KV_SIZE,
        KV_SIZE + " 对比论文结论",
        KV_SIZE + " Hkv=2",
        KV_SIZE.replace("32", "-5"),
        KV_SIZE.replace("FP16", ""),
        KV_SIZE.replace("2048", "0"),
        KV_SIZE + " batch=2",
        KV_SIZE + " 实测是多少",
        KV_SIZE.replace("128", "1.28"),
    ]:
        assert kv_size(q) is None


def test_late_receipt_does_not_authorize_retry_of_revoked_selection(worlds, mode):
    from research_workbench.agent_storage.revocation_log import record_revocation

    world, chip = private.selected(worlds)
    site = Offline(world)
    site.result = lambda data: (_ for _ in ()).throw(httpx.ReadTimeout("offline answer timeout"))
    try:
        assert site.send("核对选文", references=[chip]) == "failed"
        tid = site.turn["turnId"]
        (row,) = world.rows(
            "SELECT call_id FROM wb_agent_calls WHERE turn_id=? AND state='sent_unknown'",
            (tid,),
        )
        record_revocation(
            world.kb.data_dir, kind="report", owner_user_id=matrix.OWNER, target_id=chip["reportId"]
        )
        for prompt in ("继续", "请继续核对"):
            assert_paused(site, world.session, prompt)
        for _ in range(2):
            world.ledger.reconcile_call_usage(
                row["call_id"], input_tokens=30, output_tokens=20, cost_nusd=100000
            )
        status = world.request("GET", f"/api/agent/turns/{tid}").json()
        assert status["settlementState"] == "settled"
        assert status["referencesUnavailable"] and not status.get("retryInput")
        assert not status["retryable"] and chip["reportId"] not in str(status)
        assert site.order == ["classify", "expand", "answer"]
        assert world.ledger.turn(tid)["actual_cost_nusd"] == 200294
    finally:
        asyncio.run(site.client.aclose())


def test_optional_replay_failure_cannot_prevent_terminal_accounting(offline, monkeypatch):
    from research_workbench.agent_runtime.engine import AgentRuntimeService
    from research_workbench.agent_storage.revocation_log import RevocationReplayError

    emit = AgentRuntimeService._emit_checked
    attempts = []

    def interrupt(self, state, event_type, payload, *args, **kwargs):
        if event_type == "message.delta" and "费用待核对" in payload.get("text", ""):
            attempts.append(event_type)
            raise RevocationReplayError()
        return emit(self, state, event_type, payload, *args, **kwargs)

    monkeypatch.setattr(AgentRuntimeService, "_emit_checked", interrupt)
    offline.result = lambda data: (_ for _ in ()).throw(httpx.ReadTimeout("offline answer timeout"))
    assert offline.send(CALCULATION[0]) == "failed"
    assert attempts == ["message.delta"] and not offline.body
    assert offline.order == ["classify", "answer"]
    assert offline.ledger[0][1] == "completed" and offline.ledger[1][1] == "sent_unknown"
    tid = offline.turn["turnId"]
    status = offline.world.request("GET", f"/api/agent/turns/{tid}").json()
    assert status["state"] == "failed" and status["settlementState"] == "pending"
    assert not status.get("retryInput")
