"""Small deterministic conversation titles; no model call or extra content copy."""

import re

DEFAULT_TITLES = {"", "新对话"}


def summarize_title(message):
    text = re.sub(r"[\x00-\x1f\x7f-\x9f]", " ", message)
    text = re.sub(r"\s+", " ", text).strip()
    text = re.sub(
        r"^(?:你好[，,！!。 ]*|请(?:你|您)?(?:帮我|帮助我)?\s*|麻烦(?:你|您)?\s*)", "", text
    )
    text = text.strip(" #*`，,。！？!?：:")
    # Keep the user's topic/intent, rather than returning a generic action label.
    text = re.split(r"[。！？!?](?:\s|$)", text, maxsplit=1)[0].strip()
    if not text:
        return "对话内容"
    return text if len(text) <= 40 else text[:39].rstrip() + "…"


def install_session_titles(db):
    if "title_origin" in {row[1] for row in db.execute("PRAGMA table_info(agent_sessions)")}:
        return
    db.execute(
        "ALTER TABLE agent_sessions ADD COLUMN title_origin TEXT NOT NULL DEFAULT 'manual' CHECK(title_origin IN ('manual','pending','auto'))"
    )
    # Older clients only saved the placeholder. Custom existing titles stay manual.
    db.execute("UPDATE agent_sessions SET title_origin='pending' WHERE title IN ('','新对话')")


def initial_titles(db, sessions):
    """Derive titles for pending, live sessions only, within the page snapshot."""
    if not sessions:
        return {}
    marks = ",".join("?" for _ in sessions)
    rows = db.execute(
        f"""SELECT s.session_id,(SELECT m.body FROM agent_messages m
            WHERE m.session_id=s.session_id AND m.role='user' AND trim(m.body)<>''
            AND NOT EXISTS(SELECT 1 FROM kb_tombstones WHERE permanently_blocked=1 AND (
                (source_type='turn' AND source_id IN (m.turn_id,'turn:'||m.turn_id))
                OR (source_type='message' AND source_id IN (m.message_id,'message:'||m.message_id))))
            ORDER BY m.created_at,m.message_id LIMIT 1)
            FROM agent_sessions s WHERE s.session_id IN ({marks}) AND s.title_origin='pending'
            AND s.deleted_at IS NULL AND s.archived_at IS NULL""",
        sessions,
    )
    return {sid: summarize_title(body) for sid, body in rows if body}


def apply_initial_title(db, session_id, now):
    title = initial_titles(db, (session_id,)).get(session_id)
    if title is None:
        return
    changed = db.execute(
        "UPDATE agent_sessions SET title=?,title_origin='auto' WHERE session_id=? AND title_origin='pending' AND deleted_at IS NULL AND archived_at IS NULL",
        (title, session_id),
    ).rowcount
    if not changed:
        return
    from ..retrieval.tree_builder import build_search_text

    source = "session:" + session_id
    db.execute(
        "UPDATE kb_sources SET title=?,updated_at=? WHERE source_key=?", (title, now, source)
    )
    for row in db.execute(
        "SELECT node_id,body FROM kb_nodes WHERE source_id=? AND level=1", (source,)
    ).fetchall():
        db.execute(
            "UPDATE kb_nodes SET title=?,search_text=?,updated_at=? WHERE node_id=?",
            (title, build_search_text(title + "\n" + row["body"]), now, row["node_id"]),
        )
