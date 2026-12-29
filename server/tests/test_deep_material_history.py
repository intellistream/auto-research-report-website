"""Current public research GET contract; no private runner or terminal endpoint."""

import json
from pathlib import Path
from types import SimpleNamespace

import test_deep_material_binding as binding
import test_nature_skills_confirm_and_start_http as host
import test_research_skill_and_outbox as track

from research_workbench.auth.security import fingerprint

worlds, env, no_network = binding.worlds, binding.env, binding.no_network
site = host.site
FIXTURE = (
    Path(__file__).resolve().parents[2] / "src/pages/workbench-deep-material-history-fixture.json"
)


def normalized(view, identities):
    """Keep every response field; replace random IDs and ID-dependent hashes; sort by normalized ID."""
    if isinstance(view, dict):
        return {
            key: ("a" * 64 if key == "digest" else "b" * 64)
            if key in {"digest", "contentDigest"}
            else normalized(value, identities)
            for key, value in view.items()
        }
    if isinstance(view, list):
        items = [normalized(value, identities) for value in view]
        return (
            sorted(items, key=lambda item: item["evidenceId"])
            if items and all(isinstance(item, dict) and "evidenceId" in item for item in items)
            else items
        )
    return identities.get(view, view) if isinstance(view, str) else view


def test_confirmed_public_history_get_stays_initial_and_revocation_erases_scope(env):
    with env.client() as http:
        selected, excluded = binding.note(env), binding.note(env)
        card, initial = binding.bind(env, http, selected, excluded | {"selected": False})
        confirmed = track.confirm_http(http, card, manifestDigest=card["manifestDigest"])
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["privateContext"] == "not_sent"
        identities = {
            track.OWNER: "owner",
            env.study["id"]: "p1",
            env.session: "s1",
            initial["id"]: "m1",
            selected["evidenceId"]: "selected-note",
            excluded["evidenceId"]: "excluded-note",
            "note:" + selected["evidenceId"]: "note:selected-note",
            "note:" + excluded["evidenceId"]: "note:excluded-note",
        }
        fixture = json.loads(FIXTURE.read_text())
        path = "/api/agent/material-manifests/" + initial["id"]
        for _ in range(2):
            history = http.get(track.cards_url(env))
            assert history.status_code == 200, history.text
            restored = history.json()["cards"][0]
            assert restored["status"] == "confirmed"
            assert restored["manifestId"] == initial["id"]
            assert restored["manifestDigest"] == initial["manifest"]["digest"]
            assert restored["privateContext"] == "not_sent"
            response = http.get(path)
            assert response.status_code == 200, response.text
            assert response.headers["cache-control"] == "no-store"
            view = response.json()
            assert view["state"] == "confirmed" and not view["canConfirm"]
            assert view["receipts"] == view["manifest"]["receipts"] == initial["receipts"]
            assert {r["status"] for r in view["receipts"]} == {"not_sent"}
            assert all(r["consumedDigest"] is None for r in view["receipts"])
            assert normalized(view, identities) == fixture["confirmed"]
        assert len(env.rows("SELECT * FROM wb_research_usage")) == 1
        assert env.rows("SELECT * FROM wb_agent_calls") == []
        # A new read under current permission cannot expose the old snapshot.
        env.kb._record_revocation(track.OWNER, "note", selected["evidenceId"])
        revoked = http.get(path)
        assert revoked.status_code == 200, revoked.text
        assert normalized(revoked.json(), identities) == fixture["revoked"]
        assert revoked.json()["manifest"] is None
        assert revoked.json()["unsupported"] == []
        assert {r["reason"] for r in revoked.json()["receipts"]} == {"manifest_revoked"}
        assert all(r["consumedDigest"] is None for r in revoked.json()["receipts"])
        assert all(
            field not in revoked.text for field in ("sourceKey", "textDigest", "contentDigest")
        )


def test_current_host_denies_revoked_login_without_the_old_manifest(site):
    # Use the production host's authentication dependency and exception mapping.
    # The smaller binding fixture above intentionally does not install them.
    assert host.OWNER == track.OWNER
    note = binding.note(SimpleNamespace(kb=site.store.kb, study={"id": site.project}))
    response = site.client.post(
        site.path + "/material-manifests",
        json={
            "projectId": site.project,
            "query": "Synthetic history question",
            "days": 7,
            "mode": "deep_research",
            "selections": [note],
        },
    )
    assert response.status_code == 201, response.text
    initial = response.json()
    path = "/api/agent/material-manifests/" + initial["id"]
    before = site.client.get(path)
    assert before.status_code == 200, before.text
    assert before.json()["manifest"] is not None
    token = site.client.headers["Cookie"].split("=", 1)[1]
    with site.store.control.transaction() as db:
        db.execute("DELETE FROM wb_auth_sessions WHERE token_hash=?", (fingerprint(token),))
    denied = site.client.get(path)
    assert denied.status_code == 401, denied.text
    assert all(
        value not in denied.text
        for value in (note["evidenceId"], initial["manifest"]["digest"], "textDigest", "sourceKey")
    )
    assert site.go.calls == []
