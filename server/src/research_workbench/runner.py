"""Start the private same-origin workbench with an explicit private configuration."""

import argparse
import ast
import builtins
import importlib
import json
import logging.config
import os
import re
import stat
import sys
from contextlib import ExitStack
from functools import lru_cache
from pathlib import Path
from types import CodeType, FunctionType, ModuleType

CONFIG_KEYS = {
    "WORKBENCH_NATURE_SKILL_FINAL_DRAFT_MODEL",
    "NATURE_SKILL_MAX_OUTPUT_TOKENS",
    "NATURE_SKILL_STAGE_TIMEOUT_S",
    "NATURE_SKILL_REQUEST_BUDGET_S",
    "WORKBENCH_HTTP_SCHEDULING",
    "WORKBENCH_PAPERGUARD_ROOT",
    "WORKBENCH_PAPERGUARD_REGISTRY",
    "WORKBENCH_PAPERGUARD_SIGNER",
    "WORKBENCH_PAPERGUARD_DISPATCH",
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
    "WORKBENCH_PRIVATE_RESEARCH_ENABLED",
    "WORKBENCH_PRIVATE_CHANNEL_PATH",
    "WORKBENCH_PRIVATE_ENGINE_UID",
    "WORKBENCH_PRIVATE_ENGINE_GID",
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
    "WORKBENCH_OPTIONAL_CLASSIFIER_REGION_COOLDOWN_SECONDS",
    "WORKBENCH_OPTIONAL_CLASSIFIER_BACKOFF_SECONDS",
    "WORKBENCH_OPTIONAL_CLASSIFIER_MAX_BACKOFF_SECONDS",
    "WORKBENCH_OPTIONAL_CLASSIFIER_MAX_UNRECONCILED_CALLS",
    "WORKBENCH_OPTIONAL_CLASSIFIER_MAIN_ANSWER_TOKENS",
    "WORKBENCH_OPTIONAL_CLASSIFIER_MAIN_ANSWER_COST_NUSD",
    "WORKBENCH_ANSWER_LLM_API_KEY",
    "WORKBENCH_ANSWER_LLM_INCLUDE_USAGE",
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

# Exact workflow overrides only; never inherit arbitrary ambient settings.
CONFIG_KEYS.update(
    f"NATURE_SKILL_{stage.upper()}_MAX_OUTPUT_TOKENS"
    for stage in (
        "ingest_evidence",
        "causal_chain_reading",
        "ppt_outline_synthesis",
        "boundary_extraction",
        "limitation_wall_analysis",
        "route_card_drafting",
        "falsification_hypothesis",
        "minimal_experiment_plan",
        "claim_evidence_audit",
        "weakness_and_rebuttal_diagnosis",
    )
)


def read_private_file(path, *, max_bytes, exact_mode=True, service_owned=False):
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
        if service_owned:
            parent = os.fstat(directory)
            if (
                info.st_uid != os.geteuid()
                or parent.st_uid != os.geteuid()
                or stat.S_IMODE(parent.st_mode) != 0o700
            ):
                raise ValueError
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


def _paperguard_workspace(value, config, registry=None):
    """Resolve the optional provider in both preflight and startup, without opening a workspace."""
    if value is None:
        if registry is not None:
            raise ValueError("PaperGuard registry requires an explicit workspace")
        return None
    from research_workbench.config import absolute_path

    root = absolute_path(value, "WORKBENCH_PAPERGUARD_ROOT")
    if not config.agent.enabled or config.data_dir.is_relative_to(root):
        raise ValueError("PaperGuard requires an enabled agent and a dedicated directory")
    reserved = (config.web_dir, config.reports_dir, config.artifact_root, config.revocation_dir)
    for other in reserved:
        if other is not None and (root.is_relative_to(other) or other.is_relative_to(root)):
            raise ValueError("PaperGuard requires a separate private directory")
    if registry is not None:
        registry_dir = absolute_path(registry, "WORKBENCH_PAPERGUARD_REGISTRY")
        for other in (root, config.data_dir, *reserved):
            if other is not None and (
                registry_dir.is_relative_to(other) or other.is_relative_to(registry_dir)
            ):
                raise ValueError("PaperGuard registry requires a separate private directory")
        info = registry_dir.lstat()
        if (
            not stat.S_ISDIR(info.st_mode)
            or info.st_uid not in {0, os.geteuid()}
            or stat.S_IMODE(info.st_mode) not in {0o700, 0o750}
        ):
            raise ValueError("PaperGuard registry requires a controlled directory")
    try:
        if registry is None:
            from pg_workbench.live import WorkbenchProvider

            provider = WorkbenchProvider(root)
        else:
            from pg_workbench.receipt_bridge import configured_provider

            provider = configured_provider(root, registry_dir)
        if not callable(provider):
            raise TypeError
        return provider
    except Exception as exc:
        raise ValueError("PaperGuard provider unavailable") from exc


def _paperguard_reports(value, config, provider, root, registry):
    """Bind a separate report signer without reading any project or issuing any report."""
    if value is None:
        return None
    if provider is None or not registry or not root:
        raise ValueError("PaperGuard signing requires a verified registry")
    from research_workbench.config import absolute_path

    path = absolute_path(value, "WORKBENCH_PAPERGUARD_SIGNER")
    for tree in (
        Path(root).resolve(),
        Path(registry).resolve(),
        config.data_dir,
        config.web_dir,
        config.reports_dir,
        config.artifact_root,
        config.revocation_dir,
    ):
        if tree is not None and path.is_relative_to(tree):
            raise ValueError("PaperGuard signing requires an independent private file")
    try:
        from inspect import signature

        from cryptography.hazmat.primitives import serialization
        from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
        from pg_workbench.host import build_router
        from pg_workbench.project_reports import ProjectReports

        raw = read_private_file(path, max_bytes=4096, service_owned=True)
        key = serialization.load_pem_private_key(raw, password=None)
        if not isinstance(key, Ed25519PrivateKey) or raw != key.private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        ):
            raise ValueError
        # ProjectReports rejects a reused registry key. Check the installed package
        # surface during --check too, before mounting any route or opening a listener.
        reports = ProjectReports(provider, key)
        signature(reports.summary).bind(None, projects=None, files=None, key=None, issue=False)
        signature(build_router).bind(
            projects=None, member_dependency=None, open_workspace=None, signing=None
        )
        return reports
    except Exception:
        raise ValueError("PaperGuard report signing unavailable") from None


def _paperguard_dispatch(value, provider, reports, resources):
    """Wrap only the request workspace. ProjectReports keeps the original provider."""
    if value is None:
        return provider
    if value != "enabled" or provider is None or reports is None:
        raise ValueError("PaperGuard dispatch requires explicit opt-in, registry and signing")
    try:
        from ops.workbench.dispatch_pool import DispatchPool
        from pg_deployment import detection_runtime

        pool = DispatchPool(
            provider, factory=detection_runtime, max_workers=1, max_pending=0, timeout=1800
        )
        resources.callback(pool.close)
        if not callable(pool.workspace):
            raise TypeError
        return pool.workspace
    except Exception:
        raise ValueError("PaperGuard dispatch unavailable") from None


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


def _startup_scan_package_files():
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


@lru_cache(maxsize=1)
def _startup_package_files():
    try:
        return _startup_scan_package_files()
    except BaseException:
        return {}


def _startup_mro(kind):
    try:
        mro = type.__getattribute__(kind, "__mro__")
        return mro[:128] if type(mro) is tuple else ()
    except BaseException:
        return ()


_STARTUP_BUILTIN_EXCEPTION_NAMES = (
    "BaseException",
    "Exception",
    "ArithmeticError",
    "AssertionError",
    "AttributeError",
    "BaseExceptionGroup",
    "BlockingIOError",
    "BrokenPipeError",
    "BufferError",
    "BytesWarning",
    "ChildProcessError",
    "ConnectionAbortedError",
    "ConnectionError",
    "ConnectionRefusedError",
    "ConnectionResetError",
    "DeprecationWarning",
    "EncodingWarning",
    "EOFError",
    "ExceptionGroup",
    "FileExistsError",
    "FileNotFoundError",
    "FloatingPointError",
    "FutureWarning",
    "GeneratorExit",
    "ImportError",
    "ImportWarning",
    "IndentationError",
    "IndexError",
    "InterruptedError",
    "IsADirectoryError",
    "KeyError",
    "KeyboardInterrupt",
    "LookupError",
    "MemoryError",
    "ModuleNotFoundError",
    "NameError",
    "NotADirectoryError",
    "NotImplementedError",
    "OSError",
    "OverflowError",
    "PendingDeprecationWarning",
    "PermissionError",
    "ProcessLookupError",
    "PythonFinalizationError",
    "RecursionError",
    "ReferenceError",
    "ResourceWarning",
    "RuntimeError",
    "RuntimeWarning",
    "StopAsyncIteration",
    "StopIteration",
    "SyntaxError",
    "SyntaxWarning",
    "SystemError",
    "SystemExit",
    "TabError",
    "TimeoutError",
    "TypeError",
    "UnboundLocalError",
    "UnicodeDecodeError",
    "UnicodeEncodeError",
    "UnicodeError",
    "UnicodeTranslateError",
    "UnicodeWarning",
    "UserWarning",
    "ValueError",
    "Warning",
    "ZeroDivisionError",
    "EnvironmentError",
    "IOError",
    "WindowsError",
    "_IncompleteInputError",
)
# Retain the original objects; later rebinding cannot enroll a replacement class.
_STARTUP_BUILTIN_EXCEPTION_OBJECTS = tuple(
    getattr(builtins, name, None) for name in _STARTUP_BUILTIN_EXCEPTION_NAMES
)


@lru_cache(maxsize=1)
def _startup_standard_types():
    # Names come from fixed namespaces/bindings, never from exception metadata.
    known = {}
    for name, original in zip(_STARTUP_BUILTIN_EXCEPTION_NAMES, _STARTUP_BUILTIN_EXCEPTION_OBJECTS):
        kind = getattr(builtins, name, None)
        if kind is original and isinstance(kind, type) and issubclass(kind, BaseException):
            canonical = (
                "OSError" if name in ("EnvironmentError", "IOError", "WindowsError") else name
            )
            known.setdefault(id(kind), (kind, canonical))
    modules = {
        "sqlite3": "Warning Error InterfaceError DatabaseError DataError OperationalError IntegrityError InternalError ProgrammingError NotSupportedError",
        "json": "JSONDecodeError",
        "ssl": "SSLError SSLZeroReturnError SSLWantReadError SSLWantWriteError SSLSyscallError SSLEOFError SSLCertVerificationError CertificateError",
        "socket": "error timeout herror gaierror _GiveupOnSendfile",
        "asyncio": "CancelledError InvalidStateError IncompleteReadError LimitOverrunError QueueEmpty QueueFull BrokenBarrierError SendfileNotAvailableError QueueShutDown",
        "tomllib": "TOMLDecodeError",
        "configparser": "Error NoSectionError DuplicateSectionError DuplicateOptionError NoOptionError InterpolationError InterpolationMissingOptionError InterpolationSyntaxError InterpolationDepthError ParsingError MissingSectionHeaderError MultilineContinuationError UnnamedSectionDisabledError InvalidWriteError",
        "http.client": "HTTPException NotConnected InvalidURL UnknownProtocol UnknownTransferEncoding UnimplementedFileMode IncompleteRead ImproperConnectionState CannotSendRequest CannotSendHeader ResponseNotReady BadStatusLine LineTooLong RemoteDisconnected",
        "urllib.error": "URLError HTTPError ContentTooShortError",
        "subprocess": "SubprocessError CalledProcessError TimeoutExpired",
        "re": "error PatternError",
        "zipfile": "BadZipFile LargeZipFile BadZipfile",
        "tarfile": "TarError ExtractError ReadError CompressionError StreamError HeaderError EmptyHeaderError TruncatedHeaderError EOFHeaderError InvalidHeaderError SubsequentHeaderError FilterError AbsolutePathError OutsideDestinationError SpecialFileError AbsoluteLinkError LinkOutsideDestinationError LinkFallbackError",
    }
    for module_name, names in modules.items():
        try:
            namespace = vars(importlib.import_module(module_name))
            for name in names.split():
                kind = namespace.get(name)
                if any(base is BaseException for base in _startup_mro(kind)):
                    known.setdefault(id(kind), (kind, module_name + "." + name))
        except BaseException:
            continue
    return known


@lru_cache(maxsize=1024)
def _startup_source_symbols(filename):
    try:
        tree = ast.parse(Path(filename).read_bytes())
        definitions = {}
        for node in ast.walk(tree):
            if type(node) in (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda):
                name = "<lambda>" if type(node) is ast.Lambda else node.name
                if _startup_identifier(name) != "<invalid>":
                    line = min(
                        [node.lineno] + [d.lineno for d in getattr(node, "decorator_list", ())]
                    )
                    definitions[line, name] = name
        bindings = {
            node.name: type(node) is ast.ClassDef
            for node in tree.body
            if type(node) in (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)
            and _startup_identifier(node.name) != "<invalid>"
        }
        return definitions, bindings
    except BaseException:
        return {}, {}


def _startup_trusted_objects(files):
    known, codes = dict(_startup_standard_types()), {}
    pending = []
    # Only loaded modules whose file is already trusted may supply code objects.
    for module_key, module in tuple(sys.modules.items())[:4096]:
        if type(module_key) is not str or type(module) is not ModuleType:
            continue
        try:
            namespace = vars(module)
            filename = namespace.get("__file__")
            relative = files.get(filename) if type(filename) is str else None
            if relative is None:
                continue
            module_name = relative[:-3].replace("/", ".").removesuffix(".__init__")
            if module_key != module_name or sys.modules.get(module_name) is not module:
                continue
            definitions, bindings = _startup_source_symbols(filename)
            for name, is_class in tuple(bindings.items())[:512]:
                value = namespace.get(name)
                if is_class and any(base is BaseException for base in _startup_mro(value)):
                    known[id(value)] = (value, module_name + "." + name)
                pending.append(value)
        except BaseException:
            continue
    seen = set()
    while pending and len(seen) < 32768:
        value = pending.pop()
        if id(value) in seen:
            continue
        seen.add(id(value))
        try:
            kind = type(value)
            if kind is FunctionType:
                pending.append(value.__code__)
                pending.append(vars(value).get("__wrapped__"))
            elif kind is type(_startup_source_symbols):
                pending.append(vars(value).get("__wrapped__"))
            elif kind is CodeType:
                filename, name = value.co_filename, value.co_name
                relative = files.get(filename) if type(filename) is str else None
                if relative is not None and type(name) is str:
                    definitions, _ = _startup_source_symbols(filename)
                    fixed = definitions.get((value.co_firstlineno, name))
                    if fixed is not None:
                        codes[id(value)] = (value, relative, fixed)
                    pending.extend(c for c in value.co_consts[:256] if type(c) is CodeType)
            elif any(base is type for base in _startup_mro(kind)):
                pending.extend(tuple(type.__getattribute__(value, "__dict__").values())[:512])
            elif kind is staticmethod or kind is classmethod:
                pending.append(value.__func__)
            elif kind is property:
                pending.extend((value.fget, value.fset, value.fdel))
        except BaseException:
            continue
    return known, codes


def _startup_exception_name(kind, known):
    # id keys plus an identity check avoid invoking hostile metaclass hash/equality.
    entry = known.get(id(kind))
    if entry is not None and entry[0] is kind:
        return entry[1]
    for base in _startup_mro(kind)[1:]:
        entry = known.get(id(base))
        if entry is not None and entry[0] is base:
            return "<untrusted:" + entry[1] + ">"
    return "<untrusted>"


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
    line = "Startup diagnostic: exceptions=<untrusted>; frames=; truncated=metadata\n"
    try:
        try:
            files = _startup_package_files()
        except BaseException:
            files = {}
        try:
            known, codes = _startup_trusted_objects(files)
        except BaseException:
            known, codes = _startup_standard_types(), {}
        pending, seen, nodes, truncated = [exc], set(), [], set()
        while pending and len(nodes) < 16:
            error = pending.pop()
            if id(error) in seen:
                truncated.add("repeated")
                continue
            seen.add(id(error))
            kind = type(error)
            try:
                name = _startup_exception_name(kind, known)
            except BaseException:
                name = "<untrusted>"
                truncated.add("metadata")
            children = []
            for descriptor in (BaseException.__cause__, BaseException.__context__):
                try:
                    child = descriptor.__get__(error)
                except BaseException:
                    truncated.add("metadata")
                    continue
                if child is not None and all(child is not prior for prior in children):
                    children.append(child)
            try:
                if any(base is BaseExceptionGroup for base in _startup_mro(kind)):
                    members = BaseExceptionGroup.exceptions.__get__(error)
                    children.extend(members[:8])
                    if len(members) > 8:
                        truncated.add("branches")
            except BaseException:
                truncated.add("metadata")
            if len(children) > 8:
                truncated.add("branches")
            children = children[:8]
            nodes.append((error, name, not children))
            pending.extend(reversed(children))
        if pending:
            truncated.add("nodes")

        frames = []
        for error, _, leaf in nodes:
            internal, external = [], []
            try:
                traceback = BaseException.__traceback__.__get__(error)
            except BaseException:
                truncated.add("metadata")
                continue
            for _ in range(128):
                if traceback is None:
                    break
                try:
                    code = traceback.tb_frame.f_code
                    filename = code.co_filename
                    relative = files.get(filename) if type(filename) is str else None
                    if relative is None:
                        external.append(f"<external>:{traceback.tb_lineno}")
                    else:
                        location = f"{relative}:{traceback.tb_lineno}"
                        entry = codes.get(id(code))
                        if entry is not None and entry[0] is code and entry[1] == relative:
                            location += ":" + entry[2]
                        internal.append(location)
                    traceback = traceback.tb_next
                except BaseException:
                    truncated.add("metadata")
                    break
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
        candidate = (
            f"Startup diagnostic: exceptions={names}; frames={locations}; "
            f"truncated={','.join(sorted(truncated)) or 'none'}\n"
        )
        if len(candidate.encode("ascii")) > 2048:
            line = "Startup diagnostic: truncated=bytes\n"
        elif all(32 <= ord(character) < 127 for character in candidate[:-1]):
            line = candidate
    except BaseException:
        # Even a failed formatter leaves a fixed diagnostic to write and flush.
        pass
    try:
        stream = sys.stderr
        stream.write(line)
        stream.flush()
    except BaseException:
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
    with ExitStack() as resources:
        _run(parser, args, resources)


def _run(parser, args, resources):
    try:
        settings = load_configuration(args.config)
        chat_socket_file = args.config.with_name("assistant-chat-socket")
        if os.path.lexists(chat_socket_file) and "WORKBENCH_CHAT_SOCKET" not in settings:
            settings["WORKBENCH_CHAT_SOCKET"] = (
                read_private_file(chat_socket_file, max_bytes=256).decode("utf-8").strip()
            )
        scheduling = settings.pop("WORKBENCH_HTTP_SCHEDULING", "default")
        paperguard_root = settings.pop("WORKBENCH_PAPERGUARD_ROOT", None)
        paperguard_registry = settings.pop("WORKBENCH_PAPERGUARD_REGISTRY", None)
        paperguard_signer = settings.pop("WORKBENCH_PAPERGUARD_SIGNER", None)
        paperguard_dispatch = settings.pop("WORKBENCH_PAPERGUARD_DISPATCH", None)
        environment = runtime_environment(settings)
        os.environ.clear()
        os.environ.update(environment)
        from research_workbench.config import WorkbenchConfig, authentication_config
        from research_workbench.report_release import validate_reports_dir_preflight
        from research_workbench.web import WorkbenchStaticFiles

        config = WorkbenchConfig.from_env()
        auth = authentication_config(config)
        paperguard = _paperguard_workspace(paperguard_root, config, paperguard_registry)
        paperguard_reports = _paperguard_reports(
            paperguard_signer, config, paperguard, paperguard_root, paperguard_registry
        )
        paperguard = _paperguard_dispatch(
            paperguard_dispatch, paperguard, paperguard_reports, resources
        )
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
            create_app(
                config=config,
                auth_config=auth,
                http_scheduling=scheduling,
                paperguard_workspace=paperguard,
                paperguard_reports=paperguard_reports,
                # Drain during ASGI shutdown. The outer ExitStack still covers
                # preflight and failures before lifespan entry.
                paperguard_shutdown=resources.close if paperguard_dispatch == "enabled" else None,
            ),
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
