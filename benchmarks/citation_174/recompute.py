#!/usr/bin/env python3
"""Offline, label-only recomputation for website issue #174 (Python 3.10+)."""

from __future__ import annotations

import argparse
from collections import Counter
from dataclasses import dataclass
import hashlib
import html
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from typing import Any


LABELS = ("数字错引", "条件错配", "正确引用", "无法核定")
EXPECTED_IDS = tuple(f"S{i:02d}" for i in range(1, 13))
REQUIRED_FIELDS = (
    "id", "output", "report", "report_sha256", "source", "position",
    "excerpt", "number", "model", "workload", "comparison", "scope",
    "finding", "doc_label", "para_label",
)
PR_URL = re.compile(
    r"https://github\.com/[A-Za-z0-9][A-Za-z0-9_.-]*/"
    r"[A-Za-z0-9][A-Za-z0-9_.-]*/pull/[1-9][0-9]*"
)
SHA256 = re.compile(r"[0-9a-fA-F]{64}")
COMMIT = re.compile(r"[0-9a-fA-F]{40}")
SCRIPT_DIR = Path(__file__).resolve().parent


@dataclass(frozen=True)
class Issue:
    sample: str
    field: str
    message: str


class ValidationError(ValueError):
    def __init__(self, issues: list[Issue]):
        self.issues = issues
        super().__init__("; ".join(issue.message for issue in issues))


def unique_object(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    result = {}
    for key, value in pairs:
        if key in result:
            raise ValueError(f"JSON 对象含重复字段：{key}")
        result[key] = value
    return result


def reject_constant(value: str) -> None:
    raise ValueError(f"JSON 含非标准常量：{value}")


def parse_json(raw: bytes) -> Any:
    return json.loads(raw, object_pairs_hook=unique_object, parse_constant=reject_constant)


def load_samples(path: Path) -> list[dict[str, Any]]:
    try:
        data = parse_json(path.read_bytes())
    except (OSError, ValueError, RecursionError) as exc:
        raise ValidationError([Issue("输入", "samples.json", str(exc))]) from exc
    return validate_samples(data)


def valid_report_path(value: str) -> bool:
    parts = value.split("/")
    return (
        len(parts) >= 4
        and parts[:2] == ["public", "word-reports"]
        and parts[-1] == "report.json"
        and all(part not in ("", ".", "..") for part in parts)
        and not any(char in value for char in ("\\", ":"))
        and not any(ord(char) < 32 or ord(char) == 127 for char in value)
        and value == value.strip()
    )


def validate_samples(data: Any) -> list[dict[str, Any]]:
    if not isinstance(data, list):
        raise ValidationError([Issue("输入", "顶层", "必须是列表，按顺序恰好包含 S01 至 S12")])
    issues = []
    if len(data) != 12:
        issues.append(Issue("输入", "样本数", f"必须恰好 12 条，实际为 {len(data)} 条"))
    seen_ids: set[str] = set()
    seen_pairs: dict[tuple[str, str], str] = {}
    for index, sample in enumerate(data):
        row = f"第 {index + 1} 条"
        if not isinstance(sample, dict):
            issues.append(Issue(row, "样本", "必须是对象"))
            continue
        sample_id = sample.get("id")
        if isinstance(sample_id, str) and sample_id in EXPECTED_IDS:
            row = sample_id
        for field in REQUIRED_FIELDS:
            if field not in sample:
                issues.append(Issue(row, field, "缺少必填字段；两种展示的标签须分别填写"))
            elif not isinstance(sample[field], str) or not sample[field].strip():
                issues.append(Issue(row, field, "必须是非空字符串"))
        expected = EXPECTED_IDS[index] if index < 12 else "无额外样本"
        if sample_id != expected:
            issues.append(Issue(row, "id", f"此位置必须为 {expected}"))
        if isinstance(sample_id, str):
            if sample_id in seen_ids:
                issues.append(Issue(row, "id", "ID 重复"))
            seen_ids.add(sample_id)
        for field in ("doc_label", "para_label"):
            if isinstance(sample.get(field), str) and sample[field] not in LABELS:
                issues.append(Issue(row, field, "标签必须为：" + "、".join(LABELS)))
        for field, check, message in (
            ("report", valid_report_path, "须为 public/word-reports/.../report.json 相对路径，禁止路径穿越"),
            ("report_sha256", SHA256.fullmatch, "须为原始字节的 64 位十六进制 SHA-256"),
            ("source", PR_URL.fullmatch, "须为 https://github.com/owner/repo/pull/正整数，不带查询或片段"),
        ):
            if isinstance(sample.get(field), str) and not check(sample[field]):
                issues.append(Issue(row, field, message))
        if "report_commit" in sample and (
            not isinstance(sample["report_commit"], str)
            or COMMIT.fullmatch(sample["report_commit"]) is None
        ):
            issues.append(Issue(row, "report_commit", "提供时须为完整的 40 位十六进制提交哈希"))
        if all(isinstance(sample.get(field), str) for field in ("output", "source")):
            pair = (sample["output"], sample["source"])
            if pair in seen_pairs:
                issues.append(Issue(row, "output/source", f"与 {seen_pairs[pair]} 的摘句及 PR 重复"))
            else:
                seen_pairs[pair] = row
    if issues:
        raise ValidationError(issues)
    return data


def git_bytes(repo: Path, *args: str) -> bytes:
    """No shell, text conversion, network command, or working-tree report reads."""
    try:
        result = subprocess.run(
            ["git", "-C", str(repo), *args], stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, shell=False, check=False,
            env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": "", "GIT_OPTIONAL_LOCKS": "0", "GIT_TERMINAL_PROMPT": "0", "GIT_NO_REPLACE_OBJECTS": "1"},
        )
    except OSError as exc:
        raise ValueError(f"无法执行 Git：{exc}") from exc
    if result.returncode:
        detail = result.stderr.decode("utf-8", errors="replace").strip()
        raise ValueError(f"Git 读取失败：{detail or result.returncode}")
    return result.stdout


def string_values(data: Any) -> tuple[str, ...]:
    """Only JSON string values; never keys, numbers, or concatenated fields."""
    found = []
    pending = [data]
    while pending:
        value = pending.pop()
        if isinstance(value, str):
            found.append(value)
        elif isinstance(value, dict):
            pending.extend(value.values())
        elif isinstance(value, list):
            pending.extend(value)
    return tuple(found)


def verify_reports(samples: list[dict[str, Any]], repo: Path, head: str) -> int:
    cache: dict[tuple[str, str], tuple[str, tuple[str, ...]] | str] = {}
    issues = []
    checked_refs: dict[str, str | None] = {head: None}
    for sample in samples:
        ref = sample.get("report_commit", head)
        if ref not in checked_refs:
            try:
                if git_bytes(repo, "cat-file", "-t", ref).strip() != b"commit":
                    raise ValueError("report_commit 未指向提交对象")
                checked_refs[ref] = None
            except ValueError as exc:
                checked_refs[ref] = str(exc)
        if checked_refs[ref] is not None:
            issues.append(Issue(sample["id"], "report_commit", checked_refs[ref]))
            continue
        key = (ref, sample["report"])
        if key not in cache:
            try:
                # ref is either the captured HEAD hash or a validated 40-hex hash.
                # The entire revision:path is one argv element, never shell text.
                raw = git_bytes(repo, "show", "--no-ext-diff", "--no-textconv", f"{ref}:{key[1]}")
                cache[key] = (hashlib.sha256(raw).hexdigest(), string_values(parse_json(raw)))
            except (ValueError, RecursionError) as exc:
                cache[key] = str(exc)
        artifact = cache[key]
        if isinstance(artifact, str):
            issues.append(Issue(sample["id"], "report", artifact))
            continue
        actual_sha, strings = artifact
        if actual_sha != sample["report_sha256"].lower():
            issues.append(Issue(sample["id"], "report_sha256", f"哈希不符：Git 原始字节 SHA-256 为 {actual_sha}"))
        if not any(sample["output"] in value for value in strings):
            issues.append(Issue(sample["id"], "output", "摘句不是解析后任一 JSON 字符串值的逐字子串"))
    if issues:
        raise ValidationError(issues)
    return len(cache)


def render_results(samples: list[dict[str, Any]], head: str, report_count: int) -> str:
    versions = dict.fromkeys(sample.get("report_commit", head) for sample in samples)
    version_text = "、".join(f"`{version}`" for version in versions)
    lines = [
        f"样本：{len(samples)} 条；报告版本：{version_text}。",
        f"已核验 {report_count} 份报告（按版本和路径去重）的原始字节哈希及摘句。仅按填写标签计数。",
        "",
        "| 展示方式 | 数字错引 | 条件错配 | 正确引用 | 无法核定 | 可核数 | 可核中错误率 |",
        "| --- | ---: | ---: | ---: | ---: | ---: | --- |",
    ]
    groups = (("文档级链接", "doc_label"), ("段后定位", "para_label"))
    for title, field in groups:
        counts = Counter(sample[field] for sample in samples)
        known = sum(counts[label] for label in LABELS[:3])
        errors = counts["数字错引"] + counts["条件错配"]
        rate = f"{errors}/{known}（{errors / known:.2%}）" if known else "不可算（可核数为 0）"
        cells = [title, *(str(counts[label]) for label in LABELS), str(known), rate]
        lines.append("| " + " | ".join(cells) + " |")
    lines.append("")
    for title, field in groups:
        ids = [sample["id"] for sample in samples if sample[field] == "无法核定"]
        lines.append(f"{title}无法核定 ID：" + ("、".join(ids) or "无") + "。")
    disagreements = [sample["id"] for sample in samples if sample["doc_label"] != sample["para_label"]]
    lines.append("两组分歧 ID：" + ("、".join(disagreements) or "无") + "。")
    lines.extend(["", "可核数＝数字错引＋条件错配＋正确引用；错误率＝（数字错引＋条件错配）/可核数。"])
    return "\n".join(lines)


def recompute(samples_path: Path, repo_dir: Path) -> str:
    samples = load_samples(samples_path)
    try:
        repo = Path(git_bytes(repo_dir, "rev-parse", "--show-toplevel").decode("utf-8").strip())
        head = git_bytes(repo, "rev-parse", "--verify", "HEAD^{commit}").decode("ascii").strip()
        if COMMIT.fullmatch(head) is None:
            raise ValueError("HEAD 未解析为 40 位提交哈希")
    except (ValueError, UnicodeError) as exc:
        raise ValidationError([Issue("仓库", "HEAD", str(exc))]) from exc
    report_count = verify_reports(samples, repo, head)
    return render_results(samples, head, report_count)


def markdown_cell(value: str) -> str:
    return html.escape(value, quote=False).replace("\\", "\\\\").replace("|", "\\|").replace("\r\n", "<br>").replace("\r", "<br>").replace("\n", "<br>")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("samples", nargs="?", type=Path, default=SCRIPT_DIR / "samples.json", help="样本 JSON；默认读取脚本同目录 samples.json")
    parser.add_argument("--repo-root", type=Path, default=SCRIPT_DIR, help="报告所在 Git 仓库内目录；默认从脚本目录定位仓库")
    args = parser.parse_args(argv)
    try:
        output = recompute(args.samples, args.repo_root)
    except ValidationError as exc:
        print("输入或报告校验失败；未生成评估统计。\n")
        print("| 样本 | 字段 | 问题 |\n| --- | --- | --- |")
        for issue in exc.issues:
            print("| " + " | ".join(markdown_cell(value) for value in (issue.sample, issue.field, issue.message)) + " |")
        return 1
    print(output)
    return 0


if __name__ == "__main__":
    sys.exit(main())
