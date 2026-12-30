"""Offline publication, replay and parent selection through the skill HTTP API."""

import json

import pytest
import test_dossier_inheritance as fx

from research_workbench.agent_skills.route_gate import limitations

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
FINAL = "route_card_drafting"
PLAN = """
- 基线：同预算独立调优在线搬运
- 干预变量：只切换传输重叠并重复回放
- 指标：p95 等待，固定吞吐和显存
- 决策规则：缩短不足两毫秒即停止
- 研究决定：继续
"""


def card(plan=PLAN):
    return fx.nature.body(FINAL) + "\n\n" + plan


@pytest.mark.parametrize("key", ["基线", "干预变量", "指标", "决策规则", "研究决定"])
def test_explicit_fields(key):
    without = "\n".join(line for line in PLAN.splitlines() if not line.startswith("- " + key))
    assert key in "".join(limitations(card(without)))
    assert key in "".join(limitations(card(without + "\n- " + key + "：   ")))


def test_reject_ambiguous_or_quoted_fields():
    assert limitations(card(PLAN.replace("p95 等待，固定吞吐和显存", "—")))
    assert limitations(card(PLAN.replace("p95 等待，固定吞吐和显存", "[材料:abc p.1]")))
    assert limitations(card(PLAN + PLAN))
    assert limitations(card("```\n" + PLAN + "```"))
    assert not limitations(card(PLAN.replace("两毫秒", "百分之五")))


def reply(go, text):
    def respond(key):
        span = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]
        if key == "minimal_experiment_plan":
            from test_method_decision import existing_response

            return existing_response(span["sid"])
        claim = dict(role="fact", statement="We evaluate throughput", spanIds=[span["sid"]])
        prior = dict(claim, role="hypothesis", statement="overlap prediction")
        return fx.nature.response(
            (text if key == FINAL else fx.nature.body(key))
            + "\n\n["
            + span["sid"]
            + "]\n```research\n"
            + json.dumps(dict(claims=[claim, prior]))
            + "\n```"
        )

    go.failure = respond


@pytest.mark.parametrize(
    "case", ["full", "基线", "指标", "决策规则", "撤回", "补充", "撤回假设条件", "legacy"]
)
def test_publication(runs, paper, enabled, go, env, case):
    text = card()
    if case in ("撤回", "补充"):
        text = text.replace("研究决定：继续", "研究决定：" + case)
    elif case == "撤回假设条件":
        text = text.replace("## 撤回假设条件", "## 其他")
    else:
        text = "\n".join(line for line in text.splitlines() if not line.startswith("- " + case))
    reply(go, text)
    run = fx.start(runs, paper, skill="problem_definition")
    assert run["state"] == "completed" and run["nextStage"] is None
    rid = run["id"]
    url = "/api/agent/skill-runs/" + rid
    if case == "legacy":
        assert run["artifacts"][-1]["state"] == "ready"
        with env.kb.transaction(fx.OWNER) as db:
            db.execute(
                "UPDATE agent_skill_runs SET checkpoint_json=json_remove(checkpoint_json,'$.readyRoute') WHERE run_id=?",
                (rid,),
            )
        run = fx.lib.wf.get(runs, run).json()
    history = call(runs, "GET", f"/api/agent/sessions/{run['sessionId']}/research-turns").json()
    item = next(item for item in history["items"] if item["runId"] == rid)
    assert item.get("routeDecision") == {"补充": "supplement", "撤回": "withdraw"}.get(case)
    aid = run["artifacts"][-1]
    expected = "ready" if case == "full" else "partial"
    assert aid["state"] == expected
    path = url + "/artifacts/" + aid["id"]
    artifact = call(runs, "GET", path).json()
    assert artifact["state"] == expected and "可证伪问题" in artifact["markdown"]
    events = call(runs, "GET", url + "/events").text
    assert "artifact.updated" in events
    if case != "full":
        assert '"ready"' not in events
        assert ("旧版" if case == "legacy" else case) in "".join(artifact["readLimitations"])
    export = path + "/export?revision=" + str(aid["revision"]) + "&format="
    md = call(runs, "GET", export + "md")
    assert md.status_code == 200 and "可证伪问题" in md.text
    assert md.text.startswith("问题卡草稿") == (case != "full")
    if case != "full":
        assert call(runs, "GET", export + "pptx").status_code == 409
    else:
        assert call(runs, "GET", export + "pptx").status_code == 200
    before = list(go.calls)
    assert (
        call(
            runs,
            "POST",
            url + "/resume",
            json=dict(requestKey="again", expectedRevision=run["revision"]),
        ).status_code
        == 409
    )
    assert go.calls == before
    go.payloads.clear()
    child = fx.start(runs, paper, "method", "method_design")
    assert child["state"] == "completed" and child["artifacts"][-1]["state"] == "ready"
    assert ("overlap prediction" in go.payloads[0]["messages"][1]["content"]) == (case == "full")
    with env.kb.transaction(fx.OWNER) as db:
        parents = db.execute(
            "SELECT parent_artifact FROM research_parent WHERE child_run=?", (child["id"],)
        ).fetchall()
    assert [r[0] for r in parents] == ([aid["id"]] if case == "full" else [])


@pytest.mark.parametrize("complete", [False, True])
def test_v1(runs, env, go, complete):
    view, _, _ = fx.nature.local_manifest(runs, env)
    go.transform = lambda key, text: card() + "\n" if complete and key == FINAL else text
    run, _ = fx.lib.wf.create(runs, skill="problem_definition", view=view)
    final = fx.lib.wf.get(runs, run).json()
    assert final["state"] == "completed"
    assert final["artifacts"][-1]["state"] == ("ready" if complete else "partial")


def test_resume_only_failed_stage(runs, paper, enabled, go):
    reply(go, card())
    respond = go.failure
    go.failure = (
        lambda key: fx.nature.response("draft", reason="length") if key == FINAL else respond(key)
    )
    run = fx.start(runs, paper, skill="problem_definition")
    assert run["errorCode"] == "output_length"
    before = list(go.calls)
    reply(go, card(PLAN.replace("继续", "撤回")))
    body = dict(requestKey="redo", expectedRevision=run["revision"])
    for _ in range(2):
        res = call(runs, "POST", f"/api/agent/skill-runs/{run['id']}/resume", json=body)
        assert res.status_code == 202
    final = fx.lib.wf.get(runs, run).json()
    assert final["state"] == "completed" and final["artifacts"][-1]["state"] == "partial"
    assert go.calls == before + [FINAL]


def test_withdrawn_edit(runs, paper, enabled, go):
    reply(go, card())
    run = fx.start(runs, paper, skill="problem_definition")
    aid = run["artifacts"][-1]
    path = f"/api/agent/skill-runs/{run['id']}/artifacts/{aid['id']}"
    lines = call(runs, "GET", path).json()["markdown"].splitlines()
    block = "b" + str(lines.index("- 研究决定：继续") + 1)
    ref = dict(runId=run["id"], artifactId=aid["id"], revision=aid["revision"], blockId=block)
    go.failure = lambda key: fx.nature.response("- 研究决定：撤回")
    res = call(
        runs,
        "POST",
        f"/api/agent/sessions/{run['sessionId']}/research-turns",
        json=dict(
            ref=ref,
            query="撤回该方案",
            requestKey="rev",
            expectedRevision=aid["revision"],
            intent="revise",
        ),
    )
    assert res.status_code == 202, res.text
    rid = res.json()["id"]
    accepted = call(
        runs,
        "POST",
        f"/api/agent/research-turns/{rid}/accept",
        json=dict(requestKey="save", expectedRevision=aid["revision"]),
    )
    assert accepted.status_code == 200, accepted.text
    new = call(
        runs, "GET", f"/api/agent/skill-runs/{rid}/artifacts/{accepted.json()['artifactId']}"
    ).json()
    assert new["state"] == "partial" and "撤回" in new["readLimitations"][0]
    assert call(runs, "GET", path).json()["markdown"].splitlines() == lines
    go.payloads.clear()
    fx.mock(go)
    fx.start(runs, paper, "method", "method_design")
    assert "overlap prediction" not in go.payloads[0]["messages"][1]["content"]


def test_new_withdrawal_does_not_fall_back_to_previous_card(runs, paper, enabled, go):
    reply(go, card())
    fx.start(runs, paper, "first", "problem_definition")
    reply(go, card(PLAN.replace("继续", "撤回")))
    fx.start(runs, paper, "second", "problem_definition")
    go.payloads.clear()
    child = fx.start(runs, paper, "independent", "method_design")
    assert child["state"] == "completed"
    assert "overlap prediction" not in go.payloads[0]["messages"][1]["content"]


def test_resume_legacy_method_edge_does_not_dispatch(runs, paper, enabled, go, env):
    reply(go, card())
    parent = fx.start(runs, paper, "parent", "problem_definition")
    go.failure = lambda key: fx.nature.response("draft", reason="length")
    child = fx.start(runs, paper, "child", "method_design")
    assert child["errorCode"] == "output_length"
    before = list(go.calls)
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=json_remove(checkpoint_json,'$.readyRoute') WHERE run_id=?",
            (parent["id"],),
        )
    result = call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{child['id']}/resume",
        json=dict(expectedRevision=child["revision"], requestKey="retry"),
    )
    assert result.status_code == 409 and result.json()["detail"]["code"] == "draft_not_accepted"
    assert go.calls == before
    assert fx.lib.wf.get(runs, child).json()["state"] == child["state"]
