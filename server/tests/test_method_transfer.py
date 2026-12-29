"""Read the authorized Markdown bytes and actual PowerPoint text, not a slide preview."""

import io
import json
import zipfile
from xml.etree import ElementTree

import pytest
import test_dossier_inheritance as source
import test_method_decision as fx

from research_workbench.agent_skills.run_revocation import revoke_runs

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


@pytest.mark.parametrize(
    "case", ["plan", "unrelated", "measured", "missing", "over", "existing", "legacy"]
)
def test_transfer(runs, paper, enabled, go, env, case):
    sections = dict(fx.PLAN)
    if case in ("unrelated", "measured"):
        sections["核心结论"] = "已经完成实测，确认实际吞吐翻倍，端到端时延也随之减半。"
    if case == "missing":
        sections.pop("控制项")

    def reply(key):
        if key != "minimal_experiment_plan":
            return source.nature.response(source.nature.body(key))
        sid = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]["sid"]
        if case == "existing":
            return fx.existing_response(sid)
        fact = dict(role="fact", statement="We evaluate throughput", spanIds=[sid])
        data = dict(
            methodDecision="plan",
            claims=[] if case == "measured" else [fact],
            budget=fx.BUDGET | dict(total=0 if case == "over" else 1),
        )
        body = "\n\n".join(f"## {k}\n{v}" for k, v in sections.items())
        return source.nature.response(
            body + f"\n[{sid}]\n```research\n" + json.dumps(data) + "\n```"
        )

    go.failure = reply
    run = source.start(runs, paper, skill="method_design")
    rid = run["id"]
    item = run["artifacts"][-1]
    aid = item["id"]
    path = f"/api/agent/skill-runs/{rid}/artifacts/{aid}/export?revision={item['revision']}&format="
    if case == "legacy":
        with env.kb.transaction(source.OWNER) as db:
            db.execute(
                "UPDATE research_stage_record SET body_json=json_remove(body_json,'$.methodDecision') WHERE artifact_id=? AND part=0",
                (aid,),
            )
    assert fx.call(runs, "GET", path + "md", owner=source.lib.wf.OTHER).status_code in (403, 404)
    assert fx.call(runs, "GET", path.replace("revision=2", "revision=99") + "md").status_code == 404
    md = fx.call(runs, "GET", path + "md")
    assert md.status_code == 200
    notice, body = md.text.split("\n\n", 1)
    assert md.text.count("系统未执行实验") == 1 and "未经系统验证" in notice
    assert "methodDecision" not in md.text and "local_file:" not in md.text
    assert (fx.EXISTING if case == "existing" else sections)["核心结论"] in body
    deck = fx.call(runs, "GET", path + "pptx")
    if case in ("measured", "over", "missing", "legacy"):
        assert "草稿" in notice and deck.status_code == 409
        if case == "over":
            assert "超出预算" in notice
    else:
        assert deck.status_code == 200
        with zipfile.ZipFile(io.BytesIO(deck.content)) as doc:

            def visible(n):
                root = ElementTree.fromstring(doc.read(f"ppt/slides/slide{n}.xml"))
                return "".join(t.text or "" for t in root.findall(".//{*}t"))

            assert notice in visible(1)
            for n in range(
                2,
                1
                + len(
                    [
                        name
                        for name in doc.namelist()
                        if name.startswith("ppt/slides/slide") and name.endswith(".xml")
                    ]
                ),
            ):
                assert visible(n).count("本页所有摘录均为原文，系统未执行实验，结果待核实。") == 1
            if case == "existing":
                assert (
                    "无需新增实验" in notice
                    and "预算" not in notice
                    and "实验计划" not in visible(1)
                )
            else:
                assert "未核实预算来源" in notice
                assert sections["核心结论"] not in visible(1)
                assert sections["核心结论"] in visible(2)
    with env.kb.transaction(source.OWNER) as db:
        revoke_runs(db, [rid], reason="source_deleted")
    for fmt in ("md", "pptx"):
        assert fx.call(runs, "GET", path + fmt).status_code == 409
    assert len(go.calls) == 2
