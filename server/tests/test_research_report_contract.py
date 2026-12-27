"""Reader contracts and model projections, with physical bindings kept intact."""

import json
from dataclasses import replace
from types import SimpleNamespace

import pytest
import test_long_paper_synthesis as fx

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.nature_skill_prompts import (
    LEGACY_HEADINGS,
    STAGE_PROMPTS,
    build_prompt,
    normalize_output,
    span_input,
)
from research_workbench.agent_skills.output_verification import complete_reading, verify
from research_workbench.agent_skills.paper_index import digest, scan
from research_workbench.agent_skills.workflow_specs import WORKFLOWS

env, evidence, manifests, runs, no_network, paper, go, enabled = (
    fx.env,
    fx.evidence,
    fx.manifests,
    fx.runs,
    fx.no_network,
    fx.paper,
    fx.go,
    fx.enabled,
)

FINAL_STAGES = {
    "paper_reading": "causal_chain_reading",
    "problem_definition": "route_card_drafting",
    "method_design": "minimal_experiment_plan",
    "review_diagnosis": "weakness_and_rebuttal_diagnosis",
}
SOURCE = "local_file:00000000-1111-4222-8333-444444444444"
SID = "0123456789abcdef"


def stage_for(skill, key, *, version="research-v2", materials=()):
    spec = next(s for s in WORKFLOWS[skill] if s.stageKey == key)
    return SimpleNamespace(
        stage=spec,
        skillKey=skill,
        workflowVersion=version,
        query="如何降低排队延迟？",
        materials=materials,
        completedArtifacts=(),
        attempt=1,
        runId="run",
    )


@pytest.mark.parametrize("skill,key", FINAL_STAGES.items())
def test_final_reports_answer_first_with_reader_contract(skill, key):
    stage = stage_for(skill, key)
    prompt = build_prompt(stage).messages[0]["content"]
    headings = STAGE_PROMPTS[key].headings
    assert headings[0] == "核心结论" and headings[-1] == "适用范围与待核实"
    assert prompt.index("## 核心结论") < prompt.index("## 适用范围与待核实")
    for instruction in (
        "3–5 句",
        "2–3 条",
        "不硬凑",
        "不要以材料范围",
        "就近绑定",
        "人类可读材料名称",
    ):
        assert instruction in prompt
    assert "先写 ## 背景与核心问题" not in prompt
    assert "必须对照 evidenceCoverage" not in prompt
    for instruction in (
        "对照当前已授权原文摘录自审自纠",
        "跨条件绝不混推收益",
        "修正前稿错误",
        "预算与明细矛盾或超额时不得声称可执行",
        "未见图像、图表或完整视觉证据绝不宣称已核实",
        "区间跨零不得断言确定收益",
    ):
        assert instruction in prompt
    for token in (
        "local_file:",
        "UUID",
        "裸 16 位",
        "evidenceCoverage",
        "scannedPagesBySource",
        "figuresAndTables",
        "sourceGaps",
        "directoryTruncated",
    ):
        assert token in prompt  # The prohibition, never a request to repeat them.


def test_ingest_supplement_ppt_and_targeted_turn_keep_their_scope():
    for skill, specs in WORKFLOWS.items():
        ingest = stage_for(skill, specs[0].stageKey)
        assert "## 核心结论" not in build_prompt(ingest).messages[0]["content"]
        ingest.stage = replace(specs[0], stageKey=specs[0].stageKey + "_read_1")
        prompt = build_prompt(ingest).messages[0]["content"]
        assert "增量补充" in prompt and "## 核心结论" not in prompt
    ppt = build_prompt(stage_for("paper_reading", "ppt_outline_synthesis")).messages[0]["content"]
    assert "12–16 页" in ppt and "## 核心结论" not in ppt
    turn = stage_for("paper_reading", "causal_chain_reading")
    turn.stage = replace(turn.stage, turn="revise")
    prompt = build_prompt(turn).messages[0]["content"]
    assert "仅输出替换目标段" in prompt and "## 核心结论" not in prompt
    assert "成稿前必须" not in prompt
    assert "成稿前必须" not in ppt


def test_span_projection_has_name_and_readable_hints_without_mutating_source():
    span = dict(
        sid=SID,
        sourceKey=SOURCE,
        evidenceId="evidence",
        parseVersion="v1",
        revision="v1",
        locationId="loc",
        text="Fixed load reduces queue delay.",
        page=3,
        start=0,
        end=35,
        textHash="hash",
        displayName="分块调度论文.pdf",
        evidenceCoverage=dict(
            scannedPagesBySource={SOURCE: [1, 2, 3]},
            figuresAndTables=[
                dict(sourceKey=SOURCE, page=3, label="Table 1", title="Latency", complete=False)
            ],
            sourceGaps=[
                dict(sourceKey=SOURCE, reason="oversize_table", remainingRows=10, deferred=True)
            ],
            tableFragments=[
                dict(sourceKey=SOURCE, group=SID, totalRows=12, selectedRows=2, remainingRows=10)
            ],
            directoryTruncated=True,
        ),
    )
    before = digest(span)
    stage = stage_for("paper_reading", "causal_chain_reading", materials=(span,))
    context = build_prompt(stage)
    projected = json.loads(context.messages[1]["content"])["authorizedExcerpts"][0]
    assert projected["displayName"] == "分块调度论文.pdf" and projected["sid"] == SID
    hints = projected["材料阅读提示"]
    assert hints["扫描页码"] == ["分块调度论文.pdf：1,2,3"]
    assert hints["图表目录"][0]["本包原文完整"] is False
    assert hints["材料缺口"][0]["待补行数"] == 10 and "目录说明" in hints
    wire = context.messages[1]["content"]
    for private in (
        SOURCE,
        "sourceKey",
        "evidenceId",
        "evidenceCoverage",
        "scannedPagesBySource",
        "figuresAndTables",
        "sourceGaps",
        "directoryTruncated",
        "textHash",
        "locationId",
    ):
        assert private not in wire
    assert context.materials[0] is span and digest(span) == before
    assert span_input(span)["displayName"] == "分块调度论文.pdf"


def test_v1_projection_keeps_locators_and_receipt_envelope_server_side():
    original = dict(
        sourceKey=SOURCE,
        evidenceId="evidence",
        locationId="pinned-location",
        endLocationId="last-location",
        page=3,
        text="Fixed load.",
        truncated=True,
        displayName="分块调度论文.pdf",
    )
    stage = stage_for("paper_reading", "causal_chain_reading", version="v1", materials=(original,))
    before = digest(original)
    context = build_prompt(stage)
    projected = json.loads(context.messages[1]["content"])["authorizedExcerpts"][0]
    assert SOURCE not in context.messages[1]["content"] and "sourceKey" not in projected
    assert projected["displayName"] == "分块调度论文.pdf"
    assert (
        projected["locationId"] == "pinned-location"
        and projected["endLocationId"] == "last-location"
    )
    assert projected["truncated"] and projected["evidenceId"] == "evidence"
    assert digest(context.materials[0]) == before


@pytest.mark.parametrize("skill,key", FINAL_STAGES.items())
@pytest.mark.parametrize("legacy", [False, True])
def test_new_and_legacy_reports_keep_structure_and_canonical_citations(skill, key, legacy):
    stage = stage_for(
        skill,
        key,
        version="v1",
        materials=(dict(evidenceId="stable-evidence", page=3, text="original"),),
    )
    body = fx.fx.nature.body(key)
    if legacy:
        # Exercise the actual old contract rather than deriving it from the new headings.
        current = STAGE_PROMPTS[key].headings
        sections = body.split("\n\n")
        contents = {h: sections[n].split("\n", 1)[1] for n, h in enumerate(current)}
        contents.update(
            {
                "阅读限制": "图形尚未核查，且缺少峰值负载下的显存记录，不能据此估算最大容量。",
                "证据边界与未知": "当前材料缺少跨设备测试，因而无法把已有性能结果推广到其他平台。",
            }
        )
        body = (
            "\n\n".join(f"## {h}\n{contents[h]}" for h in LEGACY_HEADINGS[key]) + "\n视觉未核查。"
        )
    body += "\n[材料:M1 p.3]"
    canonical = normalize_output(stage, body)
    assert canonical and "[材料:stable-evidence p.3]" in canonical
    _, diagnostic = verify(stage, canonical, stage.materials)
    assert "heading_missing" not in {c["code"] for c in diagnostic["codes"]}


def test_conclusion_first_reading_requires_grounded_mechanism_or_experiment():
    body = fx.fx.nature.body("causal_chain_reading")
    body = body.replace("## 实验与证据对照", f"[{SID}]\n## 实验与证据对照")
    assert body.startswith("## 核心结论")
    assert complete_reading(body, {SID: {"text": "Fixed load."}})
    assert not complete_reading(body, {})
    assert not complete_reading(body.replace(f"[{SID}]", ""), {SID: {"text": "Fixed load."}})


def test_reader_names_do_not_change_physical_sid_or_frozen_index():
    material = SimpleNamespace(sourceKey=SOURCE, pinnedRevision="v1", evidenceId="e")
    spans, _ = scan(material, [("loc", 3, "Fixed load.", {})], {3})
    original = {s["sid"]: s for s in spans}
    before = digest(original)

    class Database:
        def execute(self, query, args):
            assert args == (SOURCE[11:], "v1")
            return SimpleNamespace(fetchone=lambda: ("分块调度论文.pdf",))

    material.selected = True
    named = packets.named_spans(Database(), SimpleNamespace(materials=[material]), original)
    assert digest(original) == before and "displayName" not in spans[0]
    assert named[spans[0]["sid"]]["displayName"] == "分块调度论文.pdf"
    assert (
        named[spans[0]["sid"]]["sid"]
        == digest(
            {
                k: spans[0][k]
                for k in (
                    "sourceKey",
                    "parseVersion",
                    "page",
                    "locationId",
                    "start",
                    "end",
                    "textHash",
                )
            }
        )[:16]
    )


def conclusion_first_answer(go, key):
    if key != "causal_chain_reading":
        return fx.answer(go, key)
    excerpts = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
    sid = excerpts[0]["sid"]
    body = fx.fx.nature.body(key).replace("## 实验与证据对照", f"[{sid}]\n## 实验与证据对照")
    return fx.fx.nature.response(body + '\n```research\n{"claims":[]}\n```')


def test_final_mock_really_returns_conclusion_first_and_current_sid():
    go = SimpleNamespace(
        payloads=[
            dict(messages=[{}, dict(content=json.dumps(dict(authorizedExcerpts=[dict(sid=SID)])))])
        ]
    )
    response = conclusion_first_answer(go, "causal_chain_reading")
    body = "".join(
        json.loads(line[6:])["choices"][0].get("delta", {}).get("content", "")
        for line in response.text.splitlines()
        if line.startswith("data: {") and json.loads(line[6:]).get("choices")
    )
    assert body.startswith("## 核心结论") and f"[{SID}]" in body
    assert complete_reading(body, {SID: {"text": "Fixed load."}})


def test_new_reading_contract_real_executor_keeps_authorized_sid_binding(runs, paper, go, enabled):
    go.failure = lambda key: conclusion_first_answer(go, key)
    _, run = fx.run_skill(runs, paper, "paper_reading")
    assert run["state"] == "completed", run
    note = next(
        a for a in run["artifacts"] if a["kind"] == "reading_note" and a["state"] == "ready"
    )
    artifact = fx.call(
        runs, "GET", f"/api/agent/skill-runs/{run['id']}/artifacts/{note['id']}"
    ).json()
    assert artifact["markdown"].startswith("## 核心结论")
    excerpts = json.loads(go.payloads[-2]["messages"][1]["content"])["authorizedExcerpts"]
    for excerpt in excerpts:
        assert excerpt["displayName"] and "sourceKey" not in excerpt
        assert f"[{excerpt['sid']}]" not in artifact["markdown"]
    assert "[材料:" in artifact["markdown"]


@pytest.mark.parametrize("skill,key", FINAL_STAGES.items())
def test_final_route_real_source_fences_and_durable_billing(
    runs, paper, go, enabled, monkeypatch, skill, key
):
    import test_nature_skill_executor as nature

    runs.runs.final_draft_model = runs.manifests.final_draft_model = "kimi-k2.5"
    runs.manifests.packet_config = runs.runner.executor.config

    async def handle(request):
        await request.extensions["trace"]("connection.connect_tcp.started", {})
        payload = json.loads(request.content)
        stage_key = payload["messages"][0]["content"].split("当前阶段：")[1].splitlines()[0]
        expected = "kimi-k2.5" if stage_key == key else "deepseek-v4.1-flash"
        assert payload["model"] == expected
        go.calls.append(stage_key)
        go.payloads.append(payload)
        return conclusion_first_answer(go, stage_key)

    monkeypatch.setattr(go, "handle", handle)
    _, run = fx.run_skill(runs, paper, skill)
    assert run["state"] == "completed", run
    plan = fx.checkpoint_for(runs.env, run)["paper"]
    assert plan["finalDraftRoute"]["canonical"] == "moonshotai/kimi-k2.5"
    assert len(go.calls) == len(run["completedStages"]) == len(set(go.calls))
    physical = nature.calls(runs)
    attempts = nature.attempts(runs)
    assert len(physical) == len(attempts) == len(go.calls)
    for attempt in attempts:
        turn = "nature-skill:" + runs.runs.model_call_key(
            nature.OWNER, run["id"], "research-v2", attempt["stage"], attempt["attempt"]
        )
        row = next(row for row in physical if row["turn_id"] == turn)
        expected = "kimi-k2.5" if attempt["stage"] == key else "deepseek-v4.1-flash"
        assert row["model_id"] == expected
        assert row["canonical_id"] == (
            "moonshotai/kimi-k2.5" if expected == "kimi-k2.5" else "opencode/" + expected
        )
        assert row["price_version"] == "opencode-go-list-cost-v1"
        assert row["cost_nusd"] == attempt["cost_units"] == nature.COST
        assert attempt["billing_state"] == "settled"
