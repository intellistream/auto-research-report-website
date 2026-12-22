"""Real publication adversaries with recomputed artifacts and review fingerprints."""

import copy
import hashlib
import io
import json
import unittest
import xml.etree.ElementTree as ET
import zipfile

from PIL import Image

import test_pipeline_report_release_gate as gates

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


class CompletePublicationGateTest(unittest.TestCase):
    setUp = gates.FinalPublicationGateTest.setUp
    reset = gates.FinalPublicationGateTest.reset
    rehash = gates.FinalPublicationGateTest.rehash
    invoke = gates.FinalPublicationGateTest.invoke
    edit_report = gates.FinalPublicationGateTest.edit_report
    reject_three = gates.FinalPublicationGateTest.reject_three

    def edit_docx(self, mutate):
        path = self.bundle / "report.docx"
        out = io.BytesIO()
        with zipfile.ZipFile(path) as source, zipfile.ZipFile(out, "w") as target:
            parts = {name: source.read(name) for name in source.namelist()}
            mutate(parts)
            for name, raw in parts.items():
                target.writestr(name, raw)
        path.write_bytes(out.getvalue())

    def replace_png(self, raw):
        old = (self.bundle / "flow.png").read_bytes()
        (self.bundle / "flow.png").write_bytes(raw)
        def mutate(parts):
            for name, data in parts.items():
                if name.startswith("word/media/") and data == old:
                    parts[name] = raw
        self.edit_docx(mutate)
        self.rehash()

    def accept_three(self):
        code, out, error = self.invoke("--inspect")
        self.assertEqual(code, 0, error)
        self.assertEqual(self.invoke("--output", str(self.root / "preview"))[0], 0)
        self.assertEqual(self.invoke("--publish", "--promote", "--reviewed-sha256", json.loads(out)["bundle_sha256"])[0], 0)

    def test_alpha_density_populated_and_empty_slots_and_each_same_row_node(self):
        for mode in ("transparent", "dot", "empty_in_sample", "sample_in_empty", "missing_v2", "missing_v2_recentered"):
            with self.subTest(mode=mode):
                self.reset()
                if mode == "sample_in_empty":
                    self.original = {p.name: p.read_bytes() for p in (gates.FIXTURES / "empty").iterdir()}
                    self.reset()
                if mode in ("empty_in_sample", "sample_in_empty"):
                    raw = (gates.FIXTURES / ("sample" if mode == "sample_in_empty" else "empty") / "flow.png").read_bytes()
                else:
                    image = Image.open(self.bundle / "flow.png").convert("RGBA")
                    if mode == "transparent":
                        image.putalpha(0)
                    elif mode == "dot":
                        image = Image.new("RGBA", image.size, "white")
                        image.putpixel((0, 0), (0, 0, 0, 255))
                    elif mode == "missing_v2":
                        image.paste("#fafbfc", (700, 1178, 752, 1230))
                    else:
                        first = image.crop((630, 1178, 680, 1230))
                        image.paste("#fafbfc", (625, 1178, 755, 1230))
                        image.paste(first, (665, 1178))
                    out = io.BytesIO()
                    image.save(out, format="PNG")
                    raw = out.getvalue()
                self.replace_png(raw)
                self.reject_three()
                self.original = {p.name: p.read_bytes() for p in (gates.FIXTURES / "sample").iterdir()}

    def test_profile_is_bound_to_approved_family_and_real_font_digest(self):
        for mode in ("family", "zero", "other_font"):
            with self.subTest(mode=mode):
                self.reset()
                manifest = json.loads((self.bundle / "manifest.json").read_bytes())
                if mode == "family":
                    manifest["diagram_rendering"]["sans_serif_family"] = "Changed Family"
                else:
                    manifest["diagram_rendering"]["fonts"][0]["sha256"] = ("0" if mode == "zero" else "a") * 64
                (self.bundle / "manifest.json").write_text(json.dumps(manifest))
                self.reject_three()

    def test_word_visibility_direct_inherited_default_background_and_opacity(self):
        for mode in ("direct", "rStyle", "pStyle", "Normal", "docDefaults", "new_default", "black_background", "vanish", "webHidden", "transparent", "highlight"):
            with self.subTest(mode=mode):
                self.reset()
                def mutate(parts):
                    document, styles = ET.fromstring(parts["word/document.xml"]), ET.fromstring(parts["word/styles.xml"])
                    paragraph = next(p for p in document.iter(W + "p") if "sample-a 的原路径" in "".join(n.text or "" for n in p.iter(W + "t")))
                    run = next(r for r in paragraph.iter(W + "r") if r.find(W + "t") is not None)
                    props = run.find(W + "rPr")
                    if props is None:
                        props = ET.SubElement(run, W + "rPr")
                    if mode in ("rStyle", "pStyle", "new_default"):
                        kind = "character" if mode == "rStyle" else "paragraph"
                        style = ET.SubElement(styles, W + "style", {W + "type": kind, W + "styleId": "Concealed", **({W + "default": "1"} if mode == "new_default" else {})})
                        ET.SubElement(style, W + "basedOn", {W + "val": "DefaultParagraphFont" if kind == "character" else "Normal"})
                        ET.SubElement(ET.SubElement(style, W + "rPr"), W + "color", {W + "val": "FFFFFF"})
                        if mode == "rStyle":
                            ET.SubElement(props, W + "rStyle", {W + "val": "Concealed"})
                        elif mode == "pStyle":
                            ppr = paragraph.find(W + "pPr")
                            if ppr is None:
                                ppr = ET.SubElement(paragraph, W + "pPr")
                            ET.SubElement(ppr, W + "pStyle", {W + "val": "Concealed"})
                    elif mode == "Normal":
                        ET.SubElement(styles.find(f"{W}style[@{W}styleId='Normal']/{W}rPr"), W + "color", {W + "val": "FFFFFF"})
                    elif mode == "docDefaults":
                        ET.SubElement(styles.find(f"{W}docDefaults/{W}rPrDefault/{W}rPr"), W + "color", {W + "val": "FFFFFF"})
                    elif mode == "black_background":
                        ET.SubElement(props, W + "shd", {W + "val": "clear", W + "fill": "000000", W + "color": "auto"})
                    elif mode in ("vanish", "webHidden"):
                        ET.SubElement(props, W + mode)
                    elif mode == "transparent":
                        ET.SubElement(props, "{http://schemas.microsoft.com/office/word/2010/wordml}textFill")
                    elif mode == "highlight":
                        ET.SubElement(props, W + "highlight", {W + "val": "black"})
                    else:
                        ET.SubElement(props, W + "color", {W + "val": "FFFFFF"})
                    parts["word/document.xml"], parts["word/styles.xml"] = ET.tostring(document), ET.tostring(styles)
                self.edit_docx(mutate)
                self.rehash()
                self.reject_three()

    def test_actual_blue_hyperlink_is_a_visible_positive(self):
        def mutate(parts):
            document = ET.fromstring(parts["word/document.xml"])
            run = next(document.iter(W + "hyperlink")).find(W + "r")
            ET.SubElement(run.find(W + "rPr"), W + "color", {W + "val": "0563C1"})
            parts["word/document.xml"] = ET.tostring(document)
        self.edit_docx(mutate)
        self.rehash()
        self.accept_three()

    def test_complete_export_summary_titles_and_paragraph_boundaries(self):
        for mode in ("extra_md", "extra_docx", "extra_blank", "summary_json", "chapter_heading", "extra_rule", "hidden_heading_level"):
            with self.subTest(mode=mode):
                self.reset()
                if mode == "extra_md":
                    path = self.bundle / "report.md"
                    path.write_text(path.read_text() + "\n#### V99 额外条目\n\n问题：多出一条。\n")
                elif mode in ("extra_docx", "extra_blank"):
                    def mutate(parts):
                        root = ET.fromstring(parts["word/document.xml"])
                        para = next(p for p in root.iter(W + "p") if "sample-a 的原路径" in "".join(n.text or "" for n in p.iter(W + "t")))
                        body = root.find(W + "body")
                        body.insert(len(body) - 1, copy.deepcopy(para) if mode == "extra_docx" else ET.Element(W + "p"))
                        parts["word/document.xml"] = ET.tostring(root)
                    self.edit_docx(mutate)
                elif mode == "chapter_heading":
                    path = self.bundle / "report.md"
                    path.write_text(path.read_text().replace("## 三 服务启动与模型准备", "## 三 changed"))
                elif mode in ("extra_rule", "hidden_heading_level"):
                    path = self.bundle / "report.md"
                    path.write_text(path.read_text() + "\n---\n" if mode == "extra_rule" else path.read_text().replace("本期为三段契约的合成验证示例", "##### 本期为三段契约的合成验证示例"))
                else:
                    self.edit_report(lambda report: report.update(summary="摘要已替换，仅 JSON 改动。"))
                self.rehash()
                self.reject_three()

    def test_preexisting_v1_bytes_must_be_approved_before_any_publication_write(self):
        archive = gates.FIXTURES.parents[3] / "public/word-reports"
        catalog = json.loads((archive / "catalog.json").read_bytes())
        day = "2026-10-22"
        version = catalog["days"][day]["versions"][0]
        original = (archive / version["path"]).read_bytes()
        base = self.root
        code, metadata, _ = self.invoke("--inspect")
        self.assertEqual(code, 0)
        for mode in ("space", "title", "unapproved", "stripped"):
            with self.subTest(mode=mode):
                self.root = base / mode
                report = json.loads(original)
                raw = original
                if mode == "space":
                    raw += b" "
                else:
                    if mode == "title":
                        report["title"] = "changed"
                    elif mode == "unapproved":
                        report["sha256"] = "a" * 64
                    else:
                        report = gates.IMPORTER["load_run"](self.bundle)[0]
                        report["schemaVersion"] = 1
                        for section in report["sections"]:
                            for entry in section["blocks"]:
                                if entry["kind"] == "entry":
                                    for field in ("structured", "supplements", "source_links"):
                                        entry.pop(field)
                    raw = json.dumps(report).encode()
                target = self.root / "public/word-reports"
                path = target / report["day"] / report["sha256"] / "report.json"
                path.parent.mkdir(parents=True)
                path.write_bytes(raw)
                row = {"sha256": report["sha256"], "path": str(path.relative_to(target)), "counts": report["counts"]}
                (target / "catalog.json").write_text(json.dumps({"schemaVersion": 1, "days": {report["day"]: {"current": report["sha256"], "versions": [row]}}}))
                def state():
                    return {str(p.relative_to(target)): hashlib.sha256(p.read_bytes()).hexdigest() if p.is_file() else None for p in target.rglob("*")}
                before = state()
                code, _, error = self.invoke("--publish", "--promote", "--reviewed-sha256", json.loads(metadata)["bundle_sha256"])
                self.assertEqual(code, 1, error)
                self.assertIn("legacy_v1", error)
                self.assertEqual(state(), before)

    def test_packaged_original_title_registry_matches_the_reviewed_source(self):
        root = gates.FIXTURES.parents[3]
        self.assertEqual((root / "data/pr-search-titles.json").read_bytes(), (root / "server/src/research_workbench/daily_pr_search_titles.json").read_bytes())


if __name__ == "__main__":
    unittest.main()
