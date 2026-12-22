"""A bounded, owner-only sidebar. Never inspect a cold archive to render a title."""

from __future__ import annotations

import base64
import binascii
import hashlib
import json
import math

from .reference_contract import uuid_id
from .sse import fail

_PROJECTS = 20
_SESSIONS = 40
_SEARCH_BATCH = 100


def _read_cursor(value, scope):
    if value is None:
        return (), ()
    try:
        if not isinstance(value, str) or not 1 <= len(value) <= 512:
            raise ValueError
        raw = base64.b64decode(value + "=" * (-len(value) % 4), altchars=b"-_", validate=True)
        parsed = json.loads(raw)
        if type(parsed) is not list or len(parsed) != 3 or parsed[0] != scope:
            raise ValueError
        _, projects, sessions = parsed
        if projects is sessions is None:
            raise ValueError
        for key in (projects, sessions):
            if key is not None:
                if type(key) is not list or len(key) != 2:
                    raise ValueError
                stamp, identity = key
                if type(stamp) not in (float, int) or not math.isfinite(stamp) or abs(stamp) > 1e12:
                    raise ValueError
                uuid_id(identity)
        return projects, sessions
    except (ValueError, TypeError, OverflowError, binascii.Error):
        raise fail("invalid_request") from None


def _session_window(runtime, owner, after, selected, limit):
    # Match session_activity's mixed ordering. The range bound allows SQLite
    # to seek directly to the first timestamp, including ties.
    where = """deleted_at IS NULL AND NOT EXISTS (
        SELECT 1 FROM kb_tombstones WHERE source_type='session'
        AND source_id IN (s.session_id,'session:'||s.session_id) AND permanently_blocked=1)"""
    with runtime.kb_store.read_snapshot(owner) as db:
        pinned = (
            selected
            and db.execute(
                f"SELECT 1 FROM agent_sessions s WHERE session_id=? AND {where}", (selected,)
            ).fetchone()
        )
        args = ()
        if after:
            where += " AND last_active_at<=? AND (last_active_at<? OR session_id>?)"
            args = (after[0], *after)
        rows = (
            db.execute(
                f"""SELECT session_id,last_active_at FROM agent_sessions s WHERE {where}
                ORDER BY last_active_at DESC,session_id LIMIT ?""",
                (*args, limit + 1),
            ).fetchall()
            if limit
            else []
        )
    ids = [row[0] for row in rows[:limit]]
    if pinned and selected not in ids:
        ids.append(selected)
    summaries = runtime.sessions.summaries(owner, ids, counts=False)
    return summaries, rows


def workspace_index(runtime, owner, params):
    query = params.get("search", "")
    if not isinstance(query, str) or len(query) > 120:
        raise fail("invalid_request")
    query = query.casefold().strip()
    # The cursor is only a position, never a grant. Both stores independently
    # enforce the current user's policy and source visibility on every page.
    scope = hashlib.sha256(f"workspace-v1:{owner}:{query}".encode()).hexdigest()
    project_key, session_key = _read_cursor(params.get("cursor"), scope)
    selected = uuid_id(params["sessionId"]) if "sessionId" in params else None
    project = uuid_id(params["projectId"]) if "projectId" in params else None
    if (selected or project) and ("cursor" in params or query):
        raise fail("invalid_request")
    limit = 0 if session_key is None else (_SEARCH_BATCH if query else _SESSIONS)
    sessions, rows = _session_window(runtime, owner, session_key, selected, limit)
    parents = {item["studyId"] for item in sessions if item["studyId"]}
    if project:
        parents.add(project)
    projects, more_projects = runtime.research_store.workspace_projects(
        owner,
        parents=parents,
        after=project_key,
        limit=_PROJECTS if project_key is not None else 0,
        search=query,
    )
    names = {p["id"]: p["name"].casefold() for p in projects}
    matches = []
    more_sessions = None
    for index, item in enumerate(sessions):
        study = item["studyId"]
        if study and study not in names:
            continue
        # Compare only the authorized representation. Hidden original titles
        # must not affect hit counts, positions or continuation behaviour.
        if query and query not in item["title"].casefold() and query not in names.get(study, ""):
            continue
        matches.append(item)
        if query and len(matches) == _SESSIONS:
            limit = index + 1
            break
    if len(rows) > limit:
        last = rows[limit - 1]
        more_sessions = [last["last_active_at"], last["session_id"]]
    if query:
        keep = {s["studyId"] for s in matches}
        projects = [p for p in projects if p["id"] in keep or query in names[p["id"]]]
    cursor = None
    if more_projects or more_sessions:
        raw = json.dumps([scope, more_projects, more_sessions], separators=(",", ":")).encode()
        cursor = base64.urlsafe_b64encode(raw).decode().rstrip("=")
    return dict(projects=projects, sessions=matches, nextCursor=cursor)
