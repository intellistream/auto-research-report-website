"""Task bank loading, integrity checks and split isolation.

The benchmark dataset is checked in as data.  Nothing in this module calls a
model or starts the workbench; it only makes the frozen task bank auditable
before any run.
"""

from __future__ import annotations

import hashlib
import json
from collections import Counter
from pathlib import Path
from typing import Any, Iterable

DOMAINS = ("decode", "kv", "runtime", "kernel", "moe", "dist", "quant", "bench")
TASK_TYPES = (
    "concept",
    "grounded_search",
    "paper_reading",
    "problem_definition",
    "method_design",
    "review_diagnosis",
    "research_session",
    "deep_research",
)
SKILL_TYPES = ("paper_reading", "problem_definition", "method_design", "review_diagnosis")
TURN_MODES = ("chat", "paper_reading", "problem_definition", "method_design", "review_diagnosis", "deep_research")
BUDGET_CLASSES = ("short", "skill", "long")


class DatasetError(ValueError):
    """The frozen task bank is incomplete, inconsistent or tampered with."""


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def read_jsonl(path: Path) -> list[dict[str, Any]]:
    rows: list[dict[str, Any]] = []
    with path.open("r", encoding="utf-8") as handle:
        for line_no, line in enumerate(handle, start=1):
            line = line.strip()
            if not line:
                continue
            try:
                value = json.loads(line)
            except json.JSONDecodeError as exc:
                raise DatasetError(f"{path.name}:{line_no}: invalid JSON: {exc}") from exc
            if not isinstance(value, dict):
                raise DatasetError(f"{path.name}:{line_no}: JSONL row must be an object")
            rows.append(value)
    return rows


def load_sha256sums(root: Path) -> dict[str, str]:
    path = root / "SHA256SUMS"
    if not path.is_file():
        raise DatasetError("dataset SHA256SUMS is missing")
    result: dict[str, str] = {}
    for line_no, line in enumerate(path.read_text(encoding="utf-8").splitlines(), start=1):
        s = line.strip()
        if not s:
            continue
        parts = s.split(None, 1)
        if len(parts) != 2 or len(parts[0]) != 64:
            raise DatasetError(f"SHA256SUMS:{line_no}: malformed line")
        digest, relative = parts[0].lower(), parts[1].strip()
        if relative.startswith("*"):
            relative = relative[1:]
        target = (root / relative).resolve()
        if target != root.resolve() and root.resolve() not in target.parents:
            raise DatasetError(f"SHA256SUMS:{line_no}: path escapes dataset root")
        if relative in result:
            raise DatasetError(f"SHA256SUMS:{line_no}: duplicate path {relative}")
        result[relative] = digest
    return result


def verify_checksums(root: Path) -> dict[str, Any]:
    """Return a detailed verification record; raise on any mismatch."""
    expected = load_sha256sums(root)
    errors: list[str] = []
    checked: list[dict[str, Any]] = []
    for relative, digest in expected.items():
        path = root / relative
        if not path.is_file():
            errors.append(f"missing: {relative}")
            continue
        actual = sha256_file(path)
        if actual != digest:
            errors.append(f"sha256 mismatch: {relative}")
        checked.append({"path": relative, "sha256": actual, "ok": actual == digest})
    if errors:
        raise DatasetError("; ".join(errors))
    return {"ok": True, "files": len(checked), "entries": checked}


def load_tasks(root: Path, split: str = "development") -> list[dict[str, Any]]:
    filename = {
        "development": "development.jsonl",
        "holdout_candidate": "holdout_candidate.jsonl",
        "extensions": "extensions.jsonl",
    }.get(split)
    if filename is None:
        raise DatasetError(f"unknown split: {split}")
    path = root / "tasks" / filename
    if not path.is_file():
        raise DatasetError(f"missing task file: {path}")
    rows = read_jsonl(path)
    if split != "extensions":
        for row in rows:
            row.setdefault("split", split)
    return rows


def load_rubrics(root: Path) -> dict[str, dict[str, Any]]:
    rubrics: dict[str, dict[str, Any]] = {}
    for filename in ("rubrics.jsonl", "extensions.jsonl"):
        path = root / "judges" / filename
        if not path.is_file():
            raise DatasetError(f"missing judge file: {path}")
        for row in read_jsonl(path):
            task_id = row.get("task_id")
            if not isinstance(task_id, str) or not task_id:
                raise DatasetError(f"{filename}: rubric missing task_id")
            if task_id in rubrics:
                raise DatasetError(f"{filename}: duplicate rubric {task_id}")
            rubrics[task_id] = row
    return rubrics


def load_smoke_ids(root: Path) -> list[str]:
    path = root / "smoke_ids.json"
    if not path.is_file():
        raise DatasetError("smoke_ids.json is missing")
    value = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        raise DatasetError("smoke_ids.json must be a list of task ids")
    return value


def load_source_manifest(root: Path) -> dict[str, dict[str, Any]]:
    path = root / "source_manifest.json"
    if not path.is_file():
        raise DatasetError("source_manifest.json is missing")
    rows = json.loads(path.read_text(encoding="utf-8"))
    if not isinstance(rows, list):
        raise DatasetError("source_manifest.json must be a list")
    manifest: dict[str, dict[str, Any]] = {}
    for row in rows:
        source_id = row.get("id")
        if not isinstance(source_id, str) or not source_id:
            raise DatasetError("source manifest entry missing id")
        if source_id in manifest:
            raise DatasetError(f"duplicate source id: {source_id}")
        manifest[source_id] = row
    return manifest


def dataset_fingerprint(root: Path) -> str:
    """Stable digest of the frozen task bank identity."""
    sums = root / "SHA256SUMS"
    if not sums.is_file():
        raise DatasetError("dataset SHA256SUMS is missing")
    return hashlib.sha256(sums.read_bytes()).hexdigest()


def validate_bank(root: Path) -> dict[str, Any]:
    """Validate schema, counts, references and fixture paths.

    Returns a JSON-serialisable report with ``ok`` and ``errors`` instead of
    raising, so the CLI can print a useful preflight record.
    """
    errors: list[str] = []
    report: dict[str, Any] = {"root": str(root.resolve()), "errors": errors}
    try:
        checksum = verify_checksums(root)
        report["checksum_files"] = checksum["files"]
        report["fingerprint"] = dataset_fingerprint(root)
    except DatasetError as exc:
        errors.append(str(exc))

    try:
        dev = load_tasks(root, "development")
        holdout = load_tasks(root, "holdout_candidate")
        extensions = load_tasks(root, "extensions")
        rubrics = load_rubrics(root)
        manifest = load_source_manifest(root)
        smoke_ids = load_smoke_ids(root)
    except DatasetError as exc:
        errors.append(str(exc))
        report["ok"] = False
        return report

    task_ids = [row.get("task_id") for row in dev + holdout + extensions]
    if any(not isinstance(task_id, str) or not task_id for task_id in task_ids):
        errors.append("every task must have a non-empty string task_id")
    duplicates = sorted(tid for tid, count in Counter(task_ids).items() if count > 1)
    if duplicates:
        errors.append(f"duplicate task ids: {duplicates}")

    core = dev + holdout
    if len(core) != 96:
        errors.append(f"expected 96 core tasks, got {len(core)}")
    if len(dev) != 80:
        errors.append(f"expected 80 development tasks, got {len(dev)}")
    if len(holdout) != 16:
        errors.append(f"expected 16 holdout_candidate tasks, got {len(holdout)}")
    if len(extensions) != 8:
        errors.append(f"expected 8 extension tasks, got {len(extensions)}")

    domain_counts = Counter(row.get("domain") for row in core)
    if dict(domain_counts) != {domain: 12 for domain in DOMAINS}:
        errors.append(f"unexpected domain counts: {dict(domain_counts)}")
    type_counts = Counter(row.get("task_type") for row in core)
    expected_types = {
        "concept": 32,
        "grounded_search": 16,
        "paper_reading": 8,
        "problem_definition": 8,
        "method_design": 8,
        "review_diagnosis": 8,
        "research_session": 8,
        "deep_research": 8,
    }
    if dict(type_counts) != expected_types:
        errors.append(f"unexpected task_type counts: {dict(type_counts)}")
    split_overlap = {row["task_id"] for row in dev} & {row["task_id"] for row in holdout}
    if split_overlap:
        errors.append(f"development/holdout overlap: {sorted(split_overlap)}")

    referenced_sources: set[str] = set()
    fixture_paths: set[str] = set()
    for row in dev + holdout + extensions:
        task_id = row.get("task_id", "<missing>")
        is_extension = row.get("split") == "extensions" or task_id.startswith("ext-")
        if not is_extension and row.get("task_type") not in TASK_TYPES:
            errors.append(f"{task_id}: unknown task_type {row.get('task_type')!r}")
        if not is_extension and row.get("domain") not in DOMAINS:
            errors.append(f"{task_id}: unknown domain {row.get('domain')!r}")
        if "budget_class" in row and row["budget_class"] not in BUDGET_CLASSES:
            errors.append(f"{task_id}: unknown budget_class {row['budget_class']!r}")
        turns = row.get("turns")
        if not isinstance(turns, list) or not turns:
            errors.append(f"{task_id}: turns must be a non-empty list")
            continue
        for position, turn in enumerate(turns, start=1):
            if turn.get("index") != position:
                errors.append(f"{task_id}: turn index must be sequential at position {position}")
            if not isinstance(turn.get("text"), str) or not turn["text"].strip():
                errors.append(f"{task_id}#{position}: empty turn text")
            mode = turn.get("mode")
            if not isinstance(mode, str) or not mode:
                errors.append(f"{task_id}#{position}: missing turn mode")
            elif not is_extension and mode not in TURN_MODES:
                errors.append(f"{task_id}#{position}: unknown mode {mode!r}")
            for key in ("attach_source_ids", "select_source_ids"):
                for source_id in turn.get(key, []) or []:
                    referenced_sources.add(source_id)
                    if source_id not in manifest:
                        errors.append(f"{task_id}#{position}: unknown source id {source_id}")
            for key in ("attach_fixture_paths", "select_fixture_paths"):
                for relative in turn.get(key, []) or []:
                    fixture_paths.add(relative)
                    target = (root / relative).resolve()
                    fixture_root = (root / "fixtures").resolve()
                    if fixture_root not in target.parents and target != fixture_root:
                        errors.append(f"{task_id}#{position}: fixture path escapes fixtures/: {relative}")
                    elif not target.is_file():
                        errors.append(f"{task_id}#{position}: missing fixture file {relative}")
        rubric = rubrics.get(task_id)
        if rubric is None:
            errors.append(f"{task_id}: missing rubric")
            continue
        criteria = rubric.get("criteria")
        if not isinstance(criteria, list) or not criteria:
            errors.append(f"{task_id}: rubric criteria must be a non-empty list")
        else:
            criterion_ids = [c.get("id") for c in criteria]
            if len(criterion_ids) != len(set(criterion_ids)):
                errors.append(f"{task_id}: duplicate criterion ids")
            for criterion in criteria:
                if not isinstance(criterion.get("weight"), (int, float)) or criterion["weight"] <= 0:
                    errors.append(f"{task_id}: invalid criterion weight")
                if not isinstance(criterion.get("description"), str) or not criterion["description"].strip():
                    errors.append(f"{task_id}: empty criterion description")
        if not isinstance(rubric.get("critical_failure"), str) or not rubric["critical_failure"].strip():
            errors.append(f"{task_id}: missing critical_failure")
        for source_id in rubric.get("reference_source_ids", []) or []:
            if source_id not in manifest:
                errors.append(f"{task_id}: rubric references unknown source {source_id}")
        for required in rubric.get("required_materials", []) or []:
            if required not in manifest:
                errors.append(f"{task_id}: required_material unknown source {required}")
        for required in rubric.get("required_fixture_paths", []) or []:
            if not (root / required).is_file():
                errors.append(f"{task_id}: required_fixture_path missing {required}")
        checkpoints = rubric.get("turn_checkpoints")
        if checkpoints is not None:
            turn_indexes = {turn.get("index") for turn in turns}
            for checkpoint in checkpoints:
                if checkpoint.get("turn") not in turn_indexes:
                    errors.append(f"{task_id}: turn checkpoint references missing turn")

    missing_sources = sorted(referenced_sources - set(manifest))
    if missing_sources:
        errors.append(f"unknown attached/selected source ids: {missing_sources}")
    if len(manifest) != 58:
        errors.append(f"expected 58 source manifest entries, got {len(manifest)}")
    if len(fixture_paths) != 14:
        errors.append(f"expected 14 fixture files referenced, got {len(fixture_paths)}")

    smoke_set = set(smoke_ids)
    if len(smoke_ids) != 18 or len(smoke_set) != 18:
        errors.append(f"smoke_ids must contain 18 unique ids, got {len(smoke_ids)}")
    known_core = {row.get("task_id") for row in core}
    for task_id in smoke_ids:
        if task_id not in known_core:
            errors.append(f"smoke id not in core split: {task_id}")
        if task_id in {row.get("task_id") for row in holdout}:
            errors.append(f"smoke id must not be holdout: {task_id}")
    if any(row.get("task_id") in smoke_set for row in holdout):
        errors.append("holdout task marked as smoke candidate")

    report.update(
        ok=not errors,
        task_count=len(core),
        development=len(dev),
        holdout_candidate=len(holdout),
        extensions=len(extensions),
        smoke_count=len(smoke_ids),
        sources=len(manifest),
        fixtures=len(fixture_paths),
        domains=dict(domain_counts),
        task_types=dict(type_counts),
    )
    return report


def select_tasks(
    root: Path,
    *,
    suite: str = "smoke",
    split: str = "development",
    ids: Iterable[str] | None = None,
    allow_holdout: bool = False,
) -> list[dict[str, Any]]:
    """Select tasks for a run, with an explicit holdout guard."""
    if suite == "extensions":
        tasks = load_tasks(root, "extensions")
        rubrics = load_rubrics(root)
        for task in tasks:
            task.setdefault("split", "extensions")
        return filter_ids(tasks, ids)
    if split == "holdout_candidate" and not allow_holdout:
        raise DatasetError("holdout_candidate is locked; pass --allow-holdout to run it explicitly")
    tasks = load_tasks(root, split)
    if suite == "smoke":
        wanted = load_smoke_ids(root)
        index = {task["task_id"]: task for task in tasks}
        missing = [task_id for task_id in wanted if task_id not in index]
        if missing:
            raise DatasetError(f"smoke ids missing from {split}: {missing}")
        tasks = [index[task_id] for task_id in wanted]
    elif suite == "all":
        pass
    elif suite in {"core", "development"}:
        pass
    elif suite == "short_skill":
        tasks = [t for t in tasks if t.get("budget_class") in {"short", "skill"}]
    elif suite == "long":
        tasks = [t for t in tasks if t.get("budget_class") == "long"]
    else:
        raise DatasetError(f"unknown suite: {suite}")
    return filter_ids(tasks, ids)


def filter_ids(tasks: list[dict[str, Any]], ids: Iterable[str] | None) -> list[dict[str, Any]]:
    if not ids:
        return tasks
    wanted = list(ids)
    index = {task["task_id"]: task for task in tasks}
    missing = [task_id for task_id in wanted if task_id not in index]
    if missing:
        raise DatasetError(f"requested task ids not in selection: {missing}")
    return [index[task_id] for task_id in wanted]
