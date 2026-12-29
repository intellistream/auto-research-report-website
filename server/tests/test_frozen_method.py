"""Resume must keep the exact problem revision, or leave the method untouched."""

import pytest
import test_route_gate as gate

env, evidence, manifests, runs, no_network, paper, go, enabled = (
    gate.env,
    gate.evidence,
    gate.manifests,
    gate.runs,
    gate.no_network,
    gate.paper,
    gate.go,
    gate.enabled,
)
fx = gate.fx


def interrupted(runs, paper, go):
    fx.mock(go)
    respond = go.failure
    go.failure = lambda key: (
        fx.nature.response("draft", reason="length")
        if key == "minimal_experiment_plan"
        else respond(key)
    )
    method = fx.start(runs, paper, "method", "method_design")
    assert method["errorCode"] == "output_length"
    assert method["completedStages"] == ["falsification_hypothesis"]
    return method


@pytest.mark.parametrize(
    "case",
    ["withdraw", "replace", "query", "pages", "unchanged", "incomplete", "independent", "revoked"],
)
def test_frozen_method(runs, paper, enabled, go, env, case):
    if case != "independent":
        gate.reply(go, gate.card())
        parent = fx.start(runs, paper, "parent", "problem_definition")
    method = interrupted(runs, paper, go)
    if case == "revoked":
        with env.kb.transaction(fx.OWNER) as db:
            fx.revoke_runs(db, [parent["id"]], reason="source_deleted")
    elif case == "incomplete":
        go.failure = lambda key: fx.nature.response("draft", reason="length")
        assert fx.start(runs, paper, "new", "problem_definition")["errorCode"] == "output_length"
    elif case != "unchanged":
        plan = (
            gate.PLAN.replace("继续", "撤回")
            if case != "replace"
            else gate.PLAN.replace("两毫秒", "三毫秒")
        )
        gate.reply(go, gate.card(plan))
        item = paper | dict(pages=[[1, 1]]) if case == "pages" else paper
        query = "Compare latency" if case == "query" else "Compare throughput"
        preview = fx.lib.post(runs, [item], requestKey="next", query=query).json()
        result = fx.lib.confirm(
            runs, preview, workflowVersion="research-v2", skillKey="problem_definition"
        )
        later = fx.lib.wf.get(runs, result.json()).json()
        assert later["state"] == "completed"
        assert later["artifacts"][-1]["state"] == ("ready" if case == "replace" else "partial")

    go.payloads.clear()
    go.calls.clear()
    fx.mock(go)

    def accounting():
        with env.control.connection() as db:
            ledger = [
                tuple(row)
                for row in db.execute("SELECT * FROM wb_agent_usage_ledger ORDER BY turn_id")
            ]
        return fx.nature.attempts(runs), fx.nature.calls(runs), ledger

    before = accounting()
    for _ in range(2):
        res = gate.call(
            runs,
            "POST",
            f"/api/agent/skill-runs/{method['id']}/resume",
            json=dict(expectedRevision=method["revision"], requestKey="retry"),
        )
        if case == "revoked":
            assert res.status_code == 409 and res.json()["detail"]["code"] == "source_revoked"
        elif case in ("withdraw", "replace"):
            assert res.status_code == 409 and "重新选择" in res.json()["detail"]["message"]
        else:
            assert res.status_code == 202, res.text
    final = fx.lib.wf.get(runs, method).json()
    if case in ("withdraw", "replace", "revoked"):
        assert not go.calls and not go.payloads and accounting() == before
        if case == "revoked":
            assert final["sourceRedacted"] and not final["artifacts"]
        else:
            assert final == method
    else:
        assert final["state"] == "completed" and go.calls == ["minimal_experiment_plan"]
        assert ("overlap prediction" in str(go.payloads)) == (case != "independent")


@pytest.mark.parametrize("after_admission", [False, True])
@pytest.mark.parametrize("mark", ["", "&#x034f;", "\ufe0f"])
def test_withdrawal_during_resume(
    env, runs, paper, go, enabled, monkeypatch, after_admission, mark
):
    gate.reply(go, gate.card())
    fx.start(runs, paper, "parent", "problem_definition")
    method = interrupted(runs, paper, go)
    withdrawn = gate.card(gate.PLAN.replace("继续", "撤回"))
    gate.reply(go, withdrawn.replace("细分缓存", "细分缓存" + mark))
    later = fx.start(runs, paper, "withdrawn", "problem_definition")

    # Simulate the other run committing immediately before or after packet rebuild.
    def publish(state):
        with env.kb.transaction(fx.OWNER) as db:
            db.execute("UPDATE agent_skill_runs SET state=? WHERE run_id=?", (state, later["id"]))

    publish("running")
    admit = runs.runs.admit_model_request

    def race(*args, **kwargs):
        if not after_admission:
            publish("completed")
        result = admit(*args, **kwargs)
        if after_admission:
            publish("completed")
        return result

    monkeypatch.setattr(runs.runs, "admit_model_request", race)
    go.payloads.clear()
    fx.mock(go)
    prior = {call["call_id"] for call in fx.nature.calls(runs)}
    res = gate.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{method['id']}/resume",
        json=dict(expectedRevision=method["revision"], requestKey="retry"),
    )
    assert res.status_code == 202
    final = fx.lib.wf.get(runs, method).json()
    assert final["errorCode"] == "draft_not_accepted" and not go.payloads
    assert final["completedStages"] == method["completedStages"]
    assert final["artifacts"] == method["artifacts"]
    (call,) = [c for c in fx.nature.calls(runs) if c["call_id"] not in prior]
    assert call["state"] == "not_started"
    with env.control.connection() as db:
        usage = db.execute(
            "SELECT state,charged_turn FROM wb_agent_usage_ledger WHERE turn_id=?",
            (call["turn_id"],),
        ).fetchone()
        assert tuple(usage) == ("released", 0)


@pytest.mark.parametrize(
    "case",
    [
        "other",
        "other_ready",
        "same",
        "joiner",
        "entity",
        "selector",
        "accent",
        "ambiguous",
        "multiple",
        "hidden",
        "missing",
        "intervening",
    ],
)
def test_same_inputs_distinct_questions(runs, paper, enabled, go, case):
    original = "x 能否降低显存用量？" if case == "accent" else "压缩缓存能否降低显存用量？"
    other = "预取能否减少尾延迟？"

    def start(key, question, decision):
        text = gate.card(gate.PLAN.replace("继续", decision))
        gate.reply(go, text.replace("固定预算时细分缓存能否减少空洞？", question))
        return fx.start(runs, paper, key, "problem_definition")

    parent = start("parent", original, "继续")
    assert parent["artifacts"][-1]["state"] == "ready"
    method = interrupted(runs, paper, go)
    if case == "intervening":
        start("withdraw", original, "撤回")
    question = {
        "same": "**压缩缓存能否降低显存用量?**",
        "joiner": "压缩缓存\u034f能否降低显存用量？",
        "entity": "压缩缓存&#x034f;能否降低显存用量？",
        "selector": "压缩缓存\ufe0f能否降低显存用量？",
        "accent": "x\u0302 能否降低显存用量？",
        "missing": "",
        "multiple": other + " " + original,
        "ambiguous": other + "\n\n" + original,
        "hidden": "压缩缓存\u200b能否降低显存用量？",
    }.get(case, other)
    later = start("later", question, "继续" if case == "other_ready" else "撤回")
    assert later["state"] == "completed"
    go.payloads.clear()
    fx.mock(go)
    before = fx.nature.calls(runs)
    for _ in range(2):
        response = gate.call(
            runs,
            "POST",
            f"/api/agent/skill-runs/{method['id']}/resume",
            json=dict(expectedRevision=method["revision"], requestKey="resume"),
        )
        if case in ("other", "other_ready", "accent"):
            assert response.status_code == 202 and len(go.payloads) == 1
            assert parent["artifacts"][-1]["id"] in str(go.payloads)
            assert later["artifacts"][-1]["id"] not in str(go.payloads)
        else:
            assert response.status_code == 409 and "重新选择" in response.text
            assert not go.payloads and fx.nature.calls(runs) == before
            assert fx.lib.wf.get(runs, method).json() == method


def test_accepted_question_rewrite_blocks_original(runs, paper, enabled, go):
    gate.reply(go, gate.card())
    run = fx.start(runs, paper, skill="problem_definition")
    method = interrupted(runs, paper, go)
    aid = run["artifacts"][-1]
    path = f"/api/agent/skill-runs/{run['id']}/artifacts/{aid['id']}"
    lines = gate.call(runs, "GET", path).json()["markdown"].splitlines()
    block = "b" + str(lines.index("## 可证伪问题") + 2)
    ref = dict(runId=run["id"], artifactId=aid["id"], revision=aid["revision"], blockId=block)
    go.failure = lambda key: fx.nature.response("预取能否减少尾延迟？")
    res = gate.call(
        runs,
        "POST",
        f"/api/agent/sessions/{run['sessionId']}/research-turns",
        json=dict(
            ref=ref,
            query="修改问题",
            requestKey="rev",
            expectedRevision=aid["revision"],
            intent="revise",
        ),
    )
    assert res.status_code == 202, res.text
    rid = res.json()["id"]
    accepted = gate.call(
        runs,
        "POST",
        f"/api/agent/research-turns/{rid}/accept",
        json=dict(requestKey="save", expectedRevision=aid["revision"]),
    )
    assert accepted.status_code == 200, accepted.text
    new = gate.call(
        runs, "GET", f"/api/agent/skill-runs/{rid}/artifacts/{accepted.json()['artifactId']}"
    ).json()
    assert new["state"] == "ready" and "预取能否减少尾延迟？" in new["markdown"]
    assert gate.call(runs, "GET", path).json()["markdown"].splitlines() == lines
    current = fx.lib.wf.get(runs, method).json()
    go.payloads.clear()
    fx.mock(go)
    before = fx.nature.calls(runs)
    res = gate.call(
        runs,
        "POST",
        f"/api/agent/skill-runs/{method['id']}/resume",
        json=dict(expectedRevision=current["revision"], requestKey="retry"),
    )
    assert res.status_code == 409 and "重新选择" in res.text, res.text
    assert not go.payloads and fx.nature.calls(runs) == before
    assert fx.lib.wf.get(runs, method).json() == current


@pytest.mark.parametrize(
    "mark",
    [
        "\u034f",
        "&#847;",
        "\u115f",
        "\u1160",
        "\u3164",
        "\uffa0",
        "\ufe00",
        "\ufe0f",
        "&#xFE0F;",
        "\U000e0100",
        "\U000e01ef",
    ],
)
def test_invisible_question_marks(mark):
    from research_workbench.agent_skills.paper_dossier import _question

    assert _question(f"## 可证伪问题\ne{mark}\u0301 的影响？") == "é 的影响?"
