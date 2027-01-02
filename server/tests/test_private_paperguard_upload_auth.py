"""PaperGuard through both the host's v4 agent and the scoped sibling-origin boundary."""

import secrets
from contextlib import contextmanager
from types import SimpleNamespace
from uuid import uuid4

import pytest
from test_paperguard_site_auth import FILES, PG, _cors, _post, _site

from research_workbench.agent_storage.control_schema import migrate_control_plane_to_v4


def test_site_private_upload_and_project_membership(tmp_path):
    host = pytest.importorskip("pg_workbench.host")
    opened = []

    @contextmanager
    def provider(scope, *, projects, files):
        opened.append((scope.owner, scope.project))
        actor = SimpleNamespace(transport=SimpleNamespace(actor=scope.owner))
        yield host.Workspace(client=actor, entries=tuple, simulation=False)

    baseline, _ = _site(tmp_path, enabled=False)
    with baseline:
        database = baseline.app.state.workbench_config.database
    migrate_control_plane_to_v4(database)
    client, _ = _site(tmp_path, workspace=provider)
    with client:

        def register(username):
            result = client.post(
                "/auth/local/register",
                headers=PG,
                json={"username": username, "password": secrets.token_urlsafe(24)},
            )
            assert result.status_code == 201
            return result.json()

        owner = register("PaperAuthor")
        read = {**PG, "X-Workspace-Binding": owner["read_binding"]}
        studies = client.post(
            "/api/research/studies",
            headers={**_post(PG, owner), "Idempotency-Key": str(uuid4())},
            json={"name": "Test study"},
        )
        assert studies.status_code == 201
        study = studies.json()["id"]
        tasks = f"/api/agent/paperguard/{study}/tasks"
        assert client.get(tasks, headers=PG).status_code == 401
        response = client.get(tasks, headers=read)
        _cors(response)
        assert response.status_code == 200 and response.json() == {"items": []}
        assert opened == [(owner["member"]["user_id"], study)]
        params = {"studyId": study, "filename": "sample.txt"}
        content = b"Controlled local file for testing."
        upload = {**PG, "Idempotency-Key": str(uuid4()), "Content-Type": "application/octet-stream"}
        assert client.post(FILES, headers=upload, params=params, content=content).status_code == 403
        accepted = client.post(FILES, headers=_post(upload, owner), params=params, content=content)
        _cors(accepted)
        assert accepted.status_code == 202
        detail = FILES + "/" + accepted.json()["file"]["fileId"]
        assert client.get(detail, params={"studyId": study}, headers=read).status_code == 200
        assert client.get(detail + "/original", headers=read).status_code == 403

        other = register("OtherReader")
        other_read = {**PG, "X-Workspace-Binding": other["read_binding"]}
        assert client.get(tasks, headers=read).status_code == 401
        assert client.get(tasks, headers=other_read).status_code == 404
        assert client.get(detail, headers=other_read).status_code == 404
        assert opened == [(owner["member"]["user_id"], study)]


def test_project_report_routes_require_membership_binding_and_csrf(tmp_path):
    pytest.importorskip("pg_workbench.project_reports")
    calls = []

    def summary(scope, *, projects, files, key, issue):
        calls.append((scope.owner, scope.project, key, issue))
        return {"issued": issue}

    baseline, _ = _site(tmp_path, enabled=False)
    with baseline:
        database = baseline.app.state.workbench_config.database
    migrate_control_plane_to_v4(database)
    client, _ = _site(tmp_path, reports=SimpleNamespace(summary=summary))
    with client:

        def register(name):
            return client.post(
                "/auth/local/register",
                headers=PG,
                json={"username": name, "password": secrets.token_urlsafe(24)},
            ).json()

        author = register("SignerAuthor")
        study = client.post(
            "/api/research/studies",
            headers={**_post(PG, author), "Idempotency-Key": str(uuid4())},
            json={"name": "Controlled report"},
        ).json()["id"]
        task = "d" * 64
        path = f"/api/agent/paperguard/{study}/tasks/{task}"
        signed, issue = path + "/signed", path + "/issue"
        assert client.get(signed, headers=PG).status_code == 401
        assert client.post(issue, headers=PG, json={}).status_code == 403
        assert (
            client.post(issue, headers=_post(PG, author), json={"id": "ignored"}).status_code == 422
        )
        assert not calls
        status = client.get(signed, headers={**PG, "X-Workspace-Binding": author["read_binding"]})
        result = client.post(issue, headers=_post(PG, author), json={})
        for response in (status, result):
            _cors(response)
        assert status.json() == {"issued": False}
        assert result.json() == {"issued": True}
        other = register("AnotherAuthor")
        assert (
            client.get(
                signed, headers={**PG, "X-Workspace-Binding": other["read_binding"]}
            ).status_code
            == 404
        )
        assert client.post(issue, headers=_post(PG, other), json={}).status_code == 404
        assert calls == [
            (author["member"]["user_id"], study, task, write) for write in (False, True)
        ]
