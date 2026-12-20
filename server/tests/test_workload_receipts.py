"""Real session cookies, separate browser and terminal clients. No inference or external I/O."""

import hashlib
import sqlite3
from contextlib import closing
from types import SimpleNamespace

import pytest
import test_workbench_auth as auth
from fastapi import FastAPI
from fastapi.testclient import TestClient

from research_workbench.auth import AuthConfig, AuthService, AuthStore
from research_workbench.workload_receipts import build_workload_router

ROOT = "/api/workloads/v1"


def receipt():
    return {
        "version": 1,
        "study": "1" * 32,
        "run": "2" * 32,
        "config": "a" * 64,
        "plan": "b" * 64,
        "inputs": "3" * 64,
        "environment": "4" * 64,
        "conditions": "5" * 64,
        "result": "6" * 64,
        "arm": "off",
        "mod": "test",
        "group": None,
        "planned": 4,
        "success": 2,
        "correct": 2,
        "ttft_ms": 5.0,
        "tpot_ms": None,
        "tail_ms": 30.0,
        "output_tokens": 4,
        "elapsed_ns": 100000000,
    }


@pytest.fixture
def members(tmp_path):
    path = tmp_path / "workbench.sqlite3"
    github = auth.ControlledGitHub()
    service = AuthService(
        AuthConfig(auth.ORIGIN, "id", "secret", bootstrap_github_id=101), AuthStore(path), github
    )
    app = FastAPI()
    service.install(app)
    a, b, cli = [TestClient(app, base_url=auth.ORIGIN, follow_redirects=False) for _ in range(3)]
    root = auth.login(a, github, "admin").json()["member"]["user_id"]
    auth.admit(a, "alice")
    auth.login(b, github, "alice")
    settings = SimpleNamespace(
        database=path, origin=auth.ORIGIN, maintenance=False, feedback_reviewer_ids={root}
    )
    with closing(sqlite3.connect(path)) as control:
        schema = list(control.execute("SELECT name,sql FROM sqlite_master ORDER BY name"))
    app.include_router(build_workload_router(settings))
    with closing(sqlite3.connect(path)) as control:
        assert schema == list(control.execute("SELECT name,sql FROM sqlite_master ORDER BY name"))
    return a, b, cli


def test_owner_reviewer_retraction_and_immutable_duplicate(members):
    a, b, cli = members
    url = ROOT + "/records"
    assert cli.get(url).status_code == 401
    data = receipt()
    assert b.post(url, json=data).status_code == 403

    def post(item):
        return b.post(url, json=item, headers=auth.csrf(b))

    for change in (
        {"correct": 4},
        {"success": 5},
        {"prompt": "never"},
        {"owner": "another"},
        {"activation_verified": True},
        {"output_tokens": -1},
    ):
        assert post(dict(data, **change)).status_code == 422
    assert post(data).json()["duplicate"] is False
    assert post(data).json()["duplicate"] is True
    assert post(dict(data, success=3)).status_code == 409
    assert len(b.get(url).json()["items"]) == 1
    assert not a.get(url).json()["items"]
    assert b.get(url + "?review=true").status_code == 403
    assert not a.get(url + "?review=true").json()["items"][0]["mine"]
    assert a.delete(url + "/" + data["run"], headers=auth.csrf(a)).status_code == 404
    assert b.delete(url + "/" + data["run"], headers=auth.csrf(b)).status_code == 200
    assert not a.get(url + "?review=true").json()["items"]


def test_proof_alone_cannot_write_and_browser_must_confirm(members):
    a, b, cli = members
    proof = "f" * 64
    ticket = {"challenge": hashlib.sha256(proof.encode()).hexdigest()}
    headers = {"Origin": auth.ORIGIN, "Authorization": "Workload " + proof}

    def transfer(data):
        return cli.post(ROOT + "/deposit", headers=headers, json=data)

    def take(user):
        return user.post(ROOT + "/accept", json=ticket, headers=auth.csrf(user))

    assert transfer(receipt()).json()["state"] == "waiting"
    assert cli.post(ROOT + "/accept", json=ticket).status_code == 401
    assert take(b).json()["state"] == "ready"
    assert take(a).status_code == 409
    assert a.post(ROOT + "/deposit", headers=headers, json={}).status_code == 403
    assert transfer(dict(receipt(), prompt="secret")).status_code == 422
    assert transfer(receipt()).json()["state"] == "received"
    assert not b.get(ROOT + "/records").json()["items"]
    assert transfer(receipt()).status_code == 409
    assert take(b).json()["state"] == "saved"
    assert transfer({}).json() == {"state": "saved"}
    assert len(b.get(ROOT + "/records").json()["items"]) == 1


def test_receipts_do_not_change_control_tables(members, tmp_path):
    _, user, _ = members
    path = tmp_path / "workload-receipts.sqlite3"
    url = ROOT + "/records"
    assert user.get(url).json()["items"] == []
    assert not path.exists()
    assert user.post(url, json=receipt(), headers=auth.csrf(user)).status_code == 200
    assert path.stat().st_mode & 0o777 == 0o600
    with closing(sqlite3.connect(tmp_path / "workbench.sqlite3")) as db:
        assert not db.execute(
            "SELECT 1 FROM sqlite_master WHERE name='wb_workload_receipts'"
        ).fetchone()
    assert user.get(url).json()["items"][0]["receipt"] == receipt()


def test_receipt_store_refuses_alias_of_main_database(members, tmp_path):
    _, user, _ = members
    path = tmp_path / "workload-receipts.sqlite3"
    path.symlink_to(tmp_path / "workbench.sqlite3")
    assert user.post(ROOT + "/records", json=receipt(), headers=auth.csrf(user)).status_code == 503
