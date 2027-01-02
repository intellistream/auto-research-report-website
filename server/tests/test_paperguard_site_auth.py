"""The sibling site uses real sessions on the host, with an isolated browser audience."""

import base64
import hashlib
import secrets
from types import SimpleNamespace
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi.testclient import TestClient
from test_local_auth_and_migration import QuietDispatcher
from test_workbench_auth import ControlledGitHub, finish, start

from research_workbench.app import create_app
from research_workbench.auth import AuthConfig
from research_workbench.auth.paperguard import GRANT, LOGIN, SITE, WORKBENCH
from research_workbench.config import WorkbenchConfig

PG = {"Origin": SITE, "Sec-Fetch-Site": "same-site"}
WB = {"Origin": WORKBENCH, "Sec-Fetch-Site": "same-origin"}
TASKS = "/api/agent/paperguard/sample-project/tasks"
FILES = "/api/agent/local-files"
KEY = "a" * 64


def _site(tmp_path, *, origin=WORKBENCH, enabled=True, workspace=None, reports=None):
    def provider(*args, **kwargs):
        raise AssertionError("Auth should not open any paper")

    provider.directory = SimpleNamespace(root=tmp_path / "private")
    github = ControlledGitHub()
    app = create_app(
        config=WorkbenchConfig(origin, tmp_path / "site", minimum_free_bytes=0),
        auth_config=AuthConfig(
            origin, "controlled-client", secrets.token_urlsafe(24), bootstrap_github_id=101
        ),
        github=github,
        dispatcher_factory=QuietDispatcher,
        paperguard_workspace=(workspace or provider) if enabled else None,
        paperguard_reports=reports,
    )
    return TestClient(app, base_url=origin, follow_redirects=False), github


@pytest.fixture
def site(tmp_path):
    client, github = _site(tmp_path)
    with client:
        yield client, github


def _cors(response):
    assert response.headers["access-control-allow-origin"] == SITE
    assert response.headers["access-control-allow-credentials"] == "true"
    assert "Origin" in response.headers["vary"]
    assert response.headers["cache-control"] == "no-store"


def _post(headers, session):
    return {**headers, "X-CSRF-Token": session["csrf_token"]}


def test_register_login_studies_logout_and_grant(site, tmp_path, monkeypatch):
    from research_workbench import paperguard_grant

    client, _ = site
    signed = []

    def sign(root, member, challenge):
        signed.append((root, member.user_id, challenge))
        return "test-assertion"

    monkeypatch.setattr(paperguard_grant, "_sign", sign)
    local = {"username": "WorkAlice", "password": secrets.token_urlsafe(24)}
    paper = {"username": "PaperAlice", "password": secrets.token_urlsafe(24)}
    work = client.post("/auth/local/register", headers=WB, json=local).json()
    assert work["authenticated"]
    first = client.get("/api/session", headers=PG)
    _cors(first)
    assert first.status_code == 401
    result = client.post("/auth/local/register", headers=PG, json=paper)
    assert result.status_code == 201
    _cors(result)
    assert "Cookie" in result.headers["vary"]
    session = result.json()
    assert session["member"]["user_id"] != work["member"]["user_id"]
    for name in ("session", "notice", "oauth"):
        cookie = next(
            row
            for row in result.headers.get_list("set-cookie")
            if row.startswith(f"__Host-paperguard_{name}=")
        )
        assert all(flag in cookie for flag in ("Secure", "HttpOnly", "Path=/", "SameSite=lax"))
        assert "Domain=" not in cookie
    for path in ("/api/session", "/auth/session"):
        assert client.get(path, headers=PG).json() == session
        assert client.get(path, headers=WB).json() == work

    studies = "/api/research/studies"
    confirmed = {**PG, "X-Workspace-Binding": session["read_binding"]}
    assert client.get(studies, headers=confirmed).status_code == 200
    assert (
        client.get(studies, headers={**PG, "X-Workspace-Binding": work["read_binding"]}).status_code
        == 401
    )
    assert client.post(studies, headers=PG, json={"name": "paper"}).status_code == 403
    assert client.post(
        studies,
        headers={**_post(PG, session), "Idempotency-Key": "paper-create"},
        json={"name": "paper"},
    ).is_success
    assert "paper" in client.get(studies, headers=confirmed).text
    assert "paper" not in client.get(studies, headers=WB).text

    body = {"challenge": secrets.token_urlsafe(32)}
    for headers in (PG, _post(PG, work), _post(WB, work)):
        assert client.post(GRANT, headers=headers, json=body).status_code == 403
    assert not signed
    grant = client.post(GRANT, headers=_post(PG, session), json=body)
    _cors(grant)
    assert grant.json() == {"grant": "test-assertion"}
    assert signed == [(tmp_path / "private", session["member"]["user_id"], body["challenge"])]
    assert client.post("/api/session/logout", headers=_post(PG, session)).status_code == 204
    assert client.get("/api/session", headers=PG).status_code == 401
    assert client.get("/api/session", headers=WB).json() == work
    relogin = client.post("/auth/local/login", headers=PG, json=paper)
    assert relogin.status_code == 200
    assert relogin.json()["member"] == session["member"]
    assert relogin.json()["csrf_token"] != session["csrf_token"]


def test_session_is_bound_to_its_site_on_the_server(site):
    client, _ = site
    account = {"username": "SharedAccount", "password": secrets.token_urlsafe(24)}
    assert client.post("/auth/local/register", headers=PG, json=account).status_code == 201
    assert client.get("/api/session").status_code == 401
    assert client.post("/auth/local/login", headers=WB, json=account).status_code == 200
    names = ["__Host-workbench_session", "__Host-paperguard_session"]
    work, paper = (client.cookies[name] for name in names)
    assert work != paper
    client.cookies.clear()
    for name, value in zip(names, [paper, work], strict=True):
        client.cookies.set(name, value, domain=urlsplit(WORKBENCH).hostname)
    for headers in (WB, PG):
        assert client.get("/api/session", headers=headers).status_code == 401


def test_preflights_only_cover_panel_file_and_session_contract(site):
    client, _ = site
    reads = [
        "/api/session",
        "/auth/session",
        "/api/research/studies",
        FILES + "/931ba75d-223c-40da-a2bc-1f9cff6f8b51",
        TASKS,
        TASKS + "/" + KEY,
        *(
            f"{TASKS}/{KEY}/{suffix}"
            for suffix in (
                "progress",
                "submission",
                "signed",
                "history",
                "compare/" + KEY,
                "source/" + KEY,
                "source/" + KEY + "/3",
                "notes/" + KEY,
            )
        ),
    ]
    writes = [
        "/auth/local/login",
        "/auth/local/register",
        "/api/session/logout",
        GRANT,
        "/api/research/studies",
        FILES,
        TASKS,
        TASKS + "/intake/" + KEY,
        *(
            f"{TASKS}/{KEY}/{suffix}"
            for suffix in (
                "registration",
                "issue",
                "start",
                "read",
                "preview",
                "pdf",
                "notes/" + KEY,
            )
        ),
    ]
    names = "Content-Type, X-CSRF-Token, X-Workspace-Binding, Idempotency-Key"
    for method, paths in (("GET", reads), ("POST", writes)):
        for path in paths:
            response = client.options(
                path,
                headers={
                    **PG,
                    "Access-Control-Request-Method": method,
                    "Access-Control-Request-Headers": names,
                },
            )
            _cors(response)
            assert response.status_code == 204
            assert response.headers["access-control-allow-methods"] == method
            assert response.headers["access-control-allow-headers"] == names.lower()

    for method, path in (
        ("GET", "/auth/me"),
        ("GET", "/api/admin/members"),
        ("GET", "/auth/github/login"),
        ("GET", FILES),
        ("GET", FILES + "/limits"),
        ("POST", "/api/session/logout-all"),
        ("GET", TASKS + "/" + KEY + "/pdf"),
        ("GET", TASKS + "/" + KEY + "/issue"),
        ("POST", TASKS + "/" + KEY + "/signed"),
        ("POST", TASKS + "/" + KEY + "/history"),
        ("GET", TASKS + "/" + KEY[:-1] + "/history"),
        ("GET", TASKS + "/" + KEY + "/history/raw"),
        ("GET", TASKS + "/" + KEY[:-1] + "/signed"),
        ("POST", TASKS + "/" + KEY.upper() + "/issue"),
        ("GET", TASKS + "/" + KEY + "/signed/raw"),
        ("POST", TASKS + "/" + KEY + "/future"),
        ("DELETE", TASKS),
        ("POST", "/api/session"),
    ):
        for response in (
            client.options(path, headers={**PG, "Access-Control-Request-Method": method}),
            client.request(method, path, headers=PG),
        ):
            assert response.status_code == 403
            assert "access-control-allow-origin" not in response.headers
    for other in (
        {"Access-Control-Request-Headers": "Authorization"},
        {"Access-Control-Request-Headers": "X-CSRF-Token, x-csrf-token"},
        {"Access-Control-Request-Headers": "X-Extra"},
        {"Sec-Fetch-Site": "cross-site"},
        {"Origin": "https://other.sage.org.ai"},
        {"Origin": "null"},
    ):
        response = client.options(
            FILES, headers={**PG, "Access-Control-Request-Method": "POST", **other}
        )
        assert response.status_code == 403
        assert "access-control-allow-origin" not in response.headers
    response = client.get("/api/session", headers=PG)
    assert response.headers["access-control-expose-headers"] == "Content-Disposition"


def _begin(client):
    response = client.get(
        LOGIN, headers={**PG, "Sec-Fetch-Mode": "navigate"}, params={"return_to": "/admin"}
    )
    assert response.status_code == 302
    assert "access-control-allow-origin" not in response.headers
    assert "__Host-paperguard_oauth=" in response.headers["set-cookie"]
    fields = parse_qs(urlsplit(response.headers["location"]).query)
    return fields["state"][0], fields["code_challenge"][0]


def test_github_redirect_and_parallel_host_flow(site):
    client, github = site
    state_w = start(client)
    state, challenge = _begin(client)
    assert state.startswith("pg.") and not state_w.startswith("pg.")
    response = finish(client, github, state, "admin")
    assert response.status_code == 303
    assert response.headers["location"] == SITE + "/"
    assert len(github.exchanges) == 1
    verifier = github.exchanges[0][1]
    assert challenge == base64.urlsafe_b64encode(
        hashlib.sha256(verifier.encode()).digest()
    ).decode().rstrip("=")
    assert client.get("/api/session", headers=PG).json()["member"]["github_id"] == 101
    assert client.get("/api/session").status_code == 401
    replay = finish(client, github, state, "admin")
    assert replay.status_code == 303 and replay.headers["location"] == SITE + "/"
    assert len(github.exchanges) == 1
    work = finish(client, github, state_w, "admin")
    assert work.status_code == 303 and work.headers["location"] == "/research"
    assert client.get("/api/session").json()["member"]["github_id"] == 101
    assert client.cookies["__Host-paperguard_session"] != client.cookies["__Host-workbench_session"]


@pytest.mark.parametrize(
    "outcome,code", [("cancel", "oauth_failed"), ("outsider", "member_not_allowed")]
)
def test_github_failure_and_notice_stay_on_paper_site(site, outcome, code):
    client, github = site
    state, _ = _begin(client)
    if outcome == "cancel":
        response = client.get(
            "/auth/github/callback", params={"state": state, "error": "access_denied"}
        )
    else:
        response = finish(client, github, state, outcome)
    assert response.status_code == 303
    assert response.headers["location"] == SITE + "/"
    assert "__Host-paperguard_notice=" in response.headers["set-cookie"]
    assert client.get("/api/session").status_code == 401
    assert client.get("/api/session", headers=PG).json()["detail"]["code"] == code
    assert client.get("/api/session", headers=PG).status_code == 401


@pytest.mark.parametrize(
    "origin,enabled", [(WORKBENCH, False), ("https://other.example.test", True)]
)
def test_disabled_outside_fixed_workbench_with_provider(tmp_path, origin, enabled):
    client, _ = _site(tmp_path, origin=origin, enabled=enabled)
    with client:
        assert client.get(LOGIN).status_code == 404
        response = client.get("/api/session", headers=PG)
        assert response.status_code == 403
        assert "access-control-allow-origin" not in response.headers
