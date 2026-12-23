"""Version fingerprints and live preflight checks (no secrets persisted)."""

from __future__ import annotations

import os
import platform
import subprocess
import sys
from pathlib import Path
from typing import Any

from .dataset import dataset_fingerprint

REPO_ROOT = Path(__file__).resolve().parents[2]
SERVER_SRC = REPO_ROOT / "server" / "src"
PRODUCTION_HOSTS = {"workbench.sage.org.ai"}
PR_SNAPSHOT = {
    "pr397": {"title": "feat/388-answer-policy", "state": "OPEN", "head": "a0849fcf", "base": "main", "merged": False},
    "pr399": {"title": "fix/389-retrieval-timeouts", "state": "OPEN", "head": "2f011c32", "base": "pr397", "merged": False},
    "pr405": {"title": "fix/agent-file-continuity", "state": "OPEN", "head": "6c1af37e", "base": "pr399", "merged": False},
}


def git_info(repo_root: Path = REPO_ROOT) -> dict[str, Any]:
    def run(*args: str, timeout: float = 10.0) -> tuple[str | None, str | None]:
        try:
            result = subprocess.run(
                ["git", *args],
                cwd=repo_root,
                capture_output=True,
                text=True,
                timeout=timeout,
                check=False,
            )
        except (OSError, subprocess.SubprocessError) as exc:
            return None, type(exc).__name__
        if result.returncode != 0:
            return None, f"exit_{result.returncode}"
        return result.stdout.strip(), None

    head, _ = run("rev-parse", "HEAD")
    branch, _ = run("branch", "--show-current")
    server_tree, _ = run("rev-parse", "HEAD:server") if head else (None, None)
    # `git status` can be slow on network/9p filesystems; never silently report
    # a failed or timed-out probe as clean (None = unknown, not False).
    tracked_dirty, status_error = run("status", "--porcelain", "--untracked-files=no", timeout=5.0)
    return {
        "branch": branch or None,
        "head": head or None,
        "serverTreeSha": server_tree or None,
        "trackedDirty": None if tracked_dirty is None else bool(tracked_dirty),
        "trackedDirtyDigest": None if tracked_dirty is None else _digest(tracked_dirty),
        "trackedDirtyError": status_error,
    }


def _digest(text: str) -> str:
    import hashlib

    return hashlib.sha256(text.encode("utf-8")).hexdigest()[:16]


def runtime_fingerprint(dataset_root: Path | None = None) -> dict[str, Any]:
    info: dict[str, Any] = {
        "git": git_info(),
        "python": sys.version.split()[0],
        "platform": platform.platform(),
        "machine": platform.machine(),
        "prSnapshotAtInvestigation": PR_SNAPSHOT,
        "v0ReferenceCommit": "bfdd78a81310ebeb55ec5c46035ca13fc71ae9a0",
        "deployedReferenceCommit": "8d1d68cb0a0d931c522d43c9464cd102b809202e",
    }
    if dataset_root is not None:
        info["datasetFingerprint"] = dataset_fingerprint(dataset_root)
    return info


def _env_presence(env: dict[str, str]) -> dict[str, bool]:
    names = (
        "OPENCODE_GO_API_KEY",
        "WORKBENCH_ANSWER_LLM_API_KEY",
        "WORKBENCH_ANSWER_LLM_BASE_URL",
        "WORKBENCH_ANSWER_LLM_MODEL",
        "WORKBENCH_GENNOVA_9470_MODE",
        "WORKBENCH_ENGINE_ORIGIN",
        "WORKBENCH_ENGINE_TOKEN",
        "PA_BENCH_JUDGE_API_KEY",
        "PA_BENCH_JUDGE_BASE_URL",
        "PA_BENCH_JUDGE_MODEL",
    )
    return {name: bool(env.get(name, "").strip()) for name in names}


def _posix_ancestors_safe(path: Path) -> tuple[bool, str]:
    """Mirror the product database guard's ancestor permission check.

    The real guard runs when the server opens SQLite (including ``/mnt/d`` on
    WSL is world-writable and is rejected); checking here turns that into an
    actionable preflight blocker instead of a startup crash after preparation.
    """
    import stat

    current = path
    while not current.exists() and current.parent != current:
        current = current.parent
    for index in range(1, len(current.parts) + 1):
        candidate = Path(*current.parts[:index])
        if candidate.is_symlink():
            return False, f"symlink_ancestor:{candidate}"
        try:
            mode = candidate.stat().st_mode
        except OSError as exc:
            return False, f"stat_failed:{type(exc).__name__}:{candidate}"
        if not stat.S_ISDIR(mode):
            return False, f"not_a_directory:{candidate}"
        if mode & 0o022 and not (mode & stat.S_ISVTX and candidate.stat().st_uid == 0):
            return False, f"writable_ancestor:{candidate}"
    return True, "ok"


def _zdr_policy_check(env: dict[str, str], config: Any | None) -> tuple[bool, str]:
    from research_workbench.agent_runtime.answer_llm import ZDR_BASE_URLS, ZDR_MODELS

    if config is None:
        return False, "answer_llm_config_unavailable"
    answer = getattr(config, "answer_llm", None)
    if answer is None:
        return False, "answer_llm_config_unavailable"
    if not getattr(answer, "configured", False):
        return False, "missing_answer_llm_credentials"
    if getattr(answer, "strict_zdr", True) and (
        answer.base_url not in ZDR_BASE_URLS or answer.model not in ZDR_MODELS
    ):
        return False, "configured_answer_model_not_in_reviewed_zdr_set"
    return True, "ok"


def preflight_l2(
    *,
    data_dir: Path | None,
    dataset_root: Path,
    budget_usd: float | None = None,
    max_calls: int | None = None,
    selected_tasks: list[dict[str, Any]] | None = None,
) -> dict[str, Any]:
    """Assess whether a real local V0 run can start.

    Never sends a paid request and never persists credential values.  The check
    constructs the same ``WorkbenchConfig.from_env`` used by production code so
    policy errors are caught before the server starts.
    """
    from .dataset import validate_bank  # local import avoids cycles

    env = dict(os.environ)
    checks: list[dict[str, Any]] = []
    blockers: list[str] = []
    config = None
    config_error = None
    try:
        # Make imports possible when the benchmark is run from a checkout.
        if str(SERVER_SRC) not in sys.path:
            sys.path.insert(0, str(SERVER_SRC))
        from research_workbench.config import WorkbenchConfig

        env_for_config = dict(env)
        env_for_config.setdefault("WORKBENCH_ORIGIN", "http://127.0.0.1:8765")
        env_for_config.setdefault("WORKBENCH_ALLOW_LOOPBACK_HTTP", "1")
        env_for_config.setdefault("WORKBENCH_DATA_DIR", str((data_dir or (REPO_ROOT / ".preflight-data")).resolve()))
        env_for_config.setdefault("WORKBENCH_MINIMUM_FREE_BYTES", "0")
        config = WorkbenchConfig.from_env(env_for_config)
    except Exception as exc:  # policy/config errors are reported without values
        config_error = f"{type(exc).__name__}: {getattr(exc, 'code', '') or 'invalid_configuration'}"

    present = _env_presence(env)
    checks.append({"name": "env_presence", "ok": True, "detail": present})

    if config_error:
        blockers.append(f"workbench_config_invalid:{config_error}")
        checks.append({"name": "workbench_config", "ok": False, "detail": config_error})
        zdr_ok, zdr_detail = False, "workbench_config_invalid"
    else:
        zdr_ok, zdr_detail = _zdr_policy_check(env, config)
        checks.append({"name": "answer_llm_policy", "ok": zdr_ok, "detail": zdr_detail})
        if not zdr_ok:
            blockers.append(zdr_detail)

    runtime_config: dict[str, Any] = {}
    if config is not None:
        answer = getattr(config, "answer_llm", None)
        agent = getattr(config, "agent", None)
        runtime_config = {
            "origin": getattr(config, "origin", None),
            "answerModel": getattr(answer, "model", None),
            "answerBaseUrl": getattr(answer, "base_url", None),
            "reasoningEffort": getattr(answer, "reasoning_effort", None),
            "strictZdr": getattr(answer, "strict_zdr", None),
            "agentEnabled": getattr(agent, "enabled", None),
        }
    engine_configured = bool(config is not None and getattr(config, "engine", None) is not None)
    checks.append({"name": "deep_research_engine", "ok": engine_configured, "detail": "configured" if engine_configured else "engine_unconfigured_deep_research_tasks_will_block"})
    if not engine_configured:
        # Not a global blocker: only deep_research/deep-research turns need it,
        # and those tasks must be recorded as blocked rather than skipped.
        pass

    judge_configured = all(present[name] for name in ("PA_BENCH_JUDGE_API_KEY", "PA_BENCH_JUDGE_BASE_URL", "PA_BENCH_JUDGE_MODEL"))
    checks.append({"name": "judge", "ok": judge_configured, "detail": "configured" if judge_configured else "judge_not_configured_quality_not_run"})

    isolated = bool(data_dir is not None and data_dir.is_absolute())
    if not isolated:
        blockers.append("missing_or_relative_l2_data_dir")
    checks.append({"name": "isolated_data_dir", "ok": isolated, "detail": str(data_dir) if data_dir else "missing"})
    if isolated and os.name == "posix":
        safe, detail = _posix_ancestors_safe(data_dir)
        checks.append({"name": "data_dir_permissions", "ok": safe, "detail": detail})
        if not safe:
            blockers.append("unsafe_data_dir_ancestor")

    origin = getattr(config, "origin", "") if config is not None else ""
    host = ""
    try:
        from urllib.parse import urlsplit

        host = (urlsplit(origin).hostname or "").lower()
    except ValueError:
        pass
    production_guard = host not in PRODUCTION_HOSTS and not host.endswith(".sage.org.ai")
    checks.append({"name": "production_guard", "ok": production_guard, "detail": "local isolated app" if production_guard else "production host rejected"})
    if not production_guard:
        blockers.append("production_origin_rejected")

    bank = validate_bank(dataset_root)
    checks.append({"name": "dataset_integrity", "ok": bank.get("ok", False), "detail": "ok" if bank.get("ok") else f"{len(bank.get('errors', []))} errors"})
    if not bank.get("ok", False):
        blockers.append("dataset_integrity_failed")

    ready = not blockers
    return {
        "layer": "L2",
        "ready": ready,
        "blocked": not ready,
        "blockers": blockers,
        "checks": checks,
        "envPresence": present,
        "engineConfigured": engine_configured,
        "judgeConfigured": judge_configured,
        "runtimeConfig": runtime_config,
        "datasetValid": bank.get("ok", False),
        "datasetFingerprint": bank.get("fingerprint"),
        "budget": {"maxUsd": budget_usd, "maxCalls": max_calls},
        "selectedTaskCount": len(selected_tasks or []),
        "note": "Preflight never sends a paid request; credentials are checked by presence only and never written to run records.",
    }
