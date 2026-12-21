"""Member discussions on versioned public topics and daily reports, isolated from private feedback."""

import json
from functools import cache
from hashlib import sha256
from importlib.resources import files
from uuid import uuid4

from .feedback_store import FeedbackError, timestamp
from .public_content_source import decode_public_anchor, parse_source_identity

PAGE_SIZE = 50


def check_reader_source(source):
    kind, key, _ = parse_source_identity(source)
    if kind in {"topic", "daily"}:
        return
    if kind != "page" or not (key == "topics" or key.startswith(("topics-", "reports-"))):
        raise FeedbackError(422, "invalid_topic")


@cache
def supported_emoji():
    catalog = json.loads(files(__package__).joinpath("comment_emoji.json").read_text("utf-8"))
    return frozenset(emoji for group in catalog["groups"].values() for emoji, _ in group)


def with_reactions(db, items, user_id):
    # Only load reactions for the visible messages. The preview can span many anchors.
    for offset in range(0, len(items), 500):
        batch = {item["id"]: item for item in items[offset : offset + 500]}
        groups = {}
        placeholders = ",".join("?" for _ in batch)
        rows = db.execute(
            f"""SELECT comment_id, emoji, owner, author FROM topic_comment_reactions
                WHERE comment_id IN ({placeholders}) ORDER BY rowid""",
            tuple(batch),
        )
        for cid, emoji, owner, author in rows:
            if (cid, emoji) not in groups:
                group = {"emoji": emoji, "mine": False, "others": []}
                groups[cid, emoji] = group
                batch[cid].setdefault("reactions", []).append(group)
            group = groups[cid, emoji]
            if user_id == owner:
                group["mine"] = True
            else:
                group["others"].append(author)
    return items


def react(store, member, comment_id, *, source, anchor, emoji, active):
    check_reader_source(source)
    if emoji not in supported_emoji():
        raise FeedbackError(422, "invalid_emoji")
    with store.transaction(write=True) as db:
        if not db.execute(
            "SELECT 1 FROM topic_comments WHERE id=? AND source=? AND anchor=?",
            (comment_id, source, anchor),
        ).fetchone():
            raise FeedbackError(404, "comment_not_found")
        key = (comment_id, emoji, member.user_id)
        if active:
            db.execute(
                """INSERT INTO topic_comment_reactions(comment_id, emoji, owner, author)
                   VALUES (?,?,?,?) ON CONFLICT(comment_id, emoji, owner) DO NOTHING""",
                (*key, member.public()["display_name"] or "成员"),
            )
        else:
            db.execute(
                "DELETE FROM topic_comment_reactions WHERE comment_id=? AND emoji=? AND owner=?",
                key,
            )
        return with_reactions(db, [{"id": comment_id, "reactions": []}], member.user_id)[0]


def read(store, source, anchor, before, user_id, *, preview=False):
    check_reader_source(source)
    with store.transaction() as db:
        if anchor is None and preview:
            # The open sidebar shows the first message of each discussion. Keep
            # replies and full bodies behind the existing paginated anchor query.
            rows = db.execute(
                """WITH threads AS (
                       SELECT anchor, min(seq) AS first_seq, count(*) AS count
                       FROM topic_comments WHERE source=? GROUP BY anchor
                   )
                   SELECT t.anchor, t.count, c.id, c.author, c.created AS createdAt,
                          substr(c.body, 1, 160) AS text
                   FROM threads t JOIN topic_comments c ON c.seq=t.first_seq
                   ORDER BY t.first_seq""",
                (source,),
            )
            return {"items": with_reactions(db, [dict(row) for row in rows], user_id), "next": None}

        if anchor is None:
            rows = db.execute(
                """SELECT anchor, count(*) AS count FROM topic_comments
                   WHERE source=? GROUP BY anchor ORDER BY max(seq) DESC""",
                (source,),
            )
            return {"items": [dict(row) for row in rows], "next": None}

        decode_public_anchor(anchor)
        rows = db.execute(
            """SELECT id, author, body AS text, created AS createdAt FROM topic_comments
               WHERE source=? AND anchor=? AND seq < coalesce(
                   (SELECT seq FROM topic_comments WHERE id=? AND source=? AND anchor=?),
                   9223372036854775807)
               ORDER BY seq DESC LIMIT ?""",
            (source, anchor, str(before), source, anchor, PAGE_SIZE + 1),
        ).fetchall()
        return {
            "items": with_reactions(db, [dict(row) for row in reversed(rows[:PAGE_SIZE])], user_id),
            "next": rows[PAGE_SIZE - 1]["id"] if len(rows) > PAGE_SIZE else None,
        }


def post(store, resolver, member, key, *, source, anchor, quote, text):
    check_reader_source(source)
    text = text.strip()
    if not text or not quote.strip():
        raise FeedbackError(422, "empty_comment")
    # Only an exact match against the sealed artifact can create a public anchor.
    # Do not duplicate the selected passage or trust client-supplied attribution.
    resolver.resolve({"dailyReportId": source, "anchor": anchor}, quote)
    digest = sha256(key.encode()).hexdigest()
    with store.transaction(write=True) as db:
        prior = db.execute(
            "SELECT id, source, anchor, body FROM topic_comments WHERE owner=? AND request_key=?",
            (member.user_id, digest),
        ).fetchone()
        if prior:
            if (prior["source"], prior["anchor"], prior["body"]) != (source, anchor, text):
                raise FeedbackError(409, "idempotency_conflict")
            return {"id": prior["id"]}
        cid = str(uuid4())
        db.execute(
            """INSERT INTO topic_comments(id, source, anchor, owner, author, body, created, request_key)
               VALUES (?,?,?,?,?,?,?,?)""",
            (
                cid,
                source,
                anchor,
                member.user_id,
                member.public()["display_name"] or "成员",
                text,
                timestamp(),
                digest,
            ),
        )
        return {"id": cid}
