"""Review copies use the original artifact's proof, not the latest run cursor."""

import io
import json
import zipfile
from xml.etree import ElementTree

import pytest
import test_dossier_inheritance as fx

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


@pytest.mark.parametrize("conflict", [False, True])
def test_review_projection(runs, env, paper, enabled, go, conflict):
    wrong = "两项均已合并上线，连接器扩展已实测 GPU 提速。"

    def respond(stage):
        packet = json.loads(go.payloads[-1]["messages"][1]["content"])
        sid = packet["authorizedExcerpts"][0]["sid"]
        final = stage == "weakness_and_rebuttal_diagnosis"
        claim = dict(
            role="fact",
            statement=wrong if conflict and final else "We evaluate throughput",
            spanIds=[sid],
        )
        text = fx.nature.body(stage) + f"\n\n{wrong} [{sid}]"
        return fx.nature.response(
            text + "\n```research\n" + json.dumps(dict(claims=[claim])) + "\n```"
        )

    go.failure = respond
    run = fx.start(runs, paper, skill="review_diagnosis")
    assert run["state"] == "completed"
    call = fx.lib.pins.call
    root = f"/api/agent/skill-runs/{run['id']}/artifacts/"
    history = call(runs, "GET", f"/api/agent/sessions/{run['sessionId']}/research-turns").json()
    draft, final = history["items"][0]["artifactRefs"]
    url = root + final["id"]
    download = url + f"/export?revision={final['revision']}&format="
    first = call(runs, "GET", url).json()
    notice, detail = first["readLimitations"][:2]
    assert "待复核" in notice and "图表待核" in notice
    assert ("条件未匹配" in notice) == conflict
    assert "第 2 页" in detail and wrong in first["markdown"] and notice not in first["markdown"]
    earlier = call(runs, "GET", root + draft["id"]).json()["readLimitations"][0]
    assert "草稿" in earlier and "条件未匹配" not in earlier
    md = call(runs, "GET", download + "md")
    assert md.status_code == 200 and int(md.headers["X-Markdown-Bytes"]) == len(md.content)
    assert all(s in md.text for s in [notice, detail, wrong])
    slides = call(runs, "GET", download + "pptx")
    assert slides.status_code == 200, slides.text[:100]
    with zipfile.ZipFile(io.BytesIO(slides.content)) as z:
        assert notice in "".join(ElementTree.fromstring(z.read("ppt/slides/slide1.xml")).itertext())
    assert call(runs, "GET", url).json() == first
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "DELETE FROM research_stage_record WHERE artifact_id=? AND record_kind='verification'",
            (final["id"],),
        )
        db.execute("DELETE FROM research_dossier WHERE id=?", (final["id"],))
    missing = call(runs, "GET", url).json()["readLimitations"][0]
    assert "核验记录缺失" in missing and "阅读范围未核实" in missing
    assert missing in call(runs, "GET", download + "md").text
    with env.kb.transaction(fx.OWNER) as db:
        revoke_runs(db, [run["id"]], reason="source_deleted")
    for path in [url, download + "md", download + "pptx"]:
        assert call(runs, "GET", path).status_code in (403, 404, 409, 410)
