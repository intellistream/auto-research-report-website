"""One authorized turn page and its messages, from active or archived storage.

A page is a read model local to this request. No authorization, titles, source
visibility or private bytes survive across requests or validation passes.
"""

from __future__ import annotations

import json
from contextlib import nullcontext
from dataclasses import dataclass

from .conversation_history import message_sources
from .history_links import index_cold_history_links, restore_links
from .message_citations import message_citations
from .session_service import session_payload
from .source_graph import source_snapshot
from .sse import REPLAY_SECONDS, AgentRuntimeError, fail, json_line, utc_iso


def ledger_rows(runtime, owner, session_id, ids):
    if not ids:
        return {}
    marks = ",".join("?" for _ in ids)
    with runtime.control_store.connection() as db:
        member = runtime.ledger.authorize(owner, db=db)
        rows = {}
        for row in db.execute(
            f"SELECT * FROM wb_agent_usage_ledger WHERE turn_id IN ({marks})", ids
        ):
            if row["owner_user_id"] != owner or row["session_id"] != session_id:
                raise fail("not_found")
            rows[row["turn_id"]] = dict(row)
    # A pre-ledger private turn is readable but can never prove settlement.
    for identity in ids:
        rows.setdefault(
            identity,
            dict(session_id=session_id, state="pending", authz_version=member["authz_version"]),
        )
    return rows


def hot_turns(db, turns, now, *, events=True):
    """Read journal metadata and the replay high-water marks in indexed ranges."""
    data = {
        t["turn_id"]: dict(turn=dict(t), meta={}, user=None, high=0, first=None, error=None)
        for t in turns
    }
    if not data:
        return data
    ids = tuple(data)
    marks = ",".join("?" for _ in ids)
    for item in db.execute(
        f"SELECT call_id,turn_id,output_json FROM agent_tool_calls WHERE call_id IN ({marks})",
        tuple(key + ":runtime" for key in ids),
    ):
        key = item["turn_id"]
        if key not in data or item["call_id"] != key + ":runtime":
            raise fail("not_found")
        meta = json.loads(item["output_json"])
        if not isinstance(meta, dict):
            raise fail("internal_error")
        data[key]["meta"] = meta
    if events:
        cutoff = now - REPLAY_SECONDS
        for key, high, first in db.execute(
            f"""SELECT turn_id,max(seq),max(CASE WHEN created_at>=?
            AND NOT EXISTS (SELECT 1 FROM agent_turn_events p WHERE p.turn_id=e.turn_id
                AND p.seq=e.seq-1 AND p.created_at>=?) THEN seq END)
            FROM agent_turn_events e WHERE turn_id IN ({marks}) GROUP BY turn_id""",
            (cutoff, cutoff, *ids),
        ):
            data[key].update(high=high, first=first)
        for key, seq, payload in db.execute(
            f"""SELECT e.turn_id,e.seq,e.payload_json FROM agent_turn_events e JOIN
             (SELECT turn_id,max(seq) AS seq FROM agent_turn_events
              WHERE turn_id IN ({marks}) AND event_type='error' GROUP BY turn_id) x
            ON e.turn_id=x.turn_id AND e.seq=x.seq""",
            ids,
        ):
            data[key]["error"] = (seq, json.loads(payload).get("code"))
    return data


@dataclass
class HistoryPage:
    data: dict
    messages: list
    count: int
    links: tuple | None = None

    @classmethod
    def hot(cls, runtime, owner, session_id, turns, *, first, recheck=None):
        ids = [t["turn_id"] for t in turns]
        wanted = ids if recheck is None else [p["turnId"] for p in recheck if p["retryable"]]
        where = f"turn_id IN ({','.join('?' for _ in wanted)})" if wanted else "0"
        if recheck is not None:
            where += " AND role='user'"
        # Only older imports can contain messages that predate turn IDs.
        if first:
            where += " OR turn_id IS NULL"
        with runtime.kb_store.read_snapshot(owner) as db:
            if recheck is None:
                count = db.execute(
                    "SELECT count(*) FROM agent_messages WHERE session_id=?", (session_id,)
                ).fetchone()[0]
            else:
                # Re-read membership before returning data. Bodies are checked
                # against live rows below, only retries need the user row here.
                count = 0
                if ids:
                    marks = ",".join("?" for _ in ids)
                    turns = db.execute(
                        f"SELECT turn_id,session_id FROM agent_turns WHERE session_id=? AND turn_id IN ({marks})",
                        (session_id, *ids),
                    ).fetchall()
                    if len(turns) != len(ids):
                        raise fail("not_found")
            messages = [
                dict(row)
                for row in db.execute(
                    f"""SELECT * FROM agent_messages WHERE session_id=? AND ({where})
                        ORDER BY created_at,message_id""",
                    (session_id, *wanted),
                )
            ]
            data = hot_turns(db, turns, runtime.clock(), events=recheck is None)
        for m in messages:
            entry = data.get(m["turn_id"])
            if (
                entry
                and m["role"] == "user"
                and (entry["user"] is None or m["message_id"] == m["turn_id"] + ":user")
            ):
                entry["user"] = m
        return cls(data, messages, count)

    @classmethod
    def cold(cls, runtime, records, turns, *, first):
        ids = {turn["turn_id"] for turn in turns}
        messages = []
        count = 0
        for record in records:
            if record["table"] != "agent_messages":
                continue
            count += 1
            row = record["row"]
            if row["turn_id"] in ids or (first and row["turn_id"] is None):
                messages.append(dict(row))
        messages.sort(key=lambda m: (m["created_at"], m["message_id"]))
        data = runtime._cold_turn_data(records, ids)
        links = index_cold_history_links(
            record for record in records if record["row"].get("turn_id") in ids
        )
        return cls(data, messages, count, links)

    def project(self, runtime, owner, session, turns, next_cursor, db):
        session_id = session["session_id"]
        ledger = ledger_rows(runtime, owner, session_id, list(self.data))
        payloads = [
            runtime._project_turn(owner, key, session, ledger[key], self.data[key])
            for key in (turn["turn_id"] for turn in turns)
        ]
        return dict(
            **session_payload(session, self.count),
            messages=self._messages(runtime, owner, session_id, db) if self.messages else [],
            turns=payloads,
            turnsNextCursor=next_cursor,
        )

    def _messages(self, runtime, owner, session_id, db):
        from .skill_contract import requested_skill

        messages = []
        with (
            runtime.control_store.connection() as control,
            source_snapshot(db, runtime.journal) as graph,
        ):
            for m in self.messages:
                entry = self.data.get(m["turn_id"], {})
                meta = entry.get("meta", {})
                redacted = bool(m.get("source_redacted"))
                try:
                    refs, _ = message_sources(
                        runtime, owner, session_id, db, m, control=control, graph=graph
                    )
                    _, notice = message_citations(runtime, db, m, refs)
                except AgentRuntimeError:
                    redacted, notice = True, None
                answer = meta.get("answerKind")
                item = dict(
                    messageId=m["message_id"],
                    turnId=m["turn_id"] or "",
                    sessionId=session_id,
                    role=m["role"] if m["role"] != "tool" else "system",
                    body="" if redacted else m["body"],
                    sourceRefs=[] if redacted else json.loads(m["source_refs_json"]),
                    citations=[],
                    citationNotice=None if redacted else notice,
                    createdAt=utc_iso(m["created_at"]),
                    sourceRedacted=redacted,
                    requestedSkill=requested_skill(meta.get("request"))
                    if m["role"] == "user" and not redacted
                    else None,
                )
                if (
                    not redacted
                    and item["role"] == "assistant"
                    and answer in ("synthesized", "retrieval_only")
                ):
                    item["answerKind"] = answer
                messages.append(item)
        return messages


def check_messages(runtime, owner, session, result, page, *, private=None):
    """Reopen the owner and control gates and validate against a new snapshot."""
    session_id = session["session_id"]
    archived = session["archived_at"] is not None
    originals = {row["message_id"]: row for row in page.messages} if archived and page else {}
    with (
        runtime.kb_store.connection(owner) if private is None else nullcontext(private) as db,
        runtime.control_store.connection() as control,
        source_snapshot(db, runtime.journal) as graph,
    ):
        # Derive pending titles only at the final gate. An erased first
        # message must not survive through an earlier title projection.
        result["title"] = session["title"]
        if session.get("title_origin") == "pending" and not archived:
            from ..agent_storage.session_titles import initial_titles

            result["title"] = initial_titles(db, (session_id,)).get(session_id, session["title"])
        refs = [
            row[0]
            for row in db.execute(
                "SELECT source_id FROM agent_source_refs WHERE target_type='session' AND target_id=?",
                (session_id,),
            )
        ]
        try:
            runtime.journal.verify_sources(
                owner, refs, session_id=session_id, db=db, control=control, graph=graph
            )
        except AgentRuntimeError:
            result["title"] = ""
        for message in result.get("messages", ()):
            source = dict(
                turn_id=message["turnId"],
                message_id=message["messageId"],
                source_refs_json=json_line(message["sourceRefs"]),
                role=message["role"],
                source_redacted=message["sourceRedacted"],
                body=message["body"],
            )
            try:
                message_sources(
                    runtime, owner, session_id, db, source, control=control, graph=graph
                )
                current = (
                    originals.get(message["messageId"])
                    if archived
                    else db.execute(
                        "SELECT body,source_refs_json,turn_id FROM agent_messages WHERE message_id=? AND session_id=?",
                        (message["messageId"], session_id),
                    ).fetchone()
                )
                if (
                    current is None
                    or current["body"] != message["body"]
                    or (current["turn_id"] or "") != message["turnId"]
                    or json.loads(current["source_refs_json"]) != message["sourceRefs"]
                    or (archived and current.get("source_redacted"))
                    or message["sourceRedacted"]
                ):
                    raise fail("stream_resume_unavailable")
                message.update(
                    restore_links(
                        runtime, owner, session, source, cold_index=page.links, connection=db
                    )
                )
            except AgentRuntimeError:
                message.pop("answerKind", None)
                message.pop("paragraphs", None)
                message.update(
                    body="",
                    sourceRefs=[],
                    sourceRedacted=True,
                    requestedSkill=None,
                    citations=[],
                    references=[],
                    citationNotice=None,
                )
