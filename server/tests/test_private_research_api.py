"""Dedicated private DTOs, same-origin confirmation and additive schema gates."""

import json
from dataclasses import replace

import pytest
import test_deep_material_binding as fx
from fastapi import Request

from research_workbench.agent_skills.private_dispatch import PrivateResearchConfig
from research_workbench.agent_skills.private_research_api import build_private_research_router
from research_workbench.auth.security import cookie
from research_workbench.site_budget import SiteBudget

env, worlds = fx.env, fx.worlds


@pytest.fixture
def private(env):
    e = env
    e.research.site_budget = SiteBudget(e.control, clock=e.now)

    def member(request: Request):
        return e.control.verify_session_authz(
            cookie(request, e.auth_config.cookie_prefix + "session")
        )

    router = build_private_research_router(store=e.manifests, member_dependency=member)
    e.app.include_router(router)
    e.private = router.service
    yield e
    e.private.dispatch.close()


def url(e):
    return f"/api/agent/sessions/{e.session}/private-research/cards"


def body(view, action="act-1"):
    return dict(
        manifestId=view["id"],
        revision=view["revision"],
        digest=view["manifest"]["digest"],
        actionId=action,
    )


def enable(e, monkeypatch):
    e.private.settings = replace(PrivateResearchConfig(), enabled=True)
    monkeypatch.setattr(e.private.dispatch, "available", lambda: True)
    monkeypatch.setattr(e.private.dispatch, "start", lambda *args: None)


def test_off_is_lazy_and_public_unchanged(private):
    e = private
    with e.client() as http:
        assert http.get(url(e)).json() == {"cards": []}
        view = fx.create(e, http, fx.note(e)).json()
        assert http.post(url(e), json=body(view)).status_code == 503
        names = {
            r["name"] for r in e.private_rows("SELECT name FROM sqlite_master WHERE type='table'")
        }
        assert not names & {"private_query_cards", "private_query_attempts"}
        draft = fx.track.create_http_draft(e, http, manifestId=view["id"], manifestRevision=1)
        assert (
            fx.track.confirm_http(http, draft, manifestDigest=draft["manifestDigest"]).status_code
            == 200
        )


def test_private_dto_idempotency_and_symmetric_exclusion(private, monkeypatch):
    e = private
    enable(e, monkeypatch)
    with e.client() as http:
        view = fx.create(e, http, fx.note(e), fx.original(e)).json()
        request = body(view)
        issued = http.post(url(e), json=request)
        assert issued.status_code == 201, issued.text
        card = issued.json()
        assert http.post(url(e), json=request).json() == card
        encoded = json.dumps(card, ensure_ascii=False)
        assert all(
            s not in encoded for s in ("笔记正文", "作者原文", "request_key", "binding", "Grant")
        )
        assert http.get(url(e)).headers["cache-control"] == "no-store"
        assert http.get(url(e)).json()["cards"] == [card]
        public = http.post(
            fx.track.draft_url(e),
            json=dict(
                projectId=e.study["id"],
                query=fx.track.QUERY,
                manifestId=view["id"],
                manifestRevision=1,
            ),
        )
        assert public.status_code == 409
        assert (
            http.post(
                fx.track.draft_url(e), json=dict(projectId=e.study["id"], query=fx.track.QUERY)
            ).status_code
            == 409
        )
        confirm = f"/api/agent/private-research/cards/{card['callId']}/confirm"
        good = dict(challenge=card["challenge"], confirmationHash=card["confirmationHash"])
        assert http.post(confirm, json=good | {"consent": True}).status_code == 422
        assert (
            http.post(confirm, json=good, headers={"Origin": "https://evil.invalid"}).status_code
            == 403
        )
        for _ in range(2):
            response = http.post(confirm, json=good)
            assert response.status_code == 202, response.text
            if _ == 0:
                first = response.json()
            else:
                assert response.json() == first
        assert len(e.rows("SELECT * FROM wb_research_usage")) == 1
        assert not e.rows("SELECT * FROM wb_research_jobs")
        assert e.private_rows("PRAGMA user_version")[0]["user_version"] == 0


def test_public_card_cannot_upgrade(private, monkeypatch):
    e = private
    enable(e, monkeypatch)
    with e.client() as http:
        view = fx.create(e, http, fx.note(e)).json()
        fx.track.create_http_draft(e, http, manifestId=view["id"], manifestRevision=1)
        assert http.post(url(e), json=body(view)).status_code == 409


@pytest.mark.parametrize(
    "change", ["revision", "digest", "actionId", "parent", "privatePacket", "consent"]
)
def test_strict_issue(private, monkeypatch, change):
    e = private
    enable(e, monkeypatch)
    with e.client() as http:
        view = fx.create(e, http, fx.note(e)).json()
        data = body(view)
        data[change] = {
            "revision": True,
            "digest": "x",
            "actionId": "bad space",
            "parent": {"artifactId": "missing", "revision": 1},
        }.get(change, True)
        assert http.post(url(e), json=data).status_code in {404, 409, 422}
        assert not e.rows("SELECT * FROM wb_research_usage")


@pytest.mark.parametrize(
    "change",
    [
        "expired",
        "version",
        "revoked",
        "pending",
        "missing_page",
        "encoding",
        "cross_project",
        "size",
        "challenge",
    ],
)
def test_confirm_preflight_stops_before_reservation(private, monkeypatch, change):
    e = private
    enable(e, monkeypatch)
    sent = []
    monkeypatch.setattr(e.private.dispatch, "start", lambda *args: sent.append(args))
    with e.client() as http:
        view = fx.create(
            e, http, fx.file_pin(e, http, "v1", "private original"), fx.note(e), fx.original(e)
        ).json()
        response = http.post(url(e), json=body(view))
        assert response.status_code == 201, response.text
        card = response.json()
        if change == "expired":
            e.clock[0] += 301
        elif change != "challenge":
            with e.kb.transaction(fx.OWNER) as db:
                db.execute(
                    {
                        "version": "UPDATE local_files SET parse_version='v2'",
                        "revoked": "UPDATE highlight_notes SET deleted_at=1",
                        "pending": "UPDATE local_files SET state='parsing',phase='extracting'",
                        "missing_page": "DELETE FROM local_file_pages",
                        "encoding": "UPDATE kb_nodes SET body=CAST(x'ff' AS TEXT)",
                        "cross_project": "UPDATE local_file_bindings SET target_id='foreign'",
                        "size": "UPDATE kb_nodes SET body=replace(hex(zeroblob(6500)),'0','a')",
                    }[change]
                )
        consent = dict(
            challenge="0" * 32 if change == "challenge" else card["challenge"],
            confirmationHash=card["confirmationHash"],
        )
        result = http.post(
            f"/api/agent/private-research/cards/{card['callId']}/confirm", json=consent
        )
        assert result.status_code in {404, 409}, result.text
        assert not e.rows("SELECT * FROM wb_research_usage") and not sent


def test_expired_unapproved_private_issue_releases_public_draft_marker(private, monkeypatch):
    e = private
    enable(e, monkeypatch)
    with e.client() as http:
        view = fx.create(e, http, fx.note(e)).json()
        assert http.post(url(e), json=body(view)).status_code == 201
        e.clock[0] += 301
        draft = http.post(
            fx.track.draft_url(e),
            json=dict(
                projectId=e.study["id"],
                query=fx.track.QUERY,
                manifestId=view["id"],
                manifestRevision=1,
            ),
        )
        assert draft.status_code == 201, draft.text
        assert not e.rows("SELECT * FROM wb_research_usage")


def test_concurrent_issue_and_confirmation_have_one_identity(private, monkeypatch):
    from concurrent.futures import ThreadPoolExecutor

    from research_workbench.agent_skills.private_research_api import ConfirmCard, IssueCard
    from research_workbench.auth.security import fingerprint

    e = private
    enable(e, monkeypatch)
    token = e.control.create_v4_session(fx.OWNER, absolute_seconds=86400)
    actor = (fx.OWNER, 1, fingerprint(token))
    with e.client(token=token) as http:
        view = fx.create(e, http, fx.note(e)).json()
    with ThreadPoolExecutor(6) as pool:
        cards = list(
            pool.map(lambda _: e.private.issue(actor, e.session, IssueCard(**body(view))), range(6))
        )
        assert all(card == cards[0] for card in cards)
        card = cards[0]
        confirmation = ConfirmCard(
            challenge=card["challenge"], confirmationHash=card["confirmationHash"]
        )
        results = list(
            pool.map(lambda _: e.private.confirm(actor, card["callId"], confirmation), range(6))
        )
    assert all(result == results[0] for result in results)
    assert len(e.rows("SELECT * FROM wb_research_usage")) == 1
    assert len(e.private_rows("SELECT * FROM private_query_cards")) == 1
