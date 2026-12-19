"""Member discussions on versioned public topics and daily reports, isolated from private feedback."""

from hashlib import sha256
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


def read(store, source, anchor, before, *, preview=False):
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
            return {"items": [dict(row) for row in rows], "next": None}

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
            "items": [dict(row) for row in reversed(rows[:PAGE_SIZE])],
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
