"""Fixed mod observations use sealed rows, not client limitations or live lookups."""

import hashlib
import json
from pathlib import Path

import pytest
import test_library_preview as library
import test_material_manifest as mm
import test_project_evidence as pins

env, evidence, manifests, no_network, runs, paper = (
    library.env,
    library.evidence,
    library.manifests,
    library.no_network,
    library.runs,
    library.paper,
)
SNAP = "3f06c13694ded86749c913cbada7cdf89b59fa0f376d4d5345ad65ac08ebf5da"
ROOT = Path(__file__).resolve().parents[2] / "public/group-research"


def publish(runs, path, data):
    raw = json.dumps(data).encode()
    dest = runs.static.directory / "group-research" / path
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(raw)
    runs.static.files[f"group-research/{path}"] = dict(
        size=len(raw), sha256=hashlib.sha256(raw).hexdigest()
    )


def source(runs, **update):
    bundle = json.loads((ROOT / "versions" / SNAP / "bundle.json").read_bytes())
    a, b = (bundle["payload"]["sourceSnapshots"][i] for i in (8, 3))
    a["version"].update(update)
    publish(runs, "index.json", dict(snapshots=[dict(snapshotId=SNAP)]))
    publish(runs, f"versions/{SNAP}/bundle.json", bundle)
    return a, b


def select(runs, item, snapshot=SNAP):
    key = item["contentSha256"]
    return pins.pin(
        runs,
        sourceKey=f"mod:{snapshot}:{key}",
        pinnedRevision=key,
        locator=pins.LOCATOR | {"section": "/body"},
        limitations=["客户端伪造已上线已实测"],
    )["id"]


def preview(runs, paper, *ids, key="preview"):
    response = library.post(runs, [paper], evidenceIds=list(ids), requestKey=key)
    assert response.status_code == 201, response.text
    return response.json()["view"]


def note(view, eid):
    receipt = next(x for x in view["receipts"] if x["evidenceId"] == eid)
    assert receipt["status"] == "not_sent" and receipt["consumedDigest"] is None
    return receipt["reason"]


@pytest.mark.parametrize("v2", ["0", "1"])
def test_sealed_pair(runs, paper, monkeypatch, v2):
    monkeypatch.setenv("WORKBENCH_RESEARCH_V2", v2)
    a, b = source(runs)
    x, y = select(runs, a), select(runs, b)
    assert library.post(runs, [], evidenceIds=[x], requestKey="only").status_code == 422
    view = preview(runs, paper, x, y)
    assert note(view, x) == note(preview(runs, paper, x, y), x)
    assert "状态 开放 · 草稿 是 · 已合并 否" in note(view, x)
    assert "状态 关闭 · 草稿 否 · 已合并 是" in note(view, y)
    assert b["version"]["mergeCommitSha"] in note(view, y)
    assert "客户端" not in str(view)
    path = f"/api/agent/sessions/{runs.session}/material-manifests/{view['id']}/confirm"
    body = dict(
        expectedRevision=view["revision"],
        expectedDigest=view["manifest"]["digest"],
        confirmExplicit=True,
        requestKey="bind",
    )
    assert (
        pins.call(runs, "POST", path, json=body | {"expectedDigest": "0" * 64}).status_code == 409
    )
    confirmed = pins.call(runs, "POST", path, json=body)
    assert confirmed.status_code == 200, confirmed.text
    assert note(confirmed.json(), x) == note(view, x)
    read = mm.read(runs, view).json()
    for row, eid in [(a, x), (b, y)]:
        text = note(read, eid)
        assert text == note(view, eid)
        assert row["canonicalWorkId"][7:] in text
        assert "2026-11-26（仅到日）" in text and "00:00" not in text
        assert all(row["version"][k] in text for k in ("baseSha", "headSha"))
        assert "未送模型" in text and "未读取实际差异" in text and "无部署或实测证明" in text
    denied = mm.read(runs, view, owner=pins.OTHER)
    assert denied.status_code == 404 and SNAP not in denied.text
    publish(runs, "index.json", dict(snapshots=[dict(snapshotId=SNAP, withdrawn=True)]))
    revoked = mm.read(runs, view)
    assert revoked.json()["state"] == "revoked" and "66558" not in revoked.text


def test_same_commits_different_days_and_closed_unmerged(runs, paper):
    a, _ = source(runs)
    x = select(runs, a)
    old = preview(runs, paper, x)
    mm.gate(runs, old)
    # Synthetic later sealed row with identical commits, no new upstream lookup.
    a["observedOn"] = "2026-12-28"
    a["version"]["state"] = "closed"
    later = "b" * 64
    publish(runs, "index.json", dict(snapshots=[dict(snapshotId=SNAP), dict(snapshotId=later)]))
    publish(
        runs,
        f"versions/{later}/bundle.json",
        dict(payloadSha256=later, payload=dict(sourceSnapshots=[a])),
    )
    y = select(runs, a, later)
    new = preview(runs, paper, y, key="later")
    assert "2026-12-28" in note(new, y) and "状态 关闭 · 草稿 是 · 已合并 否" in note(new, y)
    assert note(mm.read(runs, old).json(), x) == note(old, x)
    assert "2026-11-26" in note(old, x) and "开放" in note(old, x)
    assert new["manifest"]["digest"] != old["manifest"]["digest"]


@pytest.mark.parametrize(
    "change,expected",
    [
        (
            dict(state=None, draft=None, merged=None, baseSha=None, headSha=None),
            "状态 未知 · 草稿 未知 · 已合并 未知 · base（目标分支） 未知 · head（提交分支） 未知",
        ),
        (dict(merged=True), "记录矛盾或异常，待复核"),
        (dict(mergeCommitSha="e" * 40), "非合并凭据"),
    ],
)
def test_uncertain_facts(runs, paper, change, expected):
    a, _ = source(runs, **change)
    x = select(runs, a)
    assert expected in note(preview(runs, paper, x), x)


def test_pre_observation_preview_does_not_gain_new_facts(runs, paper, monkeypatch):
    from dataclasses import replace

    from research_workbench.project_evidence.resolver import EvidenceResolver

    a, _ = source(runs)
    x = select(runs, a)
    original = EvidenceResolver._mod
    with monkeypatch.context() as patch:
        patch.setattr(
            EvidenceResolver, "_mod", lambda *args: replace(original(*args), mod_observation=None)
        )
        old = preview(runs, paper, x)
        mm.gate(runs, old)
    read = mm.read(runs, old).json()
    assert note(read, x) == "固定来源 · 当时未记录 PR 观察"
    new = preview(runs, paper, x, key="new")
    assert "开放" in note(new, x)
    assert old["manifest"]["digest"] != new["manifest"]["digest"]


@pytest.mark.parametrize("change", ["replaced", "edited", "removed", "locator"])
def test_read_rejects_changed_binding(runs, paper, env, change):
    a, _ = source(runs)
    x = select(runs, a)
    view = preview(runs, paper, x)
    mm.gate(runs, view)
    if change == "replaced":
        source(runs, state="closed")
    else:
        with env.kb.transaction(pins.OWNER) as db:
            body = json.loads(
                db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
            )
            if change == "edited":
                body["_preview"]["modPRv1"][x]["merged"] = True
            elif change == "removed":
                del body["_preview"]["modPRv1"]
            else:
                next(m for m in body["materials"] if m["evidenceId"] == x)["locator"]["section"] = (
                    None
                )
            db.execute("UPDATE agent_material_manifests SET body_json=?", (json.dumps(body),))
    read = mm.read(runs, view)
    assert read.json()["state"] == "revoked" and "66558" not in read.text


def test_confirm_rechecks_snapshot_and_excerpts_stay_local(runs, paper, env):
    from research_workbench.agent_skills import library_preview
    from research_workbench.research_contracts import ResearchRunMaterialManifest

    a, _ = source(runs)
    x = select(runs, a)
    view = preview(runs, paper, x)
    with env.kb.transaction(pins.OWNER) as db:
        body = json.loads(
            db.execute("SELECT body_json FROM agent_material_manifests").fetchone()[0]
        )
        metadata = body["_preview"]
        manifest = ResearchRunMaterialManifest.model_validate(view["manifest"])
        projection = library_preview._projection(
            runs.manifests, db, manifest, metadata.get("ranges")
        )
        assert projection[1] and all(s["evidenceId"] != x for s in projection[1])
        assert metadata["snapshot"] == library_preview._snapshot_digest(projection, metadata)
        legacy = library_preview._snapshot_digest(
            projection, {k: v for k, v in metadata.items() if k != "modPRv1"}
        )
        assert legacy != metadata["snapshot"]
        metadata["snapshot"] = legacy
        db.execute("UPDATE agent_material_manifests SET body_json=?", (json.dumps(body),))
    with pytest.raises(mm.HTTPException) as rejected:
        mm.gate(runs, view)
    assert rejected.value.status_code == 409


def test_missing_observation_day_does_not_invent_time(runs):
    a, _ = source(runs)
    del a["observedOn"]
    publish(
        runs,
        f"versions/{SNAP}/bundle.json",
        dict(payloadSha256=SNAP, payload=dict(sourceSnapshots=[a])),
    )
    key = a["contentSha256"]
    response = pins.call(
        runs, "POST", json=pins.payload(sourceKey=f"mod:{SNAP}:{key}", pinnedRevision=key)
    )
    assert response.status_code == 404
