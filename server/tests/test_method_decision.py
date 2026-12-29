"""Offline method designs through preview, confirmation, SSE and private artifact readback."""

import json

import pytest
import test_dossier_inheritance as fx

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
call = fx.lib.pins.call
PLAN = {
    "核心结论": "仅提出待验证的吞吐假设，本次未进行任何实际测量。",
    "最小先否证实验计划": "采用配对随机次序重复测量，先检查输出一致性再比较吞吐。",
    "基线": "保留现有按需搬运实现并在等量调参预算下独立优化。",
    "干预变量": "唯一干预是切换搬运与计算之间是否允许异步重叠。",
    "控制项": "固定模型、精度、路由序列、请求负载、硬件和并行布局。",
    "资源上限": "拟用一张测试卡，每组预热两分钟测量八分钟并重复三轮。",
    "指标": "主指标为稳定阶段每秒完成的请求数，另列尾延迟和峰值内存。",
    "决策规则": "配对差值区间下界若不能排除零则不主张有稳定改善。",
    "撤回判据": "若输出不一致或触及物理内存上限则立即停止并保留负结果。",
    "适用范围与待核实": "结论只针对指定流量样本，设备空闲时间仍需管理员确认。",
}
EXISTING = {
    "核心结论": "已知当前测量对象是吞吐，无需为确认指标名称重复运行。",
    "已有依据": "已授权材料明确说明评价对象为吞吐量，可以直接查阅原句。",
    "无需新增实验的理由": "问题仅涉及原文选择的性能指标，重新运行不能改变原文记录。",
    "适用范围与待核实": "此处不能推断实际吞吐变化，数值及测量条件仍待复核。",
}
INSUFFICIENT = {
    "核心结论": "现有材料不足以比较两套实现，需要先明确测量边界。",
    "证据缺口": "只知道测量对象，无法判断所用硬件和请求分布是否可比。",
    "待核实事项": "需要补充同一配置下的测量记录和资源限制后再作判断。",
}
BUDGET = dict(
    total=1, once=0, rows=[dict(cards=1, warmup=2, measurement=8, repeats=3, configs=2, cap=1)]
)


def existing_response(sid):
    """Reusable method conclusion for the throughput source in multi-skill fixtures."""
    body = "\n\n".join(f"## {k}\n{v}" for k, v in EXISTING.items())
    claim = dict(role="fact", statement="We evaluate throughput", spanIds=[sid])
    annex = dict(methodDecision="existing", claims=[claim])
    return fx.nature.response(body + f"\n[{sid}]\n```research\n" + json.dumps(annex) + "\n```")


@pytest.mark.parametrize(
    "case,expected",
    [
        ("plan", None),
        ("existing", None),
        ("insufficient", "method_insufficient"),
        ("控制项", "method_controls_missing"),
        ("撤回判据", "method_stop_missing"),
        ("资源上限", "method_resources_missing"),
        ("决策规则", "method_rule_missing"),
        ("unknown", "method_decision_missing"),
        ("unsupported", "method_evidence_missing"),
        ("uncited", "method_evidence_missing"),
        ("unbound", "method_evidence_missing"),
        ("hypothesis", "method_evidence_missing"),
        ("missing_budget", "budget_unknown"),
        ("conflict", "method_budget_conflict"),
        ("unsupported_existing", "method_evidence_missing"),
        ("over", "budget_exceeded"),
    ],
)
def test_design(runs, paper, enabled, go, case, expected):
    decision = (
        "existing"
        if case in ("existing", "unsupported_existing", "conflict")
        else ("insufficient" if case == "insufficient" else "plan")
    )
    sections = dict({"plan": PLAN, "existing": EXISTING, "insufficient": INSUFFICIENT}[decision])
    sections.pop(case, None)
    if case == "unsupported":
        sections["核心结论"] = "已实测吞吐翻倍，速度优势已经在端到端服务得到确认。"

    def reply(key):
        if key != "minimal_experiment_plan":
            return fx.nature.response(fx.nature.body(key))
        messages = go.payloads[-1]["messages"]
        assert "methodDecision" in messages[0]["content"]
        sid = json.loads(messages[1]["content"])["authorizedExcerpts"][0]["sid"]
        claim = dict(role="fact", statement="We evaluate throughput", spanIds=[sid])
        annex = dict(methodDecision=decision, claims=[claim])
        if case == "unknown":
            annex["methodDecision"] = ["plan"]
        if case in ("unsupported", "unsupported_existing", "insufficient"):
            annex["claims"] = []
        if case == "unbound":
            annex["claims"].append(dict(claim, spanIds=["invalid"]))
        if case == "hypothesis":
            claim["role"] = "hypothesis"
        if (decision == "plan" or case == "conflict") and case != "missing_budget":
            annex["budget"] = BUDGET | dict(total=0 if case == "over" else 1)
        body = "\n\n".join(f"## {k}\n{v}" for k, v in sections.items())
        if case != "uncited":
            body += f"\n[{sid}]"
        return fx.nature.response(body + "\n```research\n" + json.dumps(annex) + "\n```")

    go.failure = reply
    run = fx.start(runs, paper, skill="method_design")
    assert run["state"] == "completed" and len(go.calls) == 2
    index = run["artifacts"][-1]
    url = "/api/agent/skill-runs/" + run["id"]
    artifact = call(runs, "GET", url + "/artifacts/" + index["id"]).json()
    check = call(runs, "GET", url + "/verification?artifactId=" + index["id"]).json()
    assert check["nextAction"] == "review"
    assert sections["核心结论"] in artifact["markdown"]
    assert "未执行实验" in "".join(artifact["readLimitations"])
    assert index["state"] == artifact["state"] == ("partial" if expected else "ready"), check
    if expected:
        assert expected in {c["code"] for c in check["codes"]}
        assert artifact["readLimitations"]
    else:
        assert not check["codes"] and check["methodDecision"] == decision
    if decision != "plan" and case != "conflict":
        assert "experimentBudget" not in check
        assert all(c["code"] != "budget_unknown" for c in check["codes"])


def test_method_edit_requires_fresh_review(runs, paper, enabled, go):
    def respond(key):
        sid = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]["sid"]
        return (
            existing_response(sid)
            if key == "minimal_experiment_plan"
            else fx.nature.response(fx.nature.body(key))
        )

    go.failure = respond
    run = fx.start(runs, paper, skill="method_design")
    aid = run["artifacts"][-1]
    assert aid["state"] == "ready"
    replacement = "修改后的适用范围仅涵盖原文使用的指标，本次未新增测量。"
    go.failure = lambda key: fx.nature.response(replacement)
    ref = dict(runId=run["id"], artifactId=aid["id"], revision=aid["revision"], blockId="b2")
    response = call(
        runs,
        "POST",
        f"/api/agent/sessions/{run['sessionId']}/research-turns",
        json=dict(
            ref=ref,
            query="调整适用范围",
            requestKey="rev",
            expectedRevision=aid["revision"],
            intent="revise",
        ),
    )
    assert response.status_code == 202, response.text
    rid = response.json()["id"]
    accepted = call(
        runs,
        "POST",
        f"/api/agent/research-turns/{rid}/accept",
        json=dict(requestKey="accept", expectedRevision=aid["revision"]),
    )
    assert accepted.status_code == 200, accepted.text
    artifact = call(
        runs, "GET", f"/api/agent/skill-runs/{rid}/artifacts/" + accepted.json()["artifactId"]
    ).json()
    assert replacement in artifact["markdown"]
    assert artifact["state"] == "partial"
