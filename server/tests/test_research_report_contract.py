"""Reader contracts and model projections, with physical bindings kept intact."""

import json
import re
from dataclasses import replace
from types import SimpleNamespace

import pytest
import test_long_paper_synthesis as fx

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills.nature_skill_prompts import (
    LEGACY_HEADINGS,
    PAPER_PARTS,
    PAPER_SUBHEADINGS,
    STAGE_PROMPTS,
    build_prompt,
    normalize_output,
    paper_structure_issues,
    span_input,
    split_overfull_slides,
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
    if skill == "paper_reading":
        assert headings == (
            "问题与动机",
            "现有工作的不足",
            "核心想法与设计",
            "实验与结果",
            "总结与边界",
        )
        assert prompt.index("## 问题与动机") < prompt.index("## 总结与边界")
        assert "在 ## 问题与动机 标题下先用 3–5 句直接给出核心结论" in prompt
        assert "### 启发与局限 承接适用范围与待核实" in prompt
    else:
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
        if skill == "paper_reading":
            body = (
                "## 背景与核心问题\n固定内存下如何区分缓存碎片与调度等待造成的性能损失？\n\n"
                "## 机制因果链\n缓存块释放到复用之间的等待可能限制可用容量，需用分配轨迹区分碎片与排队因素。\n\n"
                "## 实验与证据对照\n同硬件基线应固定请求分布和调参次数，同时记录峰值显存与吞吐。\n\n"
                "## 反证与未知\n若缓存已充分复用仍出现容量下降，则碎片解释不足，应检查预留空间和调度开销。\n\n"
                "## 阅读限制\n摘录未给出完整误差范围和全部工况，因此不能将单个观测推广到所有输入长度。"
                "\n视觉未核查。"
            )
        else:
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
                "\n\n".join(f"## {h}\n{contents[h]}" for h in LEGACY_HEADINGS[key])
                + "\n视觉未核查。"
            )
    body += "\n[材料:M1 p.3]"
    canonical = normalize_output(stage, body)
    assert canonical and "[材料:stable-evidence p.3]" in canonical
    _, diagnostic = verify(stage, canonical, stage.materials)
    assert "heading_missing" not in {c["code"] for c in diagnostic["codes"]}


def test_conclusion_first_reading_requires_grounded_design_or_experiment():
    body = fx.fx.nature.body("causal_chain_reading")
    body = body.replace("### 主要结果\n", f"### 主要结果\n[{SID}] ", 1)
    assert body.startswith("## 问题与动机")
    assert complete_reading(body, {SID: {"text": "Fixed load."}})
    assert not complete_reading(body, {})
    assert not complete_reading(body.replace(f"[{SID}]", ""), {SID: {"text": "Fixed load."}})
    opening_only = body.replace(f"[{SID}]", "").replace(
        "### 为什么重要\n", f"### 为什么重要\n[{SID}] "
    )
    assert not complete_reading(opening_only, {SID: {"text": "Fixed load."}})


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
    body = fx.fx.nature.body(key).replace("### 主要结果\n", f"### 主要结果\n[{sid}] ", 1)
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
    assert body.startswith("## 问题与动机") and f"[{SID}]" in body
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
    assert artifact["markdown"].startswith("## 问题与动机")
    excerpts = json.loads(go.payloads[-2]["messages"][1]["content"])["authorizedExcerpts"]
    for excerpt in excerpts:
        assert excerpt["displayName"] and "sourceKey" not in excerpt
        assert f"[{excerpt['sid']}]" not in artifact["markdown"]
    assert "[材料:" in artifact["markdown"]


@pytest.mark.parametrize("skill,key", FINAL_STAGES.items())
def test_final_executor_preserves_literal_quotes_and_drawer_diagnostics(
    runs, paper, go, enabled, skill, key
):
    expected_sids = []
    quotes = (
        "a plan is executable only after its full resource cost is checked.",
        "An untested FP4 setting is not by itself a major defect;",
        "未发现重大缺陷；多数意见不等于本方案可执行。",
    )

    def respond(stage_key):
        if stage_key != key:
            return fx.answer(go, stage_key)
        excerpts = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"]
        sid = excerpts[0]["sid"]
        expected_sids.append(sid)
        body = fx.fx.nature.body(key)
        if skill == "paper_reading":
            body = body.replace("### 主要结果\n", f"### 主要结果\n[{sid}] ", 1)
        body += "\n" + "\n".join(quotes) + f"\n[{sid}]"
        data = dict(
            claims=[],
            budget=dict(
                total=8,
                once=0,
                rows=[dict(cards=32, warmup=0, measurement=10, repeats=3, configs=1, cap=4)],
            ),
        )
        return fx.fx.nature.response(body + "\n```research\n" + json.dumps(data) + "\n```")

    go.failure = respond
    _, run = fx.run_skill(runs, paper, skill)
    assert run["state"] == "completed", run
    with runs.env.kb.connection(fx.fx.OWNER) as db:
        record, artifact = db.execute(
            "SELECT r.body_json, a.body_json FROM research_stage_record r "
            "JOIN agent_skill_artifacts a ON a.artifact_id=r.artifact_id "
            "WHERE r.run_id=? AND r.stage=? AND r.part=0",
            (run["id"], key),
        ).fetchone()
    diag, body = json.loads(record), json.loads(artifact)["markdown"]
    assert body.startswith("## 问题与动机" if skill == "paper_reading" else "## 核心结论") and all(
        quote in body for quote in quotes
    )
    assert "[材料:" in body and all(f"[{sid}]" not in body for sid in expected_sids)
    assert all(
        token not in body
        for token in (
            "【未核实/需回查原文",
            "预算核对：",
            "仅与文中工作比较，未做外部查新",
            "争议与待澄清（指控须人工确认）",
            "待核对：有提议无法",
        )
    )
    codes = {c["code"] for c in diag["codes"]}
    if skill == "method_design":
        assert "budget_exceeded" in codes and diag["experimentBudget"] == dict(
            status="exceeded", executable=False, gpuHours="16", maxGpuHours="8", reduceRows=[1]
        )
    elif skill == "review_diagnosis":
        assert "review_requires_confirmation" in codes
        assert any(
            i["code"] == "review_requires_confirmation" and i["blockId"] == "b0"
            for i in diag["issues"]
        )
    elif skill == "problem_definition":
        assert "single_source_scope" in codes


def _offline_executor(monkeypatch, stage, raw, *, extra=0, report_contract_version=None):
    """Use real output processing with only database gates replaced."""
    import asyncio
    from contextlib import nullcontext

    import httpx

    from research_workbench.agent_runtime.answer_llm import (
        AnswerLLMConfig,
        OpenAICompatibleAnswerLLMClient,
    )
    from research_workbench.agent_skills import nature_skill_executor as executor

    sent = []

    async def handle(request):
        sent.append(json.loads(request.content))
        assert len(sent) == 1
        return fx.fx.nature.response(raw)

    store = SimpleNamespace(
        fenced=lambda *_: nullcontext(
            (
                None,
                None,
                dict(
                    skill_key=stage.skillKey,
                    checkpoint_json=json.dumps(
                        dict(
                            paper=dict(
                                extra=extra,
                                requestBytes=128 * 1024,
                                reportContractVersion=report_contract_version,
                            )
                        )
                    ),
                ),
                None,
            )
        ),
        ledger=SimpleNamespace(mark_call_sent_unknown=lambda *_: None),
        admit_model_request=lambda *_: (),
    )
    monkeypatch.setattr(executor, "checkpoint_route", lambda *_, **__: (None, None))
    monkeypatch.setattr(executor, "frozen_spec", lambda spec, *_, **__: spec)
    monkeypatch.setattr(executor, "stage_final_draft_route", lambda *_, **__: None)
    transport = httpx.MockTransport(handle)
    adapter = executor.NatureSkillExecutor(
        store,
        AnswerLLMConfig(api_key="offline-fixture"),
        client_factory=lambda config: OpenAICompatibleAnswerLLMClient(config, transport=transport),
    )
    monkeypatch.setattr(adapter, "_prepare", lambda *_, **__: dict(call_id="call", turn_id="turn"))
    monkeypatch.setattr(adapter, "_settle", lambda *_, **__: fx.fx.nature.COST)
    return asyncio.run(adapter(stage)), sent


@pytest.mark.parametrize("skill,key", FINAL_STAGES.items())
def test_final_executor_output_pipeline_offline_without_platform_database(monkeypatch, skill, key):
    """Exercise real SSE/extraction/binding/verification; stub only database gates."""
    from research_workbench.agent_skills.workflow_runner import StageInput

    quotes = (
        "a plan is executable only after its full resource cost is checked.",
        "An untested FP4 setting is not by itself a major defect;",
        "未发现重大缺陷；本方案不可执行；majority。",
    )
    coverage = dict(
        scannedPagesBySource={SOURCE: [3]},
        figuresAndTables=[
            dict(
                sourceKey=SOURCE,
                page=3,
                label="Table 3",
                title="Ablation",
                topics=["ablation"],
                complete=True,
            )
        ],
    )
    material = dict(
        sid=SID,
        sourceKey=SOURCE,
        evidenceId="evidence",
        parseVersion="v1",
        revision=1,
        page=3,
        kind="body",
        text="We evaluate throughput.",
        evidenceCoverage=coverage,
    )
    stage = StageInput(
        "run", "research-v2", stage_for(skill, key).stage, 1, "核实原文", (material,), (), skill
    )
    original = fx.fx.nature.body(key)
    if skill == "paper_reading":
        original = original.replace("### 主要结果\n", f"### 主要结果\n[{SID}] ", 1)
    original += "\n" + "\n".join(quotes) + f"\n没有消融实验。 [{SID}]"
    raw = (
        original
        + "\n```research\n"
        + json.dumps(
            dict(
                claims=[],
                budget=dict(
                    total=8,
                    once=0,
                    rows=[dict(cards=32, warmup=0, measurement=10, repeats=3, configs=1, cap=4)],
                ),
            )
        )
        + "\n```"
    )
    result, sent = _offline_executor(monkeypatch, stage, raw)
    assert len(sent) == 1 and sent[0]["model"] == "deepseek-v4.1-flash"
    assert result.markdown == original.replace(f"[{SID}]", "[材料:evidence p.3]")
    assert result.markdown.startswith(
        "## 问题与动机" if skill == "paper_reading" else "## 核心结论"
    ) and all(q in result.markdown for q in quotes)
    assert result.cost_units == fx.fx.nature.COST and result.cited == (SID,)
    diag = result.verification
    locations = next(
        i["recheckLocations"] for i in diag["issues"] if i["code"] == "unverified_absence"
    )
    assert locations == [dict(sourceIndex=1, page=3, label="Table 3", complete=True)]
    assert "sourceKey" not in json.dumps(diag) and SOURCE not in json.dumps(diag)
    codes = {c["code"] for c in diag["codes"]}
    if skill == "method_design":
        assert "budget_exceeded" in codes and diag["experimentBudget"] == dict(
            status="exceeded", executable=False, gpuHours="16", maxGpuHours="8", reduceRows=[1]
        )
    if skill == "review_diagnosis":
        assert "review_requires_confirmation" in codes
    if skill == "problem_definition":
        assert "single_source_scope" in codes


@pytest.mark.parametrize(
    "skill,malformed,prose,expected",
    [
        ("method_design", True, False, "empty_output"),
        ("method_design", False, False, "stop"),
        ("method_design", True, True, "stop"),
        ("review_diagnosis", False, False, "empty_output"),
        ("review_diagnosis", False, True, "stop"),
    ],
)
def test_read_quote_exact_match_and_numeric_fact_gate_without_inotify(
    monkeypatch, skill, malformed, prose, expected
):
    from research_workbench.agent_skills.claim_checks import check
    from research_workbench.agent_skills.workflow_runner import StageExecutionError, StageInput

    quote = (
        "a plan is executable only after its full resource cost is checked."
        if skill == "method_design"
        else "An untested FP4 setting is not by itself a major defect;"
    )
    material = dict(
        sid=SID,
        sourceKey=SOURCE,
        evidenceId="evidence",
        parseVersion="v1",
        revision=1,
        page=3,
        kind="body",
        text=quote + ("." if malformed else ""),
    )
    claim = dict(role="fact", statement=quote, spanIds=[SID])
    supported = not malformed and skill == "method_design"
    assert check(claim, {SID: material}, 1)["status"] == (
        "supported" if supported else "unverified"
    )
    first = WORKFLOWS[skill][0]
    spec = replace(first, stageKey=first.stageKey + "_read_1")
    stage = StageInput("run", "research-v2", spec, 1, "核对补读", (material,), (), skill)
    raw = (
        (f"{quote} [{SID}]\n" if prose else "")
        + "```research\n"
        + json.dumps(
            dict(
                claims=[claim],
                budget=dict(
                    total=1,
                    once=0,
                    rows=[dict(cards=2, warmup=10, measurement=60, repeats=1, configs=1, cap=1)],
                ),
            )
        )
        + "\n```"
    )
    if expected == "empty_output":
        with pytest.raises(StageExecutionError) as caught:
            _offline_executor(monkeypatch, stage, raw, extra=1)
        error = caught.value
        assert error.code == "empty_output" and not error.draft
        assert error.verification["located"] == 0 and error.verification["nextAction"] == "retry"
        assert "bodySource" not in error.verification.get("recovery", {})
        return
    result, sent = _offline_executor(monkeypatch, stage, raw, extra=1)
    assert len(sent) == 1 and quote in result.markdown
    assert result.verification["finish"] == "stop" and result.verification["located"] == 1
    assert result.markdown.count("[材料:evidence p.3]") == 1
    if prose:
        assert result.markdown == f"{quote} [材料:evidence p.3]"
        assert "bodySource" not in result.verification["recovery"]
    else:
        assert result.verification["recovery"]["bodySource"] == "verified_research_appendix"
    codes = {c["code"] for c in result.verification["codes"]}
    assert (
        "budget_exceeded" if skill == "method_design" else "review_requires_confirmation"
    ) in codes


@pytest.mark.parametrize(
    "decorate",
    [
        lambda title: title + "（场景、输入输出与约束）",
        lambda title: title + "：",
        lambda title: "**" + title + "（量化依据）**",
        lambda title: "（1）" + title + "？",
    ],
)
def test_paper_reading_prompt_annotations_in_headings_are_safe(decorate):
    annotated = fx.fx.nature.body("causal_chain_reading")
    for heading in (
        "问题是什么",
        "为什么重要",
        "核心想法",
        "详细设计",
        "实验设置",
        "主要结果",
        "消融与敏感性",
        "适用边界与反证",
        "核心结论",
        "启发与局限",
    ):
        annotated = annotated.replace("### " + heading + "\n", "### " + decorate(heading) + "\n")
    lines = annotated.splitlines(keepends=True)
    for index, line in enumerate(lines):
        if line.startswith("###") and "主要结果" in line:
            lines.insert(index + 1, "[材料:evidence p.3] \n")
            break
    annotated = "".join(lines)
    spans = {SID: dict(text="Fixed load.", evidenceId="evidence", page=3)}
    assert complete_reading(annotated, spans), annotated
    stage = stage_for("paper_reading", "causal_chain_reading")
    _, diag = verify(stage, annotated, [dict(evidenceId="evidence", text="Fixed load.", page=3)])
    assert not {"heading_missing", "subheading_missing"} & {c["code"] for c in diag["codes"]}


def test_reading_prompt_gives_literal_headings_in_their_sections():
    stage = stage_for("paper_reading", "causal_chain_reading")
    prompt = build_prompt(stage).messages[0]["content"]
    headings = [line for line in prompt.splitlines() if line.startswith(("## ", "### "))]
    expected = []
    for title in STAGE_PROMPTS["causal_chain_reading"].headings:
        expected.append("## " + title)
        expected.extend("### " + name for name in PAPER_SUBHEADINGS.get(title, ()))
    assert headings == expected


def test_inline_and_adjacent_labels_require_visible_content_and_grounding():
    stage = stage_for("paper_reading", "causal_chain_reading")
    evidence = dict(evidenceId="evidence", text="Fixed load.", page=3)
    spans = {SID: evidence}
    body = fx.inline_reading(fx.fx.nature.body("causal_chain_reading"))
    assert not complete_reading(body, spans)
    body = body.replace("### 主要结果\n", "### 主要结果\n[材料:evidence p.3] ")
    assert complete_reading(body, spans)
    _, diagnostic = verify(stage, body, [evidence])
    assert not {"thin_section", "subheading_missing"} & {
        item["code"] for item in diagnostic["codes"]
    }
    lead, idea = body.split("**要点**：核心想法一句话——")
    idea, rest = idea.split("### 详细设计")
    for invalid in (
        lead + idea + "### 详细设计" + rest,
        lead + "核心想法：\n### 详细设计" + rest,
        lead + "```\n核心想法：" + idea + "```\n### 详细设计" + rest,
        body.replace("### 适用边界与反证", "### 其它分析"),
        body.replace("### 适用边界与反证", "### 适用边界与反证\n### 空白"),
        body.replace("### 详细设计", "### 详细设计（假）附言"),
    ):
        assert not complete_reading(invalid, spans)


def test_complete_reading_reports_locatable_failure_reasons():
    body = fx.fx.nature.body("causal_chain_reading")
    spans = {SID: {"text": "Fixed load."}}
    issues = []
    assert not complete_reading(body, spans, issues=issues)
    assert issues == [("reading_grounding_missing", 0)]
    issues = []
    assert not complete_reading(body.replace("### 详细设计\n", ""), spans, issues=issues)
    assert issues == [("subheading_missing", 3)]


@pytest.mark.parametrize(("count", "sizes"), [(5, [3, 2]), (8, [4, 4]), (9, [3, 3, 3])])
def test_outline_split_keeps_every_bullet_and_citation_in_order(count, sizes):
    original = fx.fx.nature.outline_body()
    page, rest = original.split("### 第8页｜")
    _, rest = rest.split("### 第9页｜")
    points = [f"- 关键点 {i} [材料:evidence p.{i + 1}]\n" for i in range(count)]
    original = (
        page + "### 第8页｜专家分层\n" + "".join(points) + "\n## 实验与结果\n### 第9页｜" + rest
    )
    repaired = split_overfull_slides(original, 400000)
    assert repaired.count("### 第") == 12 + len(sizes)
    assert [line for line in repaired.splitlines() if line.startswith("- ")] == [
        line for line in original.splitlines() if line.startswith("- ")
    ]
    for i, size in enumerate(sizes):
        section = repaired.split(f"### 第{8 + i}页｜")[1].split("### 第")[0]
        assert section.startswith("专家分层") and section.count("\n- ") == size
    crossref = original.replace("关键点 0", "预算见第12页，原文见第12页，见论文第12页")
    assert f"预算见第{11 + len(sizes)}页，原文见第12页，见论文第12页" in split_overfull_slides(
        crossref, 400000
    )
    assert split_overfull_slides(repaired, 400000) == repaired
    assert split_overfull_slides(original, len(original)) == original
    for rejected in (
        original.replace("第9页", "第10页"),
        original.replace("### 第9页", "### 第7页"),
        original.replace("关键点 0", "主项\n  - 嵌套项"),
    ):
        assert split_overfull_slides(rejected, 400000) == rejected
    extreme = original.replace(points[0], points[0] * 17)
    repaired_extreme = split_overfull_slides(extreme, 400000)
    assert repaired_extreme != extreme
    assert not paper_structure_issues(
        repaired_extreme, "ppt_outline_synthesis", report_contract_version=2
    )
    assert [line for line in repaired_extreme.splitlines() if line.startswith("- ")] == [
        line for line in extreme.splitlines() if line.startswith("- ")
    ]


def _outline_layout(counts, extras):
    page, lines = 0, []
    for part, count in zip(PAPER_PARTS, counts):
        lines.append(f"## {part}")
        for _ in range(count):
            page += 1
            lines.append(f"### 第{page}页｜第{page}节")
            lines.extend(extras.get(page) or ("- 固定条件与结论。", "- 关键数字带条件。"))
            lines.append("")
    return "\n".join(lines) + "视觉未核查。"


@pytest.mark.parametrize(
    "decorate",
    [
        lambda text, page: f"### 第 {page} 页：{text}",
        lambda text, page: f"### **第{page}页｜{text}**",
        lambda text, page: f"### {page}. 第{page}页｜{text}",
    ],
)
def test_outline_repair_accepts_equivalent_headings_and_numbered_bullets(decorate):
    original = fx.fx.nature.outline_body().replace(
        "### 第2页｜",
        "- 固定负载与适用条件。\n- 关键数字带条件。\n- 结论与反例。\n### 第2页｜",
        1,
    )
    lines = []
    for line in original.splitlines():
        match = re.fullmatch(r"### 第(\d+)页｜(.+)", line)
        if match:
            lines.append(decorate(match[2], match[1]))
        elif line.startswith("- "):
            lines.append("1. " + line[2:])
        else:
            lines.append(line)
    candidate = "\n".join(lines) + "\n"
    repaired = split_overfull_slides(candidate, 400000)
    assert repaired != candidate
    assert repaired.count("### 第") == 14
    assert not paper_structure_issues(repaired, "ppt_outline_synthesis", report_contract_version=2)
    assert [
        re.sub(r"^(?:[-*+]|\d+[.)、])\s+", "", line)
        for line in repaired.splitlines()
        if re.match(r"^(?:[-*+]|\d+[.)、])\s+\S", line)
    ] == [
        re.sub(r"^(?:[-*+]|\d+[.)、])\s+", "", line)
        for line in candidate.splitlines()
        if re.match(r"^(?:[-*+]|\d+[.)、])\s+\S", line)
    ]


def test_outline_repair_merges_underfull_page_and_keeps_cap():
    base = fx.fx.nature.outline_body()
    base = base.replace("- 关键数字需与同一基线、硬件和负载绑定。\n", "", 1)
    first, rest = base.split("### 第8页｜", 1)
    base = (
        first
        + "### 第8页｜"
        + rest.replace(
            "- 关键数字需与同一基线、硬件和负载绑定。\n",
            "- 关键数字需与同一基线、硬件和负载绑定。\n"
            "- 消融覆盖成本模型与水位线。\n"
            "- 反例保留条件差异。\n"
            "- 结论限定在已测工况。\n",
            1,
        )
    )
    repaired = split_overfull_slides(base, 400000)
    assert repaired != base
    assert not paper_structure_issues(repaired, "ppt_outline_synthesis", report_contract_version=2)
    assert repaired.count("### 第") == 13
    merged_header = next(line for line in repaired.splitlines() if line.startswith("### 第1页｜"))
    assert "标题与定位" in merged_header and "问题是什么" in merged_header
    assert [line for line in repaired.splitlines() if line.startswith("- ")] == [
        line for line in base.splitlines() if line.startswith("- ")
    ]


def test_outline_repair_rebalances_sixteen_pages_without_losing_points():
    extra = ["- 补充要点一：固定负载。", "- 补充要点二：同预算对照。", "- 补充要点三：待核实边界。"]
    original = _outline_layout(
        (4, 3, 3, 4, 2), {3: extra + ["- 固定条件与结论。", "- 关键数字带条件。"]}
    )
    repaired = split_overfull_slides(original, 400000)
    assert repaired != original
    assert not paper_structure_issues(repaired, "ppt_outline_synthesis", report_contract_version=2)
    assert repaired.count("### 第") == 16
    assert [line for line in repaired.splitlines() if line.startswith("- ")] == [
        line for line in original.splitlines() if line.startswith("- ")
    ]


def test_outline_repair_preserves_draft_when_cap_cannot_hold_all_splits():
    original = _outline_layout(
        (4, 3, 3, 4, 2),
        {page: [f"- 第{page}页要点 {i}。" for i in range(5)] for page in range(1, 17)},
    )
    assert split_overfull_slides(original, 400000) == original


def test_paper_reading_five_part_h3_numbering_and_ppt_outline_diagnostics():
    stage = stage_for("paper_reading", "causal_chain_reading")
    materials = [dict(evidenceId="evidence", text="Fixed load.", page=3)]
    body = fx.fx.nature.body("causal_chain_reading").replace(
        "### 主要结果\n", "### 主要结果\n[材料:evidence p.3] ", 1
    )
    spans = {SID: {"text": "Fixed load.", "evidenceId": "evidence", "page": 3}}
    assert complete_reading(body, spans)
    numbered = (
        body.replace("## 问题与动机", "## 1. 问题与动机")
        .replace("### 问题是什么", "### （1）问题是什么")
        .replace("## 实验与结果", "## 四、实验与结果")
    )
    assert complete_reading(numbered, spans)
    for candidate in (body, numbered):
        _, diag = verify(stage, candidate, materials)
        codes = {c["code"] for c in diag["codes"]}
        assert not {"heading_missing", "subheading_missing"} & codes

    missing_h3 = body.replace("### 详细设计\n", "")
    assert not complete_reading(missing_h3, spans)
    _, diag = verify(stage, missing_h3, materials)
    assert "subheading_missing" in {c["code"] for c in diag["codes"]}
    assert diag["missingSubheadings"] == ["详细设计"]

    extra_h2 = body + "\n\n## 审稿意见\n额外内容不能放行。"
    assert not complete_reading(extra_h2, spans)
    _, diag = verify(stage, extra_h2, materials)
    assert "heading_missing" in {c["code"] for c in diag["codes"]}

    outline_stage = stage_for("paper_reading", "ppt_outline_synthesis")
    outline = fx.fx.nature.outline_body() + "\n[材料:evidence p.3]"
    assert normalize_output(outline_stage, outline, materials=materials) is not None
    _, diag = verify(outline_stage, outline, materials)
    codes = {c["code"] for c in diag["codes"]}
    assert (
        not {"heading_missing", "subheading_missing", "ppt_pages_invalid", "ppt_points_invalid"}
        & codes
    )

    bad_points = outline.replace("- 关键数字需与同一基线、硬件和负载绑定。\n", "", 1)
    assert normalize_output(outline_stage, bad_points, materials=materials) is None
    _, diag = verify(outline_stage, bad_points, materials)
    assert "ppt_points_invalid" in {c["code"] for c in diag["codes"]}

    bad_pages = outline[: outline.index("### 第13页")] + "\n视觉未核查。\n[材料:evidence p.3]"
    assert normalize_output(outline_stage, bad_pages, materials=materials) is None
    _, diag = verify(outline_stage, bad_pages, materials)
    assert "ppt_pages_invalid" in {c["code"] for c in diag["codes"]}


def test_paper_reading_evidence_order_caps_deep_design_after_priorities():
    spans = {
        "m1": dict(
            text="background motivation text",
            kind="body",
            sectionPath=["1 Introduction"],
            sourceKey="S",
        ),
        "m2": dict(
            text="second motivation paragraph",
            kind="body",
            sectionPath=["1 Introduction"],
            sourceKey="S",
        ),
        "table": dict(
            text="Table 1 results",
            kind="table",
            sectionPath=["5 Experiments"],
            sourceKey="S",
        ),
        "counter": dict(
            text="However ablation shows a counterexample",
            kind="body",
            sectionPath=["5 Experiments"],
            sourceKey="S",
        ),
        "hit": dict(
            text="queryword result", kind="body", sectionPath=["5 Experiments"], sourceKey="S"
        ),
    }
    for index in range(8):
        spans[f"d{index}"] = dict(
            text=f"deep design detail {index}",
            kind="body",
            sectionPath=["3 Method", "3.2 Design"],
            sourceKey="S",
        )
    ordered = packets.order(spans, "queryword", skill="paper_reading")
    priority = max(ordered.index(key) for key in ("table", "counter", "hit", "m2"))
    assert ordered.index("d7") > priority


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
