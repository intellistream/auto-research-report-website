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
    with ThreadPoolExecutor(3) as pool:
        results = list(pool.map(lambda _: client.put(route, json=body), range(3)))
    mine = {"emoji": "👍", "mine": True, "count": 1}
    assert all(r.json() == {"id": first, "reactions": [mine]} for r in results)
    client.app.dependency_overrides[require_member] = lambda: BOB
    both = [dict(mine, count=2)]
    assert client.put(route, json=body).json()["reactions"] == both
    assert client.put(route, json=dict(body, emoji="🧑🏽‍💻")).json()["reactions"] == [
        *both,
        dict(mine, emoji="🧑🏽‍💻"),
    ]
    source = {"source": TARGET["source"]}
    assert client.get(ROUTE, params=source).json()["items"] == [
        {"anchor": TARGET["anchor"], "count": 2, "head": first}
    ]
    for _ in range(2):
        result = client.put(route, json=dict(body, active=False)).json()
        assert result["reactions"][0] == {"emoji": "👍", "mine": False, "count": 1}
    assert client.put(f"{ROUTE}/{reply}/reaction", json=dict(body, emoji="🇨🇳")).is_success
    snapshot = client.get(ROUTE, params=dict(source, head=first)).json()["items"][0]
    assert snapshot["reactions"] == result["reactions"]
    assert "alice" not in str(snapshot["reactions"])
    assert client.get(route, params=dict(TARGET, emoji="👍")).json()["items"] == ["alice"]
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
    assert item["reactions"] == [mine, {"emoji": "🧑🏽‍💻", "mine": False, "count": 1}]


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
    assert rows[0]["reactions"] == [{"emoji": "🎉", "mine": False, "count": 1}]
    assert "reactions" not in rows[1]


def test_bounded_head_lookup_and_scoped_paging(discussion, monkeypatch):
    client, store, first, reply = discussion
    monkeypatch.setattr(topic_comments, "MARKER_PAGE", 3)
    ids = [first]
    source = TARGET["source"]
    with store.transaction(write=True) as db:
        for n in range(1, 8):
            cid = str(uuid4())
            ids.append(cid)
            anchor = TARGET["anchor"].replace("blocks%2F0", f"blocks%2F{n}")
            db.execute(
                "INSERT INTO topic_comments(id,source,anchor,owner,author,body,created,request_key) VALUES(?,?,?,?,?,?,?,?)",
                (
                    cid,
                    source,
                    anchor,
                    ALICE.user_id,
                    "public author",
                    "x" * 1000,
                    "2026-12-01",
                    cid,
                ),
            )
    args = dict(source=source)
    read = []
    while True:
        page = client.get(ROUTE, params=args).json()
        assert 0 < len(page["items"]) <= 3
        assert all(set(r) == {"anchor", "count", "head"} for r in page["items"])
        read.extend(item["head"] for item in page["items"])
        if not page["next"]:
            break
        args["after"] = page["next"]
    assert ids == read
    batch = [ids[6], ids[2]]
    receipts = client.get(ROUTE, params=dict(source=source, head=batch)).json()
    assert [r["id"] for r in receipts["items"]] == batch
    assert all(len(r["text"]) < 1000 for r in receipts["items"])
    other = "page:topics-demo@" + "e" * 64
    for params, status in [
        (dict(source=source, head=[first] * 2), 422),
        (dict(source=source, head=[str(uuid4()) for _ in range(21)]), 422),
        (dict(source=source, head=reply), 404),
        (dict(source=other, head=first), 404),
        (dict(source=other, after=first), 422),
        (dict(TARGET, before=ids[3]), 422),
        (dict(TARGET, head=first), 422),
    ]:
        assert client.get(ROUTE, params=params).status_code == status


def test_author_pages_never_disclose_account_ids_or_return_the_reader(discussion):
    client, store, first, _ = discussion
    route = f"{ROUTE}/{first}/reaction"
    query = dict(TARGET, emoji="🎉")
    assert client.put(route, json=dict(query, active=True)).is_success
    names = [f"name-{n}" for n in range(67)]
    with store.transaction(write=True) as db:
        db.executemany(
            "INSERT INTO topic_comment_reactions(comment_id,emoji,owner,author) VALUES(?,?,?,?)",
            [(first, query["emoji"], f"internal-{n}", name) for n, name in enumerate(names)],
        )
    summary = client.get(ROUTE, params=TARGET).json()["items"][0]["reactions"]
    assert summary == [dict(emoji=query["emoji"], mine=True, count=len(names) + 1)]
    read = []
    while True:
        page = client.get(route, params=query).json()
        assert len(page["items"]) <= 30
        assert "internal-" not in str(page)
        read.extend(page["items"])
        if not page["next"]:
            break
        query["after"] = page["next"]
    assert read == names
    assert client.get(route, params=dict(query, anchor="wrong")).status_code == 404
    assert (
        client.get(route, params=dict(query, source="page:topics-demo@" + "b" * 64)).status_code
        == 404
    )
    assert client.get(route, params=dict(query, after="-2")).status_code == 422
