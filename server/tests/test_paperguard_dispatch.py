"""Runner and lifespan checks use temporary files and never open a listener."""

import asyncio
import json
import os
import sys
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from test_website_runner import private_configuration  # noqa: F401

from research_workbench import runner

FLAG = "WORKBENCH_PAPERGUARD_DISPATCH"
POOL = "ops.workbench.dispatch_pool"
FACTORY = "pg_deployment"


@pytest.fixture
def host(private_configuration, monkeypatch):  # noqa: F811
    path, settings = private_configuration
    monkeypatch.setattr(os, "environ", {FLAG: "enabled"})
    monkeypatch.setattr(os, "umask", lambda _: None)
    monkeypatch.setattr(sys, "platform", "darwin")
    monkeypatch.setattr(runner.logging.config, "dictConfig", lambda _: None)
    monkeypatch.setattr(runner.logging, "captureWarnings", lambda _: None)
    monkeypatch.setattr("research_workbench.archive_contract.require_archive_schema", Mock())
    app, serve = Mock(), Mock()
    monkeypatch.setattr("research_workbench.app.create_app", app)
    monkeypatch.setattr("uvicorn.run", serve)
    return SimpleNamespace(
        path=path, settings=settings, argv=["--config", str(path)], app=app, serve=serve
    )


def test_ambient_dispatch_never_imports_deployment(host, monkeypatch):
    for name in (POOL, FACTORY):
        monkeypatch.setitem(sys.modules, name, None)
    runner.main(host.argv + ["--check"])
    runner.main(host.argv)
    assert FLAG not in os.environ
    assert host.app.call_args.kwargs["paperguard_workspace"] is None
    host.serve.assert_called_once()


@pytest.fixture
def configured(host, monkeypatch):
    pytest.importorskip("cryptography")
    from cryptography.hazmat.primitives import serialization
    from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey

    for key in ("ROOT", "REGISTRY", "SIGNER"):
        folder = host.path.with_name(key.lower())
        folder.mkdir(mode=0o700)
        host.settings["WORKBENCH_PAPERGUARD_" + key] = str(folder)
    keyfile = host.path.with_name("signer") / "report.pem"
    keyfile.write_bytes(
        Ed25519PrivateKey.generate().private_bytes(
            serialization.Encoding.PEM,
            serialization.PrivateFormat.PKCS8,
            serialization.NoEncryption(),
        )
    )
    keyfile.chmod(0o600)
    host.settings.update(
        WORKBENCH_PAPERGUARD_SIGNER=str(keyfile), WORKBENCH_PAPERGUARD_DISPATCH="enabled"
    )
    host.path.write_text(json.dumps(host.settings))
    host.registry = Mock()
    host.signer = Mock()
    host.pool = Mock()
    host.factory = Mock()
    for name, attrs in (
        ("pg_workbench.receipt_bridge", dict(configured_provider=host.registry)),
        ("pg_workbench.project_reports", dict(ProjectReports=host.signer)),
        ("pg_workbench.host", dict(build_router=Mock())),
        (POOL, dict(DispatchPool=host.pool)),
        (FACTORY, dict(detection_runtime=host.factory)),
    ):
        monkeypatch.setitem(sys.modules, name, SimpleNamespace(**attrs))
    return host


def test_signing_does_not_implicitly_enable_dispatch(configured, monkeypatch):
    h = configured
    del h.settings[FLAG]
    h.path.write_text(json.dumps(h.settings))
    for name in (POOL, FACTORY):
        monkeypatch.setitem(sys.modules, name, None)
    runner.main(h.argv)
    assert h.app.call_args.kwargs["paperguard_workspace"] is h.registry.return_value
    assert h.app.call_args.kwargs["paperguard_reports"] is h.signer.return_value
    assert h.app.call_args.kwargs["paperguard_shutdown"] is None


@pytest.mark.parametrize("check", [True, False])
def test_dispatch_wraps_only_workspace(configured, check):
    h = configured
    pool = h.pool.return_value

    def serve(*args, **kwargs):
        pool.close.assert_not_called()
        h.app.call_args.kwargs["paperguard_shutdown"]()
        pool.close.assert_called_once_with()

    h.serve.side_effect = serve
    runner.main(h.argv + (["--check"] if check else []))
    assert FLAG not in os.environ
    provider = h.registry.return_value
    assert h.signer.call_args.args[0] is provider
    h.pool.assert_called_once_with(
        provider, factory=h.factory, max_workers=1, max_pending=0, timeout=1800
    )
    pool.close.assert_called_once_with()
    pool.workspace.assert_not_called()
    h.factory.assert_not_called()
    h.signer.return_value.summary.assert_not_called()
    if check:
        h.app.assert_not_called()
        h.serve.assert_not_called()
        assert not h.path.with_name("data").exists()
    else:
        assert h.app.call_args.kwargs["paperguard_workspace"] is pool.workspace
        assert h.app.call_args.kwargs["paperguard_reports"] is h.signer.return_value
        h.serve.assert_called_once()


@pytest.mark.parametrize("interrupted", [False, True])
def test_dispatch_drains_before_private_file_pool_closes(tmp_path, monkeypatch, interrupted):
    from test_paperguard_site_auth import _site

    from research_workbench.agent_storage.control_schema import migrate_control_plane_to_v4
    from research_workbench.agent_storage.user_kb_store import UserKBConnectionPool
    from research_workbench.app import create_app
    from research_workbench.auth import AuthConfig

    baseline, github = _site(tmp_path, enabled=False)
    with baseline:
        config = baseline.app.state.workbench_config
    migrate_control_plane_to_v4(config.database)
    events = []
    close = UserKBConnectionPool.close_all

    def close_files(pool):
        events.append("files")
        close(pool)

    monkeypatch.setattr(UserKBConnectionPool, "close_all", close_files)
    app = create_app(
        config=config,
        auth_config=AuthConfig(
            config.origin, "controlled-client", "controlled-secret", bootstrap_github_id=101
        ),
        github=github,
        paperguard_shutdown=lambda: events.append("drained"),
    )

    async def serve():
        async with app.router.lifespan_context(app):
            assert not events
            if interrupted:
                raise RuntimeError("stop during detection")

    if interrupted:
        with pytest.raises(RuntimeError, match="stop during detection"):
            asyncio.run(serve())
    else:
        asyncio.run(serve())
    assert events == ["drained", "files"]


@pytest.mark.parametrize(
    "case", ["flag", "root", "registry", "signer", "pool", "deployment", "rejected"]
)
def test_dispatch_fails_closed(configured, monkeypatch, case, capsys):
    h = configured
    if case == "flag":
        h.settings[FLAG] = "true"
    elif case in {"root", "registry", "signer"}:
        del h.settings["WORKBENCH_PAPERGUARD_" + case.upper()]
    elif case == "rejected":
        h.pool.side_effect = RuntimeError("private-dispatch-marker")
    else:
        monkeypatch.setitem(sys.modules, POOL if case == "pool" else FACTORY, None)
    h.path.write_text(json.dumps(h.settings))
    for flags in (["--check"], []):
        with pytest.raises(SystemExit) as exc:
            runner.main(h.argv + flags)
        assert exc.value.code == 2
    if case != "rejected":
        h.pool.assert_not_called()
    assert "private-dispatch-marker" not in capsys.readouterr().err
    h.app.assert_not_called()
    h.serve.assert_not_called()
    h.factory.assert_not_called()


@pytest.mark.parametrize("case", ["workspace", "preflight", "app", "listener", "interrupt"])
def test_dispatch_cleanup_after_failure(configured, case, monkeypatch):
    h = configured
    flags = []
    if case == "workspace":
        h.pool.return_value.workspace = None
    elif case == "preflight":
        flags = ["--check"]
        monkeypatch.setattr(
            "research_workbench.web.WorkbenchStaticFiles.for_server", Mock(side_effect=ValueError)
        )
    elif case == "app":
        h.app.side_effect = RuntimeError
    else:
        h.serve.side_effect = KeyboardInterrupt if case == "interrupt" else RuntimeError
    with pytest.raises(KeyboardInterrupt if case == "interrupt" else SystemExit):
        runner.main(h.argv + flags)
    h.pool.return_value.close.assert_called_once_with()
    h.factory.assert_not_called()
