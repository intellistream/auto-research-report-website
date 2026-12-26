"""Final-audit counterexamples through actual publication gates and wheel code."""

import copy
import hashlib
import io
import json
import unittest
import xml.etree.ElementTree as ET
from pathlib import Path

import test_pipeline_report_fix2 as previous
from PIL import Image

W = previous.W


class FinalBoundaryGateTest(unittest.TestCase):
    setUp = previous.CompletePublicationGateTest.setUp
    reset = previous.CompletePublicationGateTest.reset
    rehash = previous.CompletePublicationGateTest.rehash
    invoke = previous.CompletePublicationGateTest.invoke
    edit_docx = previous.CompletePublicationGateTest.edit_docx
    replace_png = previous.CompletePublicationGateTest.replace_png
    reject_three = previous.CompletePublicationGateTest.reject_three
    accept_three = previous.CompletePublicationGateTest.accept_three

    def test_real_frozen_renderer_multinode_and_compact_range_positives(self):
        from research_workbench.daily_bundle_verify import SLOTS, verify_svg
        from research_workbench.daily_flow_pixels import PROFILE, verify_pixels

        directory = previous.gates.FIXTURES.parent / "daily-flow-glyphs"
        profile = json.loads((directory / "profile.json").read_bytes())
        self.assertEqual(profile["rendering"], PROFILE)
        for name, hashes in profile["cases"].items():
            with self.subTest(name=name):
                for suffix, digest in hashes.items():
                    self.assertEqual(
                        hashlib.sha256((directory / (name + suffix)).read_bytes()).hexdigest(),
                        digest,
                    )
                numbers = json.loads((directory / (name + ".numbers.json")).read_bytes())
                svg = verify_svg((directory / (name + ".svg")).read_bytes(), numbers)
                verify_pixels((directory / (name + ".png")).read_bytes(), svg, SLOTS)

    def test_graph_contrast_and_specific_label_identity_at_all_three_entries(self):
        for mode in (
            "audit_v1_over_v2",
            "aligned_v1_over_v2",
            "swapped_labels",
            "empty_black",
            "sample_black",
            "gray",
            "dark_gray",
            "missing_frames",
        ):
            with self.subTest(mode=mode):
                self.original = {
                    p.name: p.read_bytes()
                    for p in (
                        previous.gates.FIXTURES / ("empty" if mode == "empty_black" else "sample")
                    ).iterdir()
                }
                self.reset()
                image = Image.open(self.bundle / "flow.png").convert("RGB")
                if mode == "audit_v1_over_v2":
                    first = image.crop((630, 1178, 680, 1230))
                    image.paste("#fafbfc", (690, 1178, 760, 1230))
                    image.paste(first, (700, 1178))
                elif mode == "aligned_v1_over_v2":
                    # Also distinguish the digit after removing positioning as a clue.
                    first = image.crop((635, 1178, 685, 1230))
                    image.paste("#fafbfc", (690, 1178, 760, 1230))
                    image.paste(first, (695, 1178))
                elif mode == "swapped_labels":
                    first, second = (
                        image.crop((635, 1178, 685, 1230)),
                        image.crop((695, 1178, 745, 1230)),
                    )
                    image.paste("#fafbfc", (630, 1178, 760, 1230))
                    image.paste(second, (635, 1178))
                    image.paste(first, (695, 1178))
                elif mode == "missing_frames":
                    image.paste("white", (330, 18, 1970, 24))
                else:
                    image = Image.new(
                        "RGB",
                        image.size,
                        "#eeeeee"
                        if mode == "gray"
                        else "#444444"
                        if mode == "dark_gray"
                        else "black",
                    )
                out = io.BytesIO()
                image.save(out, format="PNG")
                self.replace_png(out.getvalue())
                self.reject_three()
                if mode.endswith("v1_over_v2"):
                    error = self.invoke("--inspect")[2]
                    self.assertIn("V2", error)
                    self.assertIn("字形不匹配", error)
                    if mode == "aligned_v1_over_v2":
                        self.assertIn("期望 2，最相近 1", error)

    def edit_readability(self, layer, attributes):
        def mutate(parts):
            document, styles = (
                ET.fromstring(parts["word/document.xml"]),
                ET.fromstring(parts["word/styles.xml"]),
            )
            paragraph = next(
                p
                for p in document.iter(W + "p")
                if "sample-a 的原路径" in "".join(n.text or "" for n in p.iter(W + "t"))
            )
            run = next(r for r in paragraph.iter(W + "r") if r.find(W + "t") is not None)
            props = run.find(W + "rPr")
            if layer == "Normal":
                props = styles.find(f"{W}style[@{W}styleId='Normal']/{W}rPr")
            elif layer == "docDefaults":
                props = styles.find(f"{W}docDefaults/{W}rPrDefault/{W}rPr")
            elif layer in ("rStyle", "pStyle"):
                style = ET.SubElement(
                    styles,
                    W + "style",
                    {
                        W + "type": "character" if layer == "rStyle" else "paragraph",
                        W + "styleId": "Readability",
                    },
                )
                ET.SubElement(
                    style,
                    W + "basedOn",
                    {W + "val": "DefaultParagraphFont" if layer == "rStyle" else "Normal"},
                )
                inherited = ET.SubElement(style, W + "rPr")
                if layer == "rStyle":
                    ET.SubElement(props, W + "rStyle", {W + "val": "Readability"})
                else:
                    ppr = paragraph.find(W + "pPr")
                    if ppr is None:
                        ppr = ET.SubElement(paragraph, W + "pPr")
                    ET.SubElement(ppr, W + "pStyle", {W + "val": "Readability"})
                props = inherited
            for name, value in attributes:
                ET.SubElement(props, W + name, {W + "val": value})
            parts["word/document.xml"], parts["word/styles.xml"] = (
                ET.tostring(document),
                ET.tostring(styles),
            )

        self.edit_docx(mutate)
        self.rehash()

    def test_unreadable_sizes_and_scaling_in_every_effective_layer(self):
        attributes = [
            [("w", "1"), ("sz", "1")],
            [("sz", "1"), ("w", "1")],
            [("sz", "1")],
            [("sz", "2")],
            [("szCs", "1")],
            [("w", "1")],
            [("sz", "13")],
            [("sz", "73")],
            [("w", "79")],
            [("w", "151")],
        ]
        for layer in ("direct", "rStyle", "pStyle", "Normal", "docDefaults"):
            for values in attributes:
                with self.subTest(layer=layer, values=values):
                    self.reset()
                    self.edit_readability(layer, values)
                    self.reject_three()

    def test_readable_size_and_width_boundaries_remain_accepted(self):
        for values in (
            [("sz", "14"), ("szCs", "14"), ("w", "80")],
            [("w", "150"), ("sz", "72"), ("szCs", "72")],
        ):
            self.reset()
            self.edit_readability("direct", values)
            self.accept_three()

    def test_catalog_current_cannot_escape_retained_versions_and_no_write_occurs(self):
        source = previous.gates.FIXTURES.parents[3] / "public/word-reports"
        catalog = json.loads((source / "catalog.json").read_bytes())
        day = min(catalog["days"])
        approved = catalog["days"][day]
        row = next(v for v in approved["versions"] if v["sha256"] == approved["current"])
        raw = (source / row["path"]).read_bytes()
        code, metadata, error = self.invoke("--inspect")
        self.assertEqual(code, 0, error)
        base = self.root
        for mode in (
            "empty_versions",
            "missing_current",
            "duplicate",
            "empty_current",
            "wrong_type",
        ):
            with self.subTest(mode=mode):
                self.root = base / mode
                target = self.root / "public/word-reports"
                path = target / row["path"]
                path.parent.mkdir(parents=True)
                path.write_bytes(raw + b" ")
                record = {"current": row["sha256"], "versions": [copy.deepcopy(row)]}
                if mode == "empty_versions":
                    record["versions"] = []
                elif mode == "missing_current":
                    record["current"] = "b" * 64
                elif mode == "duplicate":
                    record["versions"].append(copy.deepcopy(row))
                elif mode == "empty_current":
                    record["current"] = ""
                else:
                    record["versions"] = {}
                (target / "catalog.json").write_text(
                    json.dumps({"schemaVersion": 1, "days": {day: record}})
                )

                def state():
                    return {
                        str(p.relative_to(target)): hashlib.sha256(p.read_bytes()).hexdigest()
                        if p.is_file()
                        else None
                        for p in target.rglob("*")
                    }

                before = state()
                result, _, error = self.invoke(
                    "--publish",
                    "--promote",
                    "--reviewed-sha256",
                    json.loads(metadata)["bundle_sha256"],
                )
                self.assertEqual(result, 1, error)
                self.assertIn("catalog_current", error)
                self.assertEqual(state(), before)

    def test_portable_glyph_templates_cover_every_character_and_multinode_numbers(self):
        from research_workbench.daily_bundle_verify import SLOTS, verify_svg
        from research_workbench.daily_flow_pixels import ADVANCES, verify_glyph, verify_pixels

        data = json.loads(
            (
                Path(previous.gates.IMPORTER["verify_bundle"].__globals__["__file__"]).with_name(
                    "daily_flow_glyphs.json"
                )
            ).read_bytes()
        )
        glyphs = {}
        for char, record in data["glyphs"].items():
            glyph = Image.frombytes(
                "L",
                (record["advance"], 50),
                bytes(
                    255 if row & (1 << x) else 0
                    for row in record["rows"]
                    for x in range(record["advance"])
                ),
            )
            verify_glyph(glyph, char, "positive " + char)
            glyphs[char] = glyph
        numbers = {stage: [] for stage in SLOTS}
        numbers["decode"] = ["V" + str(i) for i in range(1, 11)]
        numbers["startup"] = ["A1", "A2"]
        numbers["prefill"] = ["V11", "V12"]
        import research_workbench.daily_bundle_verify as verifier
        from research_workbench.daily_bundle_verify import SVG, diagram_rows

        svg = ET.fromstring(Path(verifier.__file__).with_name("daily_flow_master.svg").read_bytes())
        for stage, (x, ys, _) in SLOTS.items():
            node = svg.find(f".//*[@id='ids-{stage}']")
            for row, y in zip(diagram_rows(numbers[stage], stage), ys):
                child = ET.SubElement(node, SVG + "tspan", {"x": str(x), "y": str(y)})
                child.text = "  ".join(row)
        svg = verify_svg(ET.tostring(svg), numbers)
        image = Image.open(previous.gates.FIXTURES / "empty/flow.png").convert("RGB")
        for node in svg.findall(f".//{SVG}g[@id='number-slots']/{SVG}text"):
            for line in node:
                text = " ".join(line.text.split())
                left = int(line.get("x")) - sum(ADVANCES[c] for c in text) // 2
                for char in text:
                    if char != " ":
                        image.paste(
                            "#2e6589",
                            (
                                left,
                                int(line.get("y")) - 42,
                                left + ADVANCES[char],
                                int(line.get("y")) + 8,
                            ),
                            glyphs[char],
                        )
                    left += ADVANCES[char]
        out = io.BytesIO()
        image.save(out, format="PNG")
        verify_pixels(out.getvalue(), svg, SLOTS)


if __name__ == "__main__":
    unittest.main()
