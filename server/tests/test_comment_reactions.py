"""Discussion reactions through the real feedback router and file-backed SQLite."""

from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from uuid import uuid4

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from research_workbench import topic_comments
from research_workbench.auth.models import CurrentMember
from research_workbench.auth.service import require_member
from research_workbench.feedback_api import build_feedback_router
from research_workbench.feedback_store import FeedbackStore

ROUTE = "/api/feedback/v1/topic-comments"
TARGET = {
    "source": "page:topics-demo@" + "a" * 64,
    "anchor": "pub-sel:v1?ptr=%2Fblocks%2F0&s=0&e=2",
}
ALICE = CurrentMember("internal-id-1", 11, "alice", False, "active", 1, 1)
BOB = CurrentMember("internal-id-2", 22, "bob", False, "active", 1, 1)


@pytest.fixture
def discussion(tmp_path):
    folder = tmp_path / "site"
    folder.mkdir()
    store = FeedbackStore(folder)
    first, reply = str(uuid4()), str(uuid4())
    # A deployed v7 database must retain its original comments and anchors.
    with store.transaction(write=True) as db:
        db.execute("DROP TABLE topic_comment_reactions")
        db.execute("PRAGMA user_version=7")
        for cid in (first, reply):
            db.execute(
                """INSERT INTO topic_comments(id, source, anchor, owner, author, body, created, request_key)
                   VALUES (?,?,?,?,?,?,?,?)""",
                (cid, *TARGET.values(), ALICE.user_id, "alice", "text", "2026-12-01", cid),
            )
    store = FeedbackStore(folder)
    app = FastAPI()
    app.include_router(build_feedback_router(store, None, set()))
    app.dependency_overrides[require_member] = lambda: ALICE
    with TestClient(app) as client:
        yield client, store, first, reply


def test_reactions_are_per_message_idempotent_and_member_scoped(discussion, monkeypatch):
    client, store, first, reply = discussion
    route = f"{ROUTE}/{first}/reaction"
    body = dict(TARGET, emoji="👍", active=True)
    assert len(topic_comments.supported_emoji()) == 3963
    with ThreadPoolExecutor(3) as pool:
        results = list(pool.map(lambda _: client.put(route, json=body), range(3)))
    mine = {"emoji": "👍", "mine": True, "others": []}
    assert all(r.json() == {"id": first, "reactions": [mine]} for r in results)
    client.app.dependency_overrides[require_member] = lambda: BOB
    both = [dict(mine, others=["alice"])]
    assert client.put(route, json=body).json()["reactions"] == both
    assert client.put(route, json=dict(body, emoji="🧑🏽‍💻")).json()["reactions"] == [
        *both,
        dict(mine, emoji="🧑🏽‍💻"),
    ]
    source = {"source": TARGET["source"]}
    assert client.get(ROUTE, params=source).json()["items"] == [
        {"anchor": TARGET["anchor"], "count": 2}
    ]
    for _ in range(2):
        result = client.put(route, json=dict(body, active=False)).json()
        assert result["reactions"][0] == {"emoji": "👍", "mine": False, "others": ["alice"]}
    assert client.put(f"{ROUTE}/{reply}/reaction", json=dict(body, emoji="🇨🇳")).is_success
    snapshot = client.get(ROUTE, params=dict(source, preview=True)).json()["items"][0]
    assert snapshot["count"] == 2 and snapshot["reactions"] == result["reactions"]
    assert "internal-id" not in str(snapshot)
    # Pagination and reopening the database must keep the two comments distinct.
    monkeypatch.setattr(topic_comments, "PAGE_SIZE", 1)
    page = client.get(ROUTE, params=TARGET).json()
    assert page["items"][0]["reactions"] == [dict(mine, emoji="🇨🇳")]
    assert (
        client.get(ROUTE, params=dict(TARGET, before=page["next"])).json()["items"][0]["id"]
        == first
    )
    reopened = FeedbackStore(store.path.parent.parent)
    item = topic_comments.read(reopened, **TARGET, before=reply, user_id=ALICE.user_id)["items"][0]
    assert item["reactions"] == [mine, {"emoji": "🧑🏽‍💻", "mine": False, "others": ["bob"]}]


def test_reactions_reject_wrong_target_invalid_emoji_and_readers(discussion):
    client, _, first, _ = discussion
    route = f"{ROUTE}/{first}/reaction"
    body = dict(TARGET, emoji="🎉", active=True)
    for invalid in ["👍👍", "hello", "🏾", "", "👍\n", "🎉" * 33]:
        assert client.put(route, json=dict(body, emoji=invalid)).status_code == 422
    assert client.put(route, json=dict(body, owner=BOB.user_id)).status_code == 422
    assert client.put(route, json=dict(body, anchor="wrong")).status_code == 404
    assert (
        client.put(route, json=dict(body, source="page:topics-demo@" + "b" * 64)).status_code == 404
    )
    assert client.put(f"{ROUTE}/{uuid4()}/reaction", json=body).status_code == 404
    assert client.put(route, json=body).is_success
    client.app.dependency_overrides[require_member] = lambda: replace(BOB, role="viewer")
    for active in (True, False):
        assert client.put(route, json=dict(body, active=active)).status_code == 403
    rows = client.get(ROUTE, params=TARGET).json()["items"]
    assert rows[0]["reactions"] == [{"emoji": "🎉", "mine": False, "others": ["alice"]}]
    assert "reactions" not in rows[1]
