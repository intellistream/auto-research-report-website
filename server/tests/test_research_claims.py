import json
import shutil
import subprocess
from decimal import Decimal
from pathlib import Path
from types import SimpleNamespace

import pytest

from research_workbench.agent_skills.claim_checks import (
    _display_gpu_hours,
    budget,
    check,
    experiment_budget,
    extract,
    research_block,
)
from research_workbench.agent_skills.output_verification import merge_claim_diagnostics, verify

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
    warnings = []
    assert extract("Major", spans, "review_diagnosis", 1, True, warnings)[0] == "Major"
    assert warnings == ["review_requires_confirmation"]
    warnings = []
    assert extract("draft", spans, "problem_definition", 1, True, warnings)[0] == "draft"
    assert warnings == ["single_source_scope"]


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
    assert extract("可执行", {}, "method_design", 1, True)[0] == "可执行"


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
    diagnostic = {}
    body, _ = extract(
        "可执行\n```research\n"
        + '{"budget":{"total":14,"once":0,"rows":[{"cards":32,"warmup":0,"measurement":10,"repeats":3,"configs":1,"cap":4}]}}'
        + "\n```",
        {},
        "method_design",
        1,
        True,
        warnings,
        verification=diagnostic,
    )
    assert warnings == ["budget_exceeded"] and body == "可执行"
    assert diagnostic["experimentBudget"] == dict(
        status="exceeded", executable=False, gpuHours="16", maxGpuHours="14", reduceRows=[1]
    )
    assert '"executable"' not in body
    assert (
        check(claim, {"a": dict(kind="locator_only", text=sentence)}, 1)["status"] == "unverified"
    )


def diagnostic_for(text, data, skill="method_design", *, single=True):
    details, warnings = {}, []
    raw = text + "\n```research\n" + json.dumps(data) + "\n```"
    body, claims = extract(raw, spans, skill, 1, single, warnings, verification=details)
    stage = SimpleNamespace(
        stage=SimpleNamespace(stageKey="minimal_experiment_plan", turn="revise"),
        skillKey=skill,
        workflowVersion="research-v2",
        attempt=1,
    )
    body, diagnostic = verify(stage, body, ())
    merge_claim_diagnostics(diagnostic, warnings, details)
    return body, claims, diagnostic


@pytest.mark.parametrize("total,status", [("16", "within_budget"), ("8", "exceeded")])
def test_budget_details_keep_exact_prose_and_positive_state_has_no_warning(total, status):
    plan = dict(
        total=total,
        once=0,
        rows=[dict(cards=32, warmup=0, measurement=10, repeats=3, configs=1, cap=16)],
    )
    quote = "a plan is executable only after its full resource cost is checked. 本方案可执行。"
    body, _, diag = diagnostic_for(quote, dict(budget=plan))
    assert body == quote
    assert diag["experimentBudget"] == dict(
        status=status,
        executable=status == "within_budget",
        gpuHours="16",
        maxGpuHours=total,
        reduceRows=[] if status == "within_budget" else [1],
    )
    if status == "within_budget":
        assert diag["codes"] == diag["issues"] == []
        assert diag["flagged"] == 0 and diag["nextAction"] == "continue"
    else:
        assert diag["codes"] == [dict(code="budget_exceeded", count=1)]
        assert diag["issues"][0]["code"] == "budget_exceeded"
        assert diag["flagged"] == 1 and diag["nextAction"] == "review"


@pytest.mark.parametrize(
    "data",
    [
        {},
        dict(claims=[dict(budget=dict(total=8))]),
        dict(budget=dict(total="9999999999999", once=0, rows=[])),
        dict(
            budget=dict(
                total=8,
                once=0,
                rows=[
                    dict.fromkeys(
                        ["cards", "warmup", "measurement", "repeats", "configs", "cap"],
                        "999999999999",
                    )
                ],
            )
        ),
    ],
)
def test_unknown_or_unrepresentable_budget_stays_blocked(data):
    body, _, diag = diagnostic_for("本方案可执行；executability must be checked.", data)
    assert body == "本方案可执行；executability must be checked."
    assert diag["experimentBudget"]["status"] == "unknown"
    assert diag["experimentBudget"]["executable"] is False
    assert diag["experimentBudget"]["gpuHours"] is None
    assert diag["codes"] == [dict(code="budget_unknown", count=1)]


def test_budget_details_bound_rows_and_decimal_display_without_changing_exact_check():
    row = dict(cards=1, warmup=0, measurement=1, repeats=1, configs=1, cap=0)
    plan = dict(total=8, once=8, rows=[row] * 70)
    detail = experiment_budget(plan)
    assert detail["reduceRows"] == list(range(1, 65))
    assert len(detail["gpuHours"]) <= 32 and "E" not in detail["gpuHours"]
    assert budget(plan)["status"] == "budget_exceeded" and detail["status"] == "exceeded"


@pytest.mark.parametrize("measurement", ["0.01", "0.001", "0.000000000001"])
@pytest.mark.parametrize("total", ["8", "0"])
def test_small_budget_projection_preserves_nonzero_order_and_diagnostic_state(measurement, total):
    plan = dict(
        total=total,
        once=0,
        rows=[dict(cards=1, warmup=0, measurement=measurement, repeats=1, configs=1, cap=total)],
    )
    body, _, diag = diagnostic_for("draft", dict(budget=plan))
    detail = diag["experimentBudget"]
    assert body == "draft" and detail["maxGpuHours"] == total
    assert 0 < Decimal(detail["gpuHours"]) and len(detail["gpuHours"]) <= 32
    over = total == "0"
    assert (Decimal(detail["gpuHours"]) > Decimal(total)) is over
    assert budget(plan)["executable"] is (not over)
    assert detail["status"] == ("exceeded" if over else "within_budget")
    assert detail["executable"] is (not over) and detail["reduceRows"] == ([1] if over else [])
    assert diag["codes"] == ([dict(code="budget_exceeded", count=1)] if over else [])
    assert diag["flagged"] == int(over) and diag["nextAction"] == ("review" if over else "continue")


@pytest.mark.parametrize("minutes", ["479.999999999999", "480", "480.000000000001"])
def test_budget_projection_preserves_real_near_ceiling_comparison(minutes):
    plan = dict(
        total=8,
        once=0,
        rows=[dict(cards=1, warmup=0, measurement=minutes, repeats=1, configs=1, cap=8)],
    )
    _, _, diag = diagnostic_for("draft", dict(budget=plan))
    detail = diag["experimentBudget"]
    over = Decimal(minutes) > 480
    assert (Decimal(detail["gpuHours"]) > Decimal(detail["maxGpuHours"])) is over
    assert detail["status"] == ("exceeded" if over else "within_budget")
    assert detail["executable"] is (not over)
    assert diag["codes"] == ([dict(code="budget_exceeded", count=1)] if over else [])
    assert diag["flagged"] == int(over) and diag["nextAction"] == ("review" if over else "continue")


@pytest.mark.parametrize("value", ["1E-40", "1E+40"])
def test_unrepresentable_gpu_hours_remain_unknown_without_stale_rows(monkeypatch, value):
    from research_workbench.agent_skills import claim_checks

    assert _display_gpu_hours(value, Decimal(8)) is None
    # Test the projection's fail-closed branch independently of amount's
    # stricter input grammar, retaining the original budget implementation.
    monkeypatch.setattr(
        claim_checks,
        "budget",
        lambda _: dict(status="budget_exceeded", executable=False, gpuHours=value, reduceRows=[1]),
    )
    _, _, diag = diagnostic_for("draft", dict(budget=dict(total=8)))
    assert diag["experimentBudget"] == dict(
        status="unknown", executable=False, gpuHours=None, maxGpuHours="8", reduceRows=[]
    )
    assert diag["codes"] == [dict(code="budget_unknown", count=1)]
    assert diag["flagged"] == 1 and diag["nextAction"] == "review"


@pytest.mark.parametrize("value", ["7." + "9" * 31, "8." + "0" * 30 + "1", "1E-30"])
def test_decimal_projection_uses_available_places_without_crossing_ceiling(value):
    shown = _display_gpu_hours(value, Decimal(8))
    assert shown is not None and len(shown) <= 32 and Decimal(shown) > 0
    assert (Decimal(shown) > 8) == (Decimal(value) > 8)


def test_interval_condition_scope_and_review_diagnostics_do_not_edit_words():
    text = "An untested FP4 setting is not by itself a major defect; majority 未发现重大缺陷。"
    data = dict(claims=[claim | dict(ci=["-0.01", "0.04"]), claim | dict(statement="wrong")])
    body, checked, diag = diagnostic_for(text, data, "review_diagnosis")
    assert body == text and [c["status"] for c in checked] == ["insufficient", "unverified"]
    assert {c["code"] for c in diag["codes"]} == {
        "interval_insufficient",
        "condition_mismatch",
        "review_requires_confirmation",
    }
    assert all(i["blockId"] == "b0" for i in diag["issues"])
    for single in (False, True):
        body, _, diag = diagnostic_for("draft", {}, "problem_definition", single=single)
        assert body == "draft"
        assert diag["codes"] == ([dict(code="single_source_scope", count=1)] if single else [])


@pytest.mark.parametrize(
    "sign",
    [
        "-",
        "+",
        "−",
    ],
)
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


@pytest.mark.parametrize(
    "link",
    [
        "vs",
        ",",
        "/",
    ],
)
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
        "never ",
        "without ",
        "lack ",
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


@pytest.mark.parametrize(
    "modifier,gap",
    [
        ("±", ""),
        ("∓", " "),
        ("≤", ""),
        ("≥", " "),
        ("<", ""),
        (">", " "),
        ("≈", ""),
        ("~", " "),
        ("<=", ""),
        (">=", " "),
        ("+/-", ""),
    ],
)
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
        "not measured",
        "excluded",
        "N/A",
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


@pytest.mark.parametrize(
    "modifier", ["≠", "∼", "≲", "±", ">=", "at most", "around", "不超过", "约"]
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


def test_punctuation_preserves_exact_points():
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


@pytest.mark.parametrize(
    "metric,limit,actual,unit,left_gap,right_gap,reverse",
    [
        ("latency", "100", "75", "ms", "", "", False),
        ("attainment", "90", "95", "%", " ", "", True),
        ("attainment", "90", "95", "%", "", "\t", False),
        ("latency", "100", "75", "ms", "\xa0", "\u2009", True),
    ],
)
def test_slo_result_spacing_cannot_decide_roles(
    left_gap, right_gap, metric, limit, actual, unit, reverse
):
    left = limit + left_gap + unit
    right = actual + right_gap + unit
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


@pytest.mark.parametrize(
    "encoded",
    [
        '{"claims":[' + json.dumps(claim) + ",]}",
        '{\n  "claims": [' + json.dumps(claim) + ",]\n}",
        '{"claims":[' + json.dumps(claim) + '],"note":"line1\nline2"}',
    ],
)
def test_safe_research_json_repairs_preserve_exact_values(encoded):
    raw = "正文\n```research\n" + encoded + "\n```\n"
    body, data, codes, recovery = research_block(raw)
    assert body == "正文" and not recovery["retryRequired"]
    assert codes == ["research_json_repaired"]
    assert data["claims"] == [claim]
    if "note" in data:
        assert data["note"] == "line1\nline2"


@pytest.mark.parametrize(
    "encoded",
    [
        '{"claims":[,]}',
        '{"claims":[{},,]}',
        "{,}",
        '{"claims":,}',
        '{"claims":[],"claims":[],}',
        '{"claims":[],"note":"a\x00b"}',
    ],
)
def test_repair_does_not_invent_values_or_accept_bad_json(encoded):
    raw = "正文\n```research\n" + encoded + "\n```\n"
    _, data, codes, recovery = research_block(raw)
    assert not data and recovery["retryRequired"] and codes == ["research_json_invalid"]


def test_only_terminal_reading_claims_with_a_current_sid_recover_json_label():
    sid = "a" * 16
    packet = {sid: spans["a"]}
    data = {"claims": [dict(role="fact", statement="12.6×", spanIds=[sid])]}
    raw = "报告正文\n```json\n" + json.dumps(data) + "\n```\n"
    assert research_block(raw) == (raw, {}, [], None)
    body, parsed, codes, recovery = research_block(raw, reading_spans=packet)
    assert body == "报告正文" and parsed == data and codes == ["research_json_repaired"]
    assert not recovery["retryRequired"] and recovery["quarantinedChars"] == len(raw) - 5
    for example in (
        raw + "继续分析",
        raw.replace(sid, "b" * 16),
        raw.replace("spanIds", "example"),
        raw.replace('"claims":', '"claims": [], "claims":'),
        raw.replace("```json", "````text\n```json") + "````",
        raw.rstrip()[:-3],
        raw.replace("报告正文", ""),
    ):
        assert research_block(example, reading_spans=packet) == (example, {}, [], None)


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
        import {createRequire} from 'node:module';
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
        runInNewContext(outputText, {exports:api, React, require:createRequire(import.meta.url)});
        const anchors=new Map(['fake','real'].map(id=>['[材料:'+id+' p.1]',{label:id,anchor:{
            location:{kind:'pdf',page:1},locationId:id,parseVersion:'v1'
        }}]));
        const input=readFileSync(0,'utf8');
        const nodes=api.renderSafeSkillMarkdown(input,{anchors,onOriginal(){}});
        const outputs=[renderToStaticMarkup(nodes),micromark(input)].map(html=>{
            const body=new JSDOM(html).window.document.body;
            const forbidden=body.querySelectorAll('img,script,a,code,strong,pre').length;
            const buttons=Array.from(body.querySelectorAll('button'));
            const labels=buttons.map(b=>b.getAttribute('aria-label'));
            const normalized=body.cloneNode(true);
            if(buttons.length){
                // Verify the current citation UI, then compare its canonical
                // marker below so all original injection assertions stay intact.
                if(buttons.length!==1 || buttons[0].textContent!=='[1, p.1]' ||
                   buttons[0].getAttribute('aria-label')!=='real · 第 1 页，查看来源')
                    throw new Error('Unexpected material citation');
                normalized.querySelector('button').textContent='[材料:real p.1]';
            }
            return [normalized.textContent.trim(), forbidden,
                    labels.map(label=>label==='real · 第 1 页，查看来源'?'real':label)];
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
