"""Current public research GET contract; no private runner or terminal endpoint."""

import copy
import hashlib
import json
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest
import test_deep_material_binding as binding
import test_nature_skills_confirm_and_start_http as host
import test_research_skill_and_outbox as track
from fastapi.testclient import TestClient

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


def assert_raw_confirmation(original, current, confirmed_card):
    """IDs vary between creations, but no raw identity/value/order may drift on GET."""
    for field in ("id", "projectId", "sessionId", "revision"):
        assert current[field] == original[field], f"view.{field} changed"
    expected, actual = original["manifest"], current["manifest"]
    assert actual is not None
    assert confirmed_card["manifestId"] == original["id"]
    assert confirmed_card["manifestRevision"] == original["revision"]
    assert actual["digest"] == expected["digest"] == confirmed_card["manifestDigest"], (
        "manifest.digest changed"
    )
    # Compare before normalized() sorts by ID or replaces either digest.
    assert [(m["evidenceId"], m["pinnedRevision"]) for m in actual["materials"]] == [
        (m["evidenceId"], m["pinnedRevision"]) for m in expected["materials"]
    ], "material identity/version/order changed"
    for index, (fixed, read) in enumerate(
        zip(expected["materials"], actual["materials"], strict=True)
    ):
        for field in ("evidenceId", "sourceKey", "pinnedRevision", "contentDigest", "locator"):
            assert read[field] == fixed[field], f"materials[{index}].{field} changed"
        for field in ("textDigest", "textBytes"):
            assert (field in read, read.get(field)) == (field in fixed, fixed.get(field)), (
                f"materials[{index}].{field} changed"
            )
        assert read == fixed, f"materials[{index}] changed"
    # Preserve every other field and receipt in the original declaration as well.
    assert actual == expected, "raw manifest changed"
    assert current["receipts"] == original["receipts"], "raw receipts changed"


def test_confirmed_public_history_get_stays_initial_and_revocation_erases_scope(env):
    with env.client() as http:
        selected, excluded = binding.note(env), binding.note(env)
        card, initial = binding.bind(env, http, selected, excluded | {"selected": False})
        confirmed = track.confirm_http(http, card, manifestDigest=card["manifestDigest"])
        assert confirmed.status_code == 200, confirmed.text
        assert confirmed.json()["privateContext"] == "not_sent"
        assert confirmed.json()["reused"] is False
        # Hash the known synthetic note bytes with the standard library, never a
        # production digest helper. Excluded notes must have no text fingerprint.
        for material in initial["manifest"]["materials"]:
            if material["selected"]:
                text = "笔记正文".encode("utf-8")
                assert material["textDigest"] == hashlib.sha256(text).hexdigest()
                assert material["textBytes"] == len(text)
            else:
                assert "textDigest" not in material and "textBytes" not in material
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
        confirmation_read = http.get(path)
        assert confirmation_read.status_code == 200, confirmation_read.text
        confirmation_original = confirmation_read.json()
        assert_raw_confirmation(initial, confirmation_original, confirmed.json())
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
            assert_raw_confirmation(initial, view, confirmed.json())
            assert view == confirmation_original
            assert view["state"] == "confirmed" and not view["canConfirm"]
            assert view["receipts"] == view["manifest"]["receipts"] == initial["receipts"]
            assert {r["status"] for r in view["receipts"]} == {"not_sent"}
            assert all(r["consumedDigest"] is None for r in view["receipts"])
            assert normalized(view, identities) == fixture["confirmed"]
        replay = track.confirm_http(http, card, manifestDigest=card["manifestDigest"])
        assert replay.status_code == 200, replay.text
        assert replay.json()["reused"] is True
        assert replay.json()["jobId"] == confirmed.json()["jobId"]
        assert replay.json()["manifestDigest"] == confirmed.json()["manifestDigest"]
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


@pytest.mark.parametrize("read_number", [2, 3], ids=["reopen", "fetch-again"])
@pytest.mark.parametrize(
    "fault, expected_error, hidden_by_normalization",
    [
        ("manifest_digest", "manifest.digest changed", True),
        ("content_digest", "contentDigest changed", True),
        ("text_digest", "textDigest changed", False),
        ("missing_text_digest", "textDigest changed", False),
        ("evidence_id", "material identity/version/order changed", False),
        ("pinned_revision", "material identity/version/order changed", False),
        ("material_order", "material identity/version/order changed", True),
    ],
)
def test_history_rejects_raw_get_drift_before_normalization(
    env, monkeypatch, read_number, fault, expected_error, hidden_by_normalization
):
    real_get, reads, injected = TestClient.get, [], []

    def changed_same_length(value):
        changed = value[:-1] + ("0" if value[-1] != "0" else "1")
        assert changed != value and len(changed) == len(value)
        return changed

    def read_then_corrupt(client, url, *args, **kwargs):
        response = real_get(client, url, *args, **kwargs)
        if not str(url).startswith("/api/agent/material-manifests/"):
            return response
        assert response.status_code == 200, response.text
        reads.append(url)
        if len(reads) != read_number:
            return response
        original = response.json()
        changed = copy.deepcopy(original)
        manifest = changed["manifest"]
        item = next(m for m in manifest["materials"] if m["selected"])
        if fault == "manifest_digest":
            manifest["digest"] = changed_same_length(manifest["digest"])
        elif fault == "content_digest":
            item["contentDigest"] = changed_same_length(item["contentDigest"])
        elif fault == "text_digest":
            item["textDigest"] = changed_same_length(item["textDigest"])
        elif fault == "missing_text_digest":
            del item["textDigest"]
        elif fault == "evidence_id":
            item["evidenceId"] = changed_same_length(item["evidenceId"])
        elif fault == "pinned_revision":
            item["pinnedRevision"] = changed_same_length(item["pinnedRevision"])
        elif fault == "material_order":
            manifest["materials"].reverse()
            assert manifest["materials"] != original["manifest"]["materials"]
        else:
            raise AssertionError("Unknown test fault")
        injected.append((original, changed))
        return httpx.Response(
            response.status_code, json=changed, headers=response.headers, request=response.request
        )

    monkeypatch.setattr(TestClient, "get", read_then_corrupt)
    # Run the actual history test, including its raw check before its old snapshot.
    with pytest.raises(AssertionError, match=expected_error):
        test_confirmed_public_history_get_stays_initial_and_revocation_erases_scope(env)
    assert len(injected) == 1 and len(reads) == read_number
    original, changed = injected[0]
    assert (normalized(original, {}) == normalized(changed, {})) is hidden_by_normalization
