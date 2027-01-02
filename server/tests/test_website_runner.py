import hashlib
import json
import os
import sys
from itertools import product
from types import SimpleNamespace
from unittest.mock import Mock, call

import pytest

from research_workbench import runner
from research_workbench.agent_skills import evidence_packet, paper_dossier
from research_workbench.agent_skills.nature_skill_executor import NatureSkillExecutor
from research_workbench.auth import AuthConfig
from research_workbench.config import WorkbenchConfig, authentication_config
from research_workbench.engine_protocol import EngineConfig
from research_workbench.runner import load_configuration, runtime_environment


def test_explicit_network_settings_replace_ambient_proxies(monkeypatch):
    for key in ["HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "RESEARCH_API_PROXY"]:
        monkeypatch.setenv(key, "unreviewed-private-value")
    assert (
        not set(["HTTPS_PROXY", "NO_PROXY", "ALL_PROXY", "http_proxy", "RESEARCH_API_PROXY"])
        & runtime_environment({}).keys()
    )
    explicit = {"HTTPS_PROXY": "http://127.0.0.1:7890", "NO_PROXY": "127.0.0.1,localhost,::1"}
    result = runtime_environment(explicit)
    assert all(result[key] == value for key, value in explicit.items())


def test_website_runner_allows_explicit_answer_credentials_and_rejects_unknown_keys(tmp_path):
    path = tmp_path / "private.json"
    settings = {"WORKBENCH_WEB_DIR": "/reviewed/workbench", "HTTPS_PROXY": "http://127.0.0.1:7890"}
    path.write_text(json.dumps(settings))
    path.chmod(0o600)
    assert load_configuration(path) == settings
    path.write_text(json.dumps({**settings, "OPENCODE_GO_API_KEY": "not-a-real-key"}))
    assert load_configuration(path)["OPENCODE_GO_API_KEY"] == "not-a-real-key"
    path.write_text(json.dumps({**settings, "UNKNOWN_PROVIDER_API_KEY": "not-a-real-key"}))
    with pytest.raises(ValueError):
        load_configuration(path)


def test_engine_origin_rejects_invalid_ports_without_echoing_token():
    with pytest.raises(ValueError):
        EngineConfig("http://127.0.0.1:bad", "x" * 32)


LOCAL_SETTINGS = {
    "WORKBENCH_LOCAL_REGISTER_RATE_LIMIT": "13",
    "WORKBENCH_LOCAL_LOGIN_IP_RATE_LIMIT": "23",
    "WORKBENCH_LOCAL_LOGIN_ACCOUNT_RATE_LIMIT": "11",
    "WORKBENCH_LOCAL_LOGIN_MAX_FAILURES": "7",
    "WORKBENCH_LOCAL_LOGIN_LOCKOUT_SECONDS": "1234",
    "WORKBENCH_TRUSTED_PROXY_CLIENT_IP_HEADER": "CF-Connecting-IP",
}


@pytest.fixture
def private_configuration(tmp_path):
    web = tmp_path / "web"
    web.mkdir()
    page = b"<!doctype html><title>Controlled workbench</title>"
    (web / "index.html").write_bytes(page)
    (web / "workbench-release.json").write_text(
        json.dumps(
            {
                "format": "research-workbench-web-v1",
                "api": "same-origin",
                "base": "/",
                "mode": "workbench",
                "sourceCommit": "a" * 40,
                "files": {"index.html": hashlib.sha256(page).hexdigest()},
            }
        )
    )
    settings = {
        "WORKBENCH_ORIGIN": "https://workbench.example.test",
        "WORKBENCH_DATA_DIR": str(tmp_path / "data"),
        "WORKBENCH_WEB_DIR": str(web),
        "WORKBENCH_GITHUB_CLIENT_ID": "controlled-client",
        "WORKBENCH_GITHUB_CLIENT_SECRET": "controlled-test-secret",
        "WORKBENCH_BOOTSTRAP_GITHUB_ID": "101",
        **LOCAL_SETTINGS,
    }
    path = tmp_path / "private.json"
    path.write_text(json.dumps(settings))
    path.chmod(0o600)
    return path, settings


@pytest.mark.parametrize("mode", ["default", "compact", "0-63", ""])
def test_http_scheduling_is_explicit_and_private(private_configuration, monkeypatch, mode):
    path, settings = private_configuration
    settings["WORKBENCH_HTTP_SCHEDULING"] = mode
    path.write_text(json.dumps(settings))
    monkeypatch.setattr(os, "environ", {"WORKBENCH_HTTP_SCHEDULING": "inherited"})
    args = ["--config", str(path), "--check"]
    if mode in ("default", "compact"):
        runner.main(args)
        assert "WORKBENCH_HTTP_SCHEDULING" not in os.environ
    else:
        with pytest.raises(SystemExit) as exc:
            runner.main(args)
        assert exc.value.code == 2


@pytest.mark.parametrize("mode", ["disabled", "workspace", "registry"])
def test_paperguard_runner_opt_in(private_configuration, monkeypatch, mode):
    path, settings = private_configuration
    root = path.with_name("review")
    root.mkdir(mode=0o700)
    registry = path.with_name("review-registry")
    registry.mkdir()
    registry.chmod(0o750)
    key, option = "WORKBENCH_PAPERGUARD_ROOT", "WORKBENCH_PAPERGUARD_REGISTRY"
    monkeypatch.setattr(os, "environ", {key: "ignored", option: "ignored"})
    provider, configured = Mock(), Mock()
    package = SimpleNamespace(WorkbenchProvider=provider)
    bridge = SimpleNamespace(configured_provider=configured)
    monkeypatch.setitem(sys.modules, "pg_workbench.live", package if mode == "workspace" else None)
    monkeypatch.setitem(
        sys.modules, "pg_workbench.receipt_bridge", bridge if mode == "registry" else None
    )
    if mode != "disabled":
        settings[key] = str(root)
    if mode == "registry":
        settings[option] = str(registry)
    path.write_text(json.dumps(settings))
    argv = ["--config", str(path)]
    runner.main(argv + ["--check"])
    assert key not in os.environ and option not in os.environ
    assert provider.call_args_list == ([call(root)] if mode == "workspace" else [])
    assert configured.call_args_list == ([call(root, registry)] if mode == "registry" else [])
    provider.return_value.assert_not_called()
    configured.return_value.assert_not_called()
    assert not path.with_name("data").exists()
    assert not list(root.iterdir()) and not list(registry.iterdir())

    # Stop at the real runner's listener boundary, without touching host state.
    monkeypatch.setattr(os, "umask", lambda _: None)
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(runner.logging.config, "dictConfig", lambda _: None)
    monkeypatch.setattr(runner.logging, "captureWarnings", lambda _: None)
    monkeypatch.setattr("research_workbench.archive_contract.require_archive_schema", Mock())
    app, serve = Mock(), Mock()
    monkeypatch.setattr("research_workbench.app.create_app", app)
    monkeypatch.setattr("uvicorn.run", serve)
    monkeypatch.setenv(key, "ignored")
    monkeypatch.setenv(option, "ignored")
    runner.main(argv)
    assert key not in os.environ and option not in os.environ
    app.assert_called_once()
    expected = {"workspace": provider.return_value, "registry": configured.return_value}
    assert app.call_args.kwargs["paperguard_workspace"] is expected.get(mode)
    assert app.call_args.kwargs["paperguard_reports"] is None
    assert provider.call_args_list == ([call(root)] * 2 if mode == "workspace" else [])
    assert configured.call_args_list == ([call(root, registry)] * 2 if mode == "registry" else [])
    serve.assert_called_once()
    assert serve.call_args.args[0] is app.return_value
    assert serve.call_args.kwargs["host"] == "127.0.0.1"
    assert serve.call_args.kwargs["access_log"] is False


@pytest.mark.parametrize(
    "case",
    [
        "enabled",
        "missing-registry",
        "relative",
        "symlink",
        "hardlink",
        "public",
        "parent",
        "workspace",
        "registry",
        "other-key",
        "appended",
        "reused",
        "old-router",
        "old-provider",
    ],
)
def test_paperguard_signer_is_private_and_explicit(
    private_configuration, monkeypatch, capsys, case
):
    pytest.importorskip("cryptography")
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
    from cryptography.hazmat.primitives.asymmetric.x25519 import X25519PrivateKey

    path, settings = private_configuration
    root, registry = path.with_name("review"), path.with_name("registry")
    signer = path.with_name("signer")
    for folder in (root, registry, signer):
        folder.mkdir(mode=0o700)
    key_file = {"workspace": root, "registry": registry}.get(case, signer) / "private-canary.pem"
    key = (X25519PrivateKey if case == "other-key" else Ed25519PrivateKey).generate()
    pem = key.private_bytes(
        serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8, serialization.NoEncryption()
    )
    key_file.write_bytes(pem * (2 if case == "appended" else 1))
    key_file.chmod(0o644 if case == "public" else 0o600)
    if case == "symlink":
        alias = signer / "alias"
        alias.symlink_to(key_file)
        key_file = alias
    if case == "hardlink":
        (signer / "alias").hardlink_to(key_file)
    if case == "parent":
        signer.chmod(0o750)
    option = "WORKBENCH_PAPERGUARD_SIGNER"
    settings[option] = key_file.name if case == "relative" else str(key_file)
    settings["WORKBENCH_PAPERGUARD_ROOT"] = str(root)
    if case != "missing-registry":
        settings["WORKBENCH_PAPERGUARD_REGISTRY"] = str(registry)
    path.write_text(json.dumps(settings))
    monkeypatch.setattr(os, "environ", {option: "ignored"})
    provider, reports, router = Mock(), Mock(), Mock()
    configured = Mock(return_value=provider)
    factory = Mock(return_value=reports)
    if case == "reused":
        factory.side_effect = ValueError("private-canary.pem")
    if case == "old-provider":
        factory.return_value = object()
    if case == "old-router":

        def router(*, projects, member_dependency, open_workspace):
            raise AssertionError("check must never mount a router")

    for name, attrs in (
        ("live", dict(WorkbenchProvider=Mock())),
        ("receipt_bridge", dict(configured_provider=configured)),
        ("project_reports", dict(ProjectReports=factory)),
        ("host", dict(build_router=router)),
    ):
        monkeypatch.setitem(sys.modules, "pg_workbench." + name, SimpleNamespace(**attrs))
    argv = ["--config", str(path)]
    if case == "enabled":
        runner.main(argv + ["--check"])
        assert not path.with_name("data").exists()
        assert option not in os.environ
        assert str(key_file) not in os.environ.values()
        assert factory.call_args.args[0] is provider
        assert factory.call_args.args[1].public_key() == key.public_key()
        monkeypatch.setattr(os, "umask", lambda _: None)
        monkeypatch.setattr(sys, "platform", "darwin")
        monkeypatch.setattr(runner.logging.config, "dictConfig", lambda _: None)
        monkeypatch.setattr(runner.logging, "captureWarnings", lambda _: None)
        monkeypatch.setattr("research_workbench.archive_contract.require_archive_schema", Mock())
        app, serve = Mock(), Mock()
        monkeypatch.setattr("research_workbench.app.create_app", app)
        monkeypatch.setattr("uvicorn.run", serve)
        runner.main(argv)
        assert app.call_args.kwargs["paperguard_reports"] is reports
        assert option not in os.environ and str(key_file) not in os.environ.values()
        reports.summary.assert_not_called()
        serve.assert_called_once()
    else:
        for flags in (["--check"], []):
            with pytest.raises(SystemExit) as caught:
                runner.main(argv + flags)
            assert caught.value.code == 2
            output = capsys.readouterr()
            assert "Startup refused" in output.err
            assert key_file.name not in output.err + output.out
            assert option not in os.environ and str(key_file) not in os.environ.values()
    provider.assert_not_called()


@pytest.mark.parametrize(
    "case",
    ["blank", "relative", "symlink", "web", "data", "disabled", "missing", "invalid", "error"],
)
def test_paperguard_runner_refuses_invalid_mount(private_configuration, monkeypatch, capsys, case):
    path, settings = private_configuration
    root = path.with_name("private-review-canary")
    root.mkdir(mode=0o700)
    alias = path.with_name("alias")
    alias.symlink_to(root, target_is_directory=True)
    settings["WORKBENCH_PAPERGUARD_ROOT"] = {
        "blank": "",
        "relative": root.name,
        "symlink": str(alias),
        "web": settings["WORKBENCH_WEB_DIR"],
        "data": settings["WORKBENCH_DATA_DIR"],
    }.get(case, str(root))
    if case == "disabled":
        settings["WORKBENCH_AGENT_ENABLED"] = "0"
    path.write_text(json.dumps(settings))
    monkeypatch.setattr(os, "environ", {})
    package = SimpleNamespace(WorkbenchProvider=Mock())
    if case == "invalid":
        package.WorkbenchProvider.return_value = object()
    if case == "error":
        package.WorkbenchProvider.side_effect = RuntimeError(root.name)
    monkeypatch.setitem(sys.modules, "pg_workbench.live", None if case == "missing" else package)
    for flags in (["--check"], []):
        with pytest.raises(SystemExit) as caught:
            runner.main(["--config", str(path), *flags])
        assert caught.value.code == 2
        output = capsys.readouterr()
        assert "Startup refused" in output.err
        assert root.name not in output.err + output.out
    assert package.WorkbenchProvider.call_count == (2 if case in ("invalid", "error") else 0)
    assert not path.with_name("data").exists()


@pytest.mark.parametrize(
    "case",
    [
        "no-root",
        "blank",
        "relative",
        "symlink",
        "absent",
        "file",
        "writable",
        "public",
        "same",
        "child",
        "parent",
        "data",
        "web",
        "reports",
        "artifacts",
        "revocations",
        "missing",
        "invalid",
        "error",
    ],
)
def test_paperguard_registry_refuses_fallback(private_configuration, monkeypatch, capsys, case):
    path, settings = private_configuration
    registry = path.with_name("registry-path-canary")
    registry.mkdir(mode=0o700)
    root = path.with_name("workspace")
    root.mkdir(mode=0o700)
    if case == "parent":
        root = registry / "workspace"
    if case != "no-root":
        settings["WORKBENCH_PAPERGUARD_ROOT"] = str(root)
    alias = path.with_name("alias")
    alias.symlink_to(registry, target_is_directory=True)
    if case == "child":
        registry = root / registry.name
        registry.mkdir(mode=0o700)
    if case in ("public", "writable"):
        registry.chmod(0o755 if case == "public" else 0o770)
    for name, key in (
        ("data", "DATA_DIR"),
        ("reports", "REPORTS_DIR"),
        ("artifacts", "ARTIFACT_ROOT"),
        ("revocations", "REVOCATION_DIR"),
    ):
        if case == name:
            settings["WORKBENCH_" + key] = str(registry)
    if case == "web":
        path.with_name("web").chmod(0o700)
    option = "WORKBENCH_PAPERGUARD_REGISTRY"
    settings[option] = {
        "blank": "",
        "relative": registry.name,
        "symlink": str(alias),
        "absent": str(registry / "absent"),
        "file": str(path),
        "same": str(root),
        "web": settings["WORKBENCH_WEB_DIR"],
    }.get(case, str(registry))
    path.write_text(json.dumps(settings))
    monkeypatch.setattr(os, "environ", {})
    fallback, configured = Mock(), Mock()
    if case == "invalid":
        configured.return_value = object()
    if case == "error":
        configured.side_effect = RuntimeError(registry.name)
    monkeypatch.setitem(
        sys.modules, "pg_workbench.live", SimpleNamespace(WorkbenchProvider=fallback)
    )
    bridge = SimpleNamespace(configured_provider=configured)
    monkeypatch.setitem(
        sys.modules, "pg_workbench.receipt_bridge", None if case == "missing" else bridge
    )
    for flags in (["--check"], []):
        with pytest.raises(SystemExit) as caught:
            runner.main(["--config", str(path), *flags])
        assert caught.value.code == 2
        output = capsys.readouterr()
        assert "Startup refused" in output.err
        assert "registry-path-canary" not in output.err + output.out
        assert option not in os.environ
    fallback.assert_not_called()
    assert configured.call_count == (2 if case in ("invalid", "error") else 0)
    assert not path.with_name("data").exists()


RESEARCH_FLAGS = (
    "WORKBENCH_RESEARCH_V2",
    "WORKBENCH_STAGE_VERIFICATION",
    "WORKBENCH_RESEARCH_REUSE",
)


def assert_research_flags(*, v2, verification, reuse):
    assert evidence_packet.enabled() is v2
    store = SimpleNamespace(clock=lambda: 0)
    client_factory = Mock()
    executor = NatureSkillExecutor(
        store, SimpleNamespace(context_window_tokens=4096), client_factory=client_factory
    )
    assert executor.verification is verification
    assert store.paper_request_bytes == 128 * 1024
    client_factory.assert_not_called()
    db = Mock()
    db.execute.return_value = ()
    assert (
        paper_dossier.parents(store, db, None, None, SimpleNamespace(projectId="project"), {}) == []
    )
    assert db.execute.call_count == int(reuse)


@pytest.mark.parametrize(("v2", "verification", "reuse"), tuple(product((False, True), repeat=3)))
@pytest.mark.parametrize("executor", ["python", "sage"])
def test_runner_check_propagates_research_flags(
    private_configuration, monkeypatch, capsys, v2, verification, reuse, executor
):
    path, settings = private_configuration
    monkeypatch.setattr(os, "environ", dict(os.environ))
    monkeypatch.setenv("WB_CHAT_EXECUTOR", executor)
    monkeypatch.delenv("WB_SAGE_EXECUTION_PYTHON", raising=False)
    if executor == "sage":
        interpreter = path.with_name("sage-python")
        interpreter.write_text("#!/bin/sh\nexit 0\n")
        interpreter.chmod(0o700)
        monkeypatch.setenv("WB_SAGE_EXECUTION_PYTHON", str(interpreter))
    flags = {key: str(int(value)) for key, value in zip(RESEARCH_FLAGS, (v2, verification, reuse))}
    settings.update(flags)
    path.write_text(json.dumps(settings))
    for key, value in flags.items():
        monkeypatch.setenv(key, "0" if value == "1" else "1")
    loaded = load_configuration(path)
    assert loaded == settings
    environment = runtime_environment(loaded)
    assert all(environment[key] == value for key, value in flags.items())
    assert environment["WB_CHAT_EXECUTOR"] == executor
    if executor == "sage":
        assert environment["WB_SAGE_EXECUTION_PYTHON"] == str(interpreter)
    os.environ.clear()
    os.environ.update(environment)
    assert_research_flags(v2=v2, verification=verification, reuse=reuse)
    runner.main(["--config", str(path), "--check"])
    assert "Configuration validated" in capsys.readouterr().out
    assert os.environ == environment
    assert_research_flags(v2=v2, verification=verification, reuse=reuse)
    assert not (path.parent / "data").exists()


@pytest.mark.parametrize("key", RESEARCH_FLAGS)
@pytest.mark.parametrize("value", ["true", "yes", "2", "", " 1"])
def test_runner_check_rejects_invalid_research_flags(
    private_configuration, monkeypatch, capsys, key, value
):
    path, settings = private_configuration
    settings[key] = value
    path.write_text(json.dumps(settings))
    with pytest.raises(ValueError, match=f"{key} must be 0 or 1"):
        load_configuration(path)
    monkeypatch.setattr(os, "environ", dict(os.environ))
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path), "--check"])
    assert caught.value.code == 2
    assert "Startup refused" in capsys.readouterr().err
    assert not (path.parent / "data").exists()


@pytest.mark.parametrize("ambient", [False, True])
def test_runner_research_defaults_strip_ambient_flags(
    private_configuration, monkeypatch, capsys, ambient
):
    path, settings = private_configuration
    monkeypatch.setattr(os, "environ", dict(os.environ))
    for key, value in zip(RESEARCH_FLAGS, ("1", "1", "0")):
        monkeypatch.delenv(key, raising=False)
        if ambient:
            monkeypatch.setenv(key, value)
    assert load_configuration(path) == settings
    environment = runtime_environment(settings)
    assert set(RESEARCH_FLAGS).isdisjoint(environment)
    os.environ.clear()
    os.environ.update(environment)
    assert_research_flags(v2=False, verification=False, reuse=True)
    runner.main(["--config", str(path), "--check"])
    assert "Configuration validated" in capsys.readouterr().out
    assert set(RESEARCH_FLAGS).isdisjoint(os.environ)
    assert_research_flags(v2=False, verification=False, reuse=True)
    assert not (path.parent / "data").exists()


@pytest.mark.parametrize("header", ["", "CF-Connecting-IP", "X-Forwarded-For"])
def test_runner_check_propagates_all_local_settings(
    private_configuration, monkeypatch, capsys, header
):
    path, settings = private_configuration
    settings["WORKBENCH_TRUSTED_PROXY_CLIENT_IP_HEADER"] = header
    path.write_text(json.dumps(settings))
    assert load_configuration(path) == settings
    environment = runtime_environment(load_configuration(path))
    assert all(environment[key] == settings[key] for key in LOCAL_SETTINGS)
    config = WorkbenchConfig.from_env(environment)
    auth = authentication_config(config, environment)
    for key in LOCAL_SETTINGS:
        expected = header.lower() if key.endswith("_HEADER") else int(settings[key])
        assert getattr(auth, key.removeprefix("WORKBENCH_").lower()) == expected
    # Isolate runner.main's environment replacement from the rest of pytest.
    monkeypatch.setattr(os, "environ", dict(os.environ))
    runner.main(["--config", str(path), "--check"])
    assert "Configuration validated" in capsys.readouterr().out
    assert all(os.environ[key] == settings[key] for key in LOCAL_SETTINGS)
    assert authentication_config(WorkbenchConfig.from_env()) == auth
    assert not config.data_dir.exists()


@pytest.mark.parametrize("key", list(LOCAL_SETTINGS)[:-1])
@pytest.mark.parametrize("value", ["0", "-1", "invalid", "100001"])
def test_runner_check_rejects_invalid_local_values(private_configuration, monkeypatch, key, value):
    path, settings = private_configuration
    settings[key] = value
    path.write_text(json.dumps(settings))
    environment = runtime_environment(load_configuration(path))
    with pytest.raises(ValueError):
        authentication_config(WorkbenchConfig.from_env(environment), environment)
    monkeypatch.setattr(os, "environ", dict(os.environ))
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path), "--check"])
    assert caught.value.code == 2


@pytest.mark.parametrize("value", ["forwarded", "x-real-ip", " cf-connecting-ip", "true", None, 1])
def test_invalid_trusted_proxy_header_is_rejected(private_configuration, monkeypatch, value):
    path, settings = private_configuration
    with pytest.raises(ValueError, match="trusted proxy"):
        AuthConfig(settings["WORKBENCH_ORIGIN"], trusted_proxy_client_ip_header=value)
    settings["WORKBENCH_TRUSTED_PROXY_CLIENT_IP_HEADER"] = value
    with pytest.raises(ValueError, match="trusted proxy"):
        authentication_config(WorkbenchConfig.from_env(settings), settings)
    path.write_text(json.dumps(settings))
    monkeypatch.setattr(os, "environ", dict(os.environ))
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path), "--check"])
    assert caught.value.code == 2


def test_runner_check_still_rejects_unknown_keys(private_configuration, monkeypatch):
    path, settings = private_configuration
    settings["WORKBENCH_LOCAL_UNKNOWN_SETTING"] = "1"
    path.write_text(json.dumps(settings))
    with pytest.raises(ValueError, match="unsupported configuration"):
        load_configuration(path)
    monkeypatch.setattr(os, "environ", dict(os.environ))
    with pytest.raises(SystemExit) as caught:
        runner.main(["--config", str(path), "--check"])
    assert caught.value.code == 2


@pytest.mark.parametrize(
    "mode",
    ["default", "python", "sage", "bad", "relative", "missing", "directory", "nonexec", "conflict"],
)
def test_executor_environment_matches_check_and_start(private_configuration, monkeypatch, mode):
    path, _ = private_configuration
    monkeypatch.setattr(os, "environ", dict(os.environ))
    for key in ("WB_CHAT_EXECUTOR", "WB_SAGE_EXECUTION_PYTHON"):
        monkeypatch.delenv(key, raising=False)
    monkeypatch.setenv("WB_FOO", "private")
    fake = path.with_name("fake-python")
    fake.write_text("#!/bin/sh\nexit 0\n")
    fake.chmod(0o600 if mode == "nonexec" else 0o700)
    if mode != "default":
        monkeypatch.setenv(
            "WB_CHAT_EXECUTOR",
            mode if mode in ("python", "bad") else "python" if mode == "conflict" else "sage",
        )
    if mode in ("relative", "directory", "sage", "nonexec", "conflict"):
        monkeypatch.setenv(
            "WB_SAGE_EXECUTION_PYTHON",
            {"relative": "python", "directory": str(path.parent)}.get(mode, str(fake)),
        )
    argv = ["--config", str(path)]
    if mode not in ("default", "python", "sage"):
        for flags in (["--check"], []):
            with pytest.raises(SystemExit) as error:
                runner.main(argv + flags)
            assert error.value.code == 2
        return
    expected = runtime_environment(load_configuration(path))
    assert "WB_FOO" not in expected
    assert expected["WB_CHAT_EXECUTOR"] == ("sage" if mode == "sage" else "python")
    assert expected.get("WB_SAGE_EXECUTION_PYTHON") == (str(fake) if mode == "sage" else None)
    runner.main(argv + ["--check"])
    assert os.environ == expected

    class BeforeListener(Exception):
        pass

    def check_start(*args, **kwargs):
        assert os.environ == expected
        raise BeforeListener

    monkeypatch.setattr("research_workbench.archive_contract.require_archive_schema", check_start)
    with pytest.raises(BeforeListener):
        runner.main(argv)
