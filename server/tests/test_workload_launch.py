"""Browser builds are private; transfer works once from a cookie-free terminal."""

import hashlib
import time

import pytest
import test_workbench_auth as auth
import test_workload_receipts as receipts

from research_workbench import workload_launch

members = receipts.members
URL = receipts.ROOT + "/build"


def test_site_transfer(members, monkeypatch):
    other, owner, terminal = members
    key = "a" * 64
    data = {"config": key}
    payload = b"test-only"
    digest = hashlib.sha256(payload).hexdigest()

    async def fake(request):
        assert request == data
        return dict(config=key, fingerprint=digest), payload

    monkeypatch.setattr(workload_launch, "construct", fake)
    with owner:
        monkeypatch.delenv("STUDIO_WEB_PYTHON", raising=False)
        assert owner.post(URL, json=data, headers=auth.csrf(owner)).status_code == 503
        for n in ("PYTHON", "PUBLIC_SOURCES", "DEPS"):
            monkeypatch.setenv("STUDIO_WEB_" + n, "fixture")
        assert owner.post(URL, json=data).status_code == 403
        assert owner.post(URL, json={}, headers=auth.csrf(owner)).status_code == 422
        start = owner.post(URL, json=data, headers=auth.csrf(owner))
        assert start.status_code == 202
        job = URL + "/" + start.json()["id"]
        assert other.get(job).status_code == 404
        for _ in range(100):
            status = owner.get(job)
            if status.json()["state"] != "building":
                break
            time.sleep(0.01)
        cmd = status.json()["command"]
        assert cmd.startswith("python3 -I -S -c ") and digest in cmd
        assert "no-store" in status.headers["cache-control"]
        headers = {"Origin": auth.ORIGIN, "Content-Type": "text/plain"}
        claim = receipts.ROOT + "/claim"
        assert owner.post(claim, content=digest, headers=headers).status_code == 403
        assert terminal.post(claim, content=digest).status_code == 403
        assert terminal.post(claim, content=digest + "x", headers=headers).status_code == 400
        assert terminal.post(claim, content=digest, headers=headers).content == payload
        assert terminal.post(claim, content=digest, headers=headers).status_code == 410
        assert owner.get(job).json()["state"] == "claimed"


def test_no_shell_injection():
    with pytest.raises(ValueError):
        workload_launch.command("https://example.test;echo", "0" * 64)
