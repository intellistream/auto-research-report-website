"""Start the private same-origin workbench with an explicit private configuration."""

import argparse
import json
import logging.config
import os
import re
import stat
import sys
from functools import lru_cache
from pathlib import Path

CONFIG_KEYS = {
    "WORKBENCH_HTTP_SCHEDULING",
    "WORKBENCH_GENNOVA_9470_MODE",
    "WORKBENCH_GENNOVA_9470_API_KEY_FILE",
    "WORKBENCH_LOCAL_ONLY",
    "WORKBENCH_READ_ONLY_USER_IDS",
    "WORKBENCH_FEEDBACK_REVIEWER_IDS",
    "WORKBENCH_FEEDBACK_CYCLE_ENABLED",
    "WORKBENCH_FEEDBACK_CYCLE_REVIEWER_ID",
    "WORKBENCH_FEEDBACK_CYCLE_FIRST_DUE",
    "WORKBENCH_FEEDBACK_CYCLE_NAME",
    "WORKBENCH_FEEDBACK_CYCLE_INTERVAL_DAYS",
    "WORKBENCH_FEEDBACK_CYCLE_POLL_SECONDS",
    "WORKBENCH_FEEDBACK_CYCLE_MAX_JOBS",
    "WORKBENCH_FEEDBACK_CYCLE_COLLECT_LIMIT",
    "WORKBENCH_LOCAL_FILES_CONCURRENCY",
    "WORKBENCH_LOCAL_FILES_TIMEOUT_SECONDS",
    "WORKBENCH_LOCAL_FILES_OCR_COMMAND",
    "WORKBENCH_LOCAL_FILES_OCR_LANGUAGES",
    "WORKBENCH_LOCAL_FILES_VISION_URL",
    "WORKBENCH_LOCAL_FILES_VISION_MODEL",
    "WORKBENCH_LOCAL_FILES_VISION_KEY",
    "WORKBENCH_LOCAL_FILES_VISION_REMOTE_APPROVED",
    "WORKBENCH_SITE_DAILY_USD_LIMIT",
    "WORKBENCH_SITE_DAILY_TOKEN_LIMIT",
    "WORKBENCH_AGENT_DEFAULT_TURN_LIMIT",
    "WORKBENCH_AGENT_DEFAULT_TOKEN_LIMIT",
    "WORKBENCH_AGENT_DEFAULT_USD_LIMIT",
    "WORKBENCH_AGENT_DEFAULT_EXECUTION_LIMIT",
    "WORKBENCH_AGENT_DEFAULT_STREAM_LIMIT",
    "WORKBENCH_AGENT_DEFAULT_BURST_60S_LIMIT",
    "WORKBENCH_ENGINE_TIMEOUT_SECONDS",
    "WORKBENCH_ENGINE_STREAM_TIMEOUT_SECONDS",
    "WORKBENCH_RESEARCH_STRICT_ARTIFACT_VERIFICATION",
    "WORKBENCH_RESEARCH_V2",
    "WORKBENCH_STAGE_VERIFICATION",
    "WORKBENCH_RESEARCH_REUSE",
    "WORKBENCH_AGENT_ENABLED",
    "WORKBENCH_AGENT_HEARTBEAT_SECONDS",
    "WORKBENCH_AGENT_DISCONNECT_GRACE_SECONDS",
    "WORKBENCH_AGENT_OUTBOX_POLL_INTERVAL_SECONDS",
    "WORKBENCH_AGENT_OUTBOX_MAX_RETRIES",
    "WORKBENCH_AGENT_TREE_CACHE_MAX_BYTES",
    "WORKBENCH_AGENT_TREE_CACHE_MAX_ENTRIES",
    "WORKBENCH_AGENT_SEED_DEFAULT_QUOTAS",
    "WORKBENCH_SYSTEMONE_API_KEY",
    "WORKBENCH_SYSTEMONE_ENABLED",
    "WORKBENCH_SYSTEMONE_ENDPOINT",
    "WORKBENCH_SYSTEMONE_MODEL",
    "WORKBENCH_SYSTEMONE_PROXY",
    "WORKBENCH_SYSTEMONE_TIMEOUT_SECONDS",
    "WORKBENCH_SYSTEMONE_STRICT_ZDR",
    "WORKBENCH_ANSWER_LLM_API_KEY",
    "WORKBENCH_MEMORY_EXTRACTION_ENABLED",
    "WORKBENCH_MEMORY_EXTRACTION_MAX_ITEMS",
    "WORKBENCH_MEMORY_EXTRACTION_TIMEOUT_SECONDS",
    "WORKBENCH_MEMORY_EXTRACTION_MAX_INPUT_TOKENS",
    "WORKBENCH_MEMORY_EXTRACTION_MAX_OUTPUT_TOKENS",
    "OPENCODE_GO_API_KEY",
    "WORKBENCH_ANSWER_LLM_BASE_URL",
    "WORKBENCH_ANSWER_LLM_MODEL",
    "WORKBENCH_ANSWER_LLM_PROXY",
    "WORKBENCH_ANSWER_LLM_TIMEOUT_SECONDS",
    "WORKBENCH_ANSWER_LLM_MAX_TOKENS",
    "WORKBENCH_ANSWER_LLM_REASONING_EFFORT",
    "WORKBENCH_ANSWER_LLM_HISTORY_MAX_TURNS",
    "WORKBENCH_ANSWER_LLM_HISTORY_MAX_TOKENS",
    "WORKBENCH_ANSWER_LLM_CONTEXT_WINDOW_TOKENS",
    "WORKBENCH_ANSWER_LLM_MAX_REQUEST_BYTES",
    "WORKBENCH_ANSWER_LLM_STRICT_ZDR",
    "WORKBENCH_ANSWER_LLM_ALLOW_PRIVATE_HTTP",
    "WORKBENCH_NOTES_SECRET_FILE",
    "WORKBENCH_NOTES_SECRETS_FILE",
    "WORKBENCH_NOTES_SECRETS_JSON",
    "WORKBENCH_NOTES_HMAC_SECRETS",
    "WORKBENCH_NOTES_PULL_ENABLED",
    "WORKBENCH_NOTES_PULL_PROVIDERS_JSON",
    "WORKBENCH_NOTES_PULL_BASE_URL",
    "WORKBENCH_NOTES_PULL_SOURCE_APP",
    "WORKBENCH_NOTES_PULL_INTERVAL_SECONDS",
    "WORKBENCH_NOTES_PULL_TIMEOUT_SECONDS",
    "WORKBENCH_NOTES_PULL_BATCH_LIMIT",
    "WORKBENCH_NOTES_PULL_KEY_ID",
    "WORKBENCH_COLD_RETENTION_ENABLED",
    "WORKBENCH_COLD_RETENTION_INTERVAL_SECONDS",
    "WORKBENCH_COLD_RETENTION_INACTIVE_DAYS",
    "WORKBENCH_COLD_RETENTION_MAX_OWNERS_PER_TICK",
    "WORKBENCH_ENGINE_ORIGIN",
    "WORKBENCH_ENGINE_TOKEN",
    "WORKBENCH_ENGINE_GENERATION_CONFIG",
    "WORKBENCH_ENGINE_ALLOW_PRIVATE_HTTP",
    "HTTPS_PROXY",
    "NO_PROXY",
    "WORKBENCH_ORIGIN",
    "WORKBENCH_DATA_DIR",
    "WORKBENCH_WEB_DIR",
    "WORKBENCH_CHAT_SOCKET",
    "WORKBENCH_REPORTS_DIR",
    "WORKBENCH_REVOCATION_DIR",
    "WORKBENCH_ARTIFACT_ROOT",
    "WORKBENCH_ALLOW_LOOPBACK_HTTP",
    "WORKBENCH_MAINTENANCE",
    "WORKBENCH_REPORT_DAYS",
    "WORKBENCH_STUDY_DAYS",
    "WORKBENCH_AUDIT_DAYS",
    "WORKBENCH_GLOBAL_ACTIVE_LIMIT",
    "WORKBENCH_MINIMUM_FREE_BYTES",
    "WORKBENCH_GITHUB_CLIENT_ID",
    "WORKBENCH_GITHUB_CLIENT_SECRET",
    "WORKBENCH_BOOTSTRAP_GITHUB_ID",
    "WORKBENCH_SESSION_ABSOLUTE_SECONDS",
    "WORKBENCH_SESSION_IDLE_SECONDS",
    "WORKBENCH_DEFAULT_DAILY_LIMIT",
    "WORKBENCH_DEFAULT_ACTIVE_LIMIT",
    "WORKBENCH_LOCAL_REGISTER_RATE_LIMIT",
    "WORKBENCH_LOCAL_LOGIN_IP_RATE_LIMIT",
    "WORKBENCH_LOCAL_LOGIN_ACCOUNT_RATE_LIMIT",
    "WORKBENCH_LOCAL_LOGIN_MAX_FAILURES",
    "WORKBENCH_LOCAL_LOGIN_LOCKOUT_SECONDS",
    "WORKBENCH_TRUSTED_PROXY_CLIENT_IP_HEADER",
}


def read_private_file(path, *, max_bytes, exact_mode=True):
    """Read through anchored directory descriptors; never follow a swapped symlink."""
    candidate = Path(path)
    if not candidate.is_absolute() or ".." in candidate.parts:
        raise ValueError("private file requires an absolute non-symlink path")
    directory = descriptor = None
    try:
        dir_flags = (
            getattr(os, "O_PATH", os.O_RDONLY) | os.O_DIRECTORY | os.O_NOFOLLOW | os.O_CLOEXEC
        )
        directory = os.open(candidate.anchor, dir_flags)
        for part in candidate.parts[1:-1]:
            child = os.open(part, dir_flags, dir_fd=directory)
            os.close(directory)
            directory = child
        descriptor = os.open(
            candidate.name,
            os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK | os.O_CLOEXEC,
            dir_fd=directory,
        )
        info = os.fstat(descriptor)
        if (
            not stat.S_ISREG(info.st_mode)
            or (stat.S_IMODE(info.st_mode) != 0o600 if exact_mode else info.st_mode & 0o077)
            or info.st_nlink != 1
            or info.st_size > max_bytes
        ):
            raise ValueError
        encoded = os.read(descriptor, max_bytes + 1)
        if len(encoded) > max_bytes:
            raise ValueError
        return encoded
    except (OSError, ValueError, UnicodeError):
        raise ValueError("invalid private configuration file") from None
    finally:
        if descriptor is not None:
            os.close(descriptor)
        if directory is not None:
            os.close(directory)


def read_gennova_9470_key(path):
    """Only the dedicated private file can supply this provider's credential."""
    try:
        if not isinstance(path, str) or not path:
            raise ValueError
        key = read_private_file(path, max_bytes=8194, exact_mode=True).decode("ascii")
        key = key.removesuffix("\n").removesuffix("\r")
        if not key or len(key) > 8192 or any(not 33 <= ord(c) <= 126 for c in key):
            raise ValueError
        return key
    except (ValueError, UnicodeError, TypeError):
        raise ValueError("invalid_gennova_key_file") from None


def load_configuration(path):
    config = json.loads(
        read_private_file(path, max_bytes=1024 * 1024, exact_mode=False).decode("utf-8")
    )
    if (
        not isinstance(config, dict)
        or set(config) - CONFIG_KEYS
        or any(
            not isinstance(v, str) or any(ord(c) < 32 or ord(c) == 127 for c in v) or len(v) > 8192
            for v in config.values()
        )
    ):
        raise ValueError("unsupported configuration")
    from research_workbench.scheduling import MODES

    if config.get("WORKBENCH_HTTP_SCHEDULING", "default") not in MODES:
        raise ValueError("unsupported HTTP scheduling mode")
    mode = config.get("WORKBENCH_GENNOVA_9470_MODE", "off")
    if mode not in {"off", "primary"}:
        raise ValueError("invalid_gennova_mode")
    if mode == "primary":
        read_gennova_9470_key(config.get("WORKBENCH_GENNOVA_9470_API_KEY_FILE"))
    for key in (
        "WORKBENCH_RESEARCH_V2",
        "WORKBENCH_STAGE_VERIFICATION",
        "WORKBENCH_RESEARCH_REUSE",
    ):
        if key in config and config[key] not in {"0", "1"}:
            raise ValueError(f"{key} must be 0 or 1")
    if not config.get("WORKBENCH_WEB_DIR"):
        raise ValueError("an explicit reviewed workbench web artifact is required")
    return config


def runtime_environment(settings):
    """Preserve reviewed explicit proxy settings; never inherit ambient proxies."""
    environment = {
        key: value
        for key, value in os.environ.items()
        if key in {"PATH", "HOME", "LANG", "LC_ALL", "SSL_CERT_FILE", "SSL_CERT_DIR"}
    }
    executor = os.environ.get("WB_CHAT_EXECUTOR", "python")
    interpreter = os.environ.get("WB_SAGE_EXECUTION_PYTHON")
    if executor not in {"python", "sage"}:
        raise ValueError("invalid WB_CHAT_EXECUTOR")
    if executor == "sage":
        if not (
            interpreter
            and os.path.isabs(interpreter)
            and os.path.isfile(interpreter)
            and os.access(interpreter, os.X_OK)
        ):
            raise ValueError("invalid WB_SAGE_EXECUTION_PYTHON")
        environment["WB_SAGE_EXECUTION_PYTHON"] = interpreter
    elif interpreter is not None:
        raise ValueError("WB_SAGE_EXECUTION_PYTHON requires sage")
    environment["WB_CHAT_EXECUTOR"] = executor
    environment.update(settings)
    environment["PYTHONUNBUFFERED"] = "1"
    return environment


def _startup_identifier(value):
    if (
        type(value) is str
        and len(value) <= 96
        and re.fullmatch(
            r"(?:[A-Za-z_][A-Za-z0-9_]*|<module>|<lambda>|<locals>)"
            r"(?:\.(?:[A-Za-z_][A-Za-z0-9_]*|<module>|<lambda>|<locals>))*",
            value,
        )
    ):
        return value
    return "<invalid>"


@lru_cache(maxsize=1)
def _startup_package_files():
    """Scan only our known package, once; unknown traceback paths are never opened."""
    package = Path(__file__).parent
    root = package.resolve(strict=True)
    roots = {root}
    if package.is_absolute() and ".." not in package.parts:
        roots.add(package)
    files = {}
    for directory, dirs, names in os.walk(root, followlinks=False):
        dirs[:] = [
            name
            for name in dirs
            if re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", name)
            and not (Path(directory) / name).is_symlink()
        ]
        for name in names:
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*\.py", name):
                continue
            path = Path(directory) / name
            if not stat.S_ISREG(path.stat(follow_symlinks=False).st_mode):
                continue
            relative = path.relative_to(root)
            if len(relative.as_posix()) <= 160:
                for alias in roots:
                    files[str(alias / relative)] = "research_workbench/" + relative.as_posix()
    return files


def _startup_bounded_items(items, budget, truncated):
    selected, size = [], 0
    for item in items:
        cost = len(item) + bool(selected)  # All accepted fields are ASCII.
        if size + cost <= budget:
            selected.append(item)
            size += cost
        else:
            truncated.add("bytes")
    return ",".join(selected)


def _report_startup_exception(exc):
    """Emit a bounded metadata-only line; isolate even hostile diagnostic hooks."""
    try:
        files = _startup_package_files()
        pending, seen, nodes, truncated = [exc], set(), [], set()
        while pending and len(nodes) < 16:
            error = pending.pop()
            if id(error) in seen:
                truncated.add("repeated")
                continue
            seen.add(id(error))
            kind = type(error)
            name = ".".join(
                _startup_identifier(type.__getattribute__(kind, field))
                for field in ("__module__", "__qualname__")
            )
            children = []
            for descriptor in (BaseException.__cause__, BaseException.__context__):
                child = descriptor.__get__(error)
                if child is not None and all(child is not prior for prior in children):
                    children.append(child)
            if isinstance(error, BaseExceptionGroup):
                members = BaseExceptionGroup.exceptions.__get__(error)
                children.extend(members[:8])
                if len(members) > 8:
                    truncated.add("branches")
            if len(children) > 8:
                truncated.add("branches")
            children = children[:8]
            nodes.append((error, name, not children))
            pending.extend(reversed(children))
        if pending:
            truncated.add("nodes")

        frames = []
        for error, _, leaf in nodes:
            traceback = BaseException.__traceback__.__get__(error)
            internal, external = [], []
            for _ in range(128):
                if traceback is None:
                    break
                code = traceback.tb_frame.f_code
                relative = files.get(code.co_filename)
                if relative is None:
                    external.append(f"<external>:{traceback.tb_lineno}")
                else:
                    function = _startup_identifier(code.co_name)
                    internal.append(f"{relative}:{traceback.tb_lineno}:{function}")
                traceback = traceback.tb_next
            if traceback is not None:
                truncated.add("traceback")
            # First keep each leaf's innermost package frame, then deeper callers.
            frames.extend((0 if leaf else 1, i, f) for i, f in enumerate(reversed(internal)))
            frames.extend((2, i, f) for i, f in enumerate(reversed(external)))
        frames.sort(key=lambda frame: frame[:2])
        if len(frames) > 16:
            truncated.add("frames")
        locations = _startup_bounded_items([f[2] for f in frames[:16]], 1100, truncated)
        # Keep leaf types first as well, so long outer metadata cannot hide them.
        names = _startup_bounded_items(
            [name for _, name, _ in sorted(nodes, key=lambda node: not node[2])],
            768,
            truncated,
        )
        line = (
            f"Startup diagnostic: exceptions={names}; frames={locations}; "
            f"truncated={','.join(sorted(truncated)) or 'none'}\n"
        )
        if len(line.encode("ascii")) > 2048:
            line = "Startup diagnostic: truncated=bytes\n"
        stream = sys.stderr
        stream.write(line)
        stream.flush()
    except BaseException:
        # Only diagnostic failures are isolated; main's control exits still propagate.
        pass


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--config", type=Path, required=True)
    parser.add_argument("--port", type=int, default=8767)
    parser.add_argument(
        "--check", action="store_true", help="Validate without database writes or listening"
    )
    args = parser.parse_args(argv)
    if not 1024 <= args.port <= 65535:
        parser.error("port must be between 1024 and 65535")
    try:
        settings = load_configuration(args.config)
        chat_socket_file = args.config.with_name("assistant-chat-socket")
        if os.path.lexists(chat_socket_file) and "WORKBENCH_CHAT_SOCKET" not in settings:
            settings["WORKBENCH_CHAT_SOCKET"] = (
                read_private_file(chat_socket_file, max_bytes=256).decode("utf-8").strip()
            )
        scheduling = settings.pop("WORKBENCH_HTTP_SCHEDULING", "default")
        environment = runtime_environment(settings)
        os.environ.clear()
        os.environ.update(environment)
        from research_workbench.config import WorkbenchConfig, authentication_config
        from research_workbench.report_release import validate_reports_dir_preflight
        from research_workbench.web import WorkbenchStaticFiles

        config = WorkbenchConfig.from_env()
        auth = authentication_config(config)
        from research_workbench.workload_release import activate

        activate(config)
        # A running server seals the web tree in create_app and adopts the
        # verified snapshot on lifespan entry, before opening private writers.
        if args.check:
            static = WorkbenchStaticFiles.for_server(config)
            if config.reports_dir is not None:
                validate_reports_dir_preflight(
                    config.reports_dir,
                    prepare_reader=static.reader.prepare if static.reader else None,
                )
        from research_workbench.archive_contract import (
            ARCHIVE_MIGRATION_PENDING,
            require_archive_schema,
        )

        if (config.data_dir / ARCHIVE_MIGRATION_PENDING).exists():
            raise ValueError("archive migration validation remains pending")
        from research_workbench.research.config import ResearchConfig

        ResearchConfig.from_env()
        if not args.check:
            require_archive_schema(config.database, website=True)
    except (ValueError, OSError, ImportError) as exc:
        _report_startup_exception(exc)
        parser.exit(
            2,
            "Startup refused: verify private configuration, fixed origin, OAuth, engine and web artifact.\n",
        )
    if args.check:
        print("Configuration validated; database unchanged; no listener started.")
        return
    os.umask(0o077)
    if sys.platform == "linux":
        import ctypes
        import resource

        resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
        if ctypes.CDLL(None, use_errno=True).prctl(38, 1, 0, 0, 0) != 0:
            parser.exit(2, "Startup refused: process privilege restriction failed.\n")
    from research_workbench.logging import log_configuration

    logging.config.dictConfig(log_configuration())
    logging.captureWarnings(True)
    try:
        import uvicorn

        from research_workbench.app import create_app

        uvicorn.run(
            create_app(config=config, auth_config=auth, http_scheduling=scheduling),
            host="127.0.0.1",
            port=args.port,
            workers=1,
            proxy_headers=False,
            access_log=False,
            log_config=log_configuration(),
            limit_concurrency=64,
            timeout_keep_alive=5,
            timeout_graceful_shutdown=240,
        )
    except Exception as exc:
        _report_startup_exception(exc)
        parser.exit(2, "Workbench stopped; inspect safe event metadata and readiness checks.\n")


if __name__ == "__main__":
    main()
