"""Startup failures expose code locations, never private exception payloads."""

# ruff: noqa: F811
import os
from pathlib import Path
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
    assert "Startup diagnostic: exceptions=builtins.RuntimeError\n" in output.err
    assert "Startup diagnostic: frame=research_workbench/app.py:2:startup_hook\n" in output.err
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
    assert "exceptions=builtins.RuntimeError <- builtins.ValueError\n" in output.err
    assert "research_workbench/app.py:5:startup_hook" in output.err
    assert "research_workbench/app.py:3:startup_hook" in output.err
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
    assert (
        f"exceptions={PrivateStartupError.__module__}.{PrivateStartupError.__qualname__}"
        " <- builtins.ValueError\n"
    ) in output.err
    assert "research_workbench/app.py:2:startup_hook" in output.err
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
    assert "<external>:startup_hook.py:2:startup_hook" in output.err
    assert all(
        value not in output.err for value in (filename, "secret_tenant_dir", "private_owner")
    )
    assert "private source line" not in output.err


def test_exception_chain_cycle_and_depth_are_bounded(capsys):
    first, second = RuntimeError(), ValueError()
    first.__cause__, second.__context__ = second, first
    runner._report_startup_exception(first)
    assert capsys.readouterr().err == (
        "Startup diagnostic: exceptions=builtins.RuntimeError <- builtins.ValueError\n"
    )
    errors = [RuntimeError() for _ in range(12)]
    for outer, inner in zip(errors, errors[1:]):
        outer.__cause__ = inner
    runner._report_startup_exception(errors[0])
    assert capsys.readouterr().err == (
        "Startup diagnostic: exceptions=" + " <- ".join(["builtins.RuntimeError"] * 8) + "\n"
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
    assert output.err.count("Startup diagnostic: frame=") == 16
    assert "exceptions=builtins.RuntimeError <- builtins.ValueError\n" in output.err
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
    assert output.err == "Workbench stopped; inspect safe event metadata and readiness checks.\n"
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
    assert f"exceptions=builtins.{kind.__name__}\n" in output.err
    assert "research_workbench/app.py:2:startup_hook" in output.err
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
