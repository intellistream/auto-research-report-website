"""Member discussions on versioned public topics and daily reports, isolated from private feedback."""

import json
from functools import cache
from hashlib import sha256
from importlib.resources import files
from uuid import uuid4

from .feedback_store import FeedbackError, timestamp
from .public_content_source import decode_public_anchor, parse_source_identity

PAGE_SIZE = 50
MARKER_PAGE = 128
PREVIEW_PAGE = 20
AUTHOR_PAGE = 30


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
    if items:
        batch = {item["id"]: item for item in items}
        placeholders = ",".join("?" for _ in batch)
        rows = db.execute(
            f"""SELECT comment_id,emoji,count(*),max(owner=?)
                  FROM topic_comment_reactions WHERE comment_id IN ({placeholders})
                  GROUP BY comment_id,emoji ORDER BY min(rowid)""",
            (user_id, *batch),
        )
        for cid, emoji, count, mine in rows:
            batch[cid].setdefault("reactions", []).append(
                dict(emoji=emoji, mine=bool(mine), count=count)
            )
    return items


def check_message(db, source, anchor, comment_id, emoji):
    if emoji not in supported_emoji():
        raise FeedbackError(422, "invalid_emoji")
    if not db.execute(
        "SELECT 1 FROM topic_comments WHERE id=? AND source=? AND anchor=?",
        (comment_id, source, anchor),
    ).fetchone():
        raise FeedbackError(404, "comment_not_found")


def authors(store, user_id, comment_id, *, source, anchor, emoji, after=0):
    """Display names only. Author identities stay on the server."""
    check_reader_source(source)
    with store.transaction() as db:
        check_message(db, source, anchor, comment_id, emoji)
        rows = db.execute(
            """SELECT rowid,author FROM topic_comment_reactions
               WHERE comment_id=? AND emoji=? AND rowid>? AND owner<>?
               ORDER BY rowid LIMIT ?""",
            (comment_id, emoji, after, user_id, AUTHOR_PAGE + 1),
        ).fetchall()
        return dict(
            id=comment_id,
            emoji=emoji,
            items=[r[1] for r in rows[:AUTHOR_PAGE]],
            next=str(rows[AUTHOR_PAGE - 1][0]) if len(rows) > AUTHOR_PAGE else None,
        )


def react(store, member, comment_id, *, source, anchor, emoji, active):
    check_reader_source(source)
    with store.transaction(write=True) as db:
        check_message(db, source, anchor, comment_id, emoji)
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


def markers(db, source, after):
    # The existing (source, anchor, seq) index covers the grouping and seek.
    # IDs are opaque public cursors, never private pointers or row numbers.
    lower = ""
    if after:
        row = db.execute(
            "SELECT anchor FROM topic_comments WHERE id=? AND source=?", (after, source)
        ).fetchone()
        if row is None:
            raise FeedbackError(422, "invalid_cursor")
        lower = row[0]
    rows = db.execute(
        """WITH heads AS (
            SELECT anchor,min(seq) AS first_seq,count(*) AS count
            FROM topic_comments WHERE source=? AND anchor>? GROUP BY anchor
            ORDER BY anchor LIMIT ?
        )
        SELECT h.anchor,h.count,c.id AS head FROM heads h
        JOIN topic_comments c ON c.seq=h.first_seq ORDER BY h.anchor""",
        (source, lower, MARKER_PAGE + 1),
    ).fetchall()
    page = dict(
        items=[dict(row) for row in rows[:MARKER_PAGE]],
        next=rows[MARKER_PAGE - 1]["head"] if len(rows) > MARKER_PAGE else None,
    )
    if not after:
        page["total"] = db.execute(
            "SELECT count(*) FROM topic_comments WHERE source=?", (source,)
        ).fetchone()[0]
    return page


def previews(db, source, heads, user_id):
    # Request exactly the rows needed in document order. A caller cannot
    # substitute replies or an ID belonging to a different version.
    if not 0 < len(heads) <= PREVIEW_PAGE or len(set(heads)) != len(heads):
        raise FeedbackError(422, "invalid_preview")
    marks = ",".join("?" for _ in heads)
    rows = db.execute(
        f"""SELECT c.id,c.anchor,c.author,c.created AS createdAt,substr(c.body,1,160) AS text
              FROM topic_comments c WHERE c.source=? AND c.id IN ({marks})
              AND c.seq=(SELECT min(seq) FROM topic_comments f
                         WHERE f.source=c.source AND f.anchor=c.anchor)""",
        (source, *heads),
    )
    selected = {row["id"]: dict(row) for row in rows}
    if len(selected) != len(heads):
        raise FeedbackError(404, "comment_not_found")
    return dict(items=with_reactions(db, [selected[key] for key in heads], user_id), next=None)


def read(store, source, anchor, before, user_id, *, after=None, heads=None):
    check_reader_source(source)
    if before and not anchor or after and (heads or anchor) or anchor and heads:
        raise FeedbackError(422, "invalid_cursor")
    with store.transaction() as db:
        if heads is not None:
            return previews(db, source, heads, user_id)
        if anchor is None:
            return markers(db, source, after)
        decode_public_anchor(anchor)
        upper = 9223372036854775807
        if before:
            row = db.execute(
                "SELECT seq FROM topic_comments WHERE id=? AND source=? AND anchor=?",
                (str(before), source, anchor),
            ).fetchone()
            if row is None:
                raise FeedbackError(422, "invalid_cursor")
            upper = row[0]
        rows = db.execute(
            """SELECT id, author, body AS text, created AS createdAt FROM topic_comments
               WHERE source=? AND anchor=? AND seq<? ORDER BY seq DESC LIMIT ?""",
            (source, anchor, upper, PAGE_SIZE + 1),
        ).fetchall()
        return {
            "items": with_reactions(db, [dict(row) for row in reversed(rows[:PAGE_SIZE])], user_id),
            "next": rows[PAGE_SIZE - 1]["id"] if len(rows) > PAGE_SIZE else None,
        }


def receipt(db, source, anchor, cid):
    marker = db.execute(
        """SELECT c.id AS head,(SELECT count(*) FROM topic_comments m WHERE m.source=c.source AND m.anchor=c.anchor) AS count
             FROM topic_comments c WHERE c.source=? AND c.anchor=? ORDER BY seq LIMIT 1""",
        (source, anchor),
    ).fetchone()
    return dict(id=cid, thread=dict(anchor=anchor, head=marker["head"], count=marker["count"]))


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
            return receipt(db, source, anchor, prior["id"])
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
        return receipt(db, source, anchor, cid)
