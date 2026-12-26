"""Temporary synthetic inputs only; Git boundaries are mocked, never committed."""

from contextlib import redirect_stdout
from copy import deepcopy
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import recompute


HEAD = "a" * 40
PINNED = "b" * 40
REPORT = "public/word-reports/2099-01-01/report.json"


class RecomputeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="citation174-unit-")
        self.addCleanup(self.temp.cleanup)
        self.directory = Path(self.temp.name)
        self.repo = self.directory / "synthetic-repo"
        self.repo.mkdir()
        self.input = self.directory / "samples.json"
        outputs = [f"S{i:02d} synthetic output: {i} tokens/s" for i in range(1, 13)]
        self.raw = json.dumps(
            {"nested": [{"text": f"前缀 {output} 后缀"} for output in outputs]},
            ensure_ascii=True, indent=2,
        ).encode("utf-8")
        self.samples = [
            {
                "id": f"S{i:02d}", "output": output, "report": REPORT,
                "report_sha256": hashlib.sha256(self.raw).hexdigest(),
                "source": f"https://github.com/synthetic/repo/pull/{i}",
                "position": "synthetic body, paragraph 1", "excerpt": "synthetic evidence",
                "number": f"{i} tokens/s (synthetic)", "model": "synthetic model",
                "workload": "synthetic workload", "comparison": "synthetic arms",
                "scope": "synthetic scope", "finding": "synthetic annotation",
                "doc_label": "正确引用", "para_label": "正确引用",
            }
            for i, output in enumerate(outputs, 1)
        ]
        self.blobs = {(HEAD, REPORT): self.raw}
        self.object_types = {PINNED: b"commit\n"}
        self.calls = []

    def write_input(self):
        self.input.write_text(json.dumps(self.samples, ensure_ascii=False), encoding="utf-8")

    def fake_git(self, repo, *args):
        self.calls.append((Path(repo), args))
        if args == ("rev-parse", "--show-toplevel"):
            return str(self.repo).encode("utf-8") + b"\n"
        if args == ("rev-parse", "--verify", "HEAD^{commit}"):
            return HEAD.encode("ascii") + b"\n"
        if args[:2] == ("cat-file", "-t"):
            if args[2] not in self.object_types:
                raise ValueError("synthetic missing commit")
            return self.object_types[args[2]]
        if args[:3] == ("show", "--no-ext-diff", "--no-textconv"):
            ref, path = args[3].split(":", 1)
            if (ref, path) not in self.blobs:
                raise ValueError("synthetic missing Git blob")
            return self.blobs[ref, path]
        raise AssertionError(f"Unexpected Git call: {args}")

    def evaluate(self):
        self.write_input()
        with patch.object(recompute, "git_bytes", side_effect=self.fake_git):
            return recompute.recompute(self.input, self.repo)

    def assert_invalid(self, data):
        with self.assertRaises(recompute.ValidationError):
            recompute.validate_samples(data)

    def replace_raw(self, raw):
        self.blobs[HEAD, REPORT] = raw
        for sample in self.samples:
            sample["report_sha256"] = hashlib.sha256(raw).hexdigest()

    def test_valid_input_extra_fields_and_no_annotation_mutation(self):
        self.samples[0]["additional"] = {"arbitrary": [1, True, None]}
        # Deliberately conflicting prose must never reclassify an explicit label.
        self.samples[0]["finding"] = "数字错引；条件错配（合成文本，不得用于自动判定）"
        before = deepcopy(self.samples)
        result = self.evaluate()
        self.assertIn("| 文档级链接 | 0 | 0 | 12 | 0 | 12 | 0/12（0.00%） |", result)
        self.assertEqual(before, self.samples)
        self.assertEqual(json.loads(self.input.read_bytes()), before)
        self.assertEqual(sum(args[0] == "show" for _, args in self.calls), 1)
        self.assertIn((self.repo, ("show", "--no-ext-diff", "--no-textconv", f"{HEAD}:{REPORT}")), self.calls)

    def test_top_level_must_be_list(self):
        for data in ({}, "text", 1, None, True):
            with self.subTest(data=data):
                self.assert_invalid(data)

    def test_exact_sample_count(self):
        self.assert_invalid(self.samples[:-1])
        self.assert_invalid(self.samples + [deepcopy(self.samples[0])])

    def test_objects_ids_order_and_uniqueness(self):
        changes = ((0, None), (0, []), (0, {**self.samples[0], "id": "S02"}), (11, {**self.samples[11], "id": "S13"}))
        for index, replacement in changes:
            with self.subTest(index=index, replacement=replacement):
                data = deepcopy(self.samples)
                data[index] = replacement
                self.assert_invalid(data)
        data = deepcopy(self.samples)
        data[0], data[1] = data[1], data[0]
        self.assert_invalid(data)

    def test_every_required_field_missing_empty_or_wrong_type(self):
        for field in recompute.REQUIRED_FIELDS:
            for value in (None, 1, False, [], {}, "", " \t\n"):
                with self.subTest(field=field, value=value):
                    data = deepcopy(self.samples)
                    data[0][field] = value
                    self.assert_invalid(data)
            data = deepcopy(self.samples)
            del data[0][field]
            with self.subTest(field=field, missing=True):
                self.assert_invalid(data)

    def test_both_labels_are_required_and_exact(self):
        for field in ("doc_label", "para_label"):
            for value in ("正确", "正确引用 ", "unknown"):
                with self.subTest(field=field, value=value):
                    data = deepcopy(self.samples)
                    data[0][field] = value
                    self.assert_invalid(data)

    def test_duplicate_output_pr_pair_rejected(self):
        self.samples[1]["output"] = self.samples[0]["output"]
        self.samples[1]["source"] = self.samples[0]["source"]
        self.assert_invalid(self.samples)

    def test_distinct_output_or_pr_can_be_separate_samples(self):
        self.samples[1]["source"] = self.samples[0]["source"]
        recompute.validate_samples(self.samples)
        self.samples[1]["source"] = "https://github.com/synthetic/repo/pull/2"
        self.samples[1]["output"] = self.samples[0]["output"]
        recompute.validate_samples(self.samples)

    def test_report_path_traversal_and_wrong_locations_rejected(self):
        invalid = (
            "/" + REPORT, "../" + REPORT, "public/word-reports/../report.json",
            "public/word-reports/x/../../secret/report.json",
            "public/word-reports/./report.json", "public/word-reports//report.json",
            REPORT.replace("/", "\\"), REPORT + ":extra", REPORT + "\n",
            "public/word-reports/x\x00/report.json", "public/word-reports/report.json",
            "private/word-reports/x/report.json", "public/word-reports/x/other.json",
        )
        for path in invalid:
            with self.subTest(path=path):
                data = deepcopy(self.samples)
                data[0]["report"] = path
                self.assert_invalid(data)
        self.assertTrue(recompute.valid_report_path("public/word-reports/合成 目录/report.json"))

    def test_github_pr_url_validation(self):
        for source in (
            "http://github.com/a/b/pull/1", "https://github.com.evil/a/b/pull/1",
            "https://user@github.com/a/b/pull/1", "https://github.com/a/b/issues/1",
            "https://github.com/a/b/pull/0", "https://github.com/a/b/pull/1#discussion",
            "https://github.com/a/b/pull/1?x=1", "https://github.com/a/b/pull/1/",
        ):
            with self.subTest(source=source):
                data = deepcopy(self.samples)
                data[0]["source"] = source
                self.assert_invalid(data)

    def test_hash_format(self):
        for value in ("f" * 63, "f" * 65, "z" * 64, " " + "f" * 64):
            data = deepcopy(self.samples)
            data[0]["report_sha256"] = value
            self.assert_invalid(data)
        for sample in self.samples:
            sample["report_sha256"] = sample["report_sha256"].upper()
        self.evaluate()

    def test_commit_validation_precedes_any_git_execution(self):
        for ref in (None, 123, "HEAD", "f" * 39, "f" * 41, "g" * 40, "--output=/tmp/x", "a" * 40 + ";touch /tmp/x"):
            with self.subTest(ref=ref):
                self.samples[0]["report_commit"] = ref
                self.write_input()
                with patch.object(recompute, "git_bytes") as git:
                    with self.assertRaises(recompute.ValidationError):
                        recompute.recompute(self.input, self.repo)
                    git.assert_not_called()

    def test_invalid_json_and_duplicate_fields(self):
        for raw in (b"{", b"\xff", b'[{"id":"S01","id":"S02"}]', b"[NaN]", b"[Infinity]"):
            with self.subTest(raw=raw):
                self.input.write_bytes(raw)
                with self.assertRaises(recompute.ValidationError):
                    recompute.load_samples(self.input)

    def test_missing_input_is_validation_error(self):
        with self.assertRaises(recompute.ValidationError):
            recompute.load_samples(self.directory / "absent.json")

    def test_hash_is_of_original_bytes(self):
        # JSON meaning and strings are unchanged; byte-level formatting differs.
        self.blobs[HEAD, REPORT] = json.dumps(json.loads(self.raw), ensure_ascii=False).encode("utf-8")
        with self.assertRaises(recompute.ValidationError) as caught:
            self.evaluate()
        self.assertTrue(all(issue.field == "report_sha256" for issue in caught.exception.issues))

    def test_output_is_decoded_nested_string_substring(self):
        self.samples[0]["output"] = "前缀 " + self.samples[0]["output"]
        self.assertNotIn(self.samples[0]["output"].encode("utf-8"), self.raw)
        self.evaluate()
        self.assertEqual(recompute.string_values(["one", {"key": ["two", 3, None, False]}]), ("two", "one"))
        self.assertEqual(recompute.string_values("root string"), ("root string",))

    def test_no_cross_field_key_numeric_or_normalized_matching(self):
        for raw, output in (
            (b'{"a":"left ","b":"right"}', "left right"),
            (b'{"only a key":1}', "only a key"),
            (b'{"a":12345}', "12345"),
            (json.dumps({"a": "é"}, ensure_ascii=False).encode("utf-8"), "e\u0301"),
            (b'{"a":"exact text"}', "exact  text"),
        ):
            with self.subTest(raw=raw, output=output):
                self.replace_raw(raw)
                self.samples[0]["output"] = output
                with self.assertRaises(recompute.ValidationError) as caught:
                    self.evaluate()
                self.assertTrue(any(issue.sample == "S01" and issue.field == "output" for issue in caught.exception.issues))

    def test_bad_report_json_is_not_a_scored_sample(self):
        for raw in (b"not JSON", b'{"text":"a","text":"b"}', b'{"x":NaN}'):
            with self.subTest(raw=raw):
                self.replace_raw(raw)
                with self.assertRaises(recompute.ValidationError) as caught:
                    self.evaluate()
                self.assertTrue(all(issue.field == "report" for issue in caught.exception.issues))

    def test_unavailable_git_blob_is_validation_error(self):
        self.blobs.clear()
        with self.assertRaises(recompute.ValidationError) as caught:
            self.evaluate()
        self.assertTrue(all(issue.field == "report" for issue in caught.exception.issues))

    def test_explicit_commit_selects_and_deduplicates_its_own_blob(self):
        pinned_raw = json.dumps(json.loads(self.raw), ensure_ascii=False, indent=4).encode("utf-8")
        self.blobs[PINNED, REPORT] = pinned_raw
        for sample in self.samples[:2]:
            sample["report_commit"] = PINNED
            sample["report_sha256"] = hashlib.sha256(pinned_raw).hexdigest()
        result = self.evaluate()
        self.assertIn("已核验 2 份报告", result)
        self.assertEqual(sum(args[0] == "show" for _, args in self.calls), 2)
        self.assertEqual(sum(args[:2] == ("cat-file", "-t") for _, args in self.calls), 1)
        self.assertIn((self.repo, ("show", "--no-ext-diff", "--no-textconv", f"{PINNED}:{REPORT}")), self.calls)

    def test_pinned_hash_must_exist_and_name_a_commit(self):
        for object_type in (b"tree\n", b"blob\n", None):
            with self.subTest(object_type=object_type):
                self.samples[0]["report_commit"] = PINNED
                self.object_types.clear()
                if object_type is not None:
                    self.object_types[PINNED] = object_type
                with self.assertRaises(recompute.ValidationError) as caught:
                    self.evaluate()
                self.assertTrue(any(issue.field == "report_commit" for issue in caught.exception.issues))

    def test_pinned_reports_are_reproducible_after_head_advances(self):
        for sample in self.samples:
            sample["report_commit"] = HEAD
        before = self.evaluate()
        self.write_input()
        self.object_types[HEAD] = b"commit\n"

        def newer_head(repo, *args):
            if args == ("rev-parse", "--verify", "HEAD^{commit}"):
                return ("c" * 40 + "\n").encode("ascii")
            return self.fake_git(repo, *args)

        with patch.object(recompute, "git_bytes", side_effect=newer_head):
            after = recompute.recompute(self.input, self.repo)
        self.assertEqual(before, after)
        self.assertIn(f"报告版本：`{HEAD}`", after)

    def test_per_group_counts_unknown_denominators_and_disagreements(self):
        doc = ["数字错引"] * 3 + ["条件错配"] * 2 + ["正确引用"] * 4 + ["无法核定"] * 3
        para = ["数字错引", "条件错配"] + ["正确引用"] * 8 + ["无法核定"] * 2
        for sample, left, right in zip(self.samples, doc, para):
            sample["doc_label"], sample["para_label"] = left, right
        result = self.evaluate()
        self.assertIn("| 文档级链接 | 3 | 2 | 4 | 3 | 9 | 5/9（55.56%） |", result)
        self.assertIn("| 段后定位 | 1 | 1 | 8 | 2 | 10 | 2/10（20.00%） |", result)
        self.assertIn("文档级链接无法核定 ID：S10、S11、S12。", result)
        self.assertIn("段后定位无法核定 ID：S11、S12。", result)
        self.assertIn("两组分歧 ID：S02、S03、S04、S05、S10。", result)

    def test_no_verifiable_samples_has_no_division(self):
        for sample in self.samples:
            sample["doc_label"] = sample["para_label"] = "无法核定"
        result = self.evaluate()
        self.assertEqual(result.count("不可算（可核数为 0）"), 2)
        self.assertIn("两组分歧 ID：无。", result)
        self.assertNotIn("0/0", result)

    def test_one_group_can_have_zero_verifiable_samples(self):
        for sample in self.samples:
            sample["doc_label"] = "无法核定"
        result = self.evaluate()
        self.assertEqual(result.count("不可算（可核数为 0）"), 1)
        self.assertIn("| 段后定位 | 0 | 0 | 12 | 0 | 12 | 0/12（0.00%） |", result)

    def test_main_error_has_nonzero_exit_and_no_partial_statistics(self):
        del self.samples[0]["para_label"]
        self.write_input()
        stdout = io.StringIO()
        with redirect_stdout(stdout), patch.object(recompute, "git_bytes") as git:
            code = recompute.main([str(self.input), "--repo-root", str(self.repo)])
        self.assertEqual(code, 1)
        self.assertIn("| S01 | para_label |", stdout.getvalue())
        self.assertNotIn("| 展示方式 |", stdout.getvalue())
        git.assert_not_called()

    def test_main_success_and_default_paths_are_script_relative(self):
        stdout = io.StringIO()
        with redirect_stdout(stdout), patch.object(recompute, "recompute", return_value="synthetic result") as run:
            self.assertEqual(recompute.main([]), 0)
        run.assert_called_once_with(recompute.SCRIPT_DIR / "samples.json", recompute.SCRIPT_DIR)
        self.assertEqual(stdout.getvalue(), "synthetic result\n")

    def test_markdown_error_cells_are_escaped(self):
        self.assertEqual(recompute.markdown_cell("<x>|a\nb"), "&lt;x&gt;\\|a<br>b")

    def test_git_boundary_uses_argv_bytes_and_offline_environment(self):
        spec = f"{HEAD}:public/word-reports/合成 目录/report.json"
        completed = subprocess.CompletedProcess([], 0, stdout=self.raw, stderr=b"")
        with patch.object(recompute.subprocess, "run", return_value=completed) as run:
            result = recompute.git_bytes(self.repo, "show", "--no-ext-diff", "--no-textconv", spec)
        self.assertEqual(result, self.raw)
        args, kwargs = run.call_args
        self.assertEqual(args[0], ["git", "-C", str(self.repo), "show", "--no-ext-diff", "--no-textconv", spec])
        self.assertFalse(kwargs["shell"])
        self.assertEqual(kwargs["stdin"], subprocess.DEVNULL)
        self.assertEqual(kwargs["env"]["GIT_ALLOW_PROTOCOL"], "")
        self.assertEqual(kwargs["env"]["GIT_NO_LAZY_FETCH"], "1")
        self.assertEqual(kwargs["env"]["GIT_OPTIONAL_LOCKS"], "0")
        self.assertEqual(kwargs["env"]["GIT_NO_REPLACE_OBJECTS"], "1")

    def test_git_command_failures_are_actionable(self):
        for result in (
            subprocess.CompletedProcess([], 128, stdout=b"", stderr=b"missing object"),
            subprocess.CompletedProcess([], 128, stdout=b"", stderr=b""),
        ):
            with self.subTest(result=result):
                with patch.object(recompute.subprocess, "run", return_value=result):
                    with self.assertRaisesRegex(ValueError, "Git 读取失败"):
                        recompute.git_bytes(self.repo, "show", f"{HEAD}:{REPORT}")
        with patch.object(recompute.subprocess, "run", side_effect=FileNotFoundError("git")):
            with self.assertRaisesRegex(ValueError, "无法执行 Git"):
                recompute.git_bytes(self.repo, "rev-parse", "HEAD")

    def test_missing_or_malformed_head_is_validation_error(self):
        self.write_input()
        for head in (b"not-a-commit\n", b"\xff"):
            with self.subTest(head=head):
                def invalid_head(repo, *args):
                    if args == ("rev-parse", "--verify", "HEAD^{commit}"):
                        return head
                    return self.fake_git(repo, *args)
                with patch.object(recompute, "git_bytes", side_effect=invalid_head):
                    with self.assertRaises(recompute.ValidationError) as caught:
                        recompute.recompute(self.input, self.repo)
                self.assertEqual(caught.exception.issues[0].field, "HEAD")


if __name__ == "__main__":
    unittest.main()
