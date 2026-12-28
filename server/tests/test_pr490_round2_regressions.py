"""Offline regressions for the second independent PR 490 review."""

import json
from time import monotonic
from types import SimpleNamespace as NS

import pytest
import test_report_packet_budgets as budget
import test_research_report_contract as contract

from research_workbench.agent_skills import evidence_packet as packets
from research_workbench.agent_skills import nature_skill_prompts as prompts
from research_workbench.agent_skills.output_verification import (
    complete_reading,
    normalize_research_citations,
    parse_research_citations,
    verify,
)
from research_workbench.agent_skills.workflow_runner import StageExecutionError, StageInput
from research_workbench.agent_skills.workflow_specs import WORKFLOWS

SID, OTHER = "12345678abcdef01", "12345678fedcba98"
SPANS = {
    sid: dict(
        sid=sid,
        evidenceId=f"M{index}",
        sourceKey="source",
        page=6 + index,
        kind="body",
        text="We evaluate throughput under fixed load.",
    )
    for index, sid in enumerate((SID, OTHER), 1)
}


def reading(reference=None):
    raw = contract.fx.fx.nature.body("causal_chain_reading")
    return raw.replace("### 主要结果\n", "### 主要结果\n" + (reference or f"[{SID}]") + " ")


def stage(key="causal_chain_reading", skill="paper_reading"):
    spec = next(spec for spec in WORKFLOWS[skill] if spec.stageKey == key)
    return StageInput("run", "research-v2", spec, 1, "核实原文", tuple(SPANS.values()), (), skill)


def execute(monkeypatch, raw, key="causal_chain_reading", *, version=2, skill="paper_reading"):
    return contract._offline_executor(
        monkeypatch,
        stage(key, skill),
        raw + '\n```research\n{"claims":[]}\n```',
        report_contract_version=version,
    )[0]


def outline(count=12, parts=prompts.PAPER_PARTS):
    page, sections = 0, []
    for index, part in enumerate(parts):
        sections.append(f"## {part}\n")
        for _ in range(2 if index < len(parts) - 1 else count - page):
            page += 1
            sections.append(
                f"### 第{page}页｜汇报要点\n- 固定负载与比较条件。\n- 关键结果与适用边界。\n"
            )
    return "".join(sections) + f"[{SID}]"


@pytest.mark.parametrize(
    "reference",
    [
        f"arr[{SID}]",
        f"$x[{SID}]$",
        f"[{SID}](https://x)",
        f"[text][{SID}]\n\n[{SID}]: https://x\n",
        f"$$\n[{SID}]\n$$",
        "[材料:M1 p.99]",
    ],
)
@pytest.mark.parametrize("critical_section", ["实验与结果", "核心想法与设计"])
def test_key_section_requires_a_truly_located_body_reference(
    monkeypatch, reference, critical_section
):
    raw = reading(reference) + f"\n[{OTHER}]"
    if critical_section == "核心想法与设计":
        raw = (
            reading("无可定位依据").replace("### 核心想法\n", "### 核心想法\n" + reference + " ")
            + f"\n[{OTHER}]"
        )
    parsed = parse_research_citations(raw, SPANS)
    assert not complete_reading(raw, SPANS, citations=parsed, report_contract_version=2)
    assert all(record.section == "总结与边界" for record in parsed.records if record.located)
    with pytest.raises(StageExecutionError) as caught:
        execute(monkeypatch, raw)
    assert caught.value.code == "stage_output_invalid"
    assert caught.value.verification["located"] == 1
    if "p.99" in reference:
        assert "page_outside_packet" in {
            code["code"] for code in caught.value.verification["codes"]
        }


@pytest.mark.parametrize("skill", WORKFLOWS)
@pytest.mark.parametrize(
    "raw",
    [
        f"[text][{SID}]\n\n[{SID}]: https://x",
        "[text][12345678]",
        f"[{SID}][]\n\n[{SID}]: https://x",
        f"[{SID}]\n\n[{SID}]: https://x",
        f"$$\n[{SID}]\n$$",
        f"`[{SID}]`\n~~~\n[{SID}]\n~~~",
        f"\\[{SID}\\] arr[{SID}]",
    ],
)
def test_all_four_skills_preserve_markdown_links_and_multiline_math(monkeypatch, skill, raw):
    parsed = parse_research_citations(raw, SPANS)
    assert parsed.markdown == raw and not parsed.cited and not parsed.records and not parsed.issues
    current = NS(
        stage=WORKFLOWS[skill][0], skillKey=skill, workflowVersion="research-v2", attempt=1
    )
    rendered, diag = verify(current, raw, tuple(SPANS.values()), citations=parsed)
    assert rendered == raw and diag["located"] == 0
    assert "[待核对页码]" not in rendered
    result = execute(monkeypatch, raw, WORKFLOWS[skill][0].stageKey, skill=skill)
    assert result.markdown == raw and result.cited == () and result.verification["located"] == 0


def test_reference_records_share_rendered_cited_and_located_data(monkeypatch):
    raw = reading(f"[{SID}] [材料:M2 p.8] [材料:M1 p.99]")
    parsed = parse_research_citations(raw, SPANS)
    assert parsed.cited == {SID, OTHER}
    assert [(record.section, record.located) for record in parsed.records] == [
        ("实验与结果", True),
        ("实验与结果", True),
        ("实验与结果", False),
    ]
    for record in parsed.records:
        assert raw[record.start : record.end].startswith("[")
    result = execute(monkeypatch, raw)
    assert set(result.cited) == parsed.cited
    assert result.verification["located"] == sum(record.located for record in parsed.records)
    assert result.markdown.count("[待核对页码]") == 1


def historical_reading(headings):
    bodies = (
        "固定预算下缓存碎片增加排队时间和尾延迟，需要调整资源复用策略。",
        f"分块调度能减少长请求阻塞，并依据优先级分配空闲通道。 [{SID}]",
        "固定负载下比较吞吐和尾延迟，测量值必须绑定硬件与基线。",
        "突发请求可能抵消上述收益，负载变化仍需要额外验证。",
        "异构设备复用和显存上限未知，视觉未核查，不推断未测配置。",
    )
    return "\n".join(
        f"## {heading}\n{body}" for heading, body in zip(headings, bodies, strict=True)
    )


@pytest.mark.parametrize(
    "headings",
    [
        prompts.MAIN_PAPER_HEADINGS,
        ("背景与核心问题", *prompts.LEGACY_HEADINGS["causal_chain_reading"]),
    ],
)
def test_two_historical_contracts_reverify_and_execute_but_new_plans_reject(monkeypatch, headings):
    raw = historical_reading(headings)
    assert complete_reading(raw, SPANS)
    legacy = execute(monkeypatch, raw, version=None)
    assert legacy.verification["finish"] == "stop" and set(legacy.cited) == {SID}
    assert "heading_missing" not in {item["code"] for item in legacy.verification["codes"]}
    assert not complete_reading(raw, SPANS, report_contract_version=2)
    with pytest.raises(StageExecutionError, match="stage_output_invalid"):
        execute(monkeypatch, raw, version=2)


@pytest.mark.parametrize(
    "draft_headings",
    [
        prompts.MAIN_PAPER_HEADINGS,
        ("背景与核心问题", *prompts.LEGACY_HEADINGS["causal_chain_reading"]),
    ],
)
def test_22000_window_selects_real_material_and_prior_draft(monkeypatch, draft_headings):
    spans, issues = budget.paper_spans(5, 60)
    assert len(spans) == 300
    store, db, manifest, row, specs, plan = budget.packet_setup(monkeypatch, spans, issues)
    assert plan["reportContractVersion"] == 2
    manifest.query = "q"
    db.previous = [dict(spanIds=list(spans))]
    db.prior = historical_reading(draft_headings)
    plan["window"] = 22000
    row["checkpoint_json"] = json.dumps(dict(paper=plan))
    items, cursor, _, _ = packets.build(store, db, manifest, row, specs[1])
    assert len(items) >= 6 and cursor
    assert specs[1].max_output_tokens == 12288 and packets.FRAME_TOKENS == 1024
    current = NS(
        stage=specs[1],
        skillKey="paper_reading",
        workflowVersion="research-v2",
        query="q",
        materials=items,
        completedArtifacts=(),
    )
    messages = prompts.build_prompt(current).messages
    assert len(messages[0]["content"].encode()) <= 6500
    assert packets.message_tokens(messages) + 12288 <= 22000
    assert packets.size(messages) + packets.FRAME_BYTES <= plan["requestBytes"]
    assert items[0]["priorDrafts"] and all(
        item["text"] == spans[item["sid"]]["text"] for item in items
    )


def test_oversized_query_refused_before_freeze_or_empty_packet(monkeypatch):
    from fastapi import HTTPException

    spans, issues = budget.paper_spans(1, 2)
    store, db, manifest, row, specs, plan = budget.packet_setup(monkeypatch, spans, issues)
    store.paper_window = plan["window"] = 22000
    manifest.query = "过长问题" * 10000
    with pytest.raises(HTTPException) as caught:
        packets.freeze(
            store, db, manifest, specs, {"estimatedMaxCalls": 100}, skill="paper_reading"
        )
    assert caught.value.detail["code"] == "packet_budget_exhausted"
    row["checkpoint_json"] = json.dumps(dict(paper=plan))
    with pytest.raises(HTTPException) as caught:
        packets.build(store, db, manifest, row, specs[1])
    assert caught.value.detail["code"] == "packet_budget_exhausted"


def method_spans(source="S"):
    result = {
        f"{source}-method-{n}": dict(
            sid=f"{n:016x}",
            sourceKey=source,
            evidenceId=source,
            page=1,
            text=f"Mechanism detail {n}.",
            kind="body",
            sectionPath=["Paper", f"Method {n}"],
        )
        for n in range(40)
    }
    for name, path, text, kind in (
        ("abstract", "Abstract", "Summary of paper.", "body"),
        ("intro", "Introduction", "Motivation and challenge.", "body"),
        ("hit", "Discussion", "Specific workloads query hit.", "body"),
        ("table", "Results", "Table 1 results.", "table"),
        ("counter", "Discussion", "However counterevidence changes results.", "body"),
        ("limit", "Limitations", "Hardware scope is limited.", "body"),
    ):
        result[f"{source}-{name}"] = dict(
            sid=f"{len(result):016x}",
            sourceKey=source,
            evidenceId=source,
            page=1,
            text=text,
            kind=kind,
            sectionPath=["Paper", path],
        )
    for number, span in enumerate(result.values()):
        span.update(
            paragraph=number,
            start=number * 100,
            end=number * 100 + len(span["text"]),
            parseVersion="v1",
            revision="v1",
            textHash=str(number),
            locationId=f"loc-{number}",
        )
    return result


def test_different_method_paths_share_quota_and_sources_rotate(monkeypatch):
    spans = method_spans()
    priorities = [f"S-{name}" for name in ("abstract", "intro", "hit", "table", "counter", "limit")]
    assert packets.order(spans, "workloads", skill="paper_reading")[:6] == priorities
    both = spans | method_spans("T")
    assert [
        both[sid]["sourceKey"]
        for sid in packets.order(both, "workloads", skill="paper_reading")[:12]
    ] == ["S", "T"] * 6
    store, db, manifest, row, specs, plan = budget.packet_setup(monkeypatch, spans, {})
    manifest.query = "workloads"
    plan["window"] = 22000
    row["checkpoint_json"] = json.dumps(dict(paper=plan))
    items, cursor, _, _ = packets.build(store, db, manifest, row, specs[0])
    assert cursor and set(priorities) <= {
        key for key, span in spans.items() if any(item["sid"] == span["sid"] for item in items)
    }
    assert all("Method" not in " ".join(item["sectionPath"]) for item in items[:6])


@pytest.mark.parametrize(
    "raw",
    [
        outline(parts=prompts.PAPER_PARTS[:-1]),
        outline() + "\n## 现有工作的不足\n### 第13页\n- 要点一\n- 要点二\n",
    ],
)
def test_ppt_missing_or_backwards_part_is_terminal_format_failure(monkeypatch, raw):
    with pytest.raises(StageExecutionError) as caught:
        execute(monkeypatch, raw, "ppt_outline_synthesis")
    assert caught.value.code == "stage_output_invalid"
    assert "ppt_pages_invalid" in {item["code"] for item in caught.value.verification["codes"]}


def test_hierarchical_headings_and_substantive_comparison(monkeypatch):
    raw = (
        reading()
        .replace("### 问题是什么", "### 1.1 问题是什么")
        .replace("### 详细设计", "### 3.2 详细设计")
        .replace("## 问题与动机", "## 1. 问题与动机")
    )
    assert complete_reading(raw, SPANS, report_contract_version=2)
    assert execute(monkeypatch, raw).verification["finish"] == "stop"
    start, end = raw.index("## 现有工作的不足"), raw.index("## 核心想法与设计")
    invalid = raw[:start] + "## 现有工作的不足\n甲乙丙丁戊己庚辛\n" + raw[end:]
    assert not complete_reading(invalid, SPANS, report_contract_version=2)
    with pytest.raises(StageExecutionError, match="stage_output_invalid"):
        execute(monkeypatch, invalid)


def test_external_uuids_and_hex_examples_preserved_with_bounded_long_scan():
    uuid = "22345678-1234-1234-1234-123456789abc"
    spans = {
        SID: SPANS[SID]
        | dict(
            text=f"External example [{uuid}]",
            url=f"https://x/{uuid}",
            sourceKey=f"https://x/{uuid}",
        )
    }
    raw = f"示例 [{uuid}] 和 [abcdef12...]"
    assert normalize_research_citations(raw, spans) == (raw, set(), [])
    start = monotonic()
    result = parse_research_citations((f"[12345678] [{uuid}]\n" * 8000), spans)
    assert len(result.issues) == 8000 and not result.cited
    assert monotonic() - start < 4
