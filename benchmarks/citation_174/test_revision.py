"""Synthetic regression tests for revision preservation and read-only bundle validation."""
from contextlib import redirect_stdout
from copy import deepcopy
import hashlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import recompute
import revise_s03
import validate_bundle


def synthetic_samples():
    return [
        {
            **{field: "synthetic " + field for field in recompute.REQUIRED_FIELDS},
            "id": f"S{i:02d}",
            "output": f"synthetic output {i}",
            "source": f"https://github.com/synthetic/repo/pull/{i}",
            "report": "public/word-reports/synthetic/report.json",
            "report_sha256": "a" * 64,
            "doc_label": "正确引用",
            "para_label": "正确引用",
        }
        for i in range(1, 13)
    ]


class RevisionTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="citation174-revision-unit-")
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.bundle = self.directory / "bundle"
        self.bundle.mkdir()
        self.revision = self.bundle / "revision"

    def validate(self, argv, result=None, error=None):
        with patch.object(validate_bundle, "ROOT", self.bundle), \
             patch.object(validate_bundle, "check", return_value=result or {"samples": 12}, side_effect=error) as check, \
             redirect_stdout(io.StringIO()) as stdout:
            code = validate_bundle.main(argv)
        return code, json.loads(stdout.getvalue()), check

    def test_revision_changes_only_s03_and_does_not_mutate_original(self):
        original = synthetic_samples()
        before = deepcopy(original)
        revised = revise_s03.revised_samples(original)
        self.assertEqual(original, before)
        self.assertEqual(revised[:2] + revised[3:], original[:2] + original[3:])
        changed = {key for key in revised[2] if revised[2].get(key) != original[2].get(key)}
        self.assertEqual(changed, set(revise_s03.UPDATES))
        self.assertEqual(revised[2]["doc_label"], "无法核定")
        self.assertEqual(revised[2]["para_label"], "无法核定")
        self.assertEqual(revised[2]["output"], original[2]["output"])
        revised[2]["review_pending"].append("synthetic extra")
        self.assertEqual(original, before)

    def test_revision_rejects_another_initial_label_baseline(self):
        for field in ("doc_label", "para_label"):
            samples = synthetic_samples()
            samples[2][field] = "无法核定"
            with self.assertRaisesRegex(ValueError, "基线不符"):
                revise_s03.revised_samples(samples)

    def test_revised_denominator_excludes_s03_in_each_column(self):
        samples = synthetic_samples()
        for field in ("doc_label", "para_label"):
            samples[0][field] = "数字错引"
            for i in (7, 9, 11):
                samples[i][field] = "无法核定"
        revised = revise_s03.revised_samples(samples)
        output = recompute.render_results(revised, "a" * 40, 1)
        for title in ("文档级链接", "段后定位"):
            self.assertIn(f"| {title} | 1 | 0 | 7 | 4 | 8 | 1/8（12.50%） |", output)
            self.assertIn(f"{title}无法核定 ID：S03、S08、S10、S12。", output)

    def test_revision_default_is_read_only_when_outputs_are_missing(self):
        with patch.object(revise_s03, "REVISION", self.revision):
            with self.assertRaisesRegex(ValueError, "Missing revision"):
                revise_s03.publish({"samples.json": b"synthetic"})
        self.assertFalse(self.revision.exists())

    def test_second_write_preserves_bytes_and_timestamps(self):
        with patch.object(revise_s03, "REVISION", self.revision):
            outputs = {"samples.json": b"synthetic", "annotations.md": b"synthetic annotation"}
            revise_s03.publish(outputs, write=True)
            before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.revision.iterdir()}
            revise_s03.publish(outputs, write=True)
            revise_s03.publish(outputs)
            after = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.revision.iterdir()}
        self.assertEqual(before, after)

    def test_conflicting_revision_is_rejected_before_any_creation(self):
        self.revision.mkdir()
        (self.revision / "existing.json").write_bytes(b"original synthetic record")
        with patch.object(revise_s03, "REVISION", self.revision):
            with self.assertRaisesRegex(ValueError, "Refusing to overwrite"):
                revise_s03.publish({"new.json": b"new", "existing.json": b"changed"}, write=True)
        self.assertFalse((self.revision / "new.json").exists())
        self.assertEqual((self.revision / "existing.json").read_bytes(), b"original synthetic record")

    def test_default_validation_twice_preserves_existing_receipts(self):
        for name in ("VALIDATION.md", "validation.json", "delivery_manifest.json"):
            (self.bundle / name).write_bytes(b"original synthetic receipt")
        before = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.bundle.iterdir()}
        for _ in range(2):
            code, record, _ = self.validate([])
            self.assertEqual(code, 0)
            self.assertEqual(record["status"], "passed")
        after = {p.name: (p.read_bytes(), p.stat().st_mtime_ns) for p in self.bundle.iterdir()}
        self.assertEqual(before, after)

    def test_receipts_require_an_explicit_new_external_directory(self):
        destination = self.directory / "new-receipts"
        code, record, _ = self.validate(["--write-receipts", str(destination)])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads((destination / "validation.json").read_text()), record)
        self.assertTrue((destination / "VALIDATION.md").is_file())
        self.assertEqual(list(self.bundle.iterdir()), [])

    def test_existing_receipt_directory_is_never_overwritten(self):
        destination = self.directory / "existing"
        destination.mkdir()
        (destination / "validation.json").write_bytes(b"original")
        code, record, check = self.validate(["--write-receipts", str(destination)])
        self.assertEqual(code, 1)
        self.assertIn("already exists", record["error"])
        check.assert_not_called()
        self.assertEqual((destination / "validation.json").read_bytes(), b"original")

    def test_receipts_inside_bundle_are_rejected(self):
        code, record, check = self.validate(["--write-receipts", str(self.bundle / "new")])
        self.assertEqual(code, 1)
        self.assertIn("outside the bundle", record["error"])
        check.assert_not_called()
        self.assertEqual(list(self.bundle.iterdir()), [])

    def test_failed_validation_writes_no_receipt(self):
        destination = self.directory / "failed"
        code, record, _ = self.validate(["--write-receipts", str(destination)], error=ValueError("synthetic invalid bundle"))
        self.assertEqual(code, 1)
        self.assertEqual(record["status"], "failed")
        self.assertFalse(destination.exists())

    def write_manifest(self):
        raw = b"synthetic artifact"
        (self.bundle / "artifact.json").write_bytes(raw)
        (self.bundle / "delivery_manifest.json").write_text(json.dumps({"files": [
            {"file": "artifact.json", "bytes": len(raw), "sha256": hashlib.sha256(raw).hexdigest()}
        ]}))

    def test_delivery_manifest_rejects_changed_bytes(self):
        self.write_manifest()
        with patch.object(validate_bundle, "ROOT", self.bundle):
            self.assertEqual(validate_bundle.check_delivery_manifest(), 1)
            (self.bundle / "artifact.json").write_bytes(b"tampered")
            with self.assertRaisesRegex(ValueError, "Delivery hash differs"):
                validate_bundle.check_delivery_manifest()

    def test_delivery_manifest_rejects_missing_or_unlisted_files(self):
        for missing in (False, True):
            self.write_manifest()
            extra = self.bundle / "unlisted.json"
            extra.unlink(missing_ok=True)
            if missing:
                (self.bundle / "artifact.json").unlink()
            else:
                extra.write_bytes(b"unlisted")
            with patch.object(validate_bundle, "ROOT", self.bundle):
                with self.assertRaisesRegex(ValueError, "coverage differs"):
                    validate_bundle.check_delivery_manifest()

    def test_optimized_python_still_rejects_duplicate_html_ids(self):
        command = [
            sys.executable, "-B", "-O", "-c",
            "import validate_bundle; validate_bundle.Page('<p id=\"same\"></p><p id=\"same\"></p>')",
        ]
        result = subprocess.run(command, cwd=Path(validate_bundle.__file__).parent,
                                stdin=subprocess.DEVNULL, capture_output=True, text=True, check=False)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("Duplicate HTML id", result.stderr)


if __name__ == "__main__":
    unittest.main()
