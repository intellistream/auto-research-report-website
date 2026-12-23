"""Adversarial three-entry publication tests, always with recomputed summaries."""

import copy
import hashlib
import io
import json
import runpy
import tempfile
import unittest
import zipfile
from contextlib import redirect_stderr, redirect_stdout
from pathlib import Path
from unittest.mock import patch

from PIL import Image

IMPORTER = runpy.run_path(str(Path(__file__).with_name("import-pipeline-report.py")))
FIXTURES = Path(__file__).parent / "tests/fixtures/daily-report-v05"
CASES = json.loads((Path(__file__).parents[1] / "docs/contracts/daily-text-cases.json").read_text())


class FinalPublicationGateTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / "run"
        self.bundle.mkdir()
        self.original = {p.name: p.read_bytes() for p in (FIXTURES / "sample").iterdir()}
        self.reset()

    def reset(self):
        for name, raw in self.original.items():
            (self.bundle / name).write_bytes(raw)
        report = json.loads(self.original["report.json"])
        report["synthetic"] = False
        (self.bundle / "report.json").write_text(json.dumps(report, ensure_ascii=False))
        manifest = json.loads(self.original["manifest.json"])
        manifest["synthetic"] = False
        self.rehash(manifest)

    def rehash(self, manifest=None):
        path = self.bundle / "manifest.json"
        manifest = manifest if manifest is not None else json.loads(path.read_bytes())
        for name in manifest["artifacts"]:
            raw = (self.bundle / name).read_bytes()
            manifest["artifacts"][name] = hashlib.sha256(raw).hexdigest()
            manifest["artifact_bytes"][name] = len(raw)
        manifest["report_json_sha256"] = manifest["artifacts"]["report.json"]
        path.write_text(json.dumps(manifest))

    def invoke(self, *args):
        main = IMPORTER["main"]
        out, err = io.StringIO(), io.StringIO()
        with patch.dict(main.__globals__, {"PUBLIC": self.root / "public"}):
            with redirect_stdout(out), redirect_stderr(err):
                code = main([str(self.bundle), *args])
        return code, out.getvalue(), err.getvalue()

    def reject_three(self):
        # Use the correct fingerprint of the modified bytes: the content gate,
        # rather than an unrelated fingerprint mismatch, must reject publication.
        digests = {name: hashlib.sha256((self.bundle / name).read_bytes()).hexdigest() for name in ("manifest.json", *IMPORTER["ARTIFACTS"])}
        digest = hashlib.sha256(json.dumps(digests, sort_keys=True, separators=(",", ":")).encode("ascii")).hexdigest()
        for args in (("--inspect",), ("--output", str(self.root / "rejected")), ("--publish", "--promote", "--reviewed-sha256", digest)):
            code, _, error = self.invoke(*args)
            self.assertEqual(code, 1, (args, error))
            self.assertNotIn("复核指纹与本次产物不一致", error)
        self.assertFalse((self.root / "rejected").exists())
        self.assertFalse((self.root / "public").exists())

    def edit_report(self, mutate):
        path = self.bundle / "report.json"
        report = json.loads(path.read_bytes())
        mutate(report)
        path.write_text(json.dumps(report, ensure_ascii=False))
        self.rehash()

    def test_valid_final_bundle_and_publish_controls(self):
        code, out, err = self.invoke("--inspect")
        self.assertEqual(code, 0, err)
        digest = json.loads(out)["bundle_sha256"]
        self.assertEqual(self.invoke("--output", str(self.root / "preview"))[0], 0)
        self.assertEqual(self.invoke("--publish", "--reviewed-sha256", digest, "--promote")[0], 0)

    def test_shared_invisible_heading_and_splitlines_cases_fail_all_three_entries(self):
        cases = [*CASES["invisible"], *CASES["headings"], *("甲" + c + "乙" for c in CASES["lineSeparators"])]
        for text in cases:
            with self.subTest(text=repr(text)):
                self.reset()
                def change(report):
                    content = report["chapters"][0]["groups"][0]["entries"][0]["card"]["content"]
                    content["structured"]["problem"] = text
                    content["paragraphs"][0][0]["text"] = "问题：" + text
                    report["editorial"]["decisions"][0]["structured"]["problem"] = text
                self.edit_report(change)
                self.reject_three()

    def test_valid_sentence_role_words_are_preserved_in_all_six_verified_artifacts(self):
        for text in [*CASES["valid"][:2], "甲\t乙"]:
            with self.subTest(text=text):
                self.reset()
                report = json.loads((self.bundle / "report.json").read_bytes())
                old = report["chapters"][0]["groups"][0]["entries"][0]["card"]["content"]["structured"]["problem"]
                def change(report):
                    content = report["chapters"][0]["groups"][0]["entries"][0]["card"]["content"]
                    content["structured"]["problem"] = text
                    content["paragraphs"][0][0]["text"] = "问题：" + text
                    report["editorial"]["decisions"][0]["structured"]["problem"] = text
                self.edit_report(change)
                docx = self.bundle / "report.docx"
                buffer = io.BytesIO()
                with zipfile.ZipFile(io.BytesIO(docx.read_bytes())) as source, zipfile.ZipFile(buffer, "w") as target:
                    for name in source.namelist():
                        raw = source.read(name)
                        if name == "word/document.xml":
                            # Exercise real Word tab elements, not just text nodes.
                            value = text.replace("\t", "</w:t><w:tab/><w:t>")
                            raw = raw.replace(old.encode(), value.encode())
                        target.writestr(name, raw)
                docx.write_bytes(buffer.getvalue())
                md = self.bundle / "report.md"
                md.write_text(md.read_text().replace(old.replace("-", "\\-"), text))
                self.rehash()
                code, out, err = self.invoke("--inspect")
                self.assertEqual(code, 0, err)
                self.assertEqual(self.invoke("--output", str(self.root / "valid-preview"))[0], 0)
                # The second case has another version; promotion retains the first.
                self.assertEqual(self.invoke("--publish", "--promote", "--reviewed-sha256", json.loads(out)["bundle_sha256"])[0], 0)

    def test_summary_can_repeat_an_entry_headline_without_becoming_a_duplicate_heading(self):
        report = json.loads((self.bundle / "report.json").read_bytes())
        old = report["summary"]
        headline = "A1 复用启动准备结果"
        self.edit_report(lambda report: report.update(summary=headline))
        docx = self.bundle / "report.docx"
        buffer = io.BytesIO()
        with zipfile.ZipFile(io.BytesIO(docx.read_bytes())) as source, zipfile.ZipFile(buffer, "w") as target:
            for name in source.namelist():
                raw = source.read(name)
                if name == "word/document.xml":
                    self.assertIn(old.encode(), raw)
                    raw = raw.replace(old.encode(), headline.encode())
                target.writestr(name, raw)
        docx.write_bytes(buffer.getvalue())
        md = self.bundle / "report.md"
        self.assertIn(old, md.read_text())
        md.write_text(md.read_text().replace(old, headline))
        self.rehash()
        code, out, err = self.invoke("--inspect")
        self.assertEqual(code, 0, err)
        self.assertEqual(self.invoke("--output", str(self.root / "preview"))[0], 0)
        self.assertEqual(self.invoke("--publish", "--promote", "--reviewed-sha256", json.loads(out)["bundle_sha256"])[0], 0)

    def test_final_manifest_native_types_required_keys_and_approval_combinations(self):
        original = json.loads(self.original["manifest.json"])
        edits = [( (key,), None, True) for key in original]
        edits += [((key,), value, False) for key, values in {
            "status": ["partial_draft", "complete_with_pending", "no_cards", True],
            "publication_ready": [True, 1, "false"], "human_signoff_required": [False, 1, "true"],
            "synthetic": [1, "false"], "checks": [{}, [], True], "diagram_fonts": [[], True, "msyh.ttc"],
            "diagram_rendering": [{}, [], True], "approved": [True],
        }.items() for value in values]
        for key in ("day", "date", "report_date"):
            edits += [((key,), value, False) for value in (True, 1797811200, 1797811200.0, "1900-01-01", "2026-12-21T00:00:00", "2026-02-30")]
        for key in original["checks"]:
            edits += [(("checks", key), None, True), (("checks", key), True, False), (("checks", key), "not_checked_by_runtime", False)] if key != "page_layout" else [(("checks", key), None, True), (("checks", key), "passed", False)]
        for key in original["diagram_rendering"]:
            edits.append((("diagram_rendering", key), None, True))
        for key, values in {
            "schema_version": [True, "wrong"], "renderer": [1, "wrong"], "version": [0.5, "wrong"],
            "canvas": [[2200.0, 2100], [True, 2100], [2200, 2100.0]], "skip_system_fonts": [1, "true", False],
            "fonts": [{}, [], "msyh.ttc"], "sans_serif_family": [True, "\u200b"],
        }.items():
            edits += [(("diagram_rendering", key), value, False) for value in values]
        for key in original["artifact_bytes"]:
            edits += [(("artifact_bytes", key), True, False), (("artifact_bytes", key), float(original["artifact_bytes"][key]), False)]
        edits += [(("diagram_rendering", "fonts", 0, key), value, False) for key, value in (("name", 1), ("sha256", True), ("sha256", "wrong"))]
        for path, value, remove in edits:
            with self.subTest(path=path, value=value, remove=remove):
                self.reset()
                manifest = json.loads((self.bundle / "manifest.json").read_bytes())
                target = manifest
                for key in path[:-1]:
                    target = target[key]
                if remove:
                    del target[path[-1]]
                else:
                    target[path[-1]] = value
                (self.bundle / "manifest.json").write_text(json.dumps(manifest))
                self.reject_three()
        # True == 1 in Python must not approve a one-byte export length.
        self.reset()
        (self.bundle / "report.md").write_bytes(b"x")
        self.rehash()
        manifest = json.loads((self.bundle / "manifest.json").read_bytes())
        manifest["artifact_bytes"]["report.md"] = True
        (self.bundle / "manifest.json").write_text(json.dumps(manifest))
        self.reject_three()
        self.assertIn("原生整数", self.invoke("--inspect")[2])

    def test_real_artifact_content_damage_rejected_after_all_hashes_are_recomputed(self):
        corruptions = [("flow.png", b"\x89PNG\r\n\x1a\n"), ("report.docx", b"x"), ("report.md", b"x"), ("numbers.json", b"{}"), ("flow.svg", b"<svg/>")]
        white = io.BytesIO()
        Image.new("RGB", (2200, 2100), "white").save(white, format="PNG")
        corruptions.append(("flow.png", white.getvalue()))
        small = io.BytesIO()
        Image.new("RGB", (2, 2), "blue").save(small, format="PNG")
        corruptions.append(("flow.png", small.getvalue()))
        corruptions.append(("flow.svg", self.original["flow.svg"].replace(b">V1  V2<", b">V1<")))
        for name, raw in corruptions:
            with self.subTest(name=name, size=len(raw)):
                self.reset()
                (self.bundle / name).write_bytes(raw)
                self.rehash()
                self.reject_three()

    def test_frozen_required_fields_dates_and_malformed_url(self):
        mutations = [lambda r: r.pop("reader_notes"), lambda r: r["editorial"]["decisions"][0].pop("supplements")]
        mutations += [lambda r, value=value: r.update(day=value) for value in (True, 1797811200, "1797811200", "2026-12-21T00:00:00", "2026-02-30")]
        def bad_port(report):
            content = report["chapters"][0]["groups"][0]["entries"][0]["card"]["content"]
            content["source_links"][0]["url"] = "https://example.invalid:bad/"
            content["paragraphs"][-1][1]["href"] = content["source_links"][0]["url"]
            report["editorial"]["decisions"][0]["source_links"][0]["url"] = content["source_links"][0]["url"]
            report["editorial"]["shard_manifest"][0]["cards"][0]["source_links"][0]["url"] = content["source_links"][0]["url"]
        mutations.append(bad_port)
        for index, mutate in enumerate(mutations):
            with self.subTest(index=index):
                self.reset()
                self.edit_report(mutate)
                self.reject_three()

    def test_bundled_goldens_and_schemas_match_final_shared_contract(self):
        receipt = json.loads((FIXTURES / "engine-freeze-receipt.json").read_bytes())
        self.assertEqual(receipt["engine_commit"], "917f70b85998bcb2f38d574071df7e003c12faec")
        for name in ("sample", "empty"):
            report, _, _ = IMPORTER["load_run"](FIXTURES / name)
            self.assertEqual(report, json.loads((FIXTURES / (name + ".website.json")).read_bytes()))
            for path in sorted((FIXTURES / name).iterdir()):
                self.assertEqual(hashlib.sha256(path.read_bytes()).hexdigest(), receipt["golden_files_sha256"][f"v05-{name}-bundle/{path.name}"])
        for name in ("contract-summary.json", "daily-edit-v1.schema.json", "daily-report-v05.schema.json"):
            self.assertEqual(hashlib.sha256((FIXTURES / name).read_bytes()).hexdigest(), receipt["golden_files_sha256"][name])
        schema = json.loads((FIXTURES / "daily-report-v05.schema.json").read_bytes())
        self.assertIn("reader_notes", schema["required"])
        self.assertIn("supplements", schema["$defs"]["RetainedEdit"]["required"])


if __name__ == "__main__":
    unittest.main()
