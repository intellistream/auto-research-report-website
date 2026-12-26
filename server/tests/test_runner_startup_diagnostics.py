"""Startup failures expose code locations, never private exception payloads."""

# ruff: noqa: F811
import importlib
import os
import re
from pathlib import Path
from types import FunctionType, ModuleType
from unittest.mock import Mock

import pytest
from test_website_runner import private_configuration  # noqa: F401

from research_workbench import runner

CANARIES = (
    "ghp_CANARY_SECRET_12345",
    "sk-CANARY-9999",
    "Bearer CANARY_JWT",
    "/root/workbench/private/user_alice.db",
    "用户 Alice 的私有笔记：尚未公开的研究结论",
)


@pytest.fixture
def runtime_start(private_configuration, monkeypatch):
    """Reach the real runner's final catch without a listener or private writes."""
    path, _ = private_configuration
    monkeypatch.setattr(os, "environ", dict(os.environ))
    monkeypatch.setattr(os, "umask", lambda _: None)
    monkeypatch.setattr(runner.sys, "platform", "darwin")
    monkeypatch.setattr(runner.logging.config, "dictConfig", lambda _: None)
    monkeypatch.setattr(runner.logging, "captureWarnings", lambda _: None)
    monkeypatch.setattr(
        "research_workbench.archive_contract.require_archive_schema", lambda *a, **k: None
    )
    monkeypatch.setattr("research_workbench.app.create_app", lambda **kwargs: object())
    run = Mock()
    monkeypatch.setattr("uvicorn.run", run)
    return ["--config", str(path)], run


def startup_hook(source, *, filename=None, **namespace):
    # compile supplies controlled code metadata, without reading any source lines.
    filename = filename or str(Path(runner.__file__).with_name("app.py"))
    exec(compile(source, filename, "exec"), namespace)
    return namespace["startup_hook"]


def diagnostic(output):
    lines = [line for line in output.splitlines() if line.startswith("Startup diagnostic:")]
    assert len(lines) == 1
    line = lines[0]
    assert len((line + "\n").encode("ascii")) <= 2048
    assert not any(control in line for control in ("\n", "\r", "\t"))
    return line


def test_runtime_failure_reports_exact_type_and_package_frame(runtime_start, monkeypatch, capsys):
    argv, run = runtime_start
    hook = startup_hook("def startup_hook(**kwargs):\n    raise RuntimeError('private payload')\n")
    monkeypatch.setattr("research_workbench.app.create_app", hook)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    run.assert_not_called()
    output = capsys.readouterr()
    assert output.out == ""
    line = diagnostic(output.err)
    assert "exceptions=RuntimeError;" in line
    assert "research_workbench/app.py:2" in line
    assert "Workbench stopped; inspect safe event metadata and readiness checks.\n" in output.err
    assert "private payload" not in output.err


@pytest.mark.parametrize("suffix", [" from cause", "", " from None"])
def test_explicit_and_implicit_exception_chains(runtime_start, monkeypatch, capsys, suffix):
    argv, _ = runtime_start
    hook = startup_hook(
        "def startup_hook(**kwargs):\n"
        "    try:\n"
        "        raise ValueError('hidden cause')\n"
        "    except ValueError as cause:\n"
        f"        raise RuntimeError('hidden outer'){suffix}\n"
    )
    monkeypatch.setattr("research_workbench.app.create_app", hook)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    output = capsys.readouterr()
    assert "exceptions=ValueError,RuntimeError;" in diagnostic(output.err)
    assert "research_workbench/app.py:5" in output.err
    assert "research_workbench/app.py:3" in output.err
    assert "hidden" not in output.out + output.err


def test_private_payloads_and_renderers_are_never_read(runtime_start, monkeypatch, capsys):
    argv, _ = runtime_start
    rendered = []

    class PrivateStartupError(RuntimeError):
        def __str__(self):
            rendered.append("str")
            return " ".join(CANARIES)

        def __repr__(self):
            rendered.append("repr")
            return " ".join(CANARIES)

    error = PrivateStartupError(*CANARIES)
    error.private_note = CANARIES[-1]
    error.__cause__ = ValueError(*CANARIES)
    hook = startup_hook("def startup_hook(**kwargs):\n    raise error\n", error=error)
    monkeypatch.setattr("research_workbench.app.create_app", hook)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    output = capsys.readouterr()
    combined = output.out + output.err
    assert all(canary not in combined for canary in CANARIES)
    assert rendered == []
    assert "exceptions=ValueError,<untrusted:RuntimeError>;" in output.err
    assert "research_workbench/app.py:2" in output.err
    assert str(Path(runner.__file__).parent) not in combined


@pytest.mark.parametrize(
    "filename",
    [
        "/tmp/secret_tenant_dir/startup_hook.py",
        "/Users/private_owner/research_workbench/startup_hook.py",
        r"C:\secret_tenant_dir\startup_hook.py",
        str(Path(runner.__file__).parent / ".." / "secret_tenant_dir" / "startup_hook.py"),
    ],
)
def test_external_frame_directories_are_redacted(runtime_start, monkeypatch, capsys, filename):
    argv, _ = runtime_start
    hook = startup_hook(
        "def startup_hook(**kwargs):\n    raise RuntimeError('private source line')\n",
        filename=filename,
    )
    monkeypatch.setattr("research_workbench.app.create_app", hook)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    output = capsys.readouterr()
    assert "<external>:2" in diagnostic(output.err)
    assert "startup_hook.py" not in output.err
    assert all(
        value not in output.err for value in (filename, "secret_tenant_dir", "private_owner")
    )
    assert "private source line" not in output.err


def test_exception_chain_cycle_and_depth_are_bounded(capsys):
    first, second = RuntimeError(), ValueError()
    first.__cause__, second.__context__ = second, first
    runner._report_startup_exception(first)
    assert capsys.readouterr().err == (
        "Startup diagnostic: exceptions=RuntimeError,ValueError; frames=; truncated=repeated\n"
    )
    errors = [RuntimeError() for _ in range(20)]
    for outer, inner in zip(errors, errors[1:]):
        outer.__cause__ = inner
    runner._report_startup_exception(errors[0])
    assert capsys.readouterr().err == (
        "Startup diagnostic: exceptions="
        + ",".join(["RuntimeError"] * 16)
        + "; frames=; truncated=nodes\n"
    )


def test_traceback_frame_count_is_bounded(capsys):
    def recurse(depth):
        if depth:
            return recurse(depth - 1)
        raise RuntimeError("private recursion")

    try:
        recurse(24)
    except RuntimeError as error:
        error.__cause__ = ValueError("private cause")
        runner._report_startup_exception(error)
    output = capsys.readouterr()
    line = diagnostic(output.err)
    assert line.count("<external>:") == 16
    assert "exceptions=ValueError,RuntimeError;" in line
    assert "truncated=frames" in line
    assert "private recursion" not in output.err


def test_broken_traceback_cannot_replace_original_exit(runtime_start, monkeypatch, capsys):
    argv, run = runtime_start

    class BrokenTracebackError(RuntimeError):
        @property
        def __traceback__(self):
            raise ValueError(CANARIES[0])

    run.side_effect = BrokenTracebackError(*CANARIES)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    output = capsys.readouterr()
    assert "<untrusted:RuntimeError>" in diagnostic(output.err)
    assert "Workbench stopped; inspect safe event metadata and readiness checks.\n" in output.err
    assert all(canary not in output.out + output.err for canary in CANARIES)


def test_diagnostic_write_failure_is_contained(monkeypatch):
    write = Mock(side_effect=OSError(CANARIES[0]))
    monkeypatch.setattr(runner.sys, "stderr", Mock(write=write))
    runner._report_startup_exception(RuntimeError(*CANARIES))
    write.assert_called_once()


@pytest.mark.parametrize("kind", [ValueError, OSError, ImportError])
def test_preflight_failure_adds_diagnostic_and_preserves_exit(
    private_configuration, monkeypatch, capsys, kind
):
    path, _ = private_configuration
    hook = startup_hook("def startup_hook(**kwargs):\n    raise error\n", error=kind(*CANARIES))
    monkeypatch.setattr(runner, "load_configuration", lambda _: hook())
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path), "--check"])
    assert caught.value.code == 2
    output = capsys.readouterr()
    assert f"exceptions={kind.__name__};" in diagnostic(output.err)
    assert "research_workbench/app.py:2" in output.err
    assert "Startup refused: verify private configuration" in output.err
    assert all(canary not in output.out + output.err for canary in CANARIES)


def test_normal_check_and_start_add_no_diagnostics(runtime_start, capsys):
    argv, run = runtime_start
    assert runner.main(argv + ["--check"]) is None
    run.assert_not_called()
    assert capsys.readouterr() == (
        "Configuration validated; database unchanged; no listener started.\n",
        "",
    )
    assert runner.main(argv) is None
    run.assert_called_once()
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("signal", [KeyboardInterrupt, SystemExit])
def test_control_exits_are_not_caught(runtime_start, capsys, signal):
    argv, run = runtime_start
    run.side_effect = signal
    with pytest.raises(signal):
        runner.main(argv)
    assert capsys.readouterr() == ("", "")


def test_invalid_cli_port_keeps_parser_exit(private_configuration, capsys):
    path, _ = private_configuration
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path), "--port", "80"])
    assert caught.value.code == 2
    output = capsys.readouterr()
    assert "port must be between 1024 and 65535" in output.err
    assert "Startup diagnostic" not in output.err


def captured_error(error):
    hook = startup_hook("def startup_hook(**kwargs):\n    raise error\n", error=error)
    try:
        hook()
    except BaseException as caught:
        return caught


def test_nested_groups_keep_leaf_location_before_long_outer_traceback(runtime_start, capsys):
    argv, run = runtime_start
    leaf = captured_error(LookupError(*CANARIES))
    group = ExceptionGroup("private outer group", [ExceptionGroup("private inner group", [leaf])])

    def recurse(depth):
        if depth:
            return recurse(depth - 1)
        raise RuntimeError(*CANARIES) from group

    try:
        recurse(40)
    except RuntimeError as outer:
        run.side_effect = outer
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    output = capsys.readouterr()
    line = diagnostic(output.err)
    assert "LookupError" in line
    assert line.count("ExceptionGroup") == 2
    assert "RuntimeError" in line
    assert "frames=research_workbench/app.py:2" in line
    assert "frames" in line.split("truncated=")[1]
    assert all(canary not in output.out + output.err for canary in CANARIES)
    assert "private outer group" not in line


def test_each_group_leaf_gets_its_innermost_package_frame(capsys):
    first = captured_error(LookupError())
    second = captured_error(KeyError())
    runner._report_startup_exception(ExceptionGroup("hidden", [first, second]))
    line = diagnostic(capsys.readouterr().err)
    assert "LookupError,KeyError" in line
    assert "frames=" + ",".join(["research_workbench/app.py:2"] * 2) in line


def test_cause_and_context_are_both_traversed_and_deduplicated(capsys):
    error = RuntimeError()
    error.__cause__, error.__context__ = ValueError(), LookupError()
    error.__context__.__cause__ = error.__cause__
    runner._report_startup_exception(error)
    line = diagnostic(capsys.readouterr().err)
    assert all(name in line for name in ("RuntimeError", "ValueError", "LookupError"))
    assert line.count("ValueError") == 1
    assert "repeated" in line


def test_group_branch_and_node_limits_have_truncation_markers(capsys):
    members = [type(f"Leaf{i}", (ValueError,), {})() for i in range(12)]
    runner._report_startup_exception(ExceptionGroup("hidden", members))
    line = diagnostic(capsys.readouterr().err)
    assert line.count("<untrusted:ValueError>") == 8 and "Leaf" not in line
    assert "truncated=branches" in line
    tree = ExceptionGroup(
        "hidden", [ExceptionGroup("hidden", [ValueError() for _ in range(8)]) for _ in range(8)]
    )
    runner._report_startup_exception(tree)
    line = diagnostic(capsys.readouterr().err)
    assert "nodes" in line.split("truncated=")[1]
    assert len(line.split("exceptions=")[1].split(";")[0].split(",")) == 16


def test_base_exception_group_members_are_safe_but_main_does_not_catch_it(runtime_start, capsys):
    argv, run = runtime_start

    class HostileGroup(BaseExceptionGroup):
        @property
        def exceptions(self):
            raise SystemExit(9)

    error = HostileGroup("hidden", [KeyboardInterrupt(), captured_error(LookupError())])
    runner._report_startup_exception(error)
    line = diagnostic(capsys.readouterr().err)
    assert "KeyboardInterrupt" in line and "LookupError" in line
    assert "research_workbench/app.py:2" in line
    run.side_effect = error
    with pytest.raises(HostileGroup):
        runner.main(argv)
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("field", ["module", "qualname", "filename", "co_name"])
@pytest.mark.parametrize("payload", ["META_CANARY\n\r\tINJECTED", "OVERSIZE_CANARY" * 40])
def test_dynamic_metadata_is_validated(runtime_start, monkeypatch, capsys, field, payload):
    argv, _ = runtime_start
    kind = type("SafeError", (RuntimeError,), {})
    namespace = {"error": kind(*CANARIES)}
    filename = str(Path(runner.__file__).with_name("app.py"))
    if field in ("module", "qualname"):
        setattr(kind, "__" + field + "__", payload)
    elif field == "filename":
        filename = "/tmp/" + payload + ".py"
    hook = startup_hook(
        "def startup_hook(**kwargs):\n    raise error\n", filename=filename, **namespace
    )
    if field == "co_name":
        hook.__code__ = hook.__code__.replace(co_name=payload)
    monkeypatch.setattr("research_workbench.app.create_app", hook)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    output = capsys.readouterr()
    line = diagnostic(output.err)
    assert "CANARY" not in output.out + output.err
    if field in ("module", "qualname"):
        assert "<untrusted:RuntimeError>" in line
    elif field == "filename":
        assert "<external>:2" in line
    else:
        assert "research_workbench/app.py:2" in line
        assert ":startup_hook" not in line
    assert output.err.count("\n") == 2


@pytest.mark.parametrize(
    "value", [None, 7, object(), "", "A-B", "a/b", "a:b", "a b", "中文", "x" * 97]
)
def test_identifier_rejects_invalid_types_and_forms(value):
    assert runner._startup_identifier(value) == "<invalid>"


@pytest.mark.parametrize(
    "value", ["builtins", "pkg.Error", "f.<locals>.Error", "<module>", "<lambda>"]
)
def test_identifier_accepts_only_safe_forms(value):
    assert runner._startup_identifier(value) == value


def test_metadata_access_bypasses_custom_metaclass(runtime_start, capsys):
    argv, run = runtime_start
    reads = []

    class HostileMeta(type):
        def __getattribute__(cls, field):
            if field in ("__module__", "__qualname__"):
                reads.append(field)
                raise SystemExit(9)
            return super().__getattribute__(field)

    class SafeError(RuntimeError, metaclass=HostileMeta):
        pass

    run.side_effect = SafeError()
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    assert "<untrusted:RuntimeError>" in diagnostic(capsys.readouterr().err)
    assert reads == []


@pytest.mark.parametrize("field", ["__traceback__", "__cause__", "__context__"])
def test_exception_descriptors_bypass_system_exit_properties(
    private_configuration, monkeypatch, capsys, field
):
    path, _ = private_configuration
    reads = []

    def hostile(self):
        reads.append(field)
        raise SystemExit(9)

    kind = type("HostileError", (ValueError,), {field: property(hostile)})
    hook = startup_hook("def startup_hook(**kwargs):\n    raise error\n", error=kind(*CANARIES))
    monkeypatch.setattr(runner, "load_configuration", lambda _: hook())
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path)])
    assert caught.value.code == 2
    assert "<untrusted:ValueError>" in diagnostic(capsys.readouterr().err)
    assert reads == []


@pytest.fixture
def synthetic_package(tmp_path, monkeypatch):
    package = tmp_path / "research_workbench"
    package.mkdir()
    (package / "runner.py").write_text("")
    (package / "app.py").write_text("")
    outside = tmp_path / "outside_private"
    outside.mkdir()
    (outside / "PRIVATE_FILE_CANARY.py").write_text("")
    (package / "alias.py").symlink_to(outside / "PRIVATE_FILE_CANARY.py")
    (package / "linked").symlink_to(outside, target_is_directory=True)
    monkeypatch.setattr(runner, "__file__", str(package / "runner.py"))
    runner._startup_package_files.cache_clear()
    try:
        yield package
    finally:
        runner._startup_package_files.cache_clear()


def test_trusted_package_scan_runs_once_and_excludes_symlinks(synthetic_package, monkeypatch):
    walk = Mock(wraps=runner.os.walk)
    monkeypatch.setattr(runner.os, "walk", walk)
    files = runner._startup_package_files()
    assert runner._startup_package_files() is files
    walk.assert_called_once()
    assert set(files.values()) == {"research_workbench/runner.py", "research_workbench/app.py"}


@pytest.mark.parametrize(
    "path",
    ["alias.py", "linked/PRIVATE_FILE_CANARY.py", "./app.py", "../research_workbench/app.py"],
)
def test_package_symlinks_and_ambiguous_paths_are_external(synthetic_package, capsys, path):
    filename = str(synthetic_package) + "/" + path
    hook = startup_hook(
        "def startup_hook(**kwargs):\n    raise RuntimeError()\n", filename=filename
    )
    try:
        hook()
    except RuntimeError as error:
        runner._report_startup_exception(error)
    line = diagnostic(capsys.readouterr().err)
    assert "research_workbench/" not in line
    assert "<external>:2" in line
    assert not any(word in line for word in ("alias", "PRIVATE_FILE_CANARY", "startup_hook"))


@pytest.mark.parametrize(
    "filename", ["", "C:PRIVATE_CANARY.py", r"C:\PRIVATE_CANARY\x.py", "PRIVATE_CANARY.py"]
)
def test_unknown_paths_and_names_never_touch_disk_or_echo_metadata(monkeypatch, capsys, filename):
    runner._startup_package_files()
    monkeypatch.setattr(Path, "resolve", Mock(side_effect=AssertionError("unexpected realpath")))
    monkeypatch.setattr(Path, "stat", Mock(side_effect=AssertionError("unexpected stat")))
    namespace = {"error": RuntimeError()}
    exec(compile("def PRIVATE_FUNCTION_CANARY():\n    raise error\n", filename, "exec"), namespace)
    try:
        namespace["PRIVATE_FUNCTION_CANARY"]()
    except RuntimeError as error:
        runner._report_startup_exception(error)
    line = diagnostic(capsys.readouterr().err)
    assert "<external>:2" in line and "CANARY" not in line
    Path.resolve.assert_not_called()
    Path.stat.assert_not_called()


def test_total_bytes_are_bounded_with_truncation(synthetic_package, capsys):
    directory = synthetic_package / ("a" * 70)
    directory.mkdir()
    filename = directory / ("b" * 70 + ".py")
    filename.write_text("")
    children = []
    for _ in range(8):
        hook = startup_hook(
            "def startup_hook(**kwargs):\n    raise ValueError()\n", filename=str(filename)
        )
        try:
            hook()
        except ValueError as error:
            children.append(error)
    runner._report_startup_exception(ExceptionGroup("hidden", children))
    line = diagnostic(capsys.readouterr().err)
    assert len(line.encode("ascii")) < 2048
    assert "bytes" in line.split("truncated=")[1]
    assert "frames=research_workbench/" in line
    assert ":startup_hook" not in line


def test_traceback_scan_is_bounded(capsys):
    def recurse(depth):
        if depth:
            return recurse(depth - 1)
        raise ValueError()

    try:
        recurse(160)
    except ValueError as error:
        runner._report_startup_exception(error)
    assert "traceback" in diagnostic(capsys.readouterr().err).split("truncated=")[1]


def test_stream_is_flushed_once(monkeypatch):
    stream = Mock()
    monkeypatch.setattr(runner.sys, "stderr", stream)
    runner._report_startup_exception(ValueError(*CANARIES))
    stream.write.assert_called_once()
    stream.flush.assert_called_once_with()
    assert stream.mock_calls[0][0] == "write" and stream.mock_calls[1][0] == "flush"


@pytest.mark.parametrize("failure", [OSError("hidden"), SystemExit(9), KeyboardInterrupt()])
def test_flush_failure_preserves_main_exit_2(runtime_start, monkeypatch, failure):
    argv, run = runtime_start
    run.side_effect = ValueError(*CANARIES)
    writes = []
    stream = Mock(write=Mock(side_effect=writes.append), flush=Mock(side_effect=failure))
    monkeypatch.setattr(runner.sys, "stderr", stream)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    stream.flush.assert_called_once()
    diagnostic("".join(writes))
    assert "Workbench stopped" in "".join(writes)
    assert all(canary not in "".join(writes) for canary in CANARIES)


@pytest.mark.parametrize("field", ["module", "qualname", "function"])
def test_legal_identifier_canaries_are_never_echoed(runtime_start, monkeypatch, capsys, field):
    argv, _ = runtime_start
    marker = "LEGAL_ASCII_SECRET_CANARY"
    kind = type("OrdinaryError", (ValueError,), {})
    if field != "function":
        setattr(kind, "__" + field + "__", marker)
    name = marker if field == "function" else "startup_hook"
    namespace = {"error": kind(*CANARIES)}
    exec(
        compile(
            f"def {name}(**kwargs):\n    raise error\n",
            str(Path(runner.__file__).with_name("app.py")),
            "exec",
        ),
        namespace,
    )
    monkeypatch.setattr("research_workbench.app.create_app", namespace[name])
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    output = capsys.readouterr()
    line = diagnostic(output.err)
    assert marker not in output.out + output.err
    assert "<untrusted:ValueError>" in line
    assert "research_workbench/app.py:2" in line
    assert not re.search(r"app\.py:2:", line)


def test_real_package_function_keeps_static_name(private_configuration, monkeypatch, capsys):
    path, _ = private_configuration
    monkeypatch.setattr(runner, "load_configuration", lambda _: runner.read_gennova_9470_key(None))
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path)])
    assert caught.value.code == 2
    line = diagnostic(capsys.readouterr().err)
    assert re.search(r"research_workbench/runner\.py:\d+:read_gennova_9470_key", line)
    assert "ValueError" in line


def test_real_package_exception_has_fixed_name(capsys):
    from research_workbench.agent_storage.revocation_log import RecoveryRequiredError

    runner._report_startup_exception(RecoveryRequiredError())
    line = diagnostic(capsys.readouterr().err)
    assert (
        "exceptions=research_workbench.agent_storage.revocation_log.RecoveryRequiredError;" in line
    )


@pytest.mark.parametrize(
    "module,name",
    [
        ("sqlite3", "OperationalError"),
        ("json", "JSONDecodeError"),
        ("ssl", "SSLError"),
        ("socket", "gaierror"),
        ("asyncio", "InvalidStateError"),
        ("tomllib", "TOMLDecodeError"),
        ("configparser", "NoSectionError"),
        ("http.client", "HTTPException"),
        ("urllib.error", "URLError"),
        ("subprocess", "CalledProcessError"),
        ("re", "error"),
        ("zipfile", "BadZipFile"),
        ("tarfile", "ReadError"),
    ],
)
def test_common_standard_library_types_have_fixed_names(capsys, module, name):
    kind = getattr(importlib.import_module(module), name)
    runner._report_startup_exception(kind.__new__(kind))
    line = diagnostic(capsys.readouterr().err)
    assert f"exceptions={module}.{name};" in line


def test_all_real_builtin_exception_types_are_trusted():
    import builtins

    known = runner._startup_standard_types()
    for name, kind in vars(builtins).items():
        if not name.startswith("_") and any(
            base is BaseException for base in runner._startup_mro(kind)
        ):
            assert not runner._startup_exception_name(kind, known).startswith("<")
    incomplete = getattr(builtins, "_IncompleteInputError", None)
    if incomplete is not None:
        assert runner._startup_exception_name(incomplete, known) == "_IncompleteInputError"
    # Also check the 3.13+ allowlist entry when running on an older interpreter.
    assert "_IncompleteInputError" in runner._STARTUP_BUILTIN_EXCEPTION_NAMES


def test_standard_module_exception_bindings_are_covered():
    known = runner._startup_standard_types()
    for module in (
        "sqlite3",
        "json",
        "ssl",
        "socket",
        "asyncio",
        "tomllib",
        "configparser",
        "http.client",
        "urllib.error",
        "subprocess",
        "re",
        "zipfile",
        "tarfile",
    ):
        for kind in vars(importlib.import_module(module)).values():
            if any(base is BaseException for base in runner._startup_mro(kind)):
                entry = known[id(kind)]
                assert entry[0] is kind


def test_unknown_metadata_is_never_read_even_by_metaclass(runtime_start, capsys):
    argv, run = runtime_start
    reads = []

    class NoMetadata(type):
        @property
        def __module__(cls):
            reads.append("module")
            raise SystemExit(9)

        def __getattribute__(cls, name):
            if name == "__qualname__":
                reads.append("qualname")
                raise SystemExit(9)
            return type.__getattribute__(cls, name)

        def __hash__(cls):
            raise SystemExit(9)

        def __eq__(cls, other):
            raise SystemExit(9)

    class UnknownError(ValueError, metaclass=NoMetadata):
        pass

    run.side_effect = UnknownError()
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    assert "<untrusted:ValueError>" in diagnostic(capsys.readouterr().err)
    assert reads == []


def test_filename_str_subclass_never_participates_in_lookup(runtime_start, monkeypatch, capsys):
    argv, _ = runtime_start
    calls = []

    class Filename(str):
        def __hash__(self):
            calls.append("hash")
            raise SystemExit(9)

        def __eq__(self, other):
            calls.append("eq")
            raise SystemExit(9)

        def __str__(self):
            calls.append("str")
            raise SystemExit(9)

    hook = startup_hook("def startup_hook(**kwargs):\n    raise ValueError()\n")
    hook.__code__ = hook.__code__.replace(
        co_filename=Filename(str(Path(runner.__file__).with_name("app.py")))
    )
    assert type(hook.__code__.co_filename) is Filename
    monkeypatch.setattr("research_workbench.app.create_app", hook)
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    line = diagnostic(capsys.readouterr().err)
    assert "<external>:2" in line
    assert "research_workbench/app.py" not in line
    assert calls == []


def test_package_root_permission_failure_keeps_diagnostic(runtime_start, monkeypatch, capsys):
    argv, run = runtime_start
    run.side_effect = ValueError(*CANARIES)
    original = Path.resolve
    package = Path(runner.__file__).parent
    denied = []

    def resolve(path, *args, **kwargs):
        if path == package:
            denied.append(True)
            raise PermissionError(*CANARIES)
        return original(path, *args, **kwargs)

    runner._startup_package_files.cache_clear()
    try:
        monkeypatch.setattr(Path, "resolve", resolve)
        with pytest.raises(SystemExit) as caught:
            runner.main(argv)
        assert caught.value.code == 2
        output = capsys.readouterr()
        line = diagnostic(output.err)
        assert "exceptions=ValueError;" in line and "<external>:" in line
        assert "research_workbench/" not in line
        assert all(canary not in output.out + output.err for canary in CANARIES)
        assert denied == [True]
    finally:
        runner._startup_package_files.cache_clear()


def test_hostile_instance_attributes_cannot_suppress_diagnostic(runtime_start, capsys):
    argv, run = runtime_start
    reads = []

    class HostileError(ValueError):
        def __getattribute__(self, name):
            reads.append(name)
            raise SystemExit(9)

    run.side_effect = HostileError()
    with pytest.raises(SystemExit) as caught:
        runner.main(argv)
    assert caught.value.code == 2
    assert "<untrusted:ValueError>" in diagnostic(capsys.readouterr().err)
    assert reads == []


def test_one_node_type_failure_keeps_other_nodes_and_locations(monkeypatch, capsys):
    error = captured_error(ValueError())
    outer = RuntimeError()
    outer.__cause__ = error
    original = runner._startup_exception_name

    def name(kind, known):
        if kind is ValueError:
            raise SystemExit(9)
        return original(kind, known)

    monkeypatch.setattr(runner, "_startup_exception_name", name)
    runner._report_startup_exception(outer)
    line = diagnostic(capsys.readouterr().err)
    assert "RuntimeError" in line and "<untrusted>" in line
    assert "research_workbench/app.py:2" in line
    assert "metadata" in line


def test_invalid_node_still_writes_and_flushes_fixed_diagnostic(monkeypatch):
    stream = Mock()
    monkeypatch.setattr(runner.sys, "stderr", stream)
    runner._report_startup_exception(object())
    line = stream.write.call_args.args[0]
    assert "<untrusted>" in diagnostic(line)
    stream.flush.assert_called_once()


def test_real_methods_descriptors_and_nested_code_are_indexed():
    from research_workbench.config import WorkbenchConfig

    _, codes = runner._startup_trusted_objects(runner._startup_package_files())
    candidates = (
        WorkbenchConfig.__dict__["from_env"].__func__.__code__,
        WorkbenchConfig.__dict__["database"].fget.__code__,
        runner._startup_package_files.__wrapped__.__code__,
    )
    for code in candidates:
        entry = codes[id(code)]
        assert entry[0] is code
        assert entry[2] == code.co_name
    from research_workbench.app import create_app

    nested = [
        constant
        for constant in create_app.__code__.co_consts
        if type(constant) is type(create_app.__code__)
    ]
    assert any(code.co_name == "lifespan" and codes[id(code)][0] is code for code in nested)


def test_equal_but_distinct_code_object_does_not_get_a_function_name(capsys):
    original = runner.read_gennova_9470_key.__code__
    copied = original.replace()
    assert copied == original and copied is not original
    function = FunctionType(copied, vars(runner))
    try:
        function(None)
    except ValueError as error:
        runner._report_startup_exception(error)
    line = diagnostic(capsys.readouterr().err)
    assert "research_workbench/runner.py:" in line
    assert ":read_gennova_9470_key" not in line


def test_inventory_and_formatter_failures_still_emit_and_flush(monkeypatch):
    stream = Mock()
    monkeypatch.setattr(runner.sys, "stderr", stream)
    monkeypatch.setattr(runner, "_startup_package_files", Mock(side_effect=PermissionError()))
    runner._report_startup_exception(captured_error(ValueError()))
    assert "ValueError" in diagnostic(stream.write.call_args.args[0])
    stream.flush.assert_called_once()
    stream.reset_mock()
    monkeypatch.setattr(runner, "_startup_trusted_objects", Mock(side_effect=SystemExit(9)))
    monkeypatch.setattr(runner, "_startup_standard_types", Mock(side_effect=SystemExit(9)))
    runner._report_startup_exception(ValueError())
    assert "<untrusted>" in diagnostic(stream.write.call_args.args[0])
    stream.flush.assert_called_once()


def test_dynamic_builtin_binding_is_not_trusted_before_cache_build(capsys):
    import builtins

    name = "CANARY_BUILTIN_EXC"
    assert not hasattr(builtins, name)
    error = type("CANARY_BUILTIN_CLASS", (ValueError,), {"__module__": "builtins"})
    runner._startup_standard_types.cache_clear()
    try:
        setattr(builtins, name, error)
        known = runner._startup_standard_types()
        assert id(error) not in known
        runner._report_startup_exception(error(*CANARIES))
        output = capsys.readouterr()
        assert "exceptions=<untrusted:ValueError>;" in diagnostic(output.err)
        assert "CANARY" not in output.out + output.err
    finally:
        delattr(builtins, name)
        runner._startup_standard_types.cache_clear()


def test_extra_module_alias_cannot_supply_exception_or_code(tmp_path, capsys):
    import sys

    from research_workbench.agent_storage import revocation_log

    key = "research_workbench.CANARY_EXTRA_MODULE"
    assert key not in sys.modules
    alias = ModuleType(key)
    alias.__file__ = revocation_log.__file__
    error = type("CANARY_ALIAS_CLASS", (ValueError,), {})
    alias.RecoveryRequiredError = error
    copied = revocation_log.require_no_pending_restore.__code__.replace()
    assert copied == revocation_log.require_no_pending_restore.__code__
    assert copied is not revocation_log.require_no_pending_restore.__code__
    alias.require_no_pending_restore = FunctionType(copied, vars(revocation_log))
    try:
        sys.modules[key] = alias
        known, codes = runner._startup_trusted_objects(runner._startup_package_files())
        assert id(error) not in known
        assert id(copied) not in codes
        assert (
            known[id(revocation_log.RecoveryRequiredError)][0]
            is revocation_log.RecoveryRequiredError
        )
        original = revocation_log.require_no_pending_restore.__code__
        assert codes[id(original)][0] is original
        runner._report_startup_exception(error(*CANARIES))
        output = capsys.readouterr()
        assert "exceptions=<untrusted:ValueError>;" in diagnostic(output.err)
        assert "CANARY" not in output.out + output.err

        (tmp_path / "restore-pending.json").write_text("")
        with pytest.raises(revocation_log.RecoveryRequiredError) as caught:
            alias.require_no_pending_restore(tmp_path)
        runner._report_startup_exception(caught.value)
        line = diagnostic(capsys.readouterr().err)
        assert re.search(r"research_workbench/agent_storage/revocation_log\.py:\d+", line)
        assert ":require_no_pending_restore" not in line
    finally:
        del sys.modules[key]
