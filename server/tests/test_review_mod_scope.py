"""Offline review history, authorized Markdown and actual PPTX bytes."""

import io
import json
import zipfile
from xml.etree import ElementTree

import pytest
import test_dossier_inheritance as fx
import test_mod_pr_preview as mod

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
wrong = "两项均已合并上线，连接器扩展已实测 GPU 提速。"
call = fx.lib.pins.call


def review(runs, paper, go, ids):
    def respond(stage):
        sid = json.loads(go.payloads[-1]["messages"][1]["content"])["authorizedExcerpts"][0]["sid"]
        claim = dict(role="fact", statement="We evaluate throughput", spanIds=[sid])
        return fx.nature.response(
            fx.nature.body(stage)
            + f"\n\n{wrong} [{sid}]\n```research\n"
            + json.dumps(dict(claims=[claim]))
            + "\n```"
        )

    go.failure = respond
    with runs.env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "UPDATE kb_nodes SET body='We evaluate throughput. We keep all other runtime conditions fixed and repeat the comparison under identical workloads.' WHERE node_id='node'"
        )
    v = fx.lib.post(runs, [paper], evidenceIds=ids).json()
    r = fx.lib.confirm(runs, v, workflowVersion="research-v2", skillKey="review_diagnosis")
    assert r.status_code == 202, r.text
    run = fx.lib.wf.get(runs, r.json()).json()
    assert run["state"] == "completed"
    history = call(runs, "GET", f"/api/agent/sessions/{run['sessionId']}/research-turns").json()
    final = history["items"][0]["artifactRefs"][-1]
    url = f"/api/agent/skill-runs/{run['id']}/artifacts/{final['id']}"
    return url, url + f"/export?revision={final['revision']}&format="


def test_exports(runs, paper, go, enabled, env):
    a, b = mod.source(runs)
    url, base = review(runs, paper, go, [mod.select(runs, a), mod.select(runs, b)])
    first = call(runs, "GET", url).json()
    text = " ".join(first["readLimitations"])
    assert wrong in first["markdown"] and "开放草稿" in text and "已合并" in text, text
    md = call(runs, "GET", base + "md")
    assert int(md.headers["X-Markdown-Bytes"]) == len(md.content)
    assert wrong in md.text and "客户端" not in md.text
    ppt = call(runs, "GET", base + "pptx")
    assert ppt.status_code == 200, ppt.text[:120]
    with zipfile.ZipFile(io.BytesIO(ppt.content)) as z:
        pages = [
            "".join(ElementTree.fromstring(z.read(n)).itertext())
            for n in z.namelist()
            if n.startswith(("ppt/slides/slide", "ppt/notesSlides/notesSlide"))
            and n.endswith(".xml")
        ]
    assert len(pages) >= 4 and all("待复核" in p and "部署与实测未核" in p for p in pages)
    for field in (
        "2026-11-26",
        "开放草稿",
        "关闭 · 已合并",
        a["version"]["baseSha"],
        a["version"]["headSha"],
        b["version"]["mergeCommitSha"],
        mod.SNAP,
        "/body",
    ):
        assert all(field in value for value in [text, md.text, "".join(pages)])
    assert sum(wrong in p for p in pages) >= 2
    assert call(
        runs, "GET", base.replace("revision=" + str(first["revision"]), "revision=999") + "md"
    ).status_code in (404, 409)
    assert len(go.calls) == 2 and "66558" not in str(go.payloads)
    assert call(runs, "GET", url).json() == first
    with env.kb.transaction(fx.OWNER) as db:
        db.execute("DELETE FROM research_dossier WHERE id=?", (first["id"],))
    missing = call(runs, "GET", url).json()
    assert "无法关联" in missing["readLimitations"][0] and "66558" not in str(missing)
    assert "66558" not in call(runs, "GET", base + "md").text
    mod.publish(runs, "index.json", dict(snapshots=[dict(snapshotId=mod.SNAP, withdrawn=True)]))
    for path in [url, base + "md", base + "pptx"]:
        assert call(runs, "GET", path).status_code in (403, 404, 409, 410)


@pytest.mark.parametrize("day", ["2026-11-26", "2026-12-28"])
def test_same_commits_two_observations(runs, paper, go, enabled, day):
    a, _ = mod.source(runs)
    x = mod.select(runs, a)
    later = "c" * 64
    a["observedOn"] = day
    a["version"]["state"] = "closed"
    mod.publish(
        runs, "index.json", dict(snapshots=[dict(snapshotId=mod.SNAP), dict(snapshotId=later)])
    )
    mod.publish(
        runs,
        f"versions/{later}/bundle.json",
        dict(payloadSha256=later, payload=dict(sourceSnapshots=[a])),
    )
    y = mod.select(runs, a, later)
    url, base = review(runs, paper, go, [x, y])
    history = call(runs, "GET", url).json()["readLimitations"]
    md = call(runs, "GET", base + "md").text
    assert any("开放草稿" in line and mod.SNAP in line for line in history)
    assert any("关闭" in line and day in line and later in line for line in history)
    assert md.count(a["version"]["headSha"]) == 2 and md.count("未合并") == 2
    assert "开放草稿" in md and "关闭" in md and day in md


def test_legacy_no_backfill(runs, paper, go, enabled, monkeypatch):
    from dataclasses import replace

    from research_workbench.project_evidence.resolver import EvidenceResolver

    a, _ = mod.source(runs)
    x = mod.select(runs, a)
    original = EvidenceResolver._mod
    with monkeypatch.context() as patch:
        patch.setattr(
            EvidenceResolver, "_mod", lambda *args: replace(original(*args), mod_observation=None)
        )
        url, base = review(runs, paper, go, [x])
    for path in [url, base + "md"]:
        text = call(runs, "GET", path).text
        assert "当时未记录" in text and "66558" not in text


def test_stream_withdrawal(runs, paper, go, enabled, monkeypatch):
    from research_workbench.agent_skills import skill_run_api, slide_export

    a, _ = mod.source(runs)
    url, base = review(runs, paper, go, [mod.select(runs, a)])
    assert call(runs, "GET", url, owner=mod.pins.OTHER).status_code == 404
    real = skill_run_api.StreamingResponse
    generate = slide_export.generate
    monkeypatch.setattr(
        slide_export, "generate", lambda *a, **kw: generate(*a, **kw) + b"x" * 130000
    )
    sent = []

    def observe(chunks, **kwargs):
        async def consume():
            sent.append(await anext(chunks))
            mod.publish(
                runs, "index.json", dict(snapshots=[dict(snapshotId=mod.SNAP, withdrawn=True)])
            )
            with pytest.raises(StopAsyncIteration):
                await anext(chunks)
            yield b""

        return real(consume())

    monkeypatch.setattr(skill_run_api, "StreamingResponse", observe)
    assert call(runs, "GET", base + "pptx").status_code == 200
    assert list(map(len, sent)) == [65536]


def test_changed_confirmation_never_uses_latest(runs, paper, go, enabled, env):
    a, _ = mod.source(runs)
    url, base = review(runs, paper, go, [mod.select(runs, a)])
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "UPDATE agent_material_manifests SET body_json=json_set(body_json,'$._preview.snapshot',?)",
            ("0" * 64,),
        )
    for path in [url, base + "md", base + "pptx"]:
        response = call(runs, "GET", path)
        assert response.status_code == 409 and "66558" not in response.text
