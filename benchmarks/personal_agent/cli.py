"""Command line entry point for the SAGE Personal Agent benchmark."""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path
from typing import Any

from .dataset import DatasetError, validate_bank
from .l3 import inspect_l3_environment
from .runs import DEFAULT_RUNS_ROOT, compare_summaries, list_runs, read_json
from .runner import run_l1, run_l2
from .scoring import JudgeConfig, JudgeError

DATASET_ROOT = Path(__file__).resolve().parent / "dataset"


def _print_json(value: Any) -> None:
    print(json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True))


def _cmd_dataset_validate(args: argparse.Namespace) -> int:
    report = validate_bank(args.dataset_root)
    if args.json:
        _print_json(report)
    else:
        print(f"dataset: {args.dataset_root}")
        print(f"ok: {report.get('ok')}; fingerprint: {report.get('fingerprint')}")
        for key in (
            "task_count",
            "development",
            "holdout_candidate",
            "extensions",
            "smoke_count",
            "sources",
            "fixtures",
            "domains",
            "task_types",
        ):
            print(f"{key}: {report.get(key)}")
        if report.get("errors"):
            print("errors:")
            for error in report["errors"]:
                print(f"  - {error}")
    return 0 if report.get("ok") else 1


def _judge_from_args(args: argparse.Namespace) -> JudgeConfig | None:
    if getattr(args, "no_judge", False):
        return None
    try:
        return JudgeConfig.from_env()
    except JudgeError as exc:
        print(f"judge configuration error: {exc}", file=sys.stderr)
        raise


def _cmd_l1_run(args: argparse.Namespace) -> int:
    try:
        judge = _judge_from_args(args)
    except JudgeError:
        return 2
    try:
        result = run_l1(
            dataset_root=args.dataset_root,
            suite=args.suite,
            split=args.split,
            ids=args.ids,
            run_id=args.run_id,
            runs_root=args.runs_root,
            resume=args.resume,
            retry_failed=args.retry_failed,
            retry_blocked=args.retry_blocked,
            timeout_s=args.timeout,
            judge_config=judge,
        )
    except (DatasetError, OSError, ValueError, RuntimeError) as exc:
        print(f"L1 run failed: {exc}", file=sys.stderr)
        return 2
    overall = result["summary"]["overall"]
    if args.json:
        _print_json({"runDir": result["runDir"], "report": result["report"], "overall": overall})
    else:
        print(f"L1 run: {result['runDir']}")
        print(
            f"tasks={overall.get('total')} delivered={overall.get('deliveredCount')} "
            f"usable={overall.get('usableCount')} statuses={overall.get('statusCounts')}"
        )
        print(f"report: {result['report']}")
        print("NOTE: L1 is fixture/replay protocol validation, NOT a capability score.")
    return 0


def _l2_common(args: argparse.Namespace) -> dict[str, Any]:
    return dict(
        dataset_root=args.dataset_root,
        suite=args.suite,
        split=args.split,
        ids=args.ids,
        run_id=args.run_id,
        runs_root=args.runs_root,
        data_dir=args.data_dir,
        budget_usd=args.budget_usd,
        max_calls=args.max_calls,
        per_call_ceiling_usd=args.per_call_ceiling_usd,
        timeout_s=args.timeout,
        deep_research_timeout_s=args.deep_research_timeout,
        concurrency=args.concurrency,
        resume=args.resume,
        retry_failed=args.retry_failed,
        retry_blocked=args.retry_blocked,
        dry_run=args.command == "dry-run",
        execute=args.command == "run",
    )


def _cmd_l2(args: argparse.Namespace) -> int:
    if args.command == "run" and not args.confirm_live:
        print(
            "refusing to send paid requests: run `l2 dry-run` first and pass --confirm-live with explicit --budget-usd/--max-calls",
            file=sys.stderr,
        )
        return 2
    try:
        judge = _judge_from_args(args)
    except JudgeError:
        return 2
    try:
        result = run_l2(**_l2_common(args), judge_config=judge)
    except (DatasetError, OSError, ValueError, RuntimeError) as exc:
        print(f"L2 {args.command} failed: {exc}", file=sys.stderr)
        return 2
    if args.json:
        _print_json(result)
    else:
        mode = "dry-run" if result.get("dryRun") else args.command
        print(f"L2 {mode}: ready={result.get('ready')} blocked={result.get('blocked')}")
        blockers = result.get("blockers") or result.get("preflight", {}).get("blockers") or []
        if blockers:
            print("blockers: " + ", ".join(blockers))
        preflight = result.get("preflight") or {}
        if preflight:
            for check in preflight.get("checks", []):
                print(f"  - {check.get('name')}: ok={check.get('ok')} ({check.get('detail')})")
        if "summary" in result:
            overall = result["summary"]["overall"]
            print(f"run: {result['runDir']}")
            print(f"tasks={overall.get('total')} delivered={overall.get('deliveredCount')} statuses={overall.get('statusCounts')}")
            print(f"report: {result['report']}")
        elif result.get("message"):
            print(result["message"])
    if args.command == "run" and not result.get("ready"):
        return 3
    return 0


def _resolve_run_dir(value: str, runs_root: Path) -> Path:
    direct = Path(value)
    if (direct / "summary.json").is_file():
        return direct.resolve()
    for layer in ("l1", "l2"):
        candidate = runs_root / layer / value
        if (candidate / "summary.json").is_file():
            return candidate.resolve()
    raise FileNotFoundError(f"run summary not found for: {value}")


def _cmd_compare(args: argparse.Namespace) -> int:
    try:
        dir_a = _resolve_run_dir(args.a, args.runs_root)
        dir_b = _resolve_run_dir(args.b, args.runs_root)
        diff = compare_summaries(read_json(dir_a / "summary.json"), read_json(dir_b / "summary.json"))
    except (FileNotFoundError, ValueError) as exc:
        print(f"compare failed: {exc}", file=sys.stderr)
        return 2
    if args.json:
        _print_json(diff)
    else:
        print(f"A={diff['a']}  B={diff['b']}")
        for key, pair in diff["overall"].items():
            print(f"  {key}: {pair['a']} -> {pair['b']}")
        changed = [t for t in diff["tasks"] if t["status"]["a"] != t["status"]["b"] or t["usable"]["a"] != t["usable"]["b"]]
        print(f"  tasks with changed status/usable: {len(changed)}/{len(diff['tasks'])}")
    return 0


def _cmd_runs_list(args: argparse.Namespace) -> int:
    runs = list_runs(args.runs_root, layer=args.layer)
    if args.json:
        _print_json(runs)
    else:
        for manifest in runs:
            print(
                f"{manifest.get('layer')} {manifest.get('runId')} suite={manifest.get('suite')} "
                f"tasks={manifest.get('selectionCount')} finished={manifest.get('finishedAt')} dir={manifest.get('_dir')}"
            )
    return 0


def _cmd_l3_status(args: argparse.Namespace) -> int:
    value = inspect_l3_environment()
    if args.json:
        _print_json(value)
    else:
        print("L3 status:", value["status"])
        print("node_modules present:", value["nodeModulesPresent"], "; playwright-core:", value["playwrightCoreInstalled"])
        for test in value["reusableTests"]:
            print(f"  - {test['path']}: exists={test['exists']} :: {test['covers']}")
        for gap in value["interactionCoverage"]:
            print(f"  gap: {gap['interaction']} -> {gap['status']}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(prog="python -m benchmarks.personal_agent")
    parser.add_argument("--dataset-root", type=Path, default=DATASET_ROOT)
    parser.add_argument("--runs-root", type=Path, default=DEFAULT_RUNS_ROOT)
    sub = parser.add_subparsers(dest="group", required=True)

    dataset = sub.add_parser("dataset", help="dataset integrity tools")
    dataset_sub = dataset.add_subparsers(dest="dataset_command", required=True)
    p = dataset_sub.add_parser("validate", help="validate checksums, references and counts")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=_cmd_dataset_validate)

    l1 = sub.add_parser("l1", help="L1 fixture/replay (protocol validation only)")
    l1_sub = l1.add_subparsers(dest="l1_command", required=True)
    p = l1_sub.add_parser("run", help="run L1 against an isolated real app instance")
    p.add_argument("--suite", default="smoke", choices=("smoke", "all", "short_skill", "long", "extensions"))
    p.add_argument("--split", default="development", choices=("development", "holdout_candidate", "extensions"))
    p.add_argument("--ids", nargs="*", default=None)
    p.add_argument("--run-id", default=None)
    p.add_argument("--timeout", type=float, default=120.0)
    p.add_argument("--resume", action="store_true")
    p.add_argument("--retry-failed", action="store_true")
    p.add_argument("--retry-blocked", action="store_true")
    p.add_argument("--no-judge", action="store_true")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=_cmd_l1_run)

    l2 = sub.add_parser("l2", help="L2 live model evaluation (requires audited credentials)")
    l2_sub = l2.add_subparsers(dest="command", required=True)
    for command in ("dry-run", "run"):
        p = l2_sub.add_parser(command, help="validate config/budget" + (" and run" if command == "run" else " only"))
        p.add_argument("--suite", default="smoke", choices=("smoke", "all", "short_skill", "long", "extensions"))
        p.add_argument("--split", default="development", choices=("development", "holdout_candidate", "extensions"))
        p.add_argument("--ids", nargs="*", default=None)
        p.add_argument("--run-id", default=None)
        p.add_argument("--data-dir", type=Path, default=None)
        p.add_argument("--budget-usd", type=float, default=5.0)
        p.add_argument("--max-calls", type=int, default=100)
        p.add_argument("--per-call-ceiling-usd", type=float, default=0.25)
        p.add_argument("--timeout", type=float, default=120.0)
        p.add_argument("--deep-research-timeout", type=float, default=900.0)
        p.add_argument("--concurrency", type=int, default=1)
        p.add_argument("--resume", action="store_true")
        p.add_argument("--retry-failed", action="store_true")
        p.add_argument("--retry-blocked", action="store_true")
        p.add_argument("--no-judge", action="store_true")
        p.add_argument("--confirm-live", action="store_true")
        p.add_argument("--json", action="store_true")
        p.set_defaults(func=_cmd_l2)

    compare = sub.add_parser("compare", help="compare two run summaries of the same layer and dataset")
    compare.add_argument("a")
    compare.add_argument("b")
    compare.add_argument("--json", action="store_true")
    compare.set_defaults(func=_cmd_compare)

    runs = sub.add_parser("runs", help="inspect local run directories")
    runs_sub = runs.add_subparsers(dest="runs_command", required=True)
    p = runs_sub.add_parser("list")
    p.add_argument("--layer", choices=("l1", "l2"), default=None)
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=_cmd_runs_list)

    l3 = sub.add_parser("l3", help="L3 browser reuse inventory (does not execute browser tests)")
    l3_sub = l3.add_subparsers(dest="l3_command", required=True)
    p = l3_sub.add_parser("status")
    p.add_argument("--json", action="store_true")
    p.set_defaults(func=_cmd_l3_status)

    return parser


def main(argv: list[str] | None = None) -> int:
    parser = build_parser()
    args = parser.parse_args(argv)
    try:
        return int(args.func(args))
    except KeyboardInterrupt:
        return 130


if __name__ == "__main__":
    raise SystemExit(main())
