"""Artifact-specific PDF scope, independent of model prose or cited pages."""

import io
import json
import zipfile
from types import SimpleNamespace
from xml.etree import ElementTree as ET

import pytest
import test_dossier_inheritance as fx

from research_workbench.agent_skills.reading_scope import UNKNOWN, _describe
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


def test_selected_not_sent_missing_and_visual_are_distinct():
    stats = dict(
        scanned=[1, 2, 4],
        sent=[1, 4],
        cited=[1],
        unparsed=[3],
        visualPendingPages=[3, 4],
        readableBlocks=5,
        sentBlocks=2,
        untrusted=[],
        locatorOnly=[],
        restricted=True,
    )
    text, limited, visual = _describe(
        6, [[1, 4]], SimpleNamespace(locationId=None, page=None), stats, False
    )
    assert limited and visual
    for label in (
        "未选第 5–6 页",
        "选中未读第 2 页",
        "缺页或未解析第 3 页",
        "图表待核第 4 页",
        "提供第 1、4 页文字摘录",
        "未提供 3 个文字块",
    ):
        assert label in text
    assert "全文已读" not in text
    with pytest.raises(ValueError):
        _describe(6, [[1, 2]], SimpleNamespace(locationId=None, page=None), stats, False)


@pytest.mark.parametrize("point,drift", [(False, False), (True, False), (False, True)])
def test_read_export_and_reopen_use_own_snapshot(runs, env, paper, enabled, go, point, drift):
    fx.mock(go)
    if point:
        with env.kb.connection(fx.OWNER) as db:
            location = db.execute("SELECT location_id FROM local_file_locations").fetchone()[0]
        item = dict(paper, locationId=location)
    else:
        item = dict(paper, pages=[[1, 1]])
    preview = fx.lib.post(runs, [item]).json()
    created = fx.lib.confirm(runs, preview, workflowVersion="research-v2")
    assert created.status_code == 202, created.text
    run = fx.lib.wf.get(runs, created.json()).json()
    assert run["state"] == "completed"
    note = next(
        a for a in run["artifacts"] if a["kind"] == "reading_note" and a["state"] == "ready"
    )
    url = f"/api/agent/skill-runs/{run['id']}/artifacts/{note['id']}"
    download = url + f"/export?revision={note['revision']}&format=md"
    call = fx.lib.pins.call
    pptx = download.replace("format=md", "format=pptx")

    def first_slide():
        response = call(runs, "GET", pptx)
        assert response.status_code == 200
        with zipfile.ZipFile(io.BytesIO(response.content)) as doc:
            return [
                v.text for v in ET.fromstring(doc.read("ppt/slides/slide1.xml")).findall(".//{*}t")
            ]

    first = call(runs, "GET", url).json()
    detail = first["readLimitations"][1]
    assert "未选第 2 页" in detail and "图表待核第 1 页" in detail
    assert ("指定段落" in detail) == point
    original = first_slide()
    assert detail in original
    assert call(runs, "GET", pptx, owner=fx.lib.wf.OTHER).status_code in (403, 404)
    assert (
        call(runs, "GET", pptx.replace(f"revision={note['revision']}", "revision=999")).status_code
        == 404
    )
    assert detail not in first["markdown"]
    assert detail in call(runs, "GET", download).text
    assert call(runs, "GET", download, owner=fx.lib.wf.OTHER).status_code in (403, 404)
    with env.kb.transaction(fx.OWNER) as db:
        db.execute(
            "INSERT INTO local_file_versions VALUES(?, 'v99', ?)",
            (paper["fileId"], json.dumps({"totalPages": 99})),
        )
        if drift:
            db.execute(
                "UPDATE local_files SET parse_version='v99' WHERE file_id=?", (paper["fileId"],)
            )
        db.execute(
            "UPDATE agent_skill_runs SET checkpoint_json=json_remove(checkpoint_json,'$.coverage') WHERE run_id=?",
            (run["id"],),
        )
    if drift:
        for path in (url, download, pptx):
            denied = call(runs, "GET", path)
            assert denied.status_code == 409 and denied.json()["detail"]["code"] == "source_revoked"
        return
    reopened = call(runs, "GET", url)
    assert first_slide() == original
    assert reopened.json() == first, reopened.text[:350]
    assert detail in call(runs, "GET", download).text
    with env.kb.transaction(fx.OWNER) as db:
        raw = db.execute(
            "SELECT body_json FROM research_dossier WHERE id=?", (note["id"],)
        ).fetchone()[0]
        broken = json.loads(raw)
        next(iter(broken["coverage"].values()))["sentBlocks"] = 0
        db.execute(
            "UPDATE research_dossier SET body_json=? WHERE id=?", (json.dumps(broken), note["id"])
        )
    assert UNKNOWN in call(runs, "GET", url).json()["readLimitations"]
    assert UNKNOWN in call(runs, "GET", download).text
    slide = first_slide()
    assert any(UNKNOWN in line for line in slide) and detail not in slide
    with env.kb.transaction(fx.OWNER) as db:
        db.execute("UPDATE research_dossier SET body_json=? WHERE id=?", (raw, note["id"]))
        if point:
            db.execute(
                "UPDATE agent_skill_runs SET checkpoint_json=json_remove(checkpoint_json,'$.excerptDigests') WHERE run_id=?",
                (run["id"],),
            )
        else:
            db.execute(
                "DELETE FROM research_dossier WHERE id=? AND revision=?",
                (note["id"], note["revision"]),
            )
    assert UNKNOWN in call(runs, "GET", url).json()["readLimitations"]
    assert UNKNOWN in call(runs, "GET", download).text
    slide = first_slide()
    assert any(UNKNOWN in line for line in slide) and detail not in slide
    with env.kb.transaction(fx.OWNER) as db:
        revoke_runs(db, [run["id"]], reason="source_deleted")
    for path in (url, download, pptx):
        denied = call(runs, "GET", path)
        assert denied.status_code in (404, 409) and detail not in denied.text
    assert go.model_calls == 0


def test_long_scope_retains_categories_and_rejects_impossible_block_counts():
    from collections import Counter

    from research_workbench.agent_skills.reading_scope import markdown_scope

    pages = list(range(1, 301, 2))
    ranges = [[p, p] for p in pages]
    stats = dict(
        scanned=pages,
        sent=pages[::2],
        unparsed=[],
        visualPendingPages=pages,
        untrusted=pages,
        locatorOnly=[],
        readableBlocks=150,
        sentBlocks=75,
        restricted=True,
    )
    locator = SimpleNamespace(locationId=None, page=None)
    categories = Counter()
    detail, _, _ = _describe(300, ranges, locator, stats, False, categories)
    assert set(categories) >= {"未选", "选中未读", "文字待核", "图表待核"}
    summary = "、".join(categories)
    compact = markdown_scope([summary] + [detail] * 100)
    assert compact[0] == summary and "详情" in compact[1]
    assert sum(map(len, compact)) < 320
    for bad in (
        {"sentBlocks": 1},
        {"sent": [1, 1]},
        {"cited": [3]},
        {"directoryOnly": []},
        {"sentBlocks": 151},
    ):
        with pytest.raises(ValueError):
            _describe(300, ranges, locator, stats | bad, False)


@pytest.mark.parametrize("known", [0, 3, 4])
@pytest.mark.parametrize("dense", [False, True])
def test_presentation_counts_only_verified_materials(known, dense):
    from research_workbench.agent_skills import reading_scope, slide_export

    materials = [
        SimpleNamespace(
            selected=True,
            sourceKey=f"local_file:{i}",
            evidenceId=str(i),
            pinnedRevision="v1",
            locator=SimpleNamespace(locationId=None, page=None),
        )
        for i in range(4)
    ]
    manifest = SimpleNamespace(ownerId="o", projectId="p", digest="d", materials=materials)
    stats = dict(
        scanned=[1],
        sent=[1],
        unparsed=[2],
        visualPendingPages=[1],
        readableBlocks=2,
        sentBlocks=1,
        untrusted=[1],
        locatorOnly=[],
        restricted=True,
    )
    if not dense:
        stats.update(unparsed=[], visualPendingPages=[], readableBlocks=1, untrusted=[])

    def execute(sql, params):
        if "research_dossier" in sql:
            row = (json.dumps([{str(i): stats for i in range(4)}, 1]),)
        else:
            row = ("pdf", json.dumps({"totalPages": 2 if dense else 1}))
        return SimpleNamespace(fetchone=lambda: row)

    args = (
        SimpleNamespace(execute=execute),
        dict(run_id="r", study_id="p"),
        SimpleNamespace(id="a", revision=1, runId="r"),
        manifest,
        {"paper": {"ranges": {}}},
        [
            SimpleNamespace(evidenceId=str(i), status="consumed", consumedDigest="ok")
            for i in range(known)
        ],
        1,
    )
    original = reading_scope.reading_scope(*args)
    projected = reading_scope.reading_scope(*args, presentation=True)
    assert projected[1:] == original[1:]
    assert original == reading_scope.reading_scope(*args)
    scope = tuple(reading_scope.markdown_scope(projected))
    with zipfile.ZipFile(
        io.BytesIO(slide_export.generate("## 对照\n第一项结果。[材料:甲 p.7]", reading=scope))
    ) as doc:
        slide = ET.fromstring(doc.read("ppt/slides/slide1.xml"))
        text = "".join(slide.itertext())
        notes = ET.fromstring(doc.read("ppt/notesSlides/notesSlide1.xml"))
        assert all(line in "".join(notes.itertext()) for line in scope)
        assert "共 4 份材料" in text and "材料1 p.7" in text
        if known < 4:
            assert f"阅读范围未核实 {4 - known} 份" in text
        else:
            assert UNKNOWN not in text
        if dense and known:
            assert f"缺页或未解析 {known} 份" in text
            assert f"图表待核 {known} 份" in text
        else:
            assert "缺页或未解析" not in text
