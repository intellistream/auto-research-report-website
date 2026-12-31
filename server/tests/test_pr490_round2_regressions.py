"""Offline regressions for the second independent PR 490 review."""

import json
from dataclasses import replace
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


def _fix2_execute(monkeypatch, current, raw, *, plan=None, cap=16384, reason="stop"):
    """Real SSE/extraction/verification and frozen budgets; no control DB."""
    import asyncio
    from contextlib import nullcontext

    import httpx

    from research_workbench.agent_runtime.answer_llm import (
        AnswerLLMConfig,
        OpenAICompatibleAnswerLLMClient,
    )
    from research_workbench.agent_skills import nature_skill_executor as executor

    plan = plan or dict(
        extra=0,
        requestBytes=131072,
        reportContractVersion=2,
        output={spec.stageKey: spec.max_output_tokens for spec in WORKFLOWS[current.skillKey]},
    )
    payloads = []

    def handle(request):
        payloads.append(json.loads(request.content))
        return contract.fx.fx.nature.response(raw, single=True, reason=reason)

    store = NS(
        fenced=lambda *_: nullcontext(
            (
                None,
                None,
                dict(skill_key=current.skillKey, checkpoint_json=json.dumps(dict(paper=plan))),
                None,
            )
        ),
        ledger=NS(mark_call_sent_unknown=lambda *_: None),
        admit_model_request=lambda *_: (),
    )
    adapter = executor.NatureSkillExecutor(
        store,
        AnswerLLMConfig(api_key="offline-fixture", max_chunk_bytes=512 * 1024),
        client_factory=lambda config: OpenAICompatibleAnswerLLMClient(
            config, transport=httpx.MockTransport(handle)
        ),
    )
    adapter.verification = True
    store.nature_skill_output_tokens = {spec.stageKey: cap for spec in WORKFLOWS[current.skillKey]}
    monkeypatch.setattr(executor, "checkpoint_route", lambda *_, **__: (None, None))
    monkeypatch.setattr(executor, "stage_final_draft_route", lambda *_, **__: None)
    monkeypatch.setattr(adapter, "_prepare", lambda *_, **__: dict(call_id="call", turn_id="turn"))
    monkeypatch.setattr(adapter, "_settle", lambda *_, **__: 7)
    return asyncio.run(adapter(current)), payloads


def _fix2_tail_cases(module, function):
    """Read unchanged original parametrization; portable twins use exact tails."""
    import ast
    from pathlib import Path

    tree = ast.parse(Path(module.__file__).read_text())
    node = next(
        item for item in tree.body if isinstance(item, ast.FunctionDef) and item.name == function
    )
    return eval(
        compile(ast.Expression(node.decorator_list[0].args[1]), "original-tail-cases", "eval"),
        {"__builtins__": {}},
    )


@pytest.mark.parametrize(
    "module,function",
    [
        (
            "test_output_evidence_fix2",
            "test_fix2_plain_trailing_prose_and_python_keep_verified_fact",
        ),
        ("test_output_evidence_fix3", "test_fix3_nonresearch_tail_controls_preserve_verified_fact"),
        (
            "test_output_evidence_fix4",
            "test_fix4_multiple_ordinary_objects_keep_body_and_verified_fact",
        ),
    ],
)
def test_fix2_ci_original_tail_families_keep_fact_and_plain_ppt(monkeypatch, module, function):
    import importlib

    from research_workbench.agent_skills.claim_checks import verified_fact

    for tail in _fix2_tail_cases(importlib.import_module(module), function):
        for spec in WORKFLOWS["paper_reading"]:
            body = reading() if spec.stageKey == "causal_chain_reading" else "Readable body."
            proposal = dict(role="fact", statement=SPANS[SID]["text"], spanIds=[SID])
            raw = body + "\n```research\n" + json.dumps(dict(claims=[proposal])) + "\n```\n" + tail
            result, _ = _fix2_execute(monkeypatch, replace(stage(), stage=spec), raw)
            assert result.verification["finish"] == "stop" and tail in result.markdown
            assert len(result.claims) == 1 and verified_fact(result.claims[0], SPANS)


@pytest.mark.parametrize(
    "case",
    [
        "whole_sentence",
        "wrapped_negation",
        "opposing",
        "table",
        "legacy_heading",
        "roles",
        "relations",
        "latency",
        "attainment",
        "shared_page",
    ],
)
@pytest.mark.parametrize("skill", ["paper_reading", "problem_definition", "method_design"])
def test_fix2_ci_dossier_fact_channels_do_not_harden_ordinary_stage_prose(monkeypatch, case, skill):
    from research_workbench.agent_skills.claim_checks import verified_fact

    # The 41 CI dossier failures all hit a bare PPT body before the later
    # fact-channel assertions. Preserve that path, plus the two child skills.
    text = {
        "whole_sentence": "No improvement was observed.",
        "wrapped_negation": "We did not measure speedup.",
        "opposing": "Latency rose in the short run.",
        "shared_page": "Z" * 857 + ".",
    }.get(case, "Independent finding.")
    spans = {SID: SPANS[SID] | dict(text=text)}
    for spec in WORKFLOWS[skill]:
        body = reading() if spec.stageKey == "causal_chain_reading" else "核对"
        proposal = dict(role="fact", statement=text, spanIds=[SID])
        raw = body + "\n```research\n" + json.dumps(dict(claims=[proposal])) + "\n```"
        current = replace(stage(), stage=spec, skillKey=skill, materials=tuple(spans.values()))
        result, _ = _fix2_execute(monkeypatch, current, raw)
        assert result.verification["finish"] == "stop"
        assert verified_fact(result.claims[0], spans)


def test_fix2_ci_paid_split_body_keeps_v1_soft_diagnostics(monkeypatch):
    for spec in WORKFLOWS["paper_reading"]:
        result, _ = _fix2_execute(
            monkeypatch, replace(stage(), stage=spec, workflowVersion="v1"), "x" * 200020
        )
        assert result.verification["finish"] == "stop" and len(result.markdown) >= 200020


@pytest.mark.parametrize("cap,expected", [(4096, 4096), (16384, 8192)])
def test_fix2_ci_old_8192_plan_resume_keeps_frozen_budget(monkeypatch, cap, expected):
    plan = dict(
        extra=0,
        requestBytes=131072,
        reportContractVersion=2,
        output={spec.stageKey: 8192 for spec in WORKFLOWS["paper_reading"]},
    )
    frozen = json.dumps(plan, sort_keys=True)
    with pytest.raises(StageExecutionError) as caught:
        _fix2_execute(
            monkeypatch,
            replace(stage(), stage=WORKFLOWS["paper_reading"][0]),
            '可读残稿\n```research\n{"claims":[',
            plan=plan,
            cap=8192,
            reason="length",
        )
    assert caught.value.code == "output_length" and caught.value.cost_units == 7
    assert caught.value.verification["recovery"]["retryRequired"]
    for spec in WORKFLOWS["paper_reading"]:
        raw = (
            reading()
            if spec.stageKey == "causal_chain_reading"
            else "有条件的分析仍需结合注入的原文核验。"
        )
        result, sent = _fix2_execute(
            monkeypatch,
            replace(stage(), stage=spec, attempt=2),
            raw + '\n```research\n{"claims":[]}\n```',
            plan=plan,
            cap=cap,
        )
        assert result.verification["finish"] == "stop" and sent[0]["max_tokens"] == expected
        assert f"输出上限 {expected} tokens" in sent[0]["messages"][0]["content"]
    assert json.dumps(plan, sort_keys=True) == frozen


def test_fix2_review3_range_keeps_every_sid_on_both_pages(monkeypatch):
    spans = {SID: SPANS[SID], OTHER: SPANS[OTHER] | dict(evidenceId="M1")}
    for sid, page in [("aaaaaaaaaaaaaaaa", 7), ("bbbbbbbbbbbbbbbb", 8)]:
        spans[sid] = SPANS[SID] | dict(sid=sid, page=page)
    current = replace(
        stage("claim_evidence_audit", "review_diagnosis"), materials=tuple(spans.values())
    )
    result, _ = _fix2_execute(
        monkeypatch, current, '[材料:M1 p.7-8]\n```research\n{"claims":[]}\n```'
    )
    assert set(result.cited) == set(spans)
    assert result.markdown == "[材料:M1 p.7][材料:M1 p.8]"
    assert result.verification["located"] == 2 and result.verification["groups"] == 1


@pytest.mark.parametrize("raw", [f"[{SID}][{OTHER}]", f"[foo](url)[{SID}]", "[材料:M1 p.7-8]"])
def test_fix2_ci_same_page_cursor_and_review3_range_keep_all_sids(monkeypatch, raw):
    spans = {
        SID: SPANS[SID],
        OTHER: SPANS[OTHER] | dict(evidenceId="M1", page=7 if "7-8" not in raw else 8),
    }
    current = replace(
        stage("claim_evidence_audit", "review_diagnosis"), materials=tuple(spans.values())
    )
    result, _ = _fix2_execute(monkeypatch, current, raw + '\n```research\n{"claims":[]}\n```')
    expected = {SID} if "foo" in raw else {SID, OTHER}
    assert set(result.cited) == expected
    cursor = packets.packet("run", current.stage.stageKey, 0, "plan", list(spans.values()))
    cursor["cited"] = sorted(set(result.cited) & set(cursor["spanIds"]))
    assert set(cursor["cited"]) == expected
    if "7-8" in raw:
        separate = parse_research_citations("[材料:M1 p.7][材料:M1 p.8]", spans)
        grouped = parse_research_citations(raw, spans)
        assert grouped.cited == separate.cited
        assert [r.locator for r in grouped.records] == [r.locator for r in separate.records]


@pytest.mark.parametrize(
    "reference",
    [
        f"[see [{SID}]](https://x)",
        f"![alt [{SID}]](url)",
        f"<!-- [{SID}] -->",
        f"<!--\n[{SID}]\n-->",
        f"\n\n    [{SID}]\n\n",
        f"\n\n\t[{SID}]\n\n",
        f"[材料:M1 p.99 [{SID}]]",
        f"[材料:M1 p.7 [{SID}]]",
        f"$unclosed [{SID}]",
        f"$$\n[{SID}]",
    ],
)
@pytest.mark.parametrize("closing_reference", [False, True])
def test_fix2_review3_nonprose_never_grounds_key_section(monkeypatch, reference, closing_reference):
    raw = reading(reference) + (f"\n[{OTHER}]" if closing_reference else "")
    with pytest.raises(StageExecutionError, match="stage_output_invalid") as caught:
        execute(monkeypatch, raw)
    assert caught.value.verification["located"] == int(
        closing_reference and not reference.startswith("$$")
    )


@pytest.mark.parametrize("skill", WORKFLOWS)
def test_fix2_review3_nested_links_unchanged_for_every_skill(monkeypatch, skill):
    raw = f"[see [{SID}]](https://x) ![alt [{SID}]](url)"
    result = execute(monkeypatch, raw, WORKFLOWS[skill][0].stageKey, skill=skill)
    assert result.markdown == raw and not result.cited and result.verification["located"] == 0


@pytest.mark.parametrize(
    "body",
    [
        "基线只测单卡，未覆盖多卡通信开销。",
        "静态分块浪费显存，长请求容易排队。",
        "|类别|系统|方法|问题|\n|---|---|---|---|\n|缓存|基线一|固定分块|长请求排队|\n|调度|基线二|先来先服务|吞吐下降|\n|分配|基线三|静态预留|显存浪费|\n|压缩|基线四|统一精度|小模型误差上升|",
    ],
)
def test_fix2_review3_natural_comparisons_do_not_require_keywords(monkeypatch, body):
    raw = reading()
    start, end = raw.index("## 现有工作的不足"), raw.index("## 核心想法与设计")
    assert (
        execute(
            monkeypatch, raw[:start] + "## 现有工作的不足\n" + body + "\n" + raw[end:]
        ).verification["finish"]
        == "stop"
    )


@pytest.mark.parametrize("body", ["", "暂无数据，待补充", "现有工作的不足", "甲乙丙丁戊己庚辛" * 8])
def test_fix2_review3_empty_or_purely_repeated_comparison_is_not_analysis(body):
    raw = reading()
    start, end = raw.index("## 现有工作的不足"), raw.index("## 核心想法与设计")
    assert not complete_reading(
        raw[:start] + "## 现有工作的不足\n" + body + "\n" + raw[end:],
        SPANS,
        report_contract_version=2,
    )


def test_fix2_review3_common_preview_is_not_bound_to_paper_budget(monkeypatch):
    from contextlib import nullcontext

    from fastapi import HTTPException

    from research_workbench.agent_skills import library_preview as library

    spans, issues = budget.paper_spans(1, 1)
    db = budget.PacketDB()

    def query(sql, *args):
        if "project_evidence" in sql:
            return NS(fetchone=lambda: ("fixture",))
        if "readable_until" in sql:
            return NS(fetchone=lambda: (100,))
        if "filename" in sql:
            return NS(fetchone=lambda: ("paper.pdf",))
        return NS(fetchone=lambda: None)

    db.execute = query
    manifest = NS(
        query="q",
        digest="d",
        materials=[budget.material()],
        _mod_pr_observations={},
        model_dump=lambda **kw: {},
    )
    monkeypatch.setattr(
        library,
        "ProjectEvidenceItem",
        NS(
            model_validate_json=lambda _: NS(
                id=budget.EVIDENCE, kind="report_excerpt", pinnedRevision="v1"
            )
        ),
    )
    monkeypatch.setattr(library, "_projection", lambda *_: ([], list(spans.values())))
    monkeypatch.setattr(packets, "enabled", lambda: True)

    def noop(*args, **kw):
        return None

    store = NS(
        writer_transaction=lambda **kw: nullcontext(NS(db=db, control=None)),
        _authorize=noop,
        _session_project=noop,
        _create=lambda *args, **kw: NS(manifest=manifest, revision=1),
        clock=lambda: 0,
        packet_config=NS(context_window_tokens=22000, max_request_bytes=131072),
        final_draft_model="",
        nature_skill_output_tokens=packets.configured_outputs({}) | {"causal_chain_reading": 16384},
    )
    body = library.PreviewRequest(
        projectId=budget.EVIDENCE,
        query="q",
        files=[],
        evidenceIds=[budget.EVIDENCE],
        requestKey="p",
    )
    assert (
        library.preview_library(store, ("o", 1, "a"), "s", body)["workflowVersion"] == "research-v2"
    )
    for extra in ({}, packets.route_record(None)):
        projection = ([], list(spans.values()))
        metadata = dict(
            expiresAt=100,
            **extra,
            snapshot=library.digest((*projection, extra) if extra else projection),
        )
        library.verify_preview(store, db, manifest, metadata)
    for skill in WORKFLOWS:
        configured = packets.configured_stages(store, skill, "research-v2")
        actual, packet_db, material, row, _, _ = budget.packet_setup(
            monkeypatch, spans, issues, skill
        )
        actual.paper_window = 22000
        if skill == "paper_reading":
            with pytest.raises(HTTPException) as caught:
                packets.freeze(
                    actual, packet_db, material, configured, {"estimatedMaxCalls": 100}, skill=skill
                )
            assert caught.value.detail["reason"] == "packet_output_too_large"
        else:
            plan, _ = packets.freeze(
                actual, packet_db, material, configured, {"estimatedMaxCalls": 100}, skill=skill
            )
            packet_db.previous = [dict(spanIds=list(spans))]
            row["checkpoint_json"] = json.dumps(dict(paper=plan))
            assert all(
                packets.build(actual, packet_db, material, row, spec)[0] for spec in configured
            )


@pytest.mark.parametrize("reference", ["[材料:M1 p.0]", "[材料:M1 p.7-99]", "[材料:missing p.7]"])
def test_fix2_review3_invalid_page_ranges_remain_unlocated(reference):
    parsed = parse_research_citations(reference, SPANS)
    assert not parsed.cited and not any(record.located for record in parsed.records)
    assert parsed.issues


def test_fix2_review3_budget_causes_and_empty_packet_refusal(monkeypatch):
    from contextlib import nullcontext

    from fastapi import HTTPException

    from research_workbench.agent_skills.artifact_store import ArtifactStore

    query = NS(
        stage=WORKFLOWS["paper_reading"][1],
        query="问" * 10000,
        skillKey="paper_reading",
        workflowVersion="research-v2",
        materials=(),
        completedArtifacts=(),
    )
    with pytest.raises(HTTPException) as caught:
        packets.require_packet_room(query, 22000, 131072)
    assert caught.value.detail["reason"] == "packet_query_too_long"
    query.query = "q"
    query.stage = replace(query.stage, max_output_tokens=16384)
    with pytest.raises(HTTPException) as caught:
        packets.require_packet_room(query, 22000, 131072)
    assert caught.value.detail["reason"] == "packet_output_too_large"
    spans, issues = budget.paper_spans(5, 60)
    store, db, manifest, row, specs, plan = budget.packet_setup(monkeypatch, spans, issues)
    manifest.query = "问" * 500
    db.prior = historical_reading(prompts.MAIN_PAPER_HEADINGS) * 10
    db.previous = [dict(spanIds=list(spans))]
    store.paper_window = plan["window"] = 22000
    row["checkpoint_json"] = json.dumps(dict(paper=plan))
    items, _, _, diagnostic = packets.build(store, db, manifest, row, specs[1])
    assert not items and diagnostic["packetBudgetReason"] == "packet_material_too_large"
    row["workflow_version"] = "research-v2"
    store.fenced = lambda *_: nullcontext((db, None, row, manifest))
    with pytest.raises(HTTPException) as caught:
        ArtifactStore.read_materials(store, None, None, specs[1], record_consumption=False)
    assert caught.value.detail == packets.packet_budget_error("packet_material_too_large").detail


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
@pytest.mark.parametrize("style", ["plain", "mixed_list", "folded", "shortcut"])
def test_fix3_reference_links_use_original_offsets_for_every_newline(monkeypatch, newline, style):
    labels = {
        "plain": f"[text][{SID}]\n\n[{SID}]: https://x\n\n",
        "mixed_list": f"- 中英🚀 [text][ {SID.upper()} ]\n\n[  {SID} ]: https://x\n\n",
        "folded": f"中英 [{SID}][]\n\n[{SID}]: https://x\n\n",
        "shortcut": f"[{SID}]\n\n[{SID.upper()}]: https://x\n\n",
    }
    raw = labels[style].replace("\n", newline)
    parsed = parse_research_citations(raw, SPANS)
    assert parsed.markdown == raw and not parsed.cited and not parsed.records
    for skill, specs in WORKFLOWS.items():
        result = execute(monkeypatch, raw.rstrip(), specs[0].stageKey, skill=skill)
        assert (
            result.markdown == raw.rstrip()
            and not result.cited
            and not result.verification["located"]
        )
    with pytest.raises(StageExecutionError, match="stage_output_invalid"):
        execute(monkeypatch, reading(labels[style]).replace("\n", newline))
    # A genuine citation outside that link retains exact original coordinates.
    augmented = raw + "正文🚀 " + f"[{OTHER}]"
    located = parse_research_citations(augmented, SPANS)
    assert located.cited == {OTHER}
    record = next(record for record in located.records if record.located)
    assert augmented[record.start : record.end] == f"[{OTHER}]"


@pytest.mark.parametrize(
    "raw",
    [
        f"<https://x/[{SID}]>",
        f"<mailto:person+[{SID}]@example.org>",
        f"前文 <!-- [{SID}]",
        f"前文 <!--\n[{SID}]\n尾文",
    ],
)
def test_fix3_autolinks_and_unclosed_comments_never_bind(monkeypatch, raw):
    parsed = parse_research_citations(raw, SPANS)
    assert parsed.markdown == raw and not parsed.cited
    for skill, specs in WORKFLOWS.items():
        result = execute(monkeypatch, raw, specs[0].stageKey, skill=skill)
        assert result.markdown == raw and not result.cited and result.verification["located"] == 0
    with pytest.raises(StageExecutionError, match="stage_output_invalid"):
        execute(monkeypatch, reading(raw))


def test_fix3_comment_boundaries_preserve_ordinary_prose_and_real_cites():
    raw = f"普通正文 [{SID}] 前文 <!-- [{OTHER}] --> 后文。"
    parsed = parse_research_citations(raw, SPANS)
    assert parsed.cited == {SID}
    assert parsed.markdown == f"普通正文 [材料:M1 p.7] 前文 <!-- [{OTHER}] --> 后文。"


@pytest.mark.parametrize("newline", ["\n", "\r\n", "\r"])
def test_fix3_complete_report_newlines_preserve_locators_and_structure(monkeypatch, newline):
    raw = reading(f"成本 $10 [{SID}] ![alt [foo](url)](url)").replace("\n", newline)
    parsed = parse_research_citations(raw, SPANS)
    record = next(record for record in parsed.records if record.located)
    assert raw[record.start : record.end] == f"[{SID}]"
    result = execute(monkeypatch, raw)
    assert set(result.cited) == {SID} and result.verification["located"] == 1
    assert not {"heading_missing", "subheading_missing"}.intersection(
        code["code"] for code in result.verification["codes"]
    )
    assert result.markdown == raw.replace(f"[{SID}]", "[材料:M1 p.7]")


@pytest.mark.parametrize(
    "price",
    [
        "$10",
        "$10.5",
        "$1,200",
        "$10M",
        "$10B",
        "$10K",
        "US$0.05",
        "USD$12",
        "HK$5",
        "-$5",
        r"\$10",
        "$10.",
        "$0.05.",
    ],
)
def test_fix3_dollar_prices_keep_real_evidence_in_all_skills(monkeypatch, price):
    raw = f"成本为 {price}，显著降低延迟 [{SID}]"
    for skill, specs in WORKFLOWS.items():
        result = execute(monkeypatch, raw, specs[0].stageKey, skill=skill)
        assert set(result.cited) == {SID} and result.verification["located"] == 1
        assert price in result.markdown and "[材料:M1 p.7]" in result.markdown
    assert execute(monkeypatch, reading(raw)).verification["finish"] == "stop"


@pytest.mark.parametrize(
    "raw",
    [
        "单次费用 US$0.05 [材料:M1 p.7]",
        f"费用 $10 [{SID}] 至 $20 [{OTHER}]",
        f"费用 $10 [{SID}] + $20 [{OTHER}]",
    ],
)
def test_fix3_prices_with_material_labels_and_multiple_amounts(monkeypatch, raw):
    result = execute(monkeypatch, reading(raw))
    expected = {SID, OTHER} if OTHER in raw else {SID}
    assert set(result.cited) == expected and result.verification["located"] == len(expected)


@pytest.mark.parametrize(
    "formula",
    [
        f"$x_i = a[{SID}]$",
        f"$2 + a[{SID}]$",
        f"$10$ [{SID}]",
        f"$$\na[{SID}]\n$$",
        rf"$\alpha + a[{SID}]",
    ],
)
def test_fix3_real_math_still_protects_its_contents(formula):
    parsed = parse_research_citations(formula, SPANS)
    if formula.startswith("$10$"):
        assert parsed.cited == {SID}
    else:
        assert parsed.markdown == formula and not parsed.cited


@pytest.mark.parametrize("prefix", ["", "中文 ", "前文🚀 " * 4, "x " * 40, "不同长度的前文 " * 100])
@pytest.mark.parametrize("image_first", [False, True])
def test_fix3_recursive_image_offsets_do_not_cover_external_evidence(
    monkeypatch, prefix, image_first
):
    image = f"![alt [foo](url) [{OTHER}]](url)"
    cite = prefix + f"中文 [{SID}]"
    raw = image + " " + cite if image_first else cite + " " + image
    for skill, specs in WORKFLOWS.items():
        result = execute(monkeypatch, raw, specs[0].stageKey, skill=skill)
        assert set(result.cited) == {SID} and result.verification["located"] == 1
        assert image in result.markdown


def test_outline_overfull_slide_is_rebalanced_within_page_cap(monkeypatch):
    raw = outline(16).replace(
        "### 第4页｜",
        "- 补充要点一。\n- 补充要点二。\n- 补充要点三。\n### 第4页｜",
        1,
    )
    result = execute(monkeypatch, raw, "ppt_outline_synthesis")
    assert result.verification["finish"] == "stop"
    assert not {"ppt_pages_invalid", "ppt_points_invalid"}.intersection(
        code["code"] for code in result.verification["codes"]
    )
    assert result.markdown.count("### 第") == 16
    assert [line for line in result.markdown.splitlines() if line.startswith("- ")] == [
        line for line in raw.splitlines() if line.startswith("- ")
    ]


@pytest.mark.parametrize(
    "heading",
    [
        "第1页｜背景",
        "第 2 页：结论",
        "### 第三页｜背景",
        "**第1页｜背景**",
        "第十一页｜结论",
        "第十九页：结论",
        "第二十页｜总结",
    ],
)
def test_fix3_obvious_page_outline_without_h2_is_rejected(monkeypatch, heading):
    with pytest.raises(StageExecutionError, match="stage_output_invalid") as caught:
        execute(monkeypatch, heading + "\n- 要点一\n- 要点二", "ppt_outline_synthesis")
    assert "ppt_pages_invalid" in {code["code"] for code in caught.value.verification["codes"]}


@pytest.mark.parametrize(
    "raw",
    [
        "核对",
        "正文提到见第1页，但这是一个普通句子。",
        "第1页的结果仍需要复核。",
        "普通正文\n### 说明\n详见第十二页的定义。",
    ],
)
def test_fix3_page_mentions_keep_soft_diagnostics(monkeypatch, raw):
    result = execute(monkeypatch, raw, "ppt_outline_synthesis")
    assert result.verification["finish"] == "stop"
    assert not {"ppt_pages_invalid", "ppt_points_invalid"}.intersection(
        code["code"] for code in result.verification["codes"]
    )


def test_fix3_repeated_short_formula_scan_has_bounded_linear_growth():
    import subprocess
    import sys
    from pathlib import Path
    from textwrap import dedent

    # Collection leaves a large shared heap; measure only the real scanner in a
    # fresh interpreter, independent of pytest's GC pauses and worker scheduling.
    benchmark = dedent(
        r"""
        import gc
        import json
        import sys
        import time
        from pathlib import Path
        from statistics import median

        source = Path(sys.argv[1]).resolve()
        sys.path.insert(0, str(source))
        from research_workbench.agent_skills import output_verification
        from research_workbench.agent_skills.output_verification import _mask_math

        module = str(Path(output_verification.__file__).resolve())
        assert module == str(source / "research_workbench/agent_skills/output_verification.py"), module
        texts = {size: "$x$ " * (size // 4) for size in (20_000, 80_000)}
        expected = {size: "\0\0\0 " * (size // 4) for size in texts}
        for size, text in texts.items():
            for _ in range(3):
                assert _mask_math(text) == expected[size], (sys.version, module, size)

        cpu = {size: [] for size in texts}
        wall = {size: [] for size in texts}
        gc_was_enabled = gc.isenabled()
        gc.collect()
        try:
            gc.disable()
            for round_number in range(7):
                sizes = (20_000, 80_000) if round_number % 2 == 0 else (80_000, 20_000)
                for size in sizes:
                    text = texts[size]
                    cpu_start = time.process_time()
                    wall_start = time.perf_counter()
                    masked = _mask_math(text)
                    wall_elapsed = time.perf_counter() - wall_start
                    cpu_elapsed = time.process_time() - cpu_start
                    cpu[size].append(cpu_elapsed)
                    wall[size].append(wall_elapsed)
                    assert masked == expected[size], (sys.version, module, size)
        finally:
            if gc_was_enabled:
                gc.enable()
            else:
                gc.disable()

        median_cpu = {size: median(samples) for size, samples in cpu.items()}
        median_wall = {size: median(samples) for size, samples in wall.items()}
        diagnostics = dict(
            python=sys.version, module=module, cpu_samples=cpu, wall_samples=wall,
            median_cpu=median_cpu, median_wall=median_wall,
            cpu_ratio=median_cpu[80_000] / median_cpu[20_000],
            wall_ratio=median_wall[80_000] / median_wall[20_000],
        )
        print(json.dumps(diagnostics), flush=True)
        assert median_cpu[80_000] <= median_cpu[20_000] * 8 + 0.02, diagnostics
        assert median_wall[80_000] < 5.0, diagnostics
        """
    )
    subprocess.run(
        [sys.executable, "-c", benchmark, str(Path(__file__).resolve().parents[1] / "src")],
        check=True,
        timeout=60,
    )


@pytest.mark.parametrize("skill", WORKFLOWS)
@pytest.mark.parametrize("expression", ["10(x + {cite})", "10 x + {cite}", "10! + {cite}"])
def test_fix4_numeric_formula_pairs_preserve_only_external_evidence(monkeypatch, skill, expression):
    formula = "$" + expression.format(cite=f"[{SID}]") + "$"
    raw = formula + f"，结果 [{OTHER}]"
    result = execute(monkeypatch, raw, WORKFLOWS[skill][0].stageKey, skill=skill)
    assert formula in result.markdown and result.cited == (OTHER,)
    assert result.verification["located"] == 1 and result.verification["finish"] == "stop"
    parsed = parse_research_citations(formula, SPANS)
    assert parsed.markdown == formula and not parsed.cited and not parsed.records
    with pytest.raises(StageExecutionError, match="stage_output_invalid"):
        execute(monkeypatch, reading(formula) + f"\n[{OTHER}]")
    assert execute(monkeypatch, reading(raw)).verification["finish"] == "stop"


@pytest.mark.parametrize("skill", WORKFLOWS)
@pytest.mark.parametrize(
    "raw",
    [
        f"单次 US$0.05/token [{SID}]，性能 $x$",
        f"价格 $10/次 [{SID}]，设 $x=y$",
        f"价格 $10/次[{SID}]，设$x=y$",
        f"成本 $0.05/1M tokens [{SID}]，满足 $a+b=c$",
        f"单价 $10/月 [{SID}] 与 $20/月 [{OTHER}]，设 $n=2$",
    ],
)
def test_fix4_unit_prices_do_not_steal_independent_math(monkeypatch, skill, raw):
    expected = {SID, OTHER} if OTHER in raw else {SID}
    result = execute(monkeypatch, raw, WORKFLOWS[skill][0].stageKey, skill=skill)
    assert set(result.cited) == expected
    assert (
        result.verification["located"] == len(expected) and result.verification["finish"] == "stop"
    )
    assert raw[raw.rfind("$") - 1 :] in result.markdown
    assert execute(monkeypatch, reading(raw)).verification["finish"] == "stop"


@pytest.mark.parametrize(
    "expression", ["10^2 + {cite}", "10_i + {cite}", "10 + x{cite}", "10/x + {cite}"]
)
def test_fix4_other_numeric_math_controls(monkeypatch, expression):
    formula = "$" + expression.format(cite=f"[{SID}]") + "$"
    for skill, specs in WORKFLOWS.items():
        result = execute(monkeypatch, formula + f"，结果 [{OTHER}]", specs[0].stageKey, skill=skill)
        assert formula in result.markdown and set(result.cited) == {OTHER}


@pytest.mark.parametrize(
    "price",
    [
        "$10",
        "$0.05",
        "$1,200.50",
        "$10K",
        "$2.5M",
        "$1B",
        "$10万",
        "$3亿",
        "US$0.05",
        "HK$5",
        "CA$5",
        "AU$5",
        "NT$5",
        "NZ$5",
        "SG$5",
        "S$5",
        "C$5",
        "A$5",
        "USD$12",
        "-$5",
        "$0.05/token",
        "$20/月",
        "$10/hr",
        "$5/GB",
        "$10/req",
        "$10/sec",
        "$10/month",
        "$10/年",
        "$10/小时",
        "$10/千次",
        "$10/1M",
        "$10/1k",
        "$0.05/1M tokens",
    ],
)
def test_fix4_currency_and_rate_boundaries(price):
    for gap in (" ", ""):
        raw = f"成本 {price}{gap}[{SID}]，公式$x=1$"
        parsed = parse_research_citations(raw, SPANS)
        assert parsed.cited == {SID}
        assert parsed.markdown == f"成本 {price}{gap}[材料:M1 p.7]，公式$x=1$"


@pytest.mark.parametrize("tail", ["", f"\n真实依据 [{SID}]", "\n[not-a-citation]"])
def test_fix4_full_citation_pipeline_has_bounded_runtime(tail):
    from statistics import median

    durations = []
    for size in (20000, 40000, 80000):
        raw = "$x$ " * (size // 4) + tail
        samples = []
        for _ in range(3):
            start = monotonic()
            parsed = parse_research_citations(raw, SPANS)
            samples.append(monotonic() - start)
            assert parsed.cited == ({SID} if SID in tail else set())
            assert parsed.markdown == raw.replace(f"[{SID}]", "[材料:M1 p.7]")
        durations.append(median(samples))
    # Bound the entire parser, including the Markdown candidate path. Do not
    # assert a complexity class from noisy wall-clock timings on CI hosts.
    assert max(durations) < 2


@pytest.mark.parametrize("raw", ["普通正文", "$x$ " * 5000, "成本 $10，公式 $x$", "\r\n正文\r"])
def test_fix4_no_candidate_shortcut_is_exact_and_skips_markdown(monkeypatch, raw):
    from research_workbench.agent_skills import output_verification as output

    original = output._citation_mask
    called = []
    monkeypatch.setattr(
        output, "_citation_mask", lambda text: (called.append(text), original(text))[1]
    )
    fast = output.parse_research_citations(raw, SPANS)
    assert not called and fast == output.CitationParse(raw, (), ())
    # Force the full path with an opener regex that reports a candidate.
    monkeypatch.setattr(output, "OPEN", NS(search=lambda text: True, finditer=output.OPEN.finditer))
    assert output.parse_research_citations(raw, SPANS) == fast and called == [raw]


@pytest.mark.parametrize("raw", [f"裸 SID {SID}", "【材料:M1 p.7】", f"[{SID}]", "[待核对页码]"])
def test_fix4_any_candidate_and_bare_sid_keep_full_protection(monkeypatch, raw):
    from research_workbench.agent_skills import output_verification as output

    original = output._citation_mask
    called = []
    monkeypatch.setattr(
        output, "_citation_mask", lambda text: (called.append(text), original(text))[1]
    )
    output.parse_research_citations(raw, SPANS)
    assert called == [raw]
