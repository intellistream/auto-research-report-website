"""Portable frozen-engine fixtures; no engine package or network is involved."""

import copy
import hashlib
import json
import runpy
import shutil
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout
from io import StringIO
from pathlib import Path
from unittest.mock import patch

IMPORTER = runpy.run_path(str(Path(__file__).with_name("import-pipeline-report.py")))
FIXTURES = Path(__file__).parent / "tests" / "fixtures" / "daily-report-v05"


class StructuredPipelineReportTest(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bundle = self.root / "run"
        shutil.copytree(FIXTURES / "sample", self.bundle)

    def load(self):
        return IMPORTER["load_run"](self.bundle, expected_day="2026-12-21")

    def test_optional_lookup_evidence_is_reproducible(self):
        original = self.load()
        raw = (self.bundle / "report.json").read_bytes()
        rows = IMPORTER["project_bundle"](raw, json.loads(raw))
        sidecar = self.bundle / "lookup-conditions.v1.json"
        sidecar.write_text(json.dumps(rows))
        self.assertEqual(self.load(), original)
        rows["report_sha256"] = "0" * 64
        sidecar.write_text(json.dumps(rows))
        with self.assertRaisesRegex(ValueError, "Lookup conditions"):
            self.load()

    def mutate(self, change, *, digest=True):
        report = json.loads((self.bundle / "report.json").read_bytes())
        change(report)
        raw = json.dumps(report, ensure_ascii=False).encode()
        (self.bundle / "report.json").write_bytes(raw)
        manifest = json.loads((self.bundle / "manifest.json").read_bytes())
        if digest:
            manifest["artifacts"]["report.json"] = hashlib.sha256(raw).hexdigest()
            manifest["report_json_sha256"] = hashlib.sha256(raw).hexdigest()
            manifest["artifact_bytes"]["report.json"] = len(raw)
        (self.bundle / "manifest.json").write_text(json.dumps(manifest))

    def invoke(self, *options):
        stdout, stderr = StringIO(), StringIO()
        main = IMPORTER["main"]
        with patch.dict(main.__globals__, {"PUBLIC": self.root / "public"}):
            with redirect_stdout(stdout), redirect_stderr(stderr):
                status = main([str(self.bundle), *options])
        return status, stdout.getvalue(), stderr.getvalue()

    def test_shared_sample_and_empty_have_exact_v2_projection_and_new_domain(self):
        for name, counts in (("sample", {"upstream": 2, "ascend": 1, "papers": 1}), ("empty", {"upstream": 0, "ascend": 0, "papers": 0})):
            with self.subTest(name=name):
                report, figure, meta = IMPORTER["load_run"](FIXTURES / name)
                self.assertEqual(report["schemaVersion"], 2)
                self.assertEqual(meta["view_format"], "pipeline-report-view/5")
                self.assertEqual(report["counts"], counts)
                raw = (FIXTURES / name / "report.json").read_bytes()
                expected = hashlib.sha256(b"pipeline-report-view/5\x00" + raw + hashlib.sha256(figure).digest() + meta["status"].encode()).hexdigest()
                self.assertEqual(report["sha256"], expected)
                entries = [b for s in report["sections"] for b in s["blocks"] if b["kind"] == "entry"]
                source = json.loads(raw)
                frozen = [e["card"] for c in source["chapters"] for g in c["groups"] for e in g["entries"]]
                self.assertEqual([b["workId"] for b in entries], [c["work_id"] for c in frozen])
                for entry, card in zip(entries, frozen):
                    content = card["content"]
                    self.assertEqual(entry["structured"], content["structured"])
                    self.assertEqual(entry["supplements"], content["supplements"])
                    self.assertEqual(entry["paragraphs"], [[{("url" if k == "href" else k): v for k, v in p.items()} for p in row] for row in content["paragraphs"]])
                if entries:
                    self.assertTrue(entries[2]["brief"])
                    self.assertEqual(len(entries[-1]["supplements"]), 6)
                IMPORTER["save_report"](self.root / name, report, figure, promote=True)
                self.assertEqual(json.loads((self.root / name / "catalog.json").read_bytes())["schemaVersion"], 1)

    def test_inspect_preview_publish_review_digest_and_promote(self):
        status, out, _ = self.invoke("--inspect")
        self.assertEqual(status, 0)
        self.assertFalse((self.root / "public").exists())
        self.assertEqual(self.invoke("--output", str(self.root / "preview"), "--promote")[0], 0)
        self.assertIn("合成", self.invoke("--publish", "--reviewed-sha256", json.loads(out)["bundle_sha256"])[2])
        self.mutate(lambda report: report.update(synthetic=False))
        manifest_path = self.bundle / "manifest.json"
        manifest = json.loads(manifest_path.read_bytes())
        manifest["synthetic"] = False
        manifest_path.write_text(json.dumps(manifest))
        status, out, _ = self.invoke("--inspect")
        self.assertEqual(status, 0)
        digest = json.loads(out)["bundle_sha256"]
        self.assertEqual(self.invoke("--publish")[0], 1)
        self.assertEqual(self.invoke("--publish", "--reviewed-sha256", "0" * 64)[0], 1)
        self.assertEqual(self.invoke("--publish", "--reviewed-sha256", digest, "--expected-day", "2026-12-20")[0], 1)
        self.assertEqual(self.invoke("--publish", "--promote", "--reviewed-sha256", digest, "--expected-day", "2026-12-21")[0], 0)
        catalog = json.loads((self.root / "public/word-reports/catalog.json").read_bytes())
        version = catalog["days"]["2026-12-21"]["current"]
        stored = json.loads((self.root / "public/word-reports/2026-12-21" / version / "report.json").read_bytes())
        self.assertEqual(stored["publicationStatus"], "reviewed")

    def test_every_structural_tamper_is_rejected_even_with_recomputed_hash(self):
        original = json.loads((self.bundle / "report.json").read_bytes())
        def content(report):
            return report["chapters"][0]["groups"][0]["entries"][0]["card"]["content"]
        cases = {
            **{f"missing_{key}": lambda r, k=key: content(r)["structured"].pop(k) for key in ("problem", "method", "effect_and_boundary")},
            "missing_structured": lambda r: content(r).pop("structured"),
            "missing_supplements": lambda r: content(r).pop("supplements"),
            "body": lambda r: content(r).update(body="双写正文"),
            "old_field": lambda r: content(r).update(optimization="旧字段"),
            "unknown": lambda r: content(r).update(extra="未知"),
            "empty": lambda r: content(r)["structured"].update(method=" "),
            "wrong_type": lambda r: content(r)["structured"].update(method=12),
            "newline": lambda r: content(r)["structured"].update(method="第一段\n第二段"),
            "unicode_line": lambda r: content(r)["structured"].update(method="第一段\u2028第二段"),
            "prefix": lambda r: content(r)["structured"].update(method="**优化方法：复用"),
            "nested_roles": lambda r: content(r)["structured"].update(problem="问题：甲；优化方法：乙；效果与边界：丙"),
            "drift": lambda r: content(r)["paragraphs"][0][0].update(text="漂移"),
            "collapsed": lambda r: content(r).update(paragraphs=[sum(content(r)["paragraphs"], [])]),
            "paper_lost": lambda r: r["chapters"][-1]["groups"][0]["entries"][0]["card"]["content"]["supplements"].pop(),
            "source_changed": lambda r: content(r)["source_links"][0].update(url="https://example.invalid/changed"),
            "downgrade": lambda r: r.update(schema_version="daily-report/0.4"),
            "audit_changed": lambda r: r["editorial"]["decisions"][0]["structured"].update(problem="调换正文"),
            "binding_changed": lambda r: r["editorial"]["shard_manifest"][0]["cards"][0]["source_links"][0].update(url="https://example.invalid/changed"),
        }
        for name, change in cases.items():
            with self.subTest(name=name):
                (self.bundle / "report.json").write_text(json.dumps(copy.deepcopy(original)))
                self.mutate(change)
                with self.assertRaises((ValueError, KeyError, TypeError)):
                    self.load()

    def test_manifest_and_export_tampering(self):
        for filename in ("report.json", "report.docx", "report.md", "flow.png", "numbers.json", "flow.svg"):
            with self.subTest(filename=filename):
                target = self.bundle / filename
                raw = target.read_bytes()
                target.write_bytes(raw + b" ")
                with self.assertRaisesRegex(ValueError, "哈希|大小"):
                    self.load()
                target.write_bytes(raw)
        manifest_path = self.bundle / "manifest.json"
        original = manifest_path.read_bytes()
        manifest = json.loads(original)
        manifest["report_json_sha256"] = "0" * 64
        manifest_path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "report_json_sha256"):
            self.load()
        manifest_path.write_bytes(original)
        report_path = self.bundle / "report.json"
        raw = report_path.read_bytes().replace(b'"schema_version":', b'"schema_version":"daily-report/0.4","schema_version":', 1)
        report_path.write_bytes(raw)
        manifest["report_json_sha256"] = manifest["artifacts"]["report.json"] = hashlib.sha256(raw).hexdigest()
        manifest["artifact_bytes"]["report.json"] = len(raw)
        manifest_path.write_text(json.dumps(manifest))
        with self.assertRaisesRegex(ValueError, "重复 JSON"):
            self.load()

    def test_dropped_cards_keep_strict_protected_source_bindings(self):
        report = json.loads((self.bundle / "report.json").read_bytes())
        report["chapters"][0]["groups"] = []
        report["numbers"].pop("sample-a")
        report["diagram_numbers"]["startup"] = []
        retained = report["editorial"]["decisions"][0]
        report["editorial"]["decisions"][0] = {
            **{key: retained[key] for key in ("card_id", "work_id", "basis")},
            "decision": "drop", "reason": "合成去留测试",
        }
        IMPORTER["validate_pipeline_v05"](report)
        report["editorial"]["shard_manifest"][0]["cards"][0]["source_links"][0]["url"] = "javascript:alert(1)"
        with self.assertRaisesRegex(ValueError, "来源链接"):
            IMPORTER["validate_pipeline_v05"](report)


if __name__ == "__main__":
    unittest.main()
