"""Match exact authorized material positions, independent of citation order."""

import io
import zipfile
from uuid import UUID
from xml.etree import ElementTree

import pytest
import test_review_mod_scope as review

from research_workbench.project_evidence import store

env, evidence, manifests, runs, no_network, paper, go, enabled = (
    review.env,
    review.evidence,
    review.manifests,
    review.runs,
    review.no_network,
    review.paper,
    review.go,
    review.enabled,
)
mod = review.mod


@pytest.mark.parametrize("position,count", [(2, 2), (5, 5), (1, 2)])
def test_pdf_position(runs, paper, go, enabled, monkeypatch, position, count):
    # Control only the pin UUIDs. The real manifest sorts these before confirmation.
    order = [i for i in range(1, count + 2) if i != position]
    values = iter([*order, position])
    monkeypatch.setattr(store, "uuid4", lambda: UUID(int=next(values)))
    a, b = mod.source(runs)
    ids = [mod.select(runs, b if count == 2 else a), mod.select(runs, a if count == 2 else b)]
    if count == 5:
        extra = [c * 64 for c in "cde"]
        mod.publish(
            runs, "index.json", dict(snapshots=[dict(snapshotId=k) for k in [mod.SNAP, *extra]])
        )
        for k in extra:
            mod.publish(
                runs,
                f"versions/{k}/bundle.json",
                dict(payloadSha256=k, payload=dict(sourceSnapshots=[a])),
            )
            ids.append(mod.select(runs, a, k))
    url, base = review.review(runs, paper, go, ids[::-1])
    art = review.call(runs, "GET", url).json()
    assert f"[材料:{art['evidenceIds'][position - 1]} p.1]" in art["markdown"]
    name = f"材料 {position}"
    assert any(t.startswith(name + " · 共") for t in art["readLimitations"])
    md = review.call(runs, "GET", base + "md")
    ppt = review.call(runs, "GET", base + "pptx")
    with zipfile.ZipFile(io.BytesIO(ppt.content)) as z:

        def text(path):
            return "".join(ElementTree.fromstring(z.read(path)).itertext())

        assert f"材料{position} p.1" in text("ppt/slides/slide5.xml")
        assert f"材料{position} · a.pdf" in text("ppt/notesSlides/notesSlide5.xml")
        assert name + " · vllm" not in text("ppt/notesSlides/notesSlide6.xml")
    assert name + " · a.pdf p.1" in md.text
    assert int(md.headers["X-Markdown-Bytes"]) == len(md.content)


def test_same_names_reverse_repeat_and_unbound():
    from types import SimpleNamespace as Obj

    from research_workbench.agent_skills import reader_text, slide_export

    def material(key, rev):
        return Obj(
            evidenceId=key,
            sourceKey="local_file:" + key,
            pinnedRevision=rev,
            locator=Obj(parseVersion=rev),
            selected=True,
        )

    a, b = material("left", "v1"), material("right", "v2")
    manifest = Obj(materials=[a, b])
    artifact = Obj(evidenceIds=["left", "right"])
    names = dict(left="same.pdf", right="same.pdf")
    text = "## 来源\n在相同条件下比较吞吐与延迟，结果待核对。 [材料:right p.2] [材料:left p.1] [材料:right p.3] [材料:same.pdf p.8] [材料:missing p.9]"

    def export():
        refs = reader_text.review_references(manifest, artifact, names)
        md = reader_text.readable_markdown(text, names, review_refs=refs)
        raw = reader_text.readable_markdown(text, names, review_refs=refs, slides=True)
        ppt = slide_export.generate(raw, review_notice="审稿意见待复核", review_refs=refs)
        with zipfile.ZipFile(io.BytesIO(ppt)) as z:
            notes = "".join(
                "".join(ElementTree.fromstring(z.read(n)).itertext())
                for n in z.namelist()
                if n.startswith("ppt/notesSlides/notesSlide") and n.endswith(".xml")
            )
        return md, notes

    md, notes = export()
    for number, page in [(2, 2), (1, 1), (2, 3)]:
        assert f"材料 {number} · same.pdf p.{page}" in md
        assert f"材料{number} p.{page}" in notes
    for page in (8, 9):
        assert all(f"来源待核 p.{page}" in output for output in (md, notes))
    b.locator.parseVersion = "v1"
    md, notes = export()
    assert "材料1 p.1" in notes and "材料2" not in notes
    assert "来源待核 p.2" in md and "来源待核 p.3" in notes
    b.locator.parseVersion = None
    assert "材料2" not in export()[1]
    artifact.evidenceIds = ["right", "left"]
    assert "材料1" not in export()[1]
    manifest.materials = [a, a]
    artifact.evidenceIds = ["left", "left"]
    assert "材料1" not in export()[1]


def test_changed_version_is_not_rebound(runs, paper, go, enabled, env):
    a, _ = mod.source(runs)
    url, base = review.review(runs, paper, go, [mod.select(runs, a)])
    with env.kb.transaction(review.fx.OWNER) as db:
        db.execute(
            "UPDATE local_files SET parse_version='parse-v2' WHERE file_id=?", (paper["fileId"],)
        )
    for path in (url, base + "md", base + "pptx"):
        assert review.call(runs, "GET", path).status_code in (403, 404, 409, 410)
