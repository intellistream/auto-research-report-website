import json
import shutil
import subprocess
from pathlib import Path

import pytest

from research_workbench.agent_skills.claim_checks import budget, check, extract, research_block

SARATHI = Path(__file__).parent / "fixtures" / "sarathi"

conditions = dict(
    model="66B",
    task="chat",
    dataset="LongBench",
    baseline="vLLM",
    metric="tightening",
    percentile="P99",
    SLO="90%",
    hardware="A100",
    parallelism="TP4",
    unit="×",
    value="12.6",
)
sentence = "66B chat LongBench vLLM tightening P99 90% A100 TP4 12.6×"
claim = dict(role="fact", statement=sentence, spanIds=["a"], conditions=conditions)
spans = {"a": dict(text=sentence, kind="body"), "b": dict(text="175B MII absent", kind="body")}


@pytest.mark.parametrize(
    "field,wrong",
    [
        ("model", "175B"),
        ("baseline", "MII"),
        ("unit", "%"),
        ("value", "2.6"),
        ("task", "QA"),
        ("percentile", "P50"),
        ("dataset", "test"),
        ("hardware", "H100"),
        ("SLO", "99%"),
        ("parallelism", "TP1"),
        ("metric", "throughput"),
    ],
)
def test_conditions(field, wrong):
    assert check(claim, spans, 1)["status"] == "supported"
    assert (
        check(claim | dict(conditions=conditions | {field: wrong}), spans, 1)["status"]
        == "unverified"
    )


def test_counter_and_trend():
    for patch in (
        dict(statement="高负载单调增长"),
        dict(spanIds=["a", "b"]),
        dict(statement="175B MII 12.6×"),
        dict(conditions={}),
    ):
        assert check(claim | patch, spans, 1)["status"] == "unverified"
    assert check(claim | dict(ci=["-0.01", "0.04"]), spans, 1)["status"] == "insufficient"
    for text in ("没有消融", "没有长提示实验"):
        assert (
            check(claim | dict(statement=text, role="attack", counterSpanIds=["b"]), spans, 1)[
                "status"
            ]
            == "disputed"
        )
    assert "Major" not in extract("Major", spans, "review_diagnosis", 1, True)[0]
    assert "未做外部查新" in extract("draft", spans, "problem_definition", 1, True)[0]


def test_decimal():
    row = dict(cards=32, warmup=2, measurement=8, repeats=3, configs=1, cap=4)
    plan = dict(total=14, once=0, rows=[row])
    result = budget(plan)
    assert result["gpuHours"] == "16" and result["status"] == "budget_exceeded"
    assert result["reduceRows"] == [1] and not result["executable"]
    for key in row:
        assert budget(plan | dict(rows=[row | {key: None}]))["status"] == "unknown"
    small = row | dict(cards=1, cap=9)
    assert budget(plan | dict(rows=[small, small]))["status"] == "budget_exceeded"
    assert budget(plan | dict(once="0.1", rows=[small]))["gpuHours"] == "0.6"
    assert "可执行" not in extract("可执行", {}, "method_design", 1, True)[0]


def test_ambiguous_or_misaligned_cell_is_not_a_fact():
    row = dict(
        kind="table",
        text="raw",
        row="66B",
        headers=[["model", "chat LongBench vLLM tightening P99 90% A100 TP4"]],
        cells=["12.6×"],
    )
    assert check(claim, {"a": row}, 1)["status"] == "supported"
    assert check(claim, {"a": row | dict(headers=[])}, 1)["status"] == "unverified"
    wrong = row | dict(headers=[["model", "chat LongBench MII tightening P99 90% A100 TP4"]])
    assert check(claim, {"a": wrong}, 1)["status"] == "unverified"
    assert (
        check(claim, {"a": dict(kind="body", text=sentence + "; " + sentence)}, 1)["status"]
        == "unverified"
    )


def test_counter_requires_same_conditions():
    attack = claim | dict(role="attack", counterSpanIds=["b"])
    assert not check(attack, spans, 1)["pairedCounterSpanIds"]
    same = spans | {"b": dict(kind="body", text=sentence.replace("12.6", "1.2"))}
    assert check(attack, same, 1)["pairedCounterSpanIds"] == ["b"]


def test_budget_diagnostic_and_missing_column():
    warnings = []
    body, _ = extract(
        "可执行\n```research\n"
        + '{"budget":{"total":14,"once":0,"rows":[{"cards":32,"warmup":0,"measurement":10,"repeats":3,"configs":1,"cap":4}]}}'
        + "\n```",
        {},
        "method_design",
        1,
        True,
        warnings,
    )
    assert warnings == ["budget_exceeded"] and "可执行" not in body
    assert "16" in body
    assert "16 GPU·h" in body and "需缩减第 1 行" in body and '"executable"' not in body
    assert (
        check(claim, {"a": dict(kind="locator_only", text=sentence)}, 1)["status"] == "unverified"
    )


@pytest.mark.parametrize("sign", ["-", "+", "−", "–"])
def test_signed_atom(sign):
    source = sentence.replace("12.6", sign + "12.6")
    data = {"a": dict(kind="body", text=source)}
    for proposed in ["", "-" if sign == "+" else "+"]:
        wrong = claim | dict(
            statement=proposed + "12.6×", conditions=conditions | dict(value=proposed + "12.6")
        )
        assert check(wrong, data, 1)["status"] == "unverified"
    exact = claim | dict(
        statement=sign + "12.6×", conditions=conditions | dict(value=sign + "12.6")
    )
    assert check(exact, data, 1)["status"] == "supported"
    assert check(exact | dict(statement="12.6×"), data, 1)["status"] == "unverified"
    assert check(exact | dict(statement=source), data, 1)["status"] == "supported"


@pytest.mark.parametrize("link", ["vs", "compared to", "versus", ",", "and", "/"])
def test_parallel_groups_not_bound_by_cooccurrence(link):
    text = f"175B MII {link} 66B vLLM chat LongBench tightening P99 90% A100 TP4 12.6×"
    for group in [conditions, conditions | dict(model="175B", baseline="MII")]:
        for statement in ("12.6×", text):
            assert (
                check(
                    claim | dict(statement=statement, conditions=group),
                    {"a": dict(kind="body", text=text)},
                    1,
                )["status"]
                == "unverified"
            )
    assert (
        check(
            claim | dict(statement="12.6×"),
            {"a": dict(kind="body", text="175B MII; " + sentence)},
            1,
        )["status"]
        == "supported"
    )


@pytest.mark.parametrize(
    "prefix",
    [
        "No ",
        "not ",
        "never ",
        "neither ",
        "without ",
        "fail to ",
        "cannot ",
        "lack ",
        "Only with identical workloads, ",
        "未",
        "无",
        "不",
    ],
)
def test_qualifiers_are_part_of_evidence(prefix):
    tail = "观察到显著加速。" if len(prefix) == 1 else "improvement was observed."
    text = prefix + tail
    data = {"a": dict(kind="body", text=text)}
    assert check(claim | dict(statement=tail, conditions={}), data, 1)["status"] == "unverified"
    assert check(claim | dict(statement=text, conditions={}), data, 1)["status"] == "supported"


def test_number_in_header_or_detached_sign_is_not_a_result():
    header = dict(
        kind="table", text="raw", row="66B", headers=[["model", sentence[4:]]], cells=["missing"]
    )
    assert check(claim | dict(statement="12.6×"), {"a": header}, 1)["status"] == "unverified"
    for value in ["− 12.6×", "- 12.6×", "+ 12.6×"]:
        span = dict(kind="body", text=sentence.replace("12.6×", value))
        assert check(claim | dict(statement="12.6×"), {"a": span}, 1)["status"] == "unverified"


@pytest.mark.parametrize("modifier", ["±", "∓", "≤", "≥", "<", ">", "≈", "~", "<=", ">=", "+/-"])
@pytest.mark.parametrize("gap", ["", " "])
def test_bound_never_becomes_point(modifier, gap):
    for value, unit in [("12.6", "×"), ("1.8", "%")]:
        point = value + unit
        # Label the target so the percentage control has only one possible result.
        slo = "SLO 90%" if unit == "%" else "90%"
        exact = sentence.replace("12.6×", point).replace("90%", slo)
        proposal = claim | dict(
            statement=point, conditions=conditions | dict(value=value, unit=unit, SLO=slo)
        )
        assert check(proposal, {"a": dict(kind="body", text=exact)}, 1)["status"] == "supported"
        modified = exact.replace(point, modifier + gap + point)
        for statement in (point, modified):
            assert (
                check(
                    proposal | dict(statement=statement), {"a": dict(kind="body", text=modified)}, 1
                )["status"]
                == "unverified"
            )


@pytest.mark.parametrize(
    "missing",
    [
        "was not evaluated",
        "not tested",
        "not measured",
        "omitted",
        "excluded",
        "absent",
        "failed",
        "OOM",
        "N/A",
        "未评估",
        "未测试",
        "缺失",
    ],
)
def test_local_absence_cannot_be_transcribed_into_measurement(missing):
    text = sentence.replace("vLLM", "vLLM " + missing)
    assert (
        check(claim | dict(statement=text), {"a": dict(kind="body", text=text)}, 1)["status"]
        == "unverified"
    )


@pytest.mark.parametrize(
    "rival", ["7b", "13b", "70b", "175b", "orcA", "tgi", "sglang", "trt-llm", "mii", "66b vllm"]
)
def test_no_unbound_candidate_even_for_complete_quote(rival):
    text = sentence.replace("vLLM", "vLLM " + rival)
    assert (
        check(claim | dict(statement=text), {"a": dict(kind="body", text=text)}, 1)["status"]
        == "unverified"
    )


@pytest.mark.parametrize("link", [", ", " and ", " while ", " whereas ", " vs ", " compared to "])
def test_only_locally_bound_group(link):
    target = "66b vllm chat LongBench tightening P99 90% A100 TP4 12.6×"
    source = "175B MII was not evaluated" + link + target
    data = {"a": dict(kind="body", text=source)}
    assert check(claim | dict(statement=source), data, 1)["status"] == "supported"
    wrong = conditions | dict(model="175B", baseline="MII")
    assert (
        check(claim | dict(statement=source, conditions=wrong), data, 1)["status"] == "unverified"
    )


RELATIONS = "≠ ∼ ≃ ≲ ≳ ≡ ≢ ∝ ≪ ≫ ≅ != ≤ ± ≈ ~ = ! ≥ ∓ < > <= >= +/-".split()


@pytest.mark.parametrize(
    "modifier",
    RELATIONS
    + [
        "not",
        "under",
        "below",
        "above",
        "over",
        "at most",
        "at least",
        "up to",
        "around",
        "about",
        "approximately",
        "小于",
        "大于",
        "不超过",
        "约",
        "不等于",
    ],
)
def test_only_safe_separators_can_surround_a_point(modifier):
    for gap in ("", " ", "\u2009"):
        modified = sentence.replace("12.6×", modifier + gap + "12.6×")
        for proposed in (modified, "12.6×"):
            assert (
                check(claim | dict(statement=proposed), {"a": dict(kind="body", text=modified)}, 1)[
                    "status"
                ]
                == "unverified"
            )


def test_every_unicode_math_symbol_is_a_boundary_except_an_exact_signed_point():
    import unicodedata

    from research_workbench.agent_skills.claim_checks import _separators

    assert all(
        not _separators(" " + chr(i) + " ")
        for i in range(0x110000)
        if unicodedata.category(chr(i)) == "Sm"
    )
    for left, right in [
        ("(", ")"),
        ("[", "]"),
        ("【", "】"),
        ("：", ""),
        (",", ""),
        ("，", ""),
        ('"', '"'),
    ]:
        text = sentence.replace("12.6×", left + "12.6×" + right)
        assert (
            check(claim | dict(statement="12.6×"), {"a": dict(kind="body", text=text)}, 1)["status"]
            == "supported"
        )


def swaps():
    for a, b in [("model", "baseline"), ("baseline", "task"), ("percentile", "SLO")]:
        yield conditions | {a: conditions[b], b: conditions[a]}


@pytest.mark.parametrize("kind", ["body", "table"])
def test_condition_roles_cannot_be_permuted(kind):
    column = "vLLM chat LongBench tightening P99 90% A100 TP4"
    text = "175B MII was not evaluated, 66b vllm chat LongBench tightening P99 90% A100 TP4 12.6×."
    row = dict(kind=kind, text=text, row="66B", headers=[["model", column]], cells=["12.6×"])
    proposed = claim | dict(statement=text if kind == "body" else "12.6×")
    assert check(proposed, {"a": row}, 1)["status"] == "supported"
    from itertools import combinations

    for a, b in combinations(conditions, 2):
        swapped = conditions | {a: conditions[b], b: conditions[a]}
        assert check(proposed | dict(conditions=swapped), {"a": row}, 1)["status"] == "unverified"


def test_row_labels_and_columns_are_not_a_bag_of_tokens():
    row = dict(
        kind="table",
        text="raw",
        row="66B",
        headers=[["model", sentence[4:-6], "other"]],
        cells=["12.6×", "1.8×"],
    )
    assert check(claim | dict(statement="12.6×"), {"a": row}, 1)["status"] == "supported"
    for patch in (
        dict(headers=[["baseline", sentence[4:-6], "other"]]),
        dict(cells=["1.8×", "12.6×"]),
        dict(cells=["≠ 12.6×", "1.8×"]),
    ):
        assert (
            check(claim | dict(statement="12.6×"), {"a": row | patch}, 1)["status"] == "unverified"
        )


@pytest.mark.parametrize("model", ["Yi-34B", "Llama-3-70B", "OPT-66B", "Qwen2-72B", "175B"])
def test_recognizable_roles_and_nonoverlap(model):
    text = sentence.replace("66B", model).replace("P99", "P99.9").replace("90%", "<= 100ms")
    c = conditions | dict(model=model, percentile="P99.9", SLO="<= 100ms")
    assert (
        check(claim | dict(statement=text, conditions=c), {"a": dict(kind="body", text=text)}, 1)[
            "status"
        ]
        == "supported"
    )
    overlap = sentence.replace("90% ", "")
    assert (
        check(
            claim | dict(statement=overlap, conditions=conditions | dict(SLO="tightening")),
            {"a": dict(kind="body", text=overlap)},
            1,
        )["status"]
        == "unverified"
    )


@pytest.mark.parametrize(
    "metric,limit,actual,unit", [("latency", "100", "75", "ms"), ("attainment", "90", "95", "%")]
)
def test_result_and_slo_require_unique_roles(metric, limit, actual, unit):
    header = f"vLLM chat LongBench {metric} P99 {limit}{unit} A100 TP4"
    source = f"66B {header} {actual}{unit}."
    row = dict(kind="table", row="66B", headers=[["model", header]], cells=[actual + unit])
    for slo, value in [(limit, actual), (actual, limit)]:
        c = conditions | dict(metric=metric, SLO=slo + unit, value=value, unit=unit)
        proposed = claim | dict(statement=value + unit, conditions=c)
        assert check(proposed, {"a": dict(kind="body", text=source)}, 1)["status"] == "unverified"
        assert check(proposed, {"a": row}, 1)["status"] == (
            "supported" if value == actual else "unverified"
        )


HORIZONTAL_SPACE = [c for c in map(chr, range(0x110000)) if c.isspace() and c.splitlines() == [c]]


@pytest.mark.parametrize("gap", HORIZONTAL_SPACE)
@pytest.mark.parametrize(
    "metric,limit,actual,unit", [("latency", "100", "75", "ms"), ("attainment", "90", "95", "%")]
)
@pytest.mark.parametrize("position", ["neither", "left", "right", "both"])
@pytest.mark.parametrize("reverse", [False, True])
def test_slo_result_spacing_cannot_decide_roles(
    gap, metric, limit, actual, unit, position, reverse
):
    left = limit + (gap if position in ("left", "both") else "") + unit
    right = actual + (gap if position in ("right", "both") else "") + unit
    source = f"66B vLLM chat LongBench {metric} P99 {left} A100 TP4 {right}."
    slo, value = (right, limit) if reverse else (left, actual)
    c = conditions | dict(metric=metric, SLO=slo, value=value, unit=unit)
    for text in (value + unit, source):
        proposal = claim | dict(statement=text, conditions=c)
        assert check(proposal, {"a": dict(kind="body", text=source)}, 1)["status"] == "unverified"


@pytest.mark.parametrize("slo", ["SLO 90%", "SLO 90 %"])
def test_explicit_percentage_target_is_unambiguous(slo):
    source = f"66B vLLM chat LongBench attainment P99 {slo} A100 TP4 1.8%."
    c = conditions | dict(metric="attainment", SLO=slo, value="1.8", unit="%")
    proposal = claim | dict(statement="1.8%", conditions=c)
    assert check(proposal, {"a": dict(kind="body", text=source)}, 1)["status"] == "supported"


@pytest.mark.parametrize(
    "name,code", [("draft1.md", "research_json_repaired"), ("draft4.md", None)]
)
def test_sarathi_real_exported_appendices(name, code):
    # Frozen first-run exports, not regenerated model output. draft1 has one
    # extra brace; draft4 has ordinary reviewer prose after the closing fence.
    raw = (SARATHI / name).read_text(encoding="utf-8")
    body, data, codes, recovery = research_block(raw)
    assert len(data["claims"]) >= 9 and not recovery["retryRequired"]
    assert codes == ([code] if code else [])
    assert "```research" not in body and '"spanIds"' not in body
    if name == "draft4.md":
        assert "审稿意见对照" in body and "待澄清 3" in body
    # A successful JSON parse cannot vouch for missing/unknown source SIDs.
    assert extract(raw, {}, "paper_reading", 1, True)[1] == []


@pytest.mark.parametrize(
    "mode", ["truncated", "closed-invalid", "extra-object", "duplicate", "constant", "two-fences"]
)
def test_corrupt_appendices_are_quarantined_without_recovering_claims(mode):
    valid = json.dumps(dict(claims=[claim]))
    encoded = {
        "truncated": valid[:-4],
        "closed-invalid": valid[:-4] + "\n```",
        "extra-object": valid + "{}\n```",
        "duplicate": '{"claims":[],"claims":' + json.dumps([claim]) + "}\n```",
        "constant": '{"claims":' + json.dumps([claim]) + ',"x":NaN}\n```',
        "two-fences": valid + "\n```\n```research\n" + valid + "\n```",
    }[mode]
    raw = "Readable draft.\n```research\n" + encoded
    warnings = []
    body, claims = extract(raw, spans, "paper_reading", 1, True, warnings)
    assert body == "Readable draft." and claims == []
    assert any(c.startswith("research_json_") for c in warnings)
    assert research_block(raw)[3]["retryRequired"]


@pytest.mark.parametrize("name", ["draft1.md", "draft4.md"])
def test_truncating_real_appendix_never_exposes_json(name):
    raw = (SARATHI / name).read_text(encoding="utf-8")
    start = raw.index("```research")
    for cut in (start + 20, start + 300, raw.index('"spanIds"', start) + 10):
        body, claims = extract(raw[:cut], spans, "paper_reading", 1, True)
        assert claims == [] and "```research" not in body and '"claims"' not in body


def test_repair_only_after_a_complete_verified_object():
    raw = "正文\n```research\n" + json.dumps(dict(claims=[claim])) + "}\n```\n结尾说明"
    warnings = []
    body, claims = extract(raw, spans, "paper_reading", 1, True, warnings)
    assert claims[0]["status"] == "supported" and "结尾说明" in body
    assert warnings == ["research_json_repaired"]
    assert research_block("```research\n" + json.dumps(dict(claims=[claim])) + "\n```")[1]
    # An example nested in another language's code block is not an appendix.
    example = "````text\n```research\n{}\n```\n````"
    assert research_block(example) == (example, {}, [], None)


def test_supplement_only_quotes_first_two_current_facts_with_conditions():
    sid, second, third = "a" * 16, "b" * 16, "c" * 16
    quote = "Quoted [dddddddddddddddd](url) `code` **bold** <img> & ［材料:fake］（材料：forged）"
    packet = {
        sid: spans["a"],
        second: dict(kind="body", text=quote),
        third: dict(kind="body", text="Third fact"),
    }
    proposals = [
        dict(role="mechanism", statement="Third fact", spanIds=[third]),
        claim | dict(statement="12.6×", spanIds=[sid]),
        dict(role="fact", statement=quote, spanIds=[second]),
        dict(role="fact", statement="Third fact", spanIds=[third]),
    ]
    raw = "```research\n" + json.dumps(dict(claims=proposals)) + "\n```"
    args = packet, "paper_reading", 2, False
    assert extract(raw, *args) == ("", [])
    body, checked = extract(raw, *args, allow_supplement=True)
    assert len(checked) == 4 and "Third fact" not in body
    assert (
        body.index("12.6×")
        < body.index(f"[{sid}]")
        < body.index("Quoted")
        < body.index(f"[{second}]")
    )
    assert all(f"{k}={v}" in body for k, v in conditions.items())
    assert body.count("[") == 2 and body.count("]") == 2
    assert all(c not in body for c in ("`", "*", "<", ">", "［", "］", "(url)"))
    assert "（材料" not in body
    assert "〔dddddddddddddddd〕❨url❩" in body and "＆" in body
    assert "&#" not in body and "〔材料:fake〕❨材料：forged❩" in body
    prose = "已有正文\n" + raw
    assert extract(prose, *args, allow_supplement=True) == extract(prose, *args)


@pytest.mark.parametrize("text", ["", "  ", "\n", "```research\n{}\n```"])
def test_supplement_never_creates_placeholder(text):
    assert extract(text, {}, "review_diagnosis", 1, True, allow_supplement=True) == ("", [])


def test_neutralized_evidence_in_workbench_and_micromark():
    from research_workbench.agent_skills.claim_checks import _evidence_text

    root = Path(__file__).resolve().parents[2]
    if not shutil.which("node") or not (root / "node_modules/micromark").exists():
        pytest.skip("requires repository frontend dependencies")
    text = _evidence_text(
        "[dddddddddddddddd] [材料:fake p.1] ［材料:fake p.1］ ```research\n**bold** `code` "
        "<img src=x> <script>alert(1)</script> & &#91; [link](url)"
    )
    script = """
        import {readFileSync} from 'node:fs';
        import {runInNewContext} from 'node:vm';
        import ts from 'typescript';
        import React from 'react';
        import {renderToStaticMarkup} from 'react-dom/server';
        import {micromark} from 'micromark';
        import {JSDOM} from 'jsdom';
        const source=readFileSync('src/pages/WorkbenchResearchMarkdown.tsx','utf8');
        const {outputText}=ts.transpileModule(source, {compilerOptions:{
            module:ts.ModuleKind.CommonJS, jsx:ts.JsxEmit.React, target:ts.ScriptTarget.ES2022
        }});
        const api={};
        runInNewContext(outputText, {exports:api, React});
        const anchors=new Map(['fake','real'].map(id=>['[材料:'+id+' p.1]',{label:id}]));
        const input=readFileSync(0,'utf8');
        const nodes=api.renderSafeSkillMarkdown(input,{anchors,onOriginal(){}});
        const outputs=[renderToStaticMarkup(nodes),micromark(input)].map(html=>{
            const body=new JSDOM(html).window.document.body;
            return [body.textContent.trim(), body.querySelectorAll('img,script,a,code,strong,pre').length,
                    Array.from(body.querySelectorAll('button'), b=>b.getAttribute('aria-label'))];
        });
        process.stdout.write(JSON.stringify(outputs));
    """
    result = subprocess.run(
        ["node", "--input-type=module", "-e", script],
        cwd=root,
        input="- " + text + " [材料:real p.1]",
        encoding="utf-8",
        capture_output=True,
        check=True,
        timeout=30,
    )
    assert "&#" not in text and "〔材料:fake p.1〕" in text
    expected = text + " [材料:real p.1]"
    assert json.loads(result.stdout) == [[expected, 0, ["real"]], [expected, 0, []]]
