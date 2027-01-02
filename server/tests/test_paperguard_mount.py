"""Synthetic project scopes only. No running host or external requests."""

import sys
from contextlib import contextmanager, nullcontext
from types import SimpleNamespace
from unittest.mock import Mock

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from research_workbench.agent_backend import AgentOptions, _mount_paperguard, _mount_projects
from research_workbench.agent_runtime.access import AgentAccess
from research_workbench.auth.models import AuthConfig, CurrentMember
from research_workbench.auth.security import csrf_token, fingerprint, read_binding
from research_workbench.auth.service import AuthService, require_agent_member
from research_workbench.project_evidence.access import ProjectScope, ProjectStore


def test_default_does_not_import_or_mount_paperguard(monkeypatch):
    monkeypatch.setitem(sys.modules, "pg_workbench.host", None)
    app = Mock()
    options = AgentOptions(heartbeat_seconds=1, disconnect_grace_seconds=1, outbox_interval=1)
    services = dict(projects=object(), files=object(), member_dependency=require_agent_member)
    _mount_paperguard(app, options.paperguard_workspace, **services)
    with pytest.raises(TypeError):
        _mount_paperguard(app, True, **services)
    app.include_router.assert_not_called()


def test_mount_binds_host_services_and_closes_each_workspace(monkeypatch):
    # Check the adapter contract even in the standalone host CI without PaperGuard.
    router = Mock()
    host = SimpleNamespace(Workspace=SimpleNamespace, build_router=router)
    monkeypatch.setitem(sys.modules, "pg_workbench.host", host)
    app, projects, files = Mock(), object(), object()
    scope = ProjectScope("author", 2, "synthetic", "paper")
    closed = []
    workspace = host.Workspace(simulation=False)

    @contextmanager
    def provider(current, **services):
        assert current is scope
        assert services == dict(projects=projects, files=files)
        try:
            yield workspace
        finally:
            closed.append(current)

    _mount_paperguard(
        app, provider, projects=projects, files=files, member_dependency=require_agent_member
    )
    app.include_router.assert_called_once_with(router.return_value)
    args = router.call_args.kwargs
    assert "signing" not in args
    assert "history_summary" not in args
    assert args["projects"] is projects
    assert args["member_dependency"] is require_agent_member
    with args["open_workspace"](scope) as current:
        assert current is workspace
        assert not closed
    for workspace in (host.Workspace(simulation=True), object()):
        with pytest.raises(PermissionError), args["open_workspace"](scope):
            pytest.fail("unexpected workspace")
    assert closed == [scope] * 3


def test_project_reports_only_receive_the_authenticated_host_scope(monkeypatch):
    router, reports, provider = Mock(), Mock(), Mock()
    host = SimpleNamespace(Workspace=SimpleNamespace, build_router=router)
    monkeypatch.setitem(sys.modules, "pg_workbench.host", host)
    services = dict(projects=object(), files=object(), member_dependency=require_agent_member)
    with pytest.raises(TypeError):
        _mount_paperguard(Mock(), None, reports=reports, **services)
    _mount_paperguard(Mock(), provider, reports=reports, **services)
    signing = router.call_args.kwargs["signing"]
    assert "history_summary" not in router.call_args.kwargs
    scope = ProjectScope("author", 2, "synthetic", "paper")
    for issue in (False, True):
        result = signing(scope, key="b" * 64, issue=issue)
        assert result is reports.summary.return_value
        reports.summary.assert_called_with(
            scope, projects=services["projects"], files=services["files"], key="b" * 64, issue=issue
        )
    provider.assert_not_called()


def test_report_history_is_scoped_and_cannot_request_signing(monkeypatch):
    def router(*, history_summary, signing, **services):
        return history_summary, signing

    host = SimpleNamespace(Workspace=SimpleNamespace, build_router=router)
    monkeypatch.setitem(sys.modules, "pg_workbench.host", host)
    app, provider = Mock(), Mock()
    reports = SimpleNamespace(history=Mock(), summary=Mock())
    services = dict(projects=object(), files=object(), member_dependency=require_agent_member)
    _mount_paperguard(app, provider, reports=reports, **services)
    history, signing = app.include_router.call_args.args[0]
    scope = ProjectScope("author", 2, "synthetic", "paper")
    bound = dict(projects=services["projects"], files=services["files"], key="a" * 64)
    assert history(scope, key=bound["key"]) is reports.history.return_value
    reports.history.assert_called_once_with(scope, **bound)
    with pytest.raises(TypeError):
        history(scope, key=bound["key"], issue=True)
    reports.history.side_effect = PermissionError
    with pytest.raises(PermissionError):
        history(scope, key=bound["key"])
    reports.summary.assert_not_called()
    provider.assert_not_called()
    assert signing(scope, key=bound["key"], issue=True) is reports.summary.return_value
    reports.summary.assert_called_once_with(scope, **bound, issue=True)


@pytest.mark.parametrize(
    "router",
    [
        lambda *, projects, member_dependency, open_workspace, signing: {"signing": signing},
        lambda **options: options,
        lambda history_summary=None, /, **options: options,
    ],
)
def test_history_requires_explicit_router_keyword(monkeypatch, router):
    host = SimpleNamespace(Workspace=SimpleNamespace, build_router=router)
    monkeypatch.setitem(sys.modules, "pg_workbench.host", host)
    app = Mock()
    reports = SimpleNamespace(history=Mock(), summary=Mock())
    services = dict(projects=object(), files=object(), member_dependency=require_agent_member)
    _mount_paperguard(app, Mock(), reports=reports, **services)
    options = app.include_router.call_args.args[0]
    assert callable(options["signing"])
    assert "history_summary" not in options
    reports.history.assert_not_called()


@pytest.mark.parametrize(
    "reports",
    [
        SimpleNamespace(summary=Mock()),
        SimpleNamespace(summary=Mock(), history=False),
        SimpleNamespace(summary=Mock(), history=lambda scope, *, issue: None),
        Mock(),
    ],
)
def test_history_requires_explicit_compatible_report_method(monkeypatch, reports):
    def router(*, history_summary=None, signing, **services):
        assert history_summary is None
        return signing

    host = SimpleNamespace(Workspace=SimpleNamespace, build_router=router)
    monkeypatch.setitem(sys.modules, "pg_workbench.host", host)
    app = Mock()
    services = dict(projects=object(), files=object(), member_dependency=require_agent_member)
    _mount_paperguard(app, Mock(), reports=reports, **services)
    assert callable(app.include_router.call_args.args[0])


def test_project_dispatch_with_paperguard():
    host = pytest.importorskip("pg_workbench.host")
    member = CurrentMember("author", None, None, False, "active", 1, 1, authz_version=2)
    token = "x" * 43
    scope = ProjectScope(member.user_id, 2, fingerprint(token), "paper")
    config = AuthConfig("http://127.0.0.1", development_http=True, local_only=True)
    store, ledger, control = Mock(clock=lambda: 1), Mock(), Mock()
    store.authenticate.return_value = member, 3600
    ledger.control_store.connection.return_value = nullcontext(control)
    control.execute.return_value.fetchone.return_value = None
    events = []
    revoke_on_recheck = False

    def authorize(owner, epoch, *, write, auth_session_hash, db=None):
        assert (owner, epoch, auth_session_hash) == scope[:3] and not write
        if db is None:
            events.append("login")
        return {"authz_version": epoch}

    def study(db, owner, project):
        assert db is control and owner == scope.owner
        if project != scope.project or (revoke_on_recheck and "open" in events):
            raise PermissionError
        events.append("project")

    ledger.authorize.side_effect = authorize
    files = object()
    runtime = SimpleNamespace(
        access=AgentAccess(ledger, config),
        research_store=SimpleNamespace(_study=study),
        kb_store=ledger.kb_store,
        public_source_resolver=None,
        clock=store.clock,
    )

    @contextmanager
    def provider(current, **services):
        assert current == scope and services["files"] is files
        assert isinstance(services["projects"], ProjectStore)
        assert services["projects"].session_access is runtime.access
        events.append("open")
        client = SimpleNamespace(transport=SimpleNamespace(actor=scope.owner))
        try:
            yield host.Workspace(client=client, entries=tuple, simulation=False)
        except PermissionError:
            events.append("rollback")
            raise
        finally:
            events.append("close")

    app = FastAPI()
    auth = AuthService(config, store)
    auth.initialize()
    app.state.workbench_auth = auth
    options = AgentOptions(
        heartbeat_seconds=1,
        disconnect_grace_seconds=1,
        outbox_interval=1,
        stage_executor=False,
        paperguard_workspace=provider,
    )
    _mount_projects(
        app, runtime, options, SimpleNamespace(answer_llm=None), require_agent_member, files=files
    )
    with TestClient(app, base_url=config.workbench_origin) as client:
        client.cookies.set("workbench_session", token)
        client.headers.update({"X-Workspace-Binding": read_binding(csrf_token(token))})
        path = "/api/agent/paperguard/{}/tasks"
        assert client.get(path.format("paper")).json() == {"items": []}
        assert events == ["login", "project", "open", "login", "project", "close"]
        events.clear()
        # The provider must see a revocation before committing its request.
        revoke_on_recheck = True
        assert client.get(path.format("paper")).status_code == 403
        assert events == ["login", "project", "open", "login", "rollback", "close"]
        events.clear()
        assert client.get(path.format("other")).status_code == 403
        assert events == ["login"]
