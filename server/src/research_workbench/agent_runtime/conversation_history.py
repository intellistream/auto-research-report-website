"""Ephemeral, owner-scoped answer history with the same replay gates as session views."""

import json

from ..retrieval.tree_builder import estimate_tokens
from .message_page import MessagePage
from .sse import AgentRuntimeError, fail

TRUNCATED = "\n[History truncated]"
MESSAGE_TOKENS = 4  # Allow for role/message framing as well as estimated body tokens.


def message_sources(
    service, owner, session_id, db, message, *, control=None, graph=None, page=None, source_ids=None
):
    """Validate the body, including retained-summary exceptions, without replaying evidence."""
    turn_id, message_id = message["turn_id"], message["message_id"]
    if page is None:
        page = MessagePage.read(db, [(turn_id, message_id)])
    if page.denied(turn_id, message_id):
        raise fail("stream_resume_unavailable")
    retained = page.metadata.get(turn_id, {}).get("retainedMessages", {}).get(message_id, [])
    if source_ids is None:
        source_ids = json.loads(message["source_refs_json"])
    checked = service.journal.checked_sources(
        owner,
        source_ids,
        retained_source_ids=retained,
        session_id=session_id,
        db=db,
        control=control,
        graph=graph,
    )
    return checked.refs, checked.retained


def message_bytes(message):
    # A message adds its encoded object and a comma/space to the existing list.
    return len(json.dumps(message, ensure_ascii=False).encode()) + 2


def _truncate(text, budget, byte_budget):
    def fits(value):
        return (
            estimate_tokens(value) <= budget
            and len(json.dumps(value, ensure_ascii=False).encode()) <= byte_budget
        )

    if fits(text):
        return text
    if not fits(TRUNCATED):
        return ""
    lo, hi = 0, len(text)
    while lo < hi:
        mid = (lo + hi + 1) // 2
        if fits(text[:mid] + TRUNCATED):
            lo = mid
        else:
            hi = mid - 1
    return text[:lo] + TRUNCATED


def enabled_history_sources(db, refs, settings):
    """A disabled corpus cannot re-enter the request through older answer text."""
    for ref in refs:
        if ref.startswith("note:") and not settings["use_notes"]:
            return False
        if ref.startswith("memory:") and not settings["use_global_memory"]:
            return False
        source = db.execute(
            "SELECT source_type FROM kb_sources WHERE source_key=?", (ref,)
        ).fetchone()
        if source is None:
            continue
        flag = {
            "report": "use_reports",
            "note": "use_notes",
            "public_daily": "use_public_daily",
            "memory": "use_global_memory",
        }.get(source[0])
        if flag and not settings[flag]:
            return False
    return True


def conversation_history(
    service,
    state,
    *,
    max_turns,
    max_tokens,
    max_bytes=128 * 1024,
    register=True,
    with_sources=False,
):
    """Return recent turns oldest first; register only the history actually sent.

    Call after the final checkpoint under the turn lock. No contents are cached,
    logged, loaded from cold archives, or read from another owner's database.
    """
    if (
        getattr(state, "material_scope", {}).get("skip_history")
        or not max_turns
        or not max_tokens
        or max_bytes <= 0
    ):
        return ([], []) if with_sources else []
    owner, session_id = state.owner_user_id, state.session_id
    from .skill_contract import SkillContext

    settings = service.skills.settings(SkillContext(service.skills, state))
    session = service.live_session(owner, session_id)
    if session["archived_at"] is not None:
        raise fail("stream_resume_unavailable")
    selected, used, used_bytes = [], 0, 0
    with service.kb_store.connection(owner) as db:
        try:
            service.kb_store._session(db, session_id)
        except ValueError:
            raise fail("stream_resume_unavailable") from None
        # rowid breaks same-clock ties by insertion order, unlike random turn UUIDs.
        turns = db.execute(
            "SELECT t.* FROM agent_turns t JOIN agent_turns current ON current.turn_id=? "
            "AND current.session_id=t.session_id WHERE t.session_id=? "
            "AND (t.created_at,t.rowid)<(current.created_at,current.rowid) "
            "ORDER BY t.created_at DESC,t.rowid DESC LIMIT ?",
            (state.turn_id, session_id, max_turns),
        ).fetchall()
        for turn in turns:
            entries = []
            for message in db.execute(
                "SELECT * FROM agent_messages WHERE session_id=? AND turn_id=? "
                "AND role IN ('user','assistant') "
                "ORDER BY CASE role WHEN 'user' THEN 0 ELSE 1 END,created_at,rowid",
                (session_id, turn["turn_id"]),
            ):
                if not message["body"].strip() or (
                    message["role"] == "assistant" and turn["state"] != "completed"
                ):
                    continue
                try:
                    refs, retained = message_sources(service, owner, session_id, db, message)
                    from types import SimpleNamespace

                    from ..local_files.retrieval import filter_refs

                    filter_refs(SimpleNamespace(state=state), db, refs)
                except AgentRuntimeError:
                    continue
                if not enabled_history_sources(db, refs, settings):
                    continue
                if refs & getattr(state, "memory_replacements", set()):
                    continue
                entries.append(
                    (
                        dict(role=message["role"], content=message["body"]),
                        refs | {service.journal.history_ref(db, message)},
                        retained,
                    )
                )
            if not entries or entries[0][0]["role"] != "user":
                continue
            cost = sum(MESSAGE_TOKENS + estimate_tokens(msg["content"]) for msg, _, _ in entries)
            size = sum(message_bytes(msg) for msg, _, _ in entries)
            if (cost > max_tokens or size > max_bytes) and not selected:
                # Keep the newest usable turn even if one message is unusually long.
                allowance = max(0, max_tokens // len(entries) - MESSAGE_TOKENS)
                entries = [
                    (dict(msg, content=body), refs, retained)
                    for msg, refs, retained in entries
                    if (
                        body := _truncate(
                            msg["content"],
                            allowance,
                            max_bytes // len(entries) - message_bytes(dict(msg, content="")) + 2,
                        )
                    )
                ]
                if not entries or entries[0][0]["role"] != "user":
                    break
                cost = sum(
                    MESSAGE_TOKENS + estimate_tokens(msg["content"]) for msg, _, _ in entries
                )
                size = sum(message_bytes(msg) for msg, _, _ in entries)
            if used + cost > max_tokens or used_bytes + size > max_bytes:
                break  # Evict whole oldest turns, never isolated questions or answers.
            selected.append(entries)
            used += cost
            used_bytes += size
    history, dependencies = [], []
    for entries in reversed(selected):
        for message, refs, retained in entries:
            if register:
                service.track_sources(state, refs, retained)
            history.append(message)
            dependencies.append((refs, retained))
    return (history, dependencies) if with_sources else history


def planned_conversation_turns(service, state, *, max_turns, user_refs_only=False):
    """Read live authorized pairs without registering trial/evicted sources.

    Unlike legacy replay, a partially hidden or unfinished turn is omitted as a
    unit. Only ContextPlan's final retained pairs become send dependencies.
    """
    if getattr(state, "material_scope", {}).get("skip_history") or not max_turns:
        return ()
    from types import SimpleNamespace

    from ..local_files.retrieval import filter_refs
    from .context_plan import HistoryTurn
    from .context_work import check_cancelled
    from .skill_contract import SkillContext

    owner, session_id = state.owner_user_id, state.session_id
    settings = service.skills.settings(SkillContext(service.skills, state))
    if service.live_session(owner, session_id)["archived_at"] is not None:
        raise fail("stream_resume_unavailable")
    selected = []
    with service.kb_store.connection(owner) as db:
        try:
            service.kb_store._session(db, session_id)
        except ValueError:
            raise fail("stream_resume_unavailable") from None
        turns = db.execute(
            "SELECT t.* FROM agent_turns t JOIN agent_turns current ON current.turn_id=? "
            "AND current.session_id=t.session_id WHERE t.session_id=? "
            "AND (t.created_at,t.rowid)<(current.created_at,current.rowid) "
            "ORDER BY t.created_at DESC,t.rowid DESC LIMIT ?",
            (state.turn_id, session_id, max_turns),
        ).fetchall()
        for turn in turns:
            check_cancelled(state)
            if turn["state"] != "completed":
                continue
            entries, sources, retained_sources = [], set(), set()
            for message in db.execute(
                "SELECT * FROM agent_messages WHERE session_id=? AND turn_id=? "
                "AND role IN ('user','assistant') "
                "ORDER BY CASE role WHEN 'user' THEN 0 ELSE 1 END,created_at,rowid",
                (session_id, turn["turn_id"]),
            ):
                if not message["body"].strip():
                    break
                try:
                    refs, retained = message_sources(service, owner, session_id, db, message)
                    filter_refs(SimpleNamespace(state=state), db, refs)
                except AgentRuntimeError:
                    break
                if not enabled_history_sources(db, refs, settings) or refs & getattr(
                    state, "memory_replacements", set()
                ):
                    break
                entries.append(dict(role=message["role"], content=message["body"]))
                if user_refs_only and message["role"] != "user":
                    continue
                sources.update(refs | {service.journal.history_ref(db, message)})
                retained_sources.update(retained)
            else:
                if tuple(message["role"] for message in entries) == ("user", "assistant"):
                    selected.append(
                        HistoryTurn(tuple(entries), frozenset(sources), frozenset(retained_sources))
                    )
    return tuple(reversed(selected))


def resume_question(ctx, query):
    """Recover only a user-requested continuation. Never revive a draft, tool or revoked scope."""
    from .answer_policy import ordinary_request
    from .parameter_math import continuation, kv_size
    from .turn_loop import UNKNOWN_MESSAGE, _unresolved

    state, service = ctx.state, ctx.runtime.service
    config = getattr(service.answer_generator, "config", None)
    limit = min(getattr(config, "history_max_turns", 0), 8)
    budget = getattr(config, "history_max_tokens", 0)
    owner, session = ctx.owner_user_id, ctx.session_id
    if service.live_session(owner, session)["archived_at"] is not None:
        raise fail("stream_resume_unavailable")
    settings = ctx.runtime.settings(ctx)
    length = continuation(query)
    dependencies = []
    with service.kb_store.connection(owner) as db:
        service.kb_store._session(db, session)
        turns = db.execute(
            "SELECT t.turn_id,t.state FROM agent_turns t JOIN agent_turns current ON current.turn_id=? "
            "AND current.session_id=t.session_id WHERE t.session_id=? "
            "AND (t.created_at,t.rowid)<(current.created_at,current.rowid) "
            "ORDER BY t.created_at DESC,t.rowid DESC LIMIT ?",
            (ctx.turn_id, session, max(1, limit)),
        ).fetchall()
        for turn in turns:
            tid = turn["turn_id"]
            if turn["state"] not in ("completed", "failed"):
                break
            ledger = service.ledger.turn(tid, owner_user_id=owner)
            if ledger["state"] not in ("released", "settled") or _unresolved(service, tid):
                return UNKNOWN_MESSAGE, None
            if not limit or not budget or state.material_scope["skip_history"]:
                break
            request = service.journal.metadata(db, tid).get("request") or {}
            if (
                not request.get("message")
                or not ordinary_request(request)
                or request.get("references")
                or request.get("excludedFileIds")
            ):
                break
            message = db.execute(
                "SELECT * FROM agent_messages WHERE session_id=? AND turn_id=? AND role='user'",
                (session, tid),
            ).fetchone()
            if not message or message["body"] != request["message"]:
                break
            text = message["body"]
            budget -= MESSAGE_TOKENS + estimate_tokens(text)
            if budget < 0:
                break
            refs, retained = message_sources(service, owner, session, db, message)
            service.verify_sources(state, refs, retained_source_ids=retained, db=db)
            if not enabled_history_sources(db, refs, settings) or refs & getattr(
                state, "memory_replacements", set()
            ):
                break
            dependencies.append((refs | {service.journal.history_ref(db, message)}, retained))
            change = continuation(text)
            if change is not None:
                length = length or change
                continue
            local = kv_size(text, length)
            recovered = None
            if not local and turn["state"] == "failed":
                recovered = f"上次未完成的用户问题：{text}\n本次要求：{query}"
                if len(recovered) > 32000:
                    break
            if local or recovered:
                for sources, kept in dependencies:
                    service.track_sources(state, sources, kept)
                return local, recovered
            break
    return None, None
