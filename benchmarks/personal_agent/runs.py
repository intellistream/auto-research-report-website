"""Durable run directory layout, resume helpers and baseline comparison.

Each task result is written atomically under ``tasks/<task_id>.json`` and the
flat ``results.jsonl`` is derived from those files, so an interrupted run can
resume without duplicating or losing terminal outcomes.
"""

from __future__ import annotations

import json
import shutil
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterable

TERMINAL_TASK_STATES = {"completed", "failed", "timeout", "blocked", "unsupported"}


def now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def write_json(path: Path, value: Any) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True), encoding="utf-8")
    tmp.replace(path)


def read_json(path: Path) -> Any:
    return json.loads(path.read_text(encoding="utf-8"))


@dataclass
class RunStore:
    run_dir: Path

    @property
    def manifest_path(self) -> Path:
        return self.run_dir / "manifest.json"

    @property
    def tasks_dir(self) -> Path:
        return self.run_dir / "tasks"

    @property
    def raw_dir(self) -> Path:
        return self.run_dir / "raw"

    @property
    def results_path(self) -> Path:
        return self.run_dir / "results.jsonl"

    def exists(self) -> bool:
        return self.manifest_path.is_file()

    def load_manifest(self) -> dict[str, Any]:
        return read_json(self.manifest_path)

    def create(self, manifest: dict[str, Any]) -> "RunStore":
        if self.exists():
            raise FileExistsError(f"run already exists: {self.run_dir}")
        self.run_dir.mkdir(parents=True, exist_ok=False)
        self.tasks_dir.mkdir(parents=True, exist_ok=True)
        self.raw_dir.mkdir(parents=True, exist_ok=True)
        write_json(self.manifest_path, manifest)
        self.results_path.write_text("", encoding="utf-8")
        return self

    def open_for_resume(self, *, expected_layer: str | None = None, expected_fingerprint: str | None = None) -> dict[str, Any]:
        if not self.exists():
            raise FileNotFoundError(f"run does not exist: {self.run_dir}")
        manifest = self.load_manifest()
        if expected_layer is not None and manifest.get("layer") != expected_layer:
            raise ValueError(f"resume layer mismatch: {manifest.get('layer')} != {expected_layer}")
        if expected_fingerprint is not None and manifest.get("datasetFingerprint") != expected_fingerprint:
            raise ValueError("resume dataset fingerprint mismatch; refusing to mix frozen datasets")
        return manifest

    def task_path(self, task_id: str) -> Path:
        safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in task_id)
        return self.tasks_dir / f"{safe}.json"

    def save_task(self, record: dict[str, Any]) -> None:
        task_id = record["taskId"]
        write_json(self.task_path(task_id), record)
        self.rebuild_results()

    def load_task(self, task_id: str) -> dict[str, Any] | None:
        path = self.task_path(task_id)
        return read_json(path) if path.is_file() else None

    def load_tasks(self) -> list[dict[str, Any]]:
        if not self.tasks_dir.is_dir():
            return []
        records = [read_json(path) for path in sorted(self.tasks_dir.glob("*.json"))]
        records.sort(key=lambda item: item.get("order", 0))
        return records

    def rebuild_results(self) -> None:
        records = self.load_tasks()
        tmp = self.results_path.with_suffix(".jsonl.tmp")
        with tmp.open("w", encoding="utf-8") as handle:
            for record in records:
                handle.write(json.dumps(record, ensure_ascii=False, sort_keys=True) + "\n")
        tmp.replace(self.results_path)

    def save_summary(self, summary: dict[str, Any]) -> None:
        write_json(self.run_dir / "summary.json", summary)

    def save_report(self, markdown: str) -> None:
        (self.run_dir / "report.md").write_text(markdown, encoding="utf-8")

    def save_raw(self, task_id: str, name: str, content: str | bytes) -> str:
        safe = "".join(c if c.isalnum() or c in "-_." else "_" for c in task_id)
        directory = self.raw_dir / safe
        directory.mkdir(parents=True, exist_ok=True)
        target = directory / name
        if isinstance(content, bytes):
            target.write_bytes(content)
        else:
            target.write_text(content, encoding="utf-8")
        return str(target.relative_to(self.run_dir))

    def summary_path(self) -> Path:
        return self.run_dir / "summary.json"

    def report_path(self) -> Path:
        return self.run_dir / "report.md"


DEFAULT_RUNS_ROOT = Path(__file__).resolve().parent / "runs"


def create_run_dir(layer: str, run_id: str, runs_root: Path | None = None) -> RunStore:
    root = (runs_root or DEFAULT_RUNS_ROOT).resolve()
    store = RunStore(root / layer.lower() / run_id)
    return store


def list_runs(runs_root: Path | None = None, *, layer: str | None = None) -> list[dict[str, Any]]:
    root = (runs_root or DEFAULT_RUNS_ROOT).resolve()
    base = root / layer.lower() if layer else root
    if not base.exists():
        return []
    result = []
    for manifest in sorted(base.glob("*/manifest.json")):
        try:
            value = read_json(manifest)
        except (OSError, json.JSONDecodeError):
            continue
        value["_dir"] = str(manifest.parent)
        result.append(value)
    return result


def compare_summaries(a: dict[str, Any], b: dict[str, Any]) -> dict[str, Any]:
    if a.get("layer") != b.get("layer"):
        raise ValueError("cannot compare different layers (fixture vs live)")
    if a.get("datasetFingerprint") != b.get("datasetFingerprint"):
        raise ValueError("cannot compare runs from different dataset fingerprints")
    keys = ["deliveredRate", "usableRate", "completionRate", "judgeStatus", "qualityMean", "meanTotalMs", "meanFirstContentMs", "totalCostUsd"]
    overall_a, overall_b = a.get("overall", {}), b.get("overall", {})
    overall = {key: {"a": overall_a.get(key), "b": overall_b.get(key)} for key in keys}
    per_a = {row["taskId"]: row for row in a.get("perTask", [])}
    per_b = {row["taskId"]: row for row in b.get("perTask", [])}
    task_deltas = []
    for task_id in sorted(set(per_a) | set(per_b)):
        ra, rb = per_a.get(task_id, {}), per_b.get(task_id, {})
        task_deltas.append(
            {
                "taskId": task_id,
                "status": {"a": ra.get("status"), "b": rb.get("status")},
                "usable": {"a": ra.get("usable"), "b": rb.get("usable")},
                "qualityScore": {"a": ra.get("qualityScore"), "b": rb.get("qualityScore")},
                "totalMs": {"a": ra.get("totalMs"), "b": rb.get("totalMs")},
                "costUsd": {"a": ra.get("costUsd"), "b": rb.get("costUsd")},
            }
        )
    return {"a": a.get("runId"), "b": b.get("runId"), "overall": overall, "tasks": task_deltas}
